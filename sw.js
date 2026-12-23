// Netz zuerst, damit Updates sofort ankommen; ohne Netz kommt die App aus dem Cache.
const CACHE = 'unreal-fitness-v2';
const FILES = ['./', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'vendor/zxing.min.js'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(k => Promise.all(k.filter(n => n.startsWith('unreal-fitness-') && n !== CACHE).map(n => caches.delete(n))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(r => {
    if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy))); }
    return r;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) ||
    (e.request.mode === 'navigate' ? caches.match('./') : Response.error())));
});

// Benachrichtigungen: anzeigen, offene App informieren, beim Antippen an die richtige Stelle
const wins = () => self.clients.matchAll({ type: 'window', includeUncontrolled: true });
self.addEventListener('push', e => {
  let m = {};
  try { m = e.data.json(); } catch { /* dann eine allgemeine Nachricht */ }
  e.waitUntil(Promise.all([
    self.registration.showNotification(m.title || 'Unreal Fitness', { body: m.body || 'Es gibt etwas Neues.', icon: 'icon-192.png', badge: 'icon-192.png', tag: m.kind || 'neu', data: { kind: m.kind } }),
    wins().then(all => all.forEach(w => w.postMessage({ push: m.kind }))),
  ]));
});
self.addEventListener('notificationclick', e => {
  const kind = e.notification.data?.kind || '';
  e.notification.close();
  e.waitUntil(wins().then(async ([w]) => {
    if (!w) return self.clients.openWindow('./' + (kind ? '#go=' + kind : ''));
    await w.focus().catch(() => {});
    w.postMessage({ tapped: kind });
  }));
});
