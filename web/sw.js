// Keeps the reader working offline: all files are stored on the device at the first visit.
// Bump VERSION whenever a file changes, so devices fetch the new version on their next visit.
const VERSION = "duoscript-17";   // also shown as the build in error details
const FILES = [
  "./", "index.html", "manifest.webmanifest",
  "js/app.js", "js/create.js", "js/i18n.js", "i18n/en.json", "i18n/de.json", "js/worker.js", "js/reader.js", "js/core.js", "js/imgops.js", "js/rtf.js",
  "js/vendor/delaunator.js",
  "samples/torn-page.jpg", "samples/article-page.pdf", "samples/test-page.pdf",
  "icons/icon-192.png", "icons/icon-512.png", "icons/icon-maskable-512.png", "icons/apple-touch-icon.png",
];

self.addEventListener("install", (ev) => {
  // Fetch every file with the version in its address: neither the browser cache nor a CDN that
  // is still catching up after a push has seen that address, so a new version never stores
  // stale files. Each file is stored under its plain address.
  ev.waitUntil(caches.open(VERSION)
    .then((c) => Promise.all(FILES.map(async (f) => {
      const res = await fetch(`${f}${f.includes("?") ? "&" : "?"}v=${VERSION}`, { cache: "reload" });
      if (!res.ok) throw new Error(`${f}: ${res.status}`);
      await c.put(f, res);
    })))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", (ev) => {
  ev.waitUntil(
    caches.keys()
      // Only DuoScript's own old caches: other apps on the same github.io origin keep theirs.
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("duoscript-") && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Stored copy first, so it opens instantly and offline; the network only for anything not stored.
self.addEventListener("fetch", (ev) => {
  const req = ev.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  ev.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const hit = await cache.match(req, { ignoreSearch: true })
        || (req.mode === "navigate" ? await cache.match("index.html") : undefined);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    }),
  );
});
