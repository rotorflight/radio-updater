import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const dist = new URL("../dist/", import.meta.url);

test("the web app manifest names icons that exist", async () => {
  const manifest = JSON.parse(await readFile(new URL("manifest.webmanifest", dist), "utf8"));
  assert.equal(manifest.display, "standalone");
  assert.ok(manifest.icons.some((icon) => icon.sizes === "192x192") && manifest.icons.some((icon) => icon.sizes === "512x512"));
  for (const icon of manifest.icons) await access(new URL(icon.src, dist));
});

test("the service worker is stamped and caches only files of this build", async () => {
  const worker = await readFile(new URL("service-worker.js", dist), "utf8");
  assert.ok(!worker.includes("__APP_SHELL__") && !worker.includes("__UPDATER_VERSION__"));
  const version = JSON.parse(await readFile(new URL("version.json", dist), "utf8"));
  assert.ok(worker.includes(version.label + "-" + (version.commit || "unknown")));
  const shell = JSON.parse(/const APP_SHELL = (\[.*\]);/.exec(worker)[1]);
  assert.ok(shell.includes("./app/main.js"));
  for (const file of shell.filter((entry) => entry !== "./")) await access(new URL(file, dist));
});

test("the service worker hands over the whole catalogue, or its copy with the reason", async () => {
  const worker = await readFile(new URL("service-worker.js", dist), "utf8"), scope = "https://updater.example/";
  const ask = async (fetcher, stored = true, event = "fetch") => {
    const listeners = {}, kept = [], timers = new Map(); let count = 0;
    const cache = { addAll: async () => {}, match: async () => stored ? new Response("kept") : undefined, put: async (_name, response) => { kept.push(await response.text()); } };
    const self = { registration: { scope }, location: new URL(scope), addEventListener: (type, listener) => { listeners[type] = listener; }, skipWaiting: () => {} };
    const silence = () => { for (const [id, run] of [...timers]) { timers.delete(id); run(); } }; // as if the limit had passed
    runInNewContext(worker, { self, caches: { open: async () => cache }, fetch: async (_request, options) => fetcher({ signal: options?.signal, silence }), URL, Headers, Response, Request: class { /* Node's takes no relative address */ }, Blob, AbortController, DOMException,
      setTimeout: (run) => { timers.set(++count, run); return count; }, clearTimeout: (id) => { timers.delete(id); } });
    let answer; const waited = [];
    if (event === "install") { listeners.install({ waitUntil: (work) => { waited.push(work); } }); await Promise.all(waited); return kept; }
    listeners.fetch({ request: new Request(scope + "catalog.json"), respondWith: (given) => { answer = given; }, waitUntil: (work) => { waited.push(work); } });
    const response = await answer; await Promise.all(waited);
    return { type: response.type, text: response.type === "error" ? "" : await response.text(), offline: response.headers.get("x-updater-offline"), lost: response.headers.get("x-updater-lost"), kept, timers: timers.size, ...(stored ? {} : { status: response.status }) };
  };
  const dropped = () => { throw new TypeError("Failed to fetch"); };
  const body = (then) => (given) => new Response(new ReadableStream({ start(controller) {
    given.signal?.addEventListener("abort", () => controller.error(given.signal.reason)); controller.enqueue(new TextEncoder().encode("li")); then(controller, given); } }));
  const copy = { type: "default", text: "kept", offline: "1", lost: "1", kept: [], timers: 0 };
  assert.deepEqual(await ask(body((controller) => { controller.enqueue(new TextEncoder().encode("ve")); controller.close(); })), { type: "default", text: "live", offline: null, lost: null, kept: ["live"], timers: 0 });
  assert.deepEqual(await ask(dropped), copy, "no connection");
  assert.deepEqual(await ask(body((controller) => { setTimeout(() => controller.error(new TypeError("network error")), 5); })), copy, "broken off behind the headers: the good copy stays");
  assert.deepEqual(await ask(body((_controller, { silence }) => { setTimeout(silence, 5); })), copy, "nothing more arrives");
  assert.deepEqual(await ask(() => new Response("", { status: 503 })), { ...copy, lost: null }, "a server error is an answer");
  assert.equal((await ask(dropped, false)).type, "error");
  assert.equal((await ask(() => new Response("gone", { status: 404 }), false)).text, "gone");
  // Answers the page cannot use: no body, or more than the 8 MiB it reads. They never replace the copy.
  const large = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(8 * 1024 * 1024)); controller.enqueue(new Uint8Array(1)); controller.close(); } })), empty = () => new Response(null, { status: 204 });
  for (const answer of [empty, large]) {
    assert.deepEqual(await ask(answer), { ...copy, lost: null }, "an answer, not a lost connection");
    const { type, status, kept } = await ask(answer, false);
    assert.deepEqual([type, status, kept], ["default", 502, []], "no copy: the page is told, and does not ask again");
    assert.deepEqual(await ask(answer, true, "install"), []);
  }
  assert.deepEqual(await ask(() => new Response("live"), true, "install"), ["live"]);
});
