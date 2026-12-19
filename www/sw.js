/* ============================================================
   KAMAY — Service Worker (Panel de barberos iOS PWA + Web)
   Funciona tanto en dominio raíz (/) como en subruta (/kamay.ios/).
   Soporta:
     - Caché de shell para arranque rápido y offline básico
     - Web Push nativo (Safari iOS 16.4+ PWA, Chrome, Edge)
     - Deep-link a ?view=calendar&appointmentId=...
   ============================================================ */
const CACHE_NAME = 'kamay-panel-ios-v2';
const SCOPE_URL = new URL('./', self.registration.scope);
const assetUrl = path => new URL(path.replace(/^\/+/, ''), SCOPE_URL).href;

const SHELL_PATHS = [
  'manifest.json',
  'ios-push.js',
  'push-devices.js',
  'icons/icon-32.png',
  'icons/apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/notif-badge.png'
];
const SHELL_ASSETS = SHELL_PATHS.map(assetUrl);

function resolveIcon(src, fallbackPath) {
  if (!src) return assetUrl(fallbackPath);
  if (/^https?:\/\//i.test(src)) return src;
  if (src.startsWith('/icons/')) return assetUrl(src.slice(1));
  return new URL(src, SCOPE_URL).href;
}

function resolveTargetUrl(targetPath, view, appointmentId) {
  const qs = appointmentId
    ? `?view=${encodeURIComponent(view)}&appointmentId=${encodeURIComponent(appointmentId)}`
    : `?view=${encodeURIComponent(view)}`;
  if (!targetPath) return new URL('./' + qs, SCOPE_URL).href;
  if (/^https?:\/\//i.test(targetPath)) return targetPath;
  if (targetPath.startsWith('/?')) return new URL('.' + targetPath, SCOPE_URL).href;
  return new URL(targetPath.replace(/^\/+/, ''), SCOPE_URL).href;
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL_ASSETS))
      .catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(k => k.startsWith('kamay-panel-') && k !== CACHE_NAME)
          .map(k => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const scopePath = SCOPE_URL.pathname;
  const isNav = req.mode === 'navigate' || url.pathname === scopePath || url.pathname.endsWith('.html');

  // Navegaciones y HTML: siempre red primero para recibir cambios al instante
  if (isNav) {
    event.respondWith(
      fetch(new Request(req, { cache: 'no-store' }))
        .then(res => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then(c => c.put(assetUrl('index.html'), copy)).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then(c => c || caches.match(assetUrl('index.html')) || caches.match(SCOPE_URL.href))
        )
    );
    return;
  }

  // Assets estáticos: cache-first con actualización en segundo plano
  if (SHELL_ASSETS.includes(url.href)) {
    event.respondWith(
      caches.match(req).then(cached => {
        const fetched = fetch(req)
          .then(res => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then(c => c.put(req, copy)).catch(() => {});
            }
            return res;
          })
          .catch(() => cached);
        return cached || fetched;
      })
    );
    return;
  }

  event.respondWith(
    caches.match(req).then(cached => cached || fetch(req))
  );
});

/* ------------------------------------------------------------
   Web Push (iOS 16.4+ PWA / Desktop / Android Web)
   Acepta payload { notification: {...} } o payload plano.
   ------------------------------------------------------------ */
self.addEventListener('push', event => {
  let raw = {};
  try {
    raw = event.data ? event.data.json() : {};
  } catch {
    raw = { body: event.data ? event.data.text() : 'Tienes una nueva reserva en KAMAY.' };
  }

  const notif = (raw && typeof raw.notification === 'object' && raw.notification)
    ? raw.notification
    : raw;

  const title = notif.title || 'Nueva reserva · KAMAY';
  const data = Object.assign(
    { view: 'calendar', url: './?view=calendar' },
    notif.data || raw.data || {}
  );

  // Nota: iOS Safari ignora de forma segura vibrate/actions/requireInteraction/badge,
  // pero los incluimos para Chrome/Edge/Android Web.
  const options = {
    body: notif.body || 'Revisa tu agenda en KAMAY.',
    icon: resolveIcon(notif.icon, 'icons/icon-192.png'),
    badge: resolveIcon(notif.badge, 'icons/notif-badge.png'),
    tag: notif.tag || 'kamay-new-appointment',
    renotify: notif.renotify !== false,
    requireInteraction: notif.requireInteraction !== false,
    silent: false,
    data
  };

  if (Array.isArray(notif.vibrate)) options.vibrate = notif.vibrate;
  if (Array.isArray(notif.actions) && notif.actions.length) options.actions = notif.actions;
  if (notif.timestamp) options.timestamp = notif.timestamp;
  if (notif.lang) options.lang = notif.lang;
  if (notif.dir) options.dir = notif.dir;

  event.waitUntil((async () => {
    try {
      if (self.navigator && typeof self.navigator.setAppBadge === 'function') {
        await self.navigator.setAppBadge(1);
      }
    } catch {}
    await self.registration.showNotification(title, options);
  })());
});

/* ------------------------------------------------------------
   Click en la notificación: enfoca ventana existente o abre agenda
   ------------------------------------------------------------ */
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification.data || {};
  const view = data.view || 'calendar';
  const appointmentId = data.appointmentId || '';
  const absTarget = resolveTargetUrl(data.url, view, appointmentId);

  event.waitUntil((async () => {
    try {
      if (self.navigator && typeof self.navigator.clearAppBadge === 'function') {
        await self.navigator.clearAppBadge();
      }
    } catch {}

    const allClients = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true
    });

    for (const client of allClients) {
      try {
        if (new URL(client.url).href.startsWith(SCOPE_URL.href)) {
          await client.focus();
          client.postMessage({
            type: 'KAMAY_OPEN_APPOINTMENT',
            view,
            appointmentId,
            data
          });
          return;
        }
      } catch {}
    }

    if (self.clients.openWindow) {
      await self.clients.openWindow(absTarget);
    }
  })());
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
