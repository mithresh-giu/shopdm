const CACHE_NAME = 'shopdm-shell-v4';
const APP_SHELL = [
  '/fonts.css',
  '/bricolage.woff2',
  '/instrument.woff2',
  '/mono.woff2',
  '/mono-medium.woff2',
  '/ocr.min.js',
  '/ocr-worker.js',
  '/ocr-core.js',
  '/ocr-core.wasm',
  '/eng.traineddata.gz',
  '/tam.traineddata.gz',
  '/offline.html',
  '/privacy.html',
  '/terms.html',
  '/manifest.webmanifest',
  '/images/hero.jpg',
  '/images/orders.jpg',
  '/images/empty.jpg',
  '/images/upgrade.jpg',
  '/images/icon-192.png',
  '/images/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith('shopdm-shell-') && k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/.netlify/') || event.request.method !== 'GET') {
    return;
  }

  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(() => caches.match('/offline.html'))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});
