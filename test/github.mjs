import assert from "node:assert/strict";
import { test } from "node:test";
import { discoverOfficialAssets, downloadOfficialAsset, remoteCatalogue } from "../dist/app/github.js";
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
