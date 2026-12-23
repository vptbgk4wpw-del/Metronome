/* Offline cache for the app shell. Bump VERSION on every release. */
const VERSION = 'metronom-v12';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './rhythms.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './tanbur/',
  './tanbur/index.html',
  './tanbur/tanbur.css',
  './tanbur/app.js',
  './tanbur/dsp.js',
  './tanbur/worker.js',
  './tanbur/player-worklet.js',
  './tanbur/manifest.webmanifest',
  './tanbur/icon.svg',
  './tanbur/icon-180.png',
  './tanbur/icon-192.png',
  './tanbur/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network first (so updates arrive), cache as offline fallback.
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).pathname.includes('/api/')) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((m) => m || caches.match(e.request.url.includes('/tanbur/') ? './tanbur/index.html' : './index.html')))
  );
});
