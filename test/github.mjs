import assert from "node:assert/strict";
import { test } from "node:test";
import { discoverOfficialAssets, downloadOfficialAsset, remoteCatalogue } from "../dist/app/github.js";
import { discoverVersionEntries } from "../dist/app/branches.js";
import { policies } from "../dist/app/policies.js";
import { sha256 } from "../dist/app/hash.js";
import { zipFiles, suiteFiles, luaFiles, ethosFiles } from "./fixtures.mjs";

const samples = [
  ["edgetx-suite", "rfsuite-radio-install-v1.0.0_en.zip", zipFiles(suiteFiles)],
  ["lua-scripts", "rotorflight-lua-scripts-1.0.0.zip", zipFiles(luaFiles)],
  ["ethos-suite", "rotorflight-lua-ethos-suite-1.0.0-en.zip", zipFiles(ethosFiles)]
];
const fixtures = await Promise.all(samples.map(async ([id, name, bytes], index) => {
  const repository = policies[id].repository;
  const url = "https://github.com/" + repository + "/releases/download/release/1.0.0/" + name;
  return { id, repository, bytes, release: {
    tag_name: "release/1.0.0", draft: false, published_at: "2026-01-01T00:00:00Z",
    assets: [{ id: index + 1, name, size: bytes.length, digest: "sha256:" + await sha256(bytes), browser_download_url: url }]
  } };
}));

function mock(change = (row) => row) {
  const calls = [];
  const fetcher = async (value, options = {}) => {
    const url = String(value); calls.push({ url, options });
    const metadata = fixtures.find((fixture) => url.startsWith("https://api.github.com/repos/" + fixture.repository + "/releases?"));
    if (metadata) return Response.json([change(structuredClone(metadata.release), metadata.id)]);
    const asset = fixtures.find((fixture) => fixture.release.assets[0].browser_download_url === url);
    if (asset) return new Response(asset.bytes);
    throw new Error("Unexpected request: " + url);
  };
  return { calls, fetcher };
}

test("standalone discovers metadata from all three repositories and downloads only the selected ZIP", async () => {
  const { calls, fetcher } = mock();
  const assets = await discoverOfficialAssets({ requireDigest: true, fetcher });
  assert.equal(assets.length, 3);
  assert.equal(calls.length, 3);
  assert(calls.every(({ url }) => url.startsWith("https://api.github.com/")));
  const catalog = remoteCatalogue(assets);
  assert.equal(catalog.releases.length, 3);
  const asset = assets.find((item) => item.packageId === "lua-scripts");
  const download = await downloadOfficialAsset(asset, fetcher);
  assert.equal(download.release.sha256, asset.digest);
  assert.deepEqual(download.bytes, fixtures[1].bytes);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].url, fixtures[1].release.assets[0].browser_download_url);
  assert.equal(calls[3].options.credentials, "omit");
  assert.equal(calls[3].options.headers, undefined);
});

// What Node reports when no connection comes about, as in two of this repository's own builds.
const lost = () => { throw new TypeError("fetch failed", { cause: new Error("Connect Timeout Error (attempted address: api.github.com:443, timeout: 10000ms)") }); };
/** The mock above; the requests with these numbers (from 1) are answered by `answer` instead. */
function failing(numbers, answer) {
  const { calls, fetcher } = mock(); let count = 0;
  return { calls, count: () => count, signals: [], modes: [], fetcher(value, options) {
    this.signals.push(options.signal); this.modes.push(options.redirect);
    return numbers.includes(++count) ? Promise.resolve().then(answer) : fetcher(value, options);
  } };
}

test("the release list is asked for again after a lost connection, up to three tries, each with its own time limit", async (t) => {
  const limits = t.mock.method(AbortSignal, "timeout"), said = [], source = failing([1, 2, 5], lost);
  const assets = await discoverOfficialAssets({ requireDigest: true, fetcher: source.fetcher.bind(source), pauses: [1, 1], retrying: (_error, attempt, tries) => said.push(attempt + "/" + tries) });
  assert.equal(assets.length, 3);
  assert.equal(source.count(), 6, "three packages, three requests lost");
  assert.deepEqual(said, ["2/3", "3/3", "2/3"]);
  assert.equal(new Set(source.signals).size, 6);
  assert.deepEqual(limits.mock.calls.map((call) => call.arguments[0]), Array(6).fill(15_000));
  assert(source.modes.every((mode) => mode === "manual"), "a redirect is an answer; with \"error\" it would look like a lost connection");
  const gone = failing([1, 2, 3, 4], lost);
  await assert.rejects(discoverOfficialAssets({ requireDigest: true, fetcher: gone.fetcher.bind(gone), pauses: [1, 1] }), TypeError);
  assert.equal(gone.count(), 3);
});

test("an answer cut off in the middle and one that takes too long are lost connections too", async () => {
  const cut = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("[")); controller.error(new TypeError("terminated")); } }));
  for (const answer of [cut, () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }]) {
    const source = failing([1], answer);
    assert.equal((await discoverOfficialAssets({ requireDigest: true, fetcher: source.fetcher.bind(source), pauses: [1, 1] })).length, 3);
    assert.equal(source.count(), 4);
  }
});

test("an answer from GitHub is never asked for again", async () => {
  for (const answer of [() => new Response("", { status: 403 }), () => new Response("", { status: 503 }), () => new Response(null, { status: 301, headers: { Location: "https://api.github.com/x" } }), () => new Response("not json"), () => Response.json({})]) {
    const source = failing([1], answer);
    await assert.rejects(discoverOfficialAssets({ requireDigest: true, fetcher: source.fetcher.bind(source), pauses: [1, 1] }));
    assert.equal(source.count(), 1);
  }
});

test("a build downloads a ZIP again after a lost connection, and not after a wrong digest", async (t) => {
  const { fetcher } = mock(), [asset] = await discoverOfficialAssets({ requireDigest: true, fetcher }); let count = 0;
  const limits = t.mock.method(AbortSignal, "timeout");
  const { bytes } = await downloadOfficialAsset(asset, async () => ++count < 3 ? lost() : new Response(fixtures[0].bytes), { pauses: [1, 1] });
  assert.deepEqual([count, bytes.length], [3, fixtures[0].bytes.length]);
  assert.deepEqual(limits.mock.calls.map((call) => call.arguments[0]), Array(3).fill(120_000));
  const changed = fixtures[0].bytes.slice(); changed[0] ^= 1; // the same size, so that only the digest is wrong
  count = 0;
  await assert.rejects(downloadOfficialAsset(asset, async () => { count++; return new Response(changed); }, { pauses: [1, 1] }), /GitHub asset verification failed/);
  assert.equal(count, 1);
});

test("no-digest source is excluded and untrusted release URL is rejected", async () => {
  const missing = mock((release, id) => {
    if (id === "lua-scripts") release.assets[0].digest = null;
    return release;
  });
  await assert.rejects(discoverOfficialAssets({ requireDigest: true, fetcher: missing.fetcher }), /required metadata/);
  const bad = mock((release) => {
    release.assets[0].browser_download_url = "https://example.org/release.zip";
    return release;
  });
  await assert.rejects(discoverOfficialAssets({ requireDigest: true, fetcher: bad.fetcher }), /Unexpected release asset source/);
});

test("a downloaded ZIP that differs from the published digest is rejected", async () => {
  const { fetcher } = mock();
  const [asset] = await discoverOfficialAssets({ requireDigest: true, fetcher });
  await assert.rejects(downloadOfficialAsset(asset, async () => {
    const changed = fixtures[0].bytes.slice();
    changed[0] ^= 1;
    return new Response(changed);
  }), /GitHub asset verification failed/);
});

test("every release with a digest is kept, newest test versions only, across listing pages", async () => {
  const lua = fixtures[1];
  const at = (n) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();
  const release = (tag, n) => {
    const name = "rotorflight-lua-scripts-" + tag.split("/")[1] + ".zip";
    return { tag_name: tag, draft: false, published_at: at(n), assets: [{ id: 1000 + n, name, size: lua.bytes.length,
      digest: lua.release.assets[0].digest, browser_download_url: "https://github.com/" + lua.repository + "/releases/download/" + tag + "/" + name }] };
  };
  // 120 releases, so the listing needs a second page, plus two release candidates.
  const finals = Array.from({ length: 120 }, (_, i) => release("release/1." + i + ".0", i));
  const tests = [release("release/2.0.0-RC1", 200), release("release/2.0.0-RC2", 201)];
  const all = [...tests, ...finals];
  const calls = [];
  const fetcher = async (value) => {
    const url = new URL(String(value)); calls.push(url.href);
    const other = fixtures.find((fixture) => fixture.id !== "lua-scripts" && url.pathname.startsWith("/repos/" + fixture.repository + "/releases"));
    if (other) return Response.json(url.searchParams.get("page") === "1" ? [other.release] : []);
    const page = Number(url.searchParams.get("page")), size = Number(url.searchParams.get("per_page"));
    return Response.json(all.slice((page - 1) * size, page * size));
  };
  const assets = (await discoverOfficialAssets({ requireDigest: true, fetcher })).filter((asset) => asset.packageId === "lua-scripts");
  assert.equal(assets.filter((asset) => asset.channel === "release").length, 120);
  assert.deepEqual(assets.filter((asset) => asset.channel !== "release").map((asset) => asset.tag).sort(), ["release/2.0.0-RC2"]);
  assert.ok(calls.some((url) => url.includes("page=2")));
});

test("the branch of Rotorflight 1 is not listed", async () => {
  const names = ["RF-1.0.x", "RF-2.2.x", "master"];
  const fetcher = async (value) => { const url = String(value); return Response.json(url.includes("/branches?") ? names.map((name) => ({ name, commit: { sha: "a".repeat(40) } })) : { default_branch: "master" }); };
  assert.deepEqual((await discoverVersionEntries("lua-scripts", fetcher)).map((entry) => entry.name), ["master", "RF-2.2.x"]);
  assert.deepEqual((await discoverVersionEntries("edgetx-suite", fetcher)).map((entry) => entry.name), ["master", "RF-1.0.x", "RF-2.2.x"]);
});
