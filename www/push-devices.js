/* Un registro FCM por instalación. La cuenta puede tener varios teléfonos. */
function createDevicePushSync({ client, plugin, storage, onMessage, onOpen, onIssue }) {
  const key = 'kamay.android.push.v1';
  let active = null;
  let cached = null;
  let queue = Promise.resolve();
  const listeners = new Set();

  try {
    const saved = JSON.parse(storage.getItem(key) || 'null');
    if (saved?.userId && saved.shopId && typeof saved.token === 'string' && saved.token) {
      cached = saved;
    }
  } catch { /* El registro de Firebase sigue disponible en memoria. */ }

  function remember(binding) {
    cached = binding;
    try {
      if (binding) storage.setItem(key, JSON.stringify(binding));
      else storage.removeItem(key);
    } catch { /* Sin almacenamiento persistente, no ampliar nunca el filtro de borrado. */ }
  }

  // Una baja espera a las altas ya iniciadas. Los eventos retrasados de una
  // sesión caducada no pueden volver a añadir el teléfono después de salir.
  function schedule(task) {
    const job = queue.then(task);
    queue = job.catch(() => onIssue('sync'));
    return queue;
  }

  async function remove(binding) {
    const { userId, shopId, token } = binding;
    if (!userId || !shopId || !token) return;
    const { error } = await client.from('device_tokens').delete()
      .eq('user_id', userId).eq('barbershop_id', shopId).eq('token', token);
    if (error) throw error;
  }

  function receivedToken({ value }) {
    const owner = active;
    if (!owner || !owner.allowed || typeof value !== 'string' || !value.trim()) return;
    return schedule(async () => {
      if (active !== owner || !owner.allowed) return;
      const previous = cached;
      const { userId, shopId } = owner;
      if (previous && previous.userId !== userId && previous.token === value) {
        // Android puede devolver el valor anterior mientras termina de rotarlo.
        onIssue('rotation');
        return;
      }
      const { error } = await client.from('device_tokens').upsert({
        user_id: userId, barbershop_id: shopId, platform: 'android',
        token: value, updated_at: new Date().toISOString()
      }, { onConflict: 'user_id,token' });
      if (error) throw error;
      remember({ userId, shopId, token: value });
      if (previous?.userId === userId && previous.token !== value) await remove(previous);
    });
  }

  async function listen() {
    const handlers = {
      registration: receivedToken,
      registrationError: () => { if (active) onIssue('registration'); },
      pushNotificationReceived: notification => { if (active) onMessage(notification); },
      pushNotificationActionPerformed: action => { if (active) onOpen(action); }
    };
    for (const [name, handler] of Object.entries(handlers)) {
      if (listeners.has(name)) continue;
      await plugin.addListener(name, handler);
      listeners.add(name);
    }
  }

  async function sync(userId, shopId, prompt = false) {
    if (!plugin || !userId || !shopId) return;
    const owner = { userId, shopId, allowed: false };
    active = owner;
    let permission;
    try {
      permission = await plugin.checkPermissions();
      if (active !== owner) return;
      if (prompt && permission.receive.startsWith('prompt')) {
        permission = await plugin.requestPermissions();
      }
    } catch { if (active === owner) onIssue('permission'); return; }
    if (active !== owner) return;
    return schedule(async () => {
      if (active !== owner) return;
      if (cached && cached.userId !== userId) {
        // La sesión antigua caducó sin cerrar. La cuenta nueva no debe borrar
        // filas ajenas ni reutilizar el destino anterior para otra barbería.
        await plugin.unregister();
        if (active !== owner) return;
      }
      if (permission.receive !== 'granted') {
        if (cached?.userId === userId) {
          await remove(cached);
          remember(null);
        }
        if (prompt) onIssue('denied');
        return;
      }
      owner.allowed = true;
      await listen();
      if (active === owner) await plugin.register();
    });
  }

  function pause() {
    // El bloqueo con huella conserva la sesión y los avisos en segundo plano.
    active = null;
  }

  function disconnect() {
    pause();
    if (!plugin) return Promise.resolve();
    return schedule(async () => {
      // Al actualizar desde versiones antiguas puede no existir una copia local.
      // En ese caso solo se puede invalidar el registro de esta instalación.
      try {
        if (cached) await remove(cached);
        else await plugin.unregister();
      } catch {
        onIssue('remove');
        if (cached) await plugin.unregister();
      } finally {
        remember(null);
      }
    });
  }

  return { sync, pause, disconnect };
}
