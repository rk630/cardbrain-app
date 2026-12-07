// CardBrain service worker: network-first for the app shell (HTML, JS, rules), cache fallback offline.
// Only same-origin GET requests are handled; Apps Script POSTs go straight to the network and are never cached.

const CACHE = 'cardbrain-v20';
const SHELL = ['./', './index.html', './theme.js', './app.js', './engine.js', './ledger.js', './lock.js', './health.js', './demo-data.js', './core.js', './local-backend.js', './google.js', './rules.json', './manifest.json', './icon.svg', './icon-192.png', './icon-512.png', './icon-maskable-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      try {
        const fresh = await fetch(req, { cache: 'no-cache' });
        if (fresh.ok) cache.put(req, fresh.clone());
        return fresh;
      } catch {
        const hit = (await cache.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' ? await cache.match('./index.html') : null);
        return hit || new Response('Offline', { status: 503, statusText: 'Offline' });
      }
    })(),
  );
});
