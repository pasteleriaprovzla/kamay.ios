/* ============================================================
   KAMAY — Web Push Manager para iOS PWA y navegadores web
   Tabla en Supabase: public.push_subscriptions
   Edge Function:     push-notification (usa VAPID-KEY-SECRETS)
   ============================================================ */
(function (global) {
  const DEFAULT_VAPID_PUBLIC_KEY =
    'BG6AVQtflRY3tbpdf03EkLRnKDUoVoOUD5KyYTmtXaL0mzY0y0cl4Cg6hHv_KUiZ6zAnc3PdnzHSKmesA1LkNo0';
  const STORAGE_KEY = 'kamay.webpush.binding.v1';
  const INSTALL_DISMISS_KEY = 'kamay.ios.install.dismissed.v1';

  function b64UrlToUint8Array(base64Url) {
    const padded = base64Url
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(base64Url.length + ((4 - (base64Url.length % 4)) % 4), '=');
    const raw = atob(padded);
    const output = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
    return output;
  }

  function isIosDevice() {
    const ua = navigator.userAgent || '';
    const classicIos = /iphone|ipad|ipod/i.test(ua);
    const iPadOs13Plus = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
    return classicIos || iPadOs13Plus;
  }

  function isStandalonePwa() {
    return (
      window.navigator.standalone === true ||
      (typeof window.matchMedia === 'function' &&
        window.matchMedia('(display-mode: standalone)').matches)
    );
  }

  function isNativeCapacitor() {
    return Boolean(
      window.Capacitor &&
      typeof window.Capacitor.isNativePlatform === 'function' &&
      window.Capacitor.isNativePlatform()
    );
  }

  function detectPlatform() {
    if (isIosDevice()) return isStandalonePwa() ? 'ios-pwa' : 'ios-web';
    if (/android/i.test(navigator.userAgent || '')) return 'android-web';
    return 'web';
  }

  function isSecureWebContext() {
    return (
      window.isSecureContext ||
      location.protocol === 'https:' ||
      location.hostname === 'localhost' ||
      location.hostname === '127.0.0.1'
    );
  }

  function isSwSupported() {
    return !isNativeCapacitor() && 'serviceWorker' in navigator && isSecureWebContext();
  }

  function isWebPushSupported() {
    return (
      isSwSupported() &&
      'PushManager' in window &&
      'Notification' in window
    );
  }

  function createKamayWebPush({
    client,
    supabaseUrl,
    vapidPublicKey = DEFAULT_VAPID_PUBLIC_KEY,
    onOpen,
    onStatusChange
  }) {
    let swRegPromise = null;
    let activeUser = null;

    function readCached() {
      try {
        return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      } catch {
        return null;
      }
    }

    function writeCached(binding) {
      try {
        if (binding) localStorage.setItem(STORAGE_KEY, JSON.stringify(binding));
        else localStorage.removeItem(STORAGE_KEY);
      } catch {}
    }

    function registerServiceWorker() {
      if (!isSwSupported()) return Promise.resolve(null);
      if (!swRegPromise) {
        swRegPromise = navigator.serviceWorker
          .register('/sw.js', { scope: '/' })
          .then(reg => {
            try { reg.update(); } catch {}
            return reg;
          })
          .catch(() =>
            navigator.serviceWorker.register('./sw.js').then(reg => {
              try { reg.update(); } catch {}
              return reg;
            }).catch(err => {
              console.warn('KAMAY SW registro omitido:', err);
              return null;
            })
          );
      }
      return swRegPromise;
    }

    function bindServiceWorkerMessages() {
      if (!isSwSupported()) return;
      navigator.serviceWorker.addEventListener('message', event => {
        const msg = event.data || {};
        if (msg.type === 'KAMAY_OPEN_APPOINTMENT' && typeof onOpen === 'function') {
          onOpen({ view: msg.view || 'calendar', appointmentId: msg.appointmentId || null });
        }
      });
    }

    async function getRegistrationReady() {
      if (!isSwSupported()) return null;
      await registerServiceWorker();
      try {
        return await navigator.serviceWorker.ready;
      } catch {
        return null;
      }
    }

    async function getCurrentSubscription() {
      if (!isWebPushSupported()) return null;
      const reg = await getRegistrationReady();
      if (!reg || !reg.pushManager) return null;
      try {
        return await reg.pushManager.getSubscription();
      } catch {
        return null;
      }
    }

    async function getStatus() {
      if (isNativeCapacitor()) {
        return { state: 'native', label: 'Gestionado por la app Android', ios: false, standalone: true };
      }
      const ios = isIosDevice();
      const standalone = isStandalonePwa();

      // En iOS, Push API solo existe cuando la app está instalada en Pantalla de inicio (iOS 16.4+)
      if (ios && !standalone) {
        return {
          state: 'needs-install',
          label: 'Instala KAMAY en tu iPhone para recibir avisos push.',
          ios,
          standalone
        };
      }
      if (!isWebPushSupported()) {
        return {
          state: 'unsupported',
          label: ios
            ? 'Actualiza a iOS 16.4 o superior para activar avisos push.'
            : 'Este navegador no soporta notificaciones push en HTTPS.',
          ios,
          standalone
        };
      }

      const perm = Notification.permission;
      if (perm === 'denied') {
        return {
          state: 'denied',
          label: ios
            ? 'Permiso bloqueado. Actívalo en Ajustes → KAMAY → Notificaciones.'
            : 'Permiso de notificaciones bloqueado en el navegador.',
          ios,
          standalone
        };
      }

      const sub = await getCurrentSubscription();
      const cached = readCached();
      const active = Boolean(sub && perm === 'granted');
      if (active) {
        return {
          state: 'active',
          label: cached?.userId && activeUser?.userId && cached.userId !== activeUser.userId
            ? 'Sincronizando suscripción para esta cuenta...'
            : 'Avisos push activos en este dispositivo.',
          ios,
          standalone,
          endpoint: sub.endpoint
        };
      }
      return {
        state: 'ready',
        label: 'Toca el botón para activar avisos de nuevas reservas.',
        ios,
        standalone
      };
    }

    async function notifyStatus() {
      if (typeof onStatusChange !== 'function') return null;
      const status = await getStatus();
      onStatusChange(status);
      return status;
    }

    async function saveSubscription(sub, userId, shopId) {
      if (!sub || !userId || !shopId) return false;
      const json = typeof sub.toJSON === 'function' ? sub.toJSON() : {};
      const p256dh = json.keys?.p256dh || '';
      const auth = json.keys?.auth || '';
      if (!sub.endpoint || !p256dh || !auth) return false;

      const row = {
        barbershop_id: shopId,
        user_id: userId,
        endpoint: sub.endpoint,
        p256dh_key: p256dh,
        auth_key: auth,
        expiration_time: sub.expirationTime
          ? new Date(sub.expirationTime).toISOString()
          : null,
        platform: detectPlatform(),
        user_agent: (navigator.userAgent || '').slice(0, 240),
        is_active: true,
        updated_at: new Date().toISOString()
      };

      const { error } = await client
        .from('push_subscriptions')
        .upsert(row, { onConflict: 'endpoint' });

      if (error) {
        console.warn('KAMAY Web Push upsert error:', error.message);
        return false;
      }

      writeCached({ userId, shopId, endpoint: sub.endpoint });
      return true;
    }

    async function deactivateCached(endpointOverride) {
      const cached = readCached();
      const endpoint = endpointOverride || cached?.endpoint;
      if (!endpoint) return;
      try {
        await client
          .from('push_subscriptions')
          .update({ is_active: false, updated_at: new Date().toISOString() })
          .eq('endpoint', endpoint);
      } catch (err) {
        console.warn('KAMAY Web Push deactivate warning:', err);
      }
    }

    async function subscribe(userId, shopId) {
      activeUser = { userId, shopId };
      if (!isWebPushSupported()) {
        const status = await notifyStatus();
        return { ok: false, reason: status?.state || 'unsupported' };
      }

      // IMPORTANTE en iOS 16.4+: Notification.requestPermission() debe llamarse desde un gesto del usuario
      let perm = Notification.permission;
      if (perm === 'default') {
        perm = await Notification.requestPermission();
      }
      if (perm !== 'granted') {
        await notifyStatus();
        return { ok: false, reason: perm === 'denied' ? 'denied' : 'dismissed' };
      }

      const reg = await getRegistrationReady();
      if (!reg || !reg.pushManager) {
        await notifyStatus();
        return { ok: false, reason: 'no_sw' };
      }

      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: b64UrlToUint8Array(vapidPublicKey)
        });
      }

      const saved = await saveSubscription(sub, userId, shopId);
      await notifyStatus();
      return { ok: saved, reason: saved ? 'active' : 'db_error' };
    }

    // Sincronización silenciosa al abrir la app (NUNCA llama requestPermission)
    async function syncExisting(userId, shopId) {
      activeUser = { userId, shopId };
      if (isNativeCapacitor()) return notifyStatus();
      await registerServiceWorker();

      if (isWebPushSupported() && Notification.permission === 'granted') {
        const sub = await getCurrentSubscription();
        if (sub) {
          await saveSubscription(sub, userId, shopId);
        }
      }
      return notifyStatus();
    }

    async function disconnect() {
      const sub = await getCurrentSubscription();
      await deactivateCached(sub?.endpoint);
      if (sub) {
        try { await sub.unsubscribe(); } catch {}
      }
      writeCached(null);
      activeUser = null;
      await notifyStatus();
    }

    async function showLocalNotification(title, body, data = {}) {
      if (isNativeCapacitor() || !('Notification' in window)) return false;
      if (Notification.permission !== 'granted') return false;
      const payload = {
        body,
        icon: '/icons/icon-192.png',
        badge: '/icons/notif-badge.png',
        tag: data.appointmentId ? `appt-${data.appointmentId}` : 'kamay-new-appointment',
        renotify: true,
        data
      };
      try {
        const reg = await getRegistrationReady();
        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(title, payload);
          return true;
        }
      } catch {}
      // Último recurso solo para navegadores de escritorio no-iOS
      if (!isIosDevice()) {
        try { new Notification(title, payload); return true; } catch {}
      }
      return false;
    }

    async function sendTestPush(userId, shopId) {
      if (!supabaseUrl) return { ok: false, error: 'missing_url' };
      const { data: { session } } = await client.auth.getSession();
      if (!session?.access_token) return { ok: false, error: 'no_session' };

      const ensured = await subscribe(userId, shopId);
      if (!ensured.ok) return { ok: false, error: ensured.reason };

      const res = await fetch(`${supabaseUrl}/functions/v1/push-notification`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({
          event: 'test',
          barbershop_id: shopId,
          priority: 'high'
        })
      });
      const out = await res.json().catch(() => ({}));
      return { ok: res.ok && (out.sent || 0) > 0, status: res.status, data: out };
    }

    function shouldShowInstallBanner() {
      if (isNativeCapacitor()) return false;
      if (!isIosDevice() || isStandalonePwa()) return false;
      try {
        return localStorage.getItem(INSTALL_DISMISS_KEY) !== '1';
      } catch {
        return true;
      }
    }

    function dismissInstallBanner() {
      try { localStorage.setItem(INSTALL_DISMISS_KEY, '1'); } catch {}
    }

    function clearAppBadge() {
      try {
        if (navigator && typeof navigator.clearAppBadge === 'function') {
          navigator.clearAppBadge();
        }
      } catch {}
    }

    return {
      isIosDevice,
      isStandalonePwa,
      isNativeCapacitor,
      isWebPushSupported,
      registerServiceWorker,
      bindServiceWorkerMessages,
      getStatus,
      subscribe,
      syncExisting,
      disconnect,
      showLocalNotification,
      sendTestPush,
      shouldShowInstallBanner,
      dismissInstallBanner,
      clearAppBadge
    };
  }

  global.createKamayWebPush = createKamayWebPush;
})(window);
