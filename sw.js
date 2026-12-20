// Service worker: lets the app open and work without internet after the first visit.
// The Gemini API itself always goes straight to the network and is never stored here.
const CACHE = "gemini-chat-v1";
const CORE = ["./", "index.html", "style.css", "script.js", "manifest.webmanifest",
  "icons/icon-192.png", "icons/icon-512.png", "icons/icon-maskable-512.png", "icons/apple-touch-icon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return; // chat requests to Gemini are POSTs: never touched
  const url = new URL(req.url);
  const mine = url.origin === self.location.origin;
  const cdn = url.hostname === "cdnjs.cloudflare.com"; // the code-highlighting library
  if (!mine && !cdn) return;                           // anything else goes to the network as usual

  // Fonts, icons and the library never change, so they load from the saved copy first.
  // The page itself tries the network first (so updates arrive) and falls back to the copy.
  const still = cdn || (mine && /\/(fonts|icons)\//.test(url.pathname));
  e.respondWith(still ? cacheFirst(req) : networkFirst(req));
});

async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === "opaque") cache.put(req, res.clone()).catch(() => {});
  return res;
}

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  try {
    const res = await Promise.race([
      fetch(req),
      new Promise((_, no) => setTimeout(() => no(new Error("slow")), 5000)), // slow network: use the saved copy
    ]);
    if (res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  } catch {
    return (await cache.match(req, { ignoreSearch: true }))
      || (req.mode === "navigate" ? await cache.match("index.html") : null)
      || Response.error();
  }
}
