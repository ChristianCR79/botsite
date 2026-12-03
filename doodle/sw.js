/* Block PWA service worker: network-first, never cache-first for index.html. */
var BUILD = "2026.12.03-t93";
var CACHE = "block-" + BUILD;

self.addEventListener("install", function () {
  self.skipWaiting();
});

self.addEventListener("activate", function (e) {
  e.waitUntil((async function () {
    var keys = await caches.keys();
    await Promise.all(keys.filter(function (k) {
      return k.indexOf("block-") === 0 && k !== CACHE;
    }).map(function (k) { return caches.delete(k); }));
    await self.clients.claim();
  })());
});

self.addEventListener("message", function (e) {
  if (e.data && e.data.type === "SKIP_WAITING") self.skipWaiting();
});

function networkFirst(request) {
  return fetch(request, { cache: "no-store" }).then(function (res) {
    if (res && res.ok && request.method === "GET" && res.type !== "opaque") {
      var copy = res.clone();
      caches.open(CACHE).then(function (c) { c.put(request, copy); }).catch(function () {});
    }
    return res;
  }).catch(function () {
    return caches.match(request).then(function (cached) {
      return cached || Response.error();
    });
  });
}

self.addEventListener("fetch", function (e) {
  var url;
  try { url = new URL(e.request.url); } catch (err) { return; }
  if (url.origin !== self.location.origin) return;
  if (e.request.method !== "GET") return;
  e.respondWith(networkFirst(e.request));
});
