// The first version of this site kept an offline copy in the browser. This removes
// that copy, and then itself. It leaves open pages alone, in case they hold unsaved keys.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.delete('kfdtool-web').then(() => self.registration.unregister()));
});
