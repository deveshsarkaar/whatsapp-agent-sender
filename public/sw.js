self.addEventListener('install', (event) => {
  event.waitUntil(caches.open('wa-sender-v1').then((cache) => cache.addAll(['/', '/style.css', '/app.js', '/manifest.webmanifest', '/icon.svg'])));
});
self.addEventListener('fetch', (event) => {
  event.respondWith(fetch(event.request).catch(() => caches.match(event.request)));
});
