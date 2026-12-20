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

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_VERSION).then((cache) => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys()
    .then((names) => Promise.all(names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_VERSION)
      .map((name) => caches.delete(name))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.includes("/packages/")) return;
  if (url.pathname.endsWith("/catalog.json")) {
    event.respondWith(fetch(request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
      }
      return response;
    }).catch(() => caches.open(CACHE_VERSION).then((cache) => cache.match(request)).then((hit) => hit ?? Response.error())));
    return;
  }
  event.respondWith(caches.open(CACHE_VERSION).then((cache) => cache.match(request, { ignoreSearch: true }))
    .then((hit) => hit ?? fetch(request)));
});
