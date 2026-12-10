-- LOST & FOUND — Auth rate-limit enforcement & idempotent notification tracking
-- Run with: supabase db push (or in the Supabase SQL editor)

-- ------------------------------------------------------------------
-- 1. Notification idempotency & delivery tracking enhancements
-- ------------------------------------------------------------------
alter table public.notifications
  drop constraint if exists notifications_delivery_status_check;

alter table public.notifications
  add constraint notifications_delivery_status_check
  check (delivery_status in ('sending','sent','failed','not_configured','skipped'));

alter table public.notifications
  add column if not exists idempotency_key text,
  add column if not exists subject text,
  add column if not exists provider_id text;

-- Ensure repeated or concurrent requests cannot send the same notification twice.
-- Failed / skipped / not_configured rows do not block legitimate retries.
create unique index if not exists notifications_idempotency_uidx
  on public.notifications (idempotency_key)
  where idempotency_key is not null and delivery_status in ('sending', 'sent');

create index if not exists notifications_related_idx
  on public.notifications (related_id, notification_type, created_at desc);

-- ------------------------------------------------------------------
-- 2. Server-side Auth Rate Limiting (IP + Email, separated by action)
-- ------------------------------------------------------------------
create table if not exists public.auth_rate_limits (
  id         bigint generated always as identity primary key,
  action     text not null check (action in ('signup','signin_otp','resend')),
  ip_hash    text not null,
  email_hash text not null,
  created_at timestamptz not null default now()
);

create index if not exists auth_rate_limits_ip_idx
  on public.auth_rate_limits (action, ip_hash, created_at desc);

create index if not exists auth_rate_limits_email_idx
  on public.auth_rate_limits (action, email_hash, created_at desc);

alter table public.auth_rate_limits enable row level security;
revoke all on public.auth_rate_limits from anon, authenticated, public;
grant all on public.auth_rate_limits to service_role;
grant all on sequence public.auth_rate_limits_id_seq to service_role;

-- Atomic server-side check & record for signup, OTP sign-in, and verification resend.
-- Rules:
--   * signup:     max 5 new account registrations per 15-minute window per IP address,
--                 plus 30s per-email cooldown and max 10 total attempts per 15m per IP to stop spam.
--   * signin_otp: separate limit — 30s per-email cooldown, max 6 per 15m per email, max 15 per 15m per IP.
--   * resend:     separate limit — 30s per-email cooldown (including initial signup), max 5 per 15m per email, max 15 per 15m per IP.
create or replace function public.check_auth_rate_limit(
  p_action     text,
  p_ip_hash    text,
  p_email_hash text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now               timestamptz := now();
  v_window_start      timestamptz := v_now - interval '15 minutes';
  v_last_email_at     timestamptz;
  v_distinct_emails   int := 0;
  v_same_email_exists boolean := false;
  v_ip_total          int := 0;
  v_email_total       int := 0;
  v_oldest            timestamptz;
  v_elapsed           numeric;
  v_retry_after       int := 0;
begin
  if p_action not in ('signup', 'signin_otp', 'resend') then
    raise exception 'invalid auth rate limit action: %', p_action;
  end if;

  -- Serialize checks per IP hash within transaction to avoid race conditions
  perform pg_advisory_xact_lock(hashtext(p_ip_hash));

  -- Opportunistic cleanup of stale entries older than 24 hours
  delete from public.auth_rate_limits where created_at < v_now - interval '24 hours';

  if p_action = 'signup' then
    -- Cooldown check on same email (across signup and resend)
    select max(created_at) into v_last_email_at
    from public.auth_rate_limits
    where email_hash = p_email_hash
      and action in ('signup', 'resend')
      and created_at >= v_now - interval '5 minutes';

    if v_last_email_at is not null then
      v_elapsed := extract(epoch from (v_now - v_last_email_at));
      if v_elapsed < 30 then
        v_retry_after := greatest(1, ceil(30 - v_elapsed)::int);
        return jsonb_build_object('allowed', false, 'reason', 'cooldown', 'retry_after', v_retry_after);
      end if;
    end if;

    select
      count(distinct email_hash),
      bool_or(email_hash = p_email_hash),
      count(*),
      min(created_at)
    into v_distinct_emails, v_same_email_exists, v_ip_total, v_oldest
    from public.auth_rate_limits
    where action = 'signup'
      and ip_hash = p_ip_hash
      and created_at >= v_window_start;

    if (v_distinct_emails >= 5 and not coalesce(v_same_email_exists, false)) or v_ip_total >= 10 then
      v_retry_after := greatest(1, ceil(900 - extract(epoch from (v_now - coalesce(v_oldest, v_now))))::int);
      return jsonb_build_object('allowed', false, 'reason', 'signup_ip_limit', 'retry_after', v_retry_after);
    end if;

  elsif p_action = 'signin_otp' then
    select max(created_at), count(*), min(created_at)
    into v_last_email_at, v_email_total, v_oldest
    from public.auth_rate_limits
    where action = 'signin_otp'
      and email_hash = p_email_hash
      and created_at >= v_window_start;

    if v_last_email_at is not null then
      v_elapsed := extract(epoch from (v_now - v_last_email_at));
      if v_elapsed < 30 then
        v_retry_after := greatest(1, ceil(30 - v_elapsed)::int);
        return jsonb_build_object('allowed', false, 'reason', 'cooldown', 'retry_after', v_retry_after);
      end if;
    end if;

    if v_email_total >= 6 then
      v_retry_after := greatest(1, ceil(900 - extract(epoch from (v_now - coalesce(v_oldest, v_now))))::int);
      return jsonb_build_object('allowed', false, 'reason', 'otp_email_limit', 'retry_after', v_retry_after);
    end if;

    select count(*), min(created_at)
    into v_ip_total, v_oldest
    from public.auth_rate_limits
    where action = 'signin_otp'
      and ip_hash = p_ip_hash
      and created_at >= v_window_start;

    if v_ip_total >= 15 then
      v_retry_after := greatest(1, ceil(900 - extract(epoch from (v_now - coalesce(v_oldest, v_now))))::int);
      return jsonb_build_object('allowed', false, 'reason', 'otp_ip_limit', 'retry_after', v_retry_after);
    end if;

  elsif p_action = 'resend' then
    select max(created_at) into v_last_email_at
    from public.auth_rate_limits
    where email_hash = p_email_hash
      and action in ('signup', 'resend')
      and created_at >= v_now - interval '5 minutes';

    if v_last_email_at is not null then
      v_elapsed := extract(epoch from (v_now - v_last_email_at));
      if v_elapsed < 30 then
        v_retry_after := greatest(1, ceil(30 - v_elapsed)::int);
        return jsonb_build_object('allowed', false, 'reason', 'cooldown', 'retry_after', v_retry_after);
      end if;
    end if;

    select count(*), min(created_at)
    into v_email_total, v_oldest
    from public.auth_rate_limits
    where action = 'resend'
      and email_hash = p_email_hash
      and created_at >= v_window_start;

    if v_email_total >= 5 then
      v_retry_after := greatest(1, ceil(900 - extract(epoch from (v_now - coalesce(v_oldest, v_now))))::int);
      return jsonb_build_object('allowed', false, 'reason', 'resend_email_limit', 'retry_after', v_retry_after);
    end if;

    select count(*), min(created_at)
    into v_ip_total, v_oldest
    from public.auth_rate_limits
    where action = 'resend'
      and ip_hash = p_ip_hash
      and created_at >= v_window_start;

    if v_ip_total >= 15 then
      v_retry_after := greatest(1, ceil(900 - extract(epoch from (v_now - coalesce(v_oldest, v_now))))::int);
      return jsonb_build_object('allowed', false, 'reason', 'resend_ip_limit', 'retry_after', v_retry_after);
    end if;
  end if;

  insert into public.auth_rate_limits (action, ip_hash, email_hash)
  values (p_action, p_ip_hash, p_email_hash);

  return jsonb_build_object('allowed', true, 'retry_after', 0);
end $$;

revoke all on function public.check_auth_rate_limit(text, text, text) from public, anon, authenticated;
grant execute on function public.check_auth_rate_limit(text, text, text) to service_role;