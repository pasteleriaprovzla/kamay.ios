const CACHE_NAME = 'kamay-reservas-v6';
const SHELL_ASSETS = [
  '/reservas-manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/icon-32.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(SHELL_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('.html')) {
    event.respondWith(
      fetch(new Request(req, { cache: 'no-store' }))
        .then(res => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req).then(c => c || caches.match('/index.html') || caches.match('/reservas.html')))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then(cached => cached || fetch(req))
  );
});

self.addEventListener('push', event => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (e) {
    payload = { body: event.data ? event.data.text() : 'Tienes una cita próxima.' };
  }

  const title = payload.title || 'Recordatorio de cita';
  const options = {
    body: payload.body || 'Te recordamos tu próxima cita.',
    icon: payload.icon || '/icons/icon-192.png',
    badge: payload.badge || '/icons/icon-192.png',
    tag: payload.tag || 'kamay-appointment-alarm',
    renotify: true,
    requireInteraction: payload.requireInteraction !== false,
    vibrate: Array.isArray(payload.vibrate) ? payload.vibrate : [280, 120, 280, 120, 380],
    actions: Array.isArray(payload.actions) && payload.actions.length
      ? payload.actions
      : [
          { action: 'reschedule', title: '📅 Reagendar cita' },
          { action: 'confirm', title: '✓ Iré a mi cita' }
        ],
    data: payload.data || {}
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification.data || {};
  const isReschedule = event.action === 'reschedule';
  const fallbackUrl = data.shopSlug ? `/${data.shopSlug}` : '/';
  const targetUrl = isReschedule
    ? (data.rescheduleUrl || data.url || fallbackUrl)
    : (data.url || fallbackUrl);

  event.waitUntil((async () => {
    const absTarget = new URL(targetUrl, self.location.origin).href;
    const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of allClients) {
      if (new URL(client.url).origin === self.location.origin) {
        try {
          if (typeof client.navigate === 'function') {
            await client.navigate(absTarget);
          }
          await client.focus();
          client.postMessage({
            type: isReschedule ? 'KAMAY_RESCHEDULE' : 'KAMAY_OPEN_APPOINTMENTS',
            data
          });
          return;
        } catch (e) {}
      }
    }
    if (self.clients.openWindow) {
      await self.clients.openWindow(absTarget);
    }
  })());
});
