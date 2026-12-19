// ============================================================
//  EDGE FUNCTION: push-notification (iOS PWA + Web Push)
//  supabase/functions/push-notification/index.ts
//
//  Envía notificaciones Web Push nativas (RFC 8030 / 8291 / 8292)
//  compatibles con Safari iOS 16.4+ PWA, Chrome, Edge y Android Web.
//
//  Correcciones aplicadas respecto al borrador anterior:
//    1. RFC 8291 arreglado: concatenación binaria real (Uint8Array)
//       en lugar de convertir bytes a string en "WebPush: info".
//    2. HKDF con el salt aleatorio real (antes usaba Uint8Array(0)).
//    3. Soporte completo de VAPID-KEY-SECRETS (JSON o clave raw),
//       además de VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / PKCS8 PEM / JWK.
//    4. Rutas reales de iconos: /icons/icon-192.png y /icons/notif-badge.png.
//    5. Seguridad fail-closed: exige X-Webhook-Secret o Bearer service_role.
//    6. Soporta payload custom (pg_net) y Database Webhook de Supabase.
//    7. Deep-link directo a /?view=calendar&appointmentId=...
//
//  Deploy:
//    supabase functions deploy push-notification --no-verify-jwt
//
//  Secrets usados:
//    VAPID-KEY-SECRETS      (ya configurado en tu proyecto)
//    o VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY
//    VAPID_SUBJECT          (opcional, ej: mailto:soporte@kamay.app)
//    PUSH_WEBHOOK_SECRET    (recomendado para pg_net)
//    SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (automáticos en Supabase)
// ============================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const DEFAULT_PUBLIC_VAPID =
  "BG6AVQtflRY3tbpdf03EkLRnKDUoVoOUD5KyYTmtXaL0mzY0y0cl4Cg6hHv_KUiZ6zAnc3PdnzHSKmesA1LkNo0";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---------------------------------------------------------------------------
//  Helpers binarios + Base64URL
// ---------------------------------------------------------------------------
function base64UrlToBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const b64 = b64url.trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(b64 + pad);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

function timingSafeEqual(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

async function hmacSha256(
  key: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, data);
  return new Uint8Array(sig);
}

// ---------------------------------------------------------------------------
//  Resolución e importación de claves VAPID
// ---------------------------------------------------------------------------
interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

function resolveVapidConfig(): VapidConfig {
  const rawSecret = (
    Deno.env.get("VAPID-KEY-SECRETS") ||
    Deno.env.get("VAPID_PRIVATE_KEY") ||
    ""
  ).trim();
  let publicKey = (Deno.env.get("VAPID_PUBLIC_KEY") || DEFAULT_PUBLIC_VAPID).trim();
  let privateKey = rawSecret;
  let subject = (Deno.env.get("VAPID_SUBJECT") || "mailto:soporte@kamay.app").trim();

  if (rawSecret.startsWith("{")) {
    try {
      const parsed = JSON.parse(rawSecret);
      privateKey = String(parsed.privateKey || parsed.private_key || "").trim();
      if (parsed.publicKey || parsed.public_key) {
        publicKey = String(parsed.publicKey || parsed.public_key).trim();
      }
      if (parsed.subject) subject = String(parsed.subject).trim();
    } catch {
      // Mantener rawSecret literal si no es JSON válido
    }
  }

  return { publicKey, privateKey, subject };
}

async function importVapidPrivateKey(
  publicKeyB64Url: string,
  privateKeyRaw: string,
): Promise<{ signingKey: CryptoKey; publicKeyRaw: Uint8Array }> {
  const pubBytes = base64UrlToBytes(publicKeyB64Url);
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    throw new Error("VAPID public key inválida (se esperan 65 bytes sin comprimir)");
  }

  const trimmed = privateKeyRaw.trim();

  // 1. Formato estándar web-push: 32 bytes base64url (mismo que usa appointment-reminders)
  if (!trimmed.includes("BEGIN") && !trimmed.startsWith("{")) {
    const dBytes = base64UrlToBytes(trimmed);
    if (dBytes.length === 32) {
      const jwk: JsonWebKey = {
        kty: "EC",
        crv: "P-256",
        x: bytesToBase64Url(pubBytes.slice(1, 33)),
        y: bytesToBase64Url(pubBytes.slice(33, 65)),
        d: bytesToBase64Url(dBytes),
      };
      const signingKey = await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      return { signingKey, publicKeyRaw: pubBytes };
    }
  }

  // 2. Formato JWK JSON directo
  if (trimmed.startsWith("{")) {
    const jwk = JSON.parse(trimmed) as JsonWebKey;
    const signingKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    return { signingKey, publicKeyRaw: pubBytes };
  }

  // 3. Fallback PEM PKCS#8
  const pemBody = trimmed.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = base64UrlToBytes(pemBody);
  try {
    const signingKey = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    return { signingKey, publicKeyRaw: pubBytes };
  } catch {
    const jwk = JSON.parse(decoder.decode(der)) as JsonWebKey;
    const signingKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    return { signingKey, publicKeyRaw: pubBytes };
  }
}

// ---------------------------------------------------------------------------
//  Cifrado Web Push RFC 8291 (aes128gcm) — 100% compatible con APNs / iOS 16.4+
// ---------------------------------------------------------------------------
async function encryptWebPushPayload(
  p256dhB64Url: string,
  authB64Url: string,
  payloadJson: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublic = base64UrlToBytes(p256dhB64Url);
  const authSecret = base64UrlToBytes(authB64Url);

  const uaPubKey = await crypto.subtle.importKey(
    "raw",
    uaPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const asKeyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const asPublic = new Uint8Array(
    await crypto.subtle.exportKey("raw", asKeyPair.publicKey),
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaPubKey },
      asKeyPair.privateKey,
      256,
    ),
  );

  // IKM (RFC 8291 §3.3 / §3.4) — bytes reales, NO string concatenation
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concatBytes(
    encoder.encode("WebPush: info\0"),
    uaPublic,
    asPublic,
    new Uint8Array([1]),
  );
  const ikm = await hmacSha256(prkKey, keyInfo);

  // Content encryption key & nonce con salt aleatorio real (RFC 8188)
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmacSha256(salt, ikm);
  const cek = (await hmacSha256(
    prk,
    concatBytes(encoder.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])),
  )).slice(0, 16);
  const nonce = (await hmacSha256(
    prk,
    concatBytes(encoder.encode("Content-Encoding: nonce\0"), new Uint8Array([1])),
  )).slice(0, 12);

  const aesKey = await crypto.subtle.importKey(
    "raw",
    cek,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  // Delimitador final de registro 0x02 (RFC 8188)
  const paddedPlaintext = concatBytes(encoder.encode(payloadJson), new Uint8Array([2]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, tagLength: 128 },
      aesKey,
      paddedPlaintext,
    ),
  );

  // Header: salt(16) + rs(4 BE) + idlen(1) + keyid(asPublic: 65)
  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096, false);
  header[20] = asPublic.length;
  header.set(asPublic, 21);

  return concatBytes(header, ciphertext);
}

// ---------------------------------------------------------------------------
//  VAPID JWT (RFC 8292, ES256)
// ---------------------------------------------------------------------------
async function createVapidJwt(
  endpoint: string,
  signingKey: CryptoKey,
  subject: string,
): Promise<string> {
  const originUrl = new URL(endpoint);
  const aud = `${originUrl.protocol}//${originUrl.host}`;
  const header = bytesToBase64Url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = bytesToBase64Url(
    encoder.encode(
      JSON.stringify({
        aud,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600,
        sub: subject,
      }),
    ),
  );
  const unsigned = `${header}.${payload}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      signingKey,
      encoder.encode(unsigned),
    ),
  );
  return `${unsigned}.${bytesToBase64Url(sig)}`;
}

async function sendWebPush(
  endpoint: string,
  p256dh: string,
  auth: string,
  payloadObj: unknown,
  signingKey: CryptoKey,
  publicKeyB64Url: string,
  vapidSubject: string,
  urgency: "very-low" | "low" | "normal" | "high" = "high",
  ttl = 86400,
  topic?: string,
): Promise<{ ok: boolean; status: number; statusText: string; detail?: string }> {
  const encrypted = await encryptWebPushPayload(
    p256dh,
    auth,
    JSON.stringify(payloadObj),
  );
  const jwt = await createVapidJwt(endpoint, signingKey, vapidSubject);

  const headers: Record<string, string> = {
    "Content-Type": "application/octet-stream",
    "Content-Encoding": "aes128gcm",
    Authorization: `vapid t=${jwt}, k=${publicKeyB64Url}`,
    TTL: String(ttl),
    Urgency: urgency,
  };
  if (topic) {
    // RFC 8030: Topic max 32 chars base64url-safe
    headers.Topic = topic.replace(/[^a-zA-Z0-9\-_]/g, "").slice(0, 32);
  }

  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: encrypted,
  });

  const detail = res.ok ? undefined : (await res.text().catch(() => "")).slice(0, 240);
  return { ok: res.ok, status: res.status, statusText: res.statusText, detail };
}

// ---------------------------------------------------------------------------
//  Configuración e inicialización
// ---------------------------------------------------------------------------
const PUSH_WEBHOOK_SECRET = (Deno.env.get("PUSH_WEBHOOK_SECRET") ?? "").trim();
const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").trim();
const SUPABASE_SERVICE_ROLE_KEY = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-webhook-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

let cachedVapidPromise:
  | Promise<{ signingKey: CryptoKey; publicKeyB64Url: string; subject: string }>
  | null = null;

function getVapidReady() {
  if (!cachedVapidPromise) {
    const cfg = resolveVapidConfig();
    if (!cfg.publicKey || !cfg.privateKey) {
      throw new Error("server_vapid_missing");
    }
    cachedVapidPromise = importVapidPrivateKey(cfg.publicKey, cfg.privateKey).then(
      ({ signingKey }) => ({
        signingKey,
        publicKeyB64Url: cfg.publicKey,
        subject: cfg.subject,
      }),
    );
  }
  return cachedVapidPromise;
}

// ---------------------------------------------------------------------------
//  Normalización de payload (custom pg_net O Database Webhook de Supabase)
// ---------------------------------------------------------------------------
interface IncomingPayload {
  event: string;
  barbershop_id: string;
  appointment_id?: string;
  client_name?: string;
  service_name?: string;
  appointment_date?: string;
  appointment_time?: string;
  shop_name?: string;
  old_status?: string;
  new_status?: string;
  priority?: "high" | "normal";
  test_only?: boolean;
  target_user_id?: string;
}

function normalizeIncoming(raw: Record<string, unknown>): IncomingPayload | null {
  // Formato Supabase Database Webhook ({ type: 'INSERT'|'UPDATE', table: 'appointments', record })
  if (raw?.record && typeof raw.record === "object" && raw.table === "appointments") {
    const rec = raw.record as Record<string, unknown>;
    const oldRec = (raw.old_record as Record<string, unknown> | undefined) ?? undefined;
    const isInsert = raw.type === "INSERT";
    const isStatusChange =
      raw.type === "UPDATE" && oldRec && rec.status !== oldRec.status;
    if (!isInsert && !isStatusChange) return null;
    if (!rec.barbershop_id) return null;
    return {
      event: isInsert ? "new_appointment" : "status_changed",
      barbershop_id: String(rec.barbershop_id),
      appointment_id: rec.id ? String(rec.id) : undefined,
      client_name: rec.client_name ? String(rec.client_name) : "Un cliente",
      service_name: rec.service_name ? String(rec.service_name) : "Servicio reservado",
      appointment_date: rec.appointment_date ? String(rec.appointment_date) : "",
      appointment_time: rec.appointment_time
        ? String(rec.appointment_time).slice(0, 5)
        : "",
      old_status: oldRec?.status ? String(oldRec.status) : undefined,
      new_status: rec.status ? String(rec.status) : undefined,
      priority: "high",
    };
  }

  // Formato custom directo (trigger SQL pg_net / prueba manual)
  if (!raw?.barbershop_id || !raw?.event) return null;
  return {
    event: String(raw.event),
    barbershop_id: String(raw.barbershop_id),
    appointment_id: raw.appointment_id ? String(raw.appointment_id) : undefined,
    client_name: raw.client_name ? String(raw.client_name) : "Un cliente",
    service_name: raw.service_name ? String(raw.service_name) : "Cita",
    appointment_date: raw.appointment_date ? String(raw.appointment_date) : "",
    appointment_time: raw.appointment_time ? String(raw.appointment_time).slice(0, 5) : "",
    shop_name: raw.shop_name ? String(raw.shop_name) : undefined,
    old_status: raw.old_status ? String(raw.old_status) : undefined,
    new_status: raw.new_status ? String(raw.new_status) : undefined,
    priority: raw.priority === "normal" ? "normal" : "high",
    test_only: Boolean(raw.test_only),
    target_user_id: raw.target_user_id ? String(raw.target_user_id) : undefined,
  };
}

function formatDateForDisplay(dateStr: string): string {
  if (!dateStr) return "";
  try {
    const clean = dateStr.slice(0, 10);
    const d = new Date(`${clean}T00:00:00`);
    if (Number.isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString("es-BO", {
      weekday: "short",
      day: "2-digit",
      month: "short",
    });
  } catch {
    return dateStr;
  }
}

function sanitizeText(value: string | undefined, max = 90): string {
  return String(value ?? "")
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ")
    .trim()
    .slice(0, max);
}

function buildNotificationPayload(p: IncomingPayload) {
  const clientName = sanitizeText(p.client_name || "Un cliente", 60);
  const serviceName = sanitizeText(p.service_name || "Cita", 60);
  const dateFmt = formatDateForDisplay(p.appointment_date || "");
  const timeFmt = sanitizeText(p.appointment_time || "", 8);
  const statusLabel = sanitizeText(p.new_status || "actualizada", 30);

  let title = `Nueva reserva · ${clientName}`;
  let body = [serviceName, [dateFmt, timeFmt].filter(Boolean).join(" · ")]
    .filter(Boolean)
    .join(" — ");

  if (p.event === "status_changed") {
    title = `Reserva ${statusLabel}`;
    body = [clientName, [dateFmt, timeFmt].filter(Boolean).join(" · ")]
      .filter(Boolean)
      .join(" — ");
  } else if (p.event === "test") {
    title = "KAMAY · Avisos activos";
    body = "Las notificaciones push funcionan correctamente en este dispositivo.";
  }

  const targetUrl = p.appointment_id
    ? `/?view=calendar&appointmentId=${encodeURIComponent(p.appointment_id)}`
    : "/?view=calendar";

  return {
    notification: {
      title,
      body: body || "Revisa tu agenda en KAMAY.",
      icon: "/icons/icon-192.png",
      badge: "/icons/notif-badge.png",
      tag: `appt-${p.appointment_id ?? p.event}`,
      renotify: true,
      requireInteraction: true,
      // Android/Desktop usan vibrate/actions; iOS Safari los ignora de forma segura
      vibrate: [80, 60, 80, 60, 120],
      actions: [
        { action: "view", title: "Ver agenda" },
      ],
      silent: false,
      timestamp: Date.now(),
      dir: "ltr",
      lang: "es",
      data: {
        url: targetUrl,
        view: "calendar",
        appointmentId: p.appointment_id ?? null,
        barbershopId: p.barbershop_id,
        event: p.event,
        priority: p.priority ?? "high",
      },
    },
    urgency: p.priority === "normal" ? "normal" : "high",
    ttl: 86400,
    topic: p.appointment_id ? `appt-${p.appointment_id.slice(0, 16)}` : "new-appointment",
  };
}

// ---------------------------------------------------------------------------
//  Autorización (fail-closed)
//  Acepta:
//    - X-Webhook-Secret igual a PUSH_WEBHOOK_SECRET (pg_net)
//    - Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY> (Database Webhooks)
//    - Prueba del propio usuario autenticado con event === "test"
// ---------------------------------------------------------------------------
async function authorize(
  req: Request,
  rawBody: Record<string, unknown>,
): Promise<{ ok: boolean; userId?: string }> {
  const providedSecret = (req.headers.get("x-webhook-secret") ?? "").trim();
  const authHeader = (req.headers.get("authorization") ?? "").trim();

  if (PUSH_WEBHOOK_SECRET && providedSecret && timingSafeEqual(providedSecret, PUSH_WEBHOOK_SECRET)) {
    return { ok: true };
  }
  if (
    SUPABASE_SERVICE_ROLE_KEY &&
    authHeader &&
    timingSafeEqual(authHeader, `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`)
  ) {
    return { ok: true };
  }

  // Permitir a un barbero autenticado enviarse UNA prueba a sí mismo
  if (rawBody?.event === "test" && authHeader.toLowerCase().startsWith("bearer ")) {
    const jwt = authHeader.slice(7).trim();
    const { data, error } = await sb.auth.getUser(jwt);
    if (!error && data?.user?.id) {
      const { data: profile } = await sb
        .from("profiles")
        .select("barbershop_id")
        .eq("id", data.user.id)
        .maybeSingle();
      if (profile?.barbershop_id && profile.barbershop_id === rawBody.barbershop_id) {
        return { ok: true, userId: data.user.id };
      }
    }
  }

  return { ok: false };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: CORS_HEADERS,
  });
}

// ---------------------------------------------------------------------------
//  Handler HTTP
// ---------------------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405);
  }

  const rawBody = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!rawBody) {
    return json({ error: "invalid_json" }, 400);
  }

  const auth = await authorize(req, rawBody);
  if (!auth.ok) {
    return json({ error: "unauthorized" }, 401);
  }

  const body = normalizeIncoming(rawBody);
  if (!body) {
    return json({ ok: true, skipped: true, reason: "event_ignored" }, 200);
  }

  // Si es prueba disparada por un barbero logueado, solo enviar a SUS dispositivos
  if (auth.userId) {
    body.target_user_id = auth.userId;
  }

  try {
    const vapid = await getVapidReady();

    // Si vino de Database Webhook sin service_name, intentamos enriquecerlo
    if (!body.service_name || body.service_name === "Servicio reservado") {
      if (body.appointment_id) {
        const { data: appt } = await sb
          .from("appointments")
          .select("service_id, client_name, appointment_date, appointment_time")
          .eq("id", body.appointment_id)
          .eq("barbershop_id", body.barbershop_id)
          .maybeSingle();
        if (appt) {
          body.client_name = appt.client_name || body.client_name;
          body.appointment_date = appt.appointment_date || body.appointment_date;
          body.appointment_time = appt.appointment_time
            ? String(appt.appointment_time).slice(0, 5)
            : body.appointment_time;
          if (appt.service_id) {
            const { data: svc } = await sb
              .from("services")
              .select("name")
              .eq("id", appt.service_id)
              .maybeSingle();
            if (svc?.name) body.service_name = svc.name;
          }
        }
      }
    }

    let query = sb
      .from("push_subscriptions")
      .select("id, user_id, endpoint, p256dh_key, auth_key, expiration_time, platform")
      .eq("barbershop_id", body.barbershop_id)
      .eq("is_active", true);

    if (body.target_user_id) {
      query = query.eq("user_id", body.target_user_id);
    }

    const { data: subscriptions, error } = await query;
    if (error) {
      console.error("push-notification DB error:", error.message);
      return json({ error: "db_error", detail: error.message }, 500);
    }

    if (!subscriptions || subscriptions.length === 0) {
      return json({ success: true, sent: 0, failed: 0, message: "no_subscriptions" }, 200);
    }

    const notifPayload = buildNotificationPayload(body);

    const results = await Promise.allSettled(
      subscriptions.map(async (sub) => {
        if (sub.expiration_time && new Date(sub.expiration_time).getTime() < Date.now()) {
          await sb
            .from("push_subscriptions")
            .update({ is_active: false })
            .eq("id", sub.id);
          return { id: sub.id, status: "expired", ok: false };
        }

        try {
          const result = await sendWebPush(
            sub.endpoint,
            sub.p256dh_key,
            sub.auth_key,
            notifPayload,
            vapid.signingKey,
            vapid.publicKeyB64Url,
            vapid.subject,
            notifPayload.urgency as "high" | "normal",
            notifPayload.ttl,
            notifPayload.topic,
          );

          if (!result.ok) {
            if (result.status === 404 || result.status === 410) {
              await sb
                .from("push_subscriptions")
                .update({ is_active: false })
                .eq("id", sub.id);
              return { id: sub.id, status: result.status, ok: false, removed: true };
            }
            console.warn("push-notification failed:", result.status, result.detail);
            return { id: sub.id, status: result.status, ok: false };
          }
          return { id: sub.id, status: result.status, ok: true };
        } catch (e) {
          console.error("push-notification send error:", (e as Error)?.message ?? e);
          return { id: sub.id, status: 0, ok: false };
        }
      }),
    );

    const sent = results.filter(
      (r) => r.status === "fulfilled" && (r.value as { ok: boolean }).ok,
    ).length;
    const failed = results.length - sent;

    // Auditoría opcional en push_notifications_log (no rompe si la tabla no existe)
    try {
      await sb.from("push_notifications_log").insert({
        barbershop_id: body.barbershop_id,
        appointment_id: body.appointment_id ?? null,
        title: notifPayload.notification.title,
        body: notifPayload.notification.body,
        payload: notifPayload,
        status: sent > 0 ? "sent" : "no_recipients",
      });
    } catch {
      // Ignorar si la tabla aún no existe
    }

    return json({ success: failed === 0, sent, failed, total: subscriptions.length }, 200);
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err);
    console.error("push-notification error:", msg);
    return json(
      { error: msg === "server_vapid_missing" ? "server_vapid_missing" : "internal_error" },
      500,
    );
  }
});
