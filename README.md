# KAMAY iOS PWA

Carpeta aislada para la versión iOS PWA (no modifica los archivos Android originales en `www/` ni `reservas-web/`).

## Contenido

- `www/` — App de barberos optimizada para iOS PWA (Safari 16.4+) con Service Worker (`sw.js`), Web Push VAPID (`ios-push.js`), `manifest.json` separado (`any` / `maskable`), meta tags de iOS, `safe-area-inset` en toasts/banner, inputs de 16px (sin auto-zoom) y tarjeta de activación + prueba de push en **Notificaciones**.
- `reservas-web/` — Página pública de reservas optimizada para iOS (`apple-touch-icon` estático por defecto, `font-size: 16px` en inputs sin auto-zoom, detección de iPadOS 13+, manifest estático en iOS sin `blob:` URL, iconos `any` / `maskable` separados y `reservas.html` sincronizado con `index.html`).
- `supabase/functions/push-notification/index.ts` — Edge Function corregida para Web Push RFC 8291 / 8292 compatible con iOS Safari (`web.push.apple.com`), Android Web y escritorio.
- `supabase/push_subscriptions.sql` — Esquema SQL + RLS para `public.push_subscriptions` y `public.push_notifications_log`.

## Correcciones críticas aplicadas a `push-notification`

1. **Cifrado RFC 8291 real:** se corrigió la concatenación de bytes en `WebPush: info` (antes convertía `Uint8Array` a texto separado por comas).
2. **HKDF con `salt` aleatorio real:** antes derivaba `cek` y `nonce` con `Uint8Array(0)`.
3. **Soporte de `VAPID-KEY-SECRETS`:** lee el mismo secret que ya usa `appointment-reminders` (formato JSON o clave privada raw de 32 bytes base64url, además de `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / PKCS#8 PEM / JWK).
4. **Rutas de iconos válidas:** `/icons/icon-192.png` y `/icons/notif-badge.png`.
5. **Seguridad fail-closed:** exige `X-Webhook-Secret` (`PUSH_WEBHOOK_SECRET`), `Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>`, o sesión JWT del propio barbero únicamente para `event: "test"`.
6. **Deep-link directo:** al tocar la notificación abre `/?view=calendar&appointmentId=...`.

## Pasos para activar Web Push en iOS

1. **SQL (si la tabla no existe aún):** ejecuta `ios/supabase/push_subscriptions.sql` en el SQL Editor de Supabase.
2. **Desplegar Edge Function:** copia `ios/supabase/functions/push-notification/index.ts` a `supabase/functions/push-notification/index.ts` (cuando estés listo para producción) y despliega:
   ```bash
   supabase functions deploy push-notification --no-verify-jwt
   ```
3. **Secrets en Supabase:** ya tienes `VAPID-KEY-SECRETS`. Opcionalmente añade:
   - `PUSH_WEBHOOK_SECRET` (si disparas la función desde un trigger SQL con `pg_net`)
   - `VAPID_SUBJECT` (ej. `mailto:tu@correo.com`)
4. **Publicar `ios/www/` en HTTPS** (Cloudflare Pages, Vercel, Netlify, etc.). El Service Worker y Web Push requieren HTTPS.
5. **En iPhone (iOS 16.4+):**
   - Abrir la URL en **Safari**.
   - Tocar **Compartir (□↑) → Agregar a pantalla de inicio**.
   - Abrir **KAMAY** desde el icono de la pantalla de inicio, iniciar sesión, ir a **Más → Notificaciones** y tocar **Activar notificaciones**.
   - Opcional: tocar **Enviar prueba** para confirmar la recepción real en iPhone.
