-- LOST & FOUND — Mutual contact exchange (email + phone) upon ownership approval
-- Run with: npx supabase db push --remote   (or in the Supabase SQL editor)

-- 1. Store user phone number privately on profiles (owner-readable, owner-updatable phone column only)
alter table public.profiles
  add column if not exists phone text;

alter table public.profiles
  drop constraint if exists profiles_phone_length_check;

alter table public.profiles
  add constraint profiles_phone_length_check
  check (phone is null or char_length(phone) between 6 and 25);

grant update (phone) on public.profiles to authenticated;

drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles
  for update to authenticated
  using (auth.uid() = id)
  with check (auth.uid() = id);

-- 2. Store mutually shared contact details on verification (populated ONLY after finder approves)
alter table public.verification
  add column if not exists finder_phone text,
  add column if not exists claimant_contact text,
  add column if not exists claimant_phone text;
