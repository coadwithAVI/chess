/* Postmortem app-shell cache. API responses and private data are never cached here. */
const CACHE = 'postmortem-shell-v6';
const SHELL = [
  './', './index.html', './app.js', './core.js', './review.js', './tactics.js', './board-assets.js',
  './vendor/chess.js', './vendor/stockfish-19-lite-single.js', './vendor/stockfish-19-lite-single.wasm',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return; // Public APIs and shared reviews stay uncached.
  event.respondWith(
    caches.match(request).then((cached) => cached || fetch(request).then((response) => {
      if (response.ok && (request.destination === 'script' || request.destination === 'style' || request.destination === 'worker' || request.destination === 'document' || request.destination === 'empty')) {
        const copy = response.clone(); caches.open(CACHE).then((cache) => cache.put(request, copy));
      }
      return response;
    }).catch(() => request.mode === 'navigate' ? caches.match('./index.html') : Response.error())),
  );
});
