// Makes the page installable as an app and opens it offline, as the Rotorflight
// Configurator's web build does. The build (tools/copy-site.mjs) stamps the version
// and the list of files, so each deploy drops the previous build's cache.
//
// Only the page itself is cached. The catalogue is fetched from the network first and
// falls back to the last copy; release ZIPs and GitHub are never cached here, because
// every download is checked against its SHA-256 anyway and they are large.

const CACHE_PREFIX = `rotorflight-updater@${self.registration.scope}@`;
const CACHE_VERSION = `${CACHE_PREFIX}__UPDATER_VERSION__`;
const APP_SHELL = __APP_SHELL__;
const CATALOGUE = new URL("catalog.json", self.registration.scope).pathname;

self.addEventListener("install", (event) => {
  // cache: "reload" skips the HTTP cache, so a new build never stores files of the previous one.
  event.waitUntil(caches.open(CACHE_VERSION).then(async (cache) => {
    await cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: "reload" })));
    // The catalogue too, so the first visit is enough to open offline. A failure here only
    // means there is no offline copy yet; the page still works online.
    try {
      const response = await fetch(new Request(CATALOGUE, { cache: "reload" })), whole = response.ok && await readWhole(response);
      if (whole) await cache.put(CATALOGUE, whole);
    } catch { /* offline during install */ }
  }));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(keepCatalogue().then(() => caches.keys())
    .then((names) => Promise.all(names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_VERSION)
      .map((name) => caches.delete(name))))
    .then(() => self.clients.claim()));
});

// A new build whose own catalogue request failed at install keeps the previous build's copy.
async function keepCatalogue() {
  const mine = await caches.open(CACHE_VERSION);
  if (await mine.match(CATALOGUE)) return;
  for (const name of await caches.keys()) {
    if (!name.startsWith(CACHE_PREFIX) || name === CACHE_VERSION) continue;
    const previous = await (await caches.open(name)).match(CATALOGUE);
    if (previous) { await mine.put(CATALOGUE, previous); return; }
  }
}

/** The last copy of the catalogue; `lost`: because no answer came, not because of the answer. */
function offlineCopy(lost) {
  return caches.open(CACHE_VERSION).then((cache) => cache.match(CATALOGUE)).then((hit) => {
    if (!hit) return null;
    // Tells the page this is the last copy, not the live catalogue.
    const headers = new Headers(hit.headers);
    headers.set("x-updater-offline", "1");
    if (lost) headers.set("x-updater-lost", "1");
    return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
  });
}

const SILENT_AFTER_MS = 15_000; // a catalogue that delivers nothing for this long counts as a lost connection
const MAX_CATALOGUE_BYTES = 8 * 1024 * 1024; // the page reads no more either (src/catalog.ts)

/** The answer once it is here as a whole; null if it has no body or more than the page reads. */
async function readWhole(response, alive = () => {}) {
  if (!response.body) return null;
  const reader = response.body.getReader(), parts = [];
  for (let size = 0; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_CATALOGUE_BYTES) { reader.cancel().catch(() => {}); return null; }
    parts.push(value);
    alive();
  }
  return new Response(new Blob(parts), { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** The live catalogue once it is here as a whole, else the last copy, else what the server said (502 for an
 * answer without a body or too large). */
async function catalogue(event) {
  const stalled = new AbortController();
  let timer;
  const alive = () => { clearTimeout(timer); timer = setTimeout(() => stalled.abort(new DOMException("No data", "TimeoutError")), SILENT_AFTER_MS); };
  alive();
  try {
    const response = await fetch(event.request, { signal: stalled.signal });
    if (!response.ok) return await offlineCopy(false) ?? response;
    const whole = await readWhole(response, alive);
    // Without a body or too large, it is still an answer: not asked for again, and it does not replace the copy.
    if (!whole) return await offlineCopy(false) ?? new Response(null, { status: 502, statusText: "No usable catalogue" });
    const copy = whole.clone();
    event.waitUntil(caches.open(CACHE_VERSION).then((cache) => cache.put(CATALOGUE, copy)));
    return whole;
  } catch { return await offlineCopy(true) ?? Response.error(); }
  finally { clearTimeout(timer); }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.includes("/packages/")) return;
  if (url.pathname.endsWith("/catalog.json")) {
    event.respondWith(catalogue(event));
    return;
  }
  event.respondWith(caches.open(CACHE_VERSION).then((cache) => cache.match(request, { ignoreSearch: true }))
    .then((hit) => hit ?? fetch(request)));
});
