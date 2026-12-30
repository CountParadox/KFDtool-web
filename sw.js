// Keeps a copy of the page so it works offline. The network copy always wins,
// so fixes reach people as soon as they are online.
const CACHE = 'kfdtool-web';
const FILES = [
  './', 'icon.svg', 'manifest.webmanifest', 'css/style.css',
  ...['app', 'adapter', 'bytes', 'container', 'keys', 'kmm', 'rekey', 'simulator'].map((n) => `js/${n}.js`),
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const fresh = await fetch(event.request, { cache: 'no-cache' });
      if (fresh.ok) await cache.put(url.origin + url.pathname, fresh.clone());
      return fresh;
    } catch (error) {
      const saved = await cache.match(url.origin + url.pathname);
      if (saved) return saved;
      throw error;
    }
  })());
});
