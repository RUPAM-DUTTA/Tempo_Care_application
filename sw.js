// TEMPO Care service worker: lets the app be installed and open without a connection.
// Network first (so updates appear straight away), cached copy only when offline.
// Only this site's own files are cached; the AI server, database and device traffic are never cached.
const CACHE = 'tempo-care-v10';
const SHELL = ['./', './index.html', './style.css', './script.js', './chat.js', './device-link.js', './sensor.js',
  './timeline.js', './report.js', './biometric.js', './config.js', './vendor/mqtt.min.js', './manifest.webmanifest', './icons/icon-192.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request).then(r => r || caches.match('./index.html'))));
});
