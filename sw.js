/* NextUp: Offline-Speicher für die App-Dateien und Benachrichtigungen.
   Die Seite selbst kommt zuerst aus dem Netz, damit Updates ankommen; offline aus dem Speicher.
   Bei einer neuen Version die Nummer unten erhöhen. Deine Aufgaben liegen nicht hier, sondern im Browser-Speicher. */
const CACHE = 'nextup-v5';
const ASSETS = ['./', './index.html', './manifest.webmanifest', './archivo.woff2', './favicon.svg',
  './icon-192.png', './icon-512.png', './icon-maskable-512.png', './nextup-icon-180.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('nextup-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const net = fetch(req).then(res => { if (res.ok) cache.put('./index.html', res.clone()); return res; });
      const cached = await cache.match('./index.html');
      if (!cached) return net;
      // Schlechtes Netz: nach 3 Sekunden die gespeicherte Version zeigen.
      const slow = new Promise(r => setTimeout(() => r(cached), 3000));
      return Promise.race([net.catch(() => cached), slow]);
    })());
    return;
  }

  e.respondWith(caches.match(req, { ignoreSearch: true }).then(hit => hit || fetch(req).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
    return res;
  })));
});

// Erinnerung von GitHub: immer eine Mitteilung zeigen.
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'NextUp', {
    body: d.body || '', tag: d.tag || undefined, icon: 'icon-192.png', badge: 'icon-192.png', lang: 'de',
    data: { url: d.url || self.registration.scope },
  }));
});

// Tippen auf die Mitteilung öffnet NextUp (oder holt das offene Fenster nach vorn).
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || self.registration.scope;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const open = list.find(c => c.url.startsWith(self.registration.scope));
    return open ? open.focus() : self.clients.openWindow(url);
  }));
});
