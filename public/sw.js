// Meter Guard service worker: makes the app installable. Always goes to the network, so users get the latest
// version and live data; only when offline does it fall back to the last copy of the app shell.
const SHELL = 'mg-shell-v2';
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(SHELL).then(c => c.add('/'))); });
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET' || r.mode !== 'navigate' || new URL(r.url).pathname !== '/') return;
  e.respondWith(fetch(r).then(res => { const copy = res.clone(); caches.open(SHELL).then(c => c.put('/', copy)); return res; }).catch(() => caches.match('/')));
});
