-- ============================================================
-- KAMAY iOS PWA — Tabla de suscripciones Web Push de barberos
-- Ejecutar en Supabase SQL Editor solo si aún no existe.
-- Compatible con ios/supabase/functions/push-notification/index.ts
-- y con ios/www/ios-push.js.
-- ============================================================

create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  barbershop_id uuid not null references public.barbershops(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh_key text not null,
  auth_key text not null,
  expiration_time timestamptz null,
  platform text not null default 'ios-pwa',
  user_agent text null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_push_subscriptions_shop_active
  on public.push_subscriptions (barbershop_id)
  where is_active = true;

create index if not exists idx_push_subscriptions_user
  on public.push_subscriptions (user_id);

alter table public.push_subscriptions enable row level security;

drop policy if exists "barbers manage own push subscriptions" on public.push_subscriptions;
create policy "barbers manage own push subscriptions"
  on public.push_subscriptions
  for all
  using (auth.uid() = user_id)
  with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid()
        and p.barbershop_id = push_subscriptions.barbershop_id
    )
  );

-- Tabla de auditoría opcional (si ya existe, se respeta)
create table if not exists public.push_notifications_log (
  id uuid primary key default gen_random_uuid(),
  barbershop_id uuid null references public.barbershops(id) on delete set null,
  appointment_id uuid null references public.appointments(id) on delete set null,
  title text not null,
  body text not null,
  payload jsonb null,
  status text not null default 'sent',
  created_at timestamptz not null default now()
);

alter table public.push_notifications_log enable row level security;

drop policy if exists "barbers read own shop push log" on public.push_notifications_log;
create policy "barbers read own shop push log"
  on public.push_notifications_log
  for select
  using (
    exists (
      select 1 from public.profiles p
      where p.id = auth.uid()
        and p.barbershop_id = push_notifications_log.barbershop_id
    )
  );
