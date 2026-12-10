-- LOST & FOUND — initial schema
-- Run with: supabase db push   (or paste into the Supabase SQL editor)

create extension if not exists pgcrypto;

-- ------------------------------------------------------------------
-- Domains
-- ------------------------------------------------------------------
create domain public.item_category as text check (value in (
  'phone','laptop_tablet','headphones_audio','wallet_bag','keys','id_documents',
  'jewellery_watch','clothing','glasses','bottle_container','books_stationery','sports_gear','other'));

create domain public.report_status as text check (value in (
  'submitted','analysing','searching','potential_match','verification_pending','verified','recovered','closed'));

-- ------------------------------------------------------------------
-- Profiles
-- ------------------------------------------------------------------
create table public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text not null,
  is_admin    boolean not null default false,
  created_at  timestamptz not null default now()
);
alter table public.profiles enable row level security;
create policy profiles_select_own on public.profiles for select to authenticated using (auth.uid() = id);
-- No insert/update/delete policies: profiles are written by the trigger below and by service-role functions only.

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email) values (new.id, coalesce(new.email, '')) on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ------------------------------------------------------------------
-- Reports
-- ------------------------------------------------------------------
create table public.lost_reports (
  id                  uuid primary key default gen_random_uuid(),
  report_code         text not null unique,
  user_id             uuid not null references public.profiles(id) on delete cascade,
  category            public.item_category not null,
  item_name           text not null check (char_length(item_name) between 1 and 120),
  brand               text check (char_length(brand) <= 80),
  model               text check (char_length(model) <= 80),
  colour              text check (char_length(colour) <= 60),
  description         text check (char_length(description) <= 2000),
  distinctive_features text check (char_length(distinctive_features) <= 1000),
  reference_images    text[] not null default '{}' check (cardinality(reference_images) <= 6),
  invoice_url         text,
  warranty_url        text,
  latitude            double precision not null check (latitude between -90 and 90),
  longitude           double precision not null check (longitude between -180 and 180),
  location_name       text check (char_length(location_name) <= 160),
  location_details    text check (char_length(location_details) <= 500),
  date_lost           date not null,
  time_lost           time,
  status              public.report_status not null default 'submitted',
  ai_status           text not null default 'pending' check (ai_status in ('pending','done','failed')),
  last_processed_at   timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create table public.found_reports (
  id                  uuid primary key default gen_random_uuid(),
  report_code         text not null unique,
  user_id             uuid not null references public.profiles(id) on delete cascade,
  category            public.item_category not null,
  item_name           text not null check (char_length(item_name) between 1 and 120),
  ai_analysis         jsonb,
  brand               text check (char_length(brand) <= 80),
  model               text check (char_length(model) <= 80),
  colour              text check (char_length(colour) <= 60),
  description         text check (char_length(description) <= 2000),
  distinctive_features text check (char_length(distinctive_features) <= 1000),
  private_details     text check (char_length(private_details) <= 1000),  -- hidden marks / serials; never shown to claimants
  private_images      text[] not null default '{}' check (cardinality(private_images) <= 6),
  latitude            double precision not null check (latitude between -90 and 90),
  longitude           double precision not null check (longitude between -180 and 180),
  location_name       text check (char_length(location_name) <= 160),
  location_details    text check (char_length(location_details) <= 500),
  date_found          date not null,
  time_found          time,
  status              public.report_status not null default 'submitted',
  ai_status           text not null default 'pending' check (ai_status in ('pending','done','failed')),
  last_processed_at   timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index lost_reports_user_idx   on public.lost_reports (user_id, created_at desc);
create index lost_reports_match_idx  on public.lost_reports (category, status, date_lost);
create index lost_reports_geo_idx    on public.lost_reports (latitude, longitude);
create index found_reports_user_idx  on public.found_reports (user_id, created_at desc);
create index found_reports_match_idx on public.found_reports (category, status, date_found);
create index found_reports_geo_idx   on public.found_reports (latitude, longitude);

alter table public.lost_reports  enable row level security;
alter table public.found_reports enable row level security;

create policy lost_select_own  on public.lost_reports  for select to authenticated using (auth.uid() = user_id);
create policy lost_insert_own  on public.lost_reports  for insert to authenticated with check (auth.uid() = user_id and status = 'submitted');
create policy lost_update_own  on public.lost_reports  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy found_select_own on public.found_reports for select to authenticated using (auth.uid() = user_id);
create policy found_insert_own on public.found_reports for insert to authenticated with check (auth.uid() = user_id and status = 'submitted');
create policy found_update_own on public.found_reports for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
-- No delete policy: reports are closed, not deleted.

-- Insert guard: report code, per-user rate limit, duplicate-submission detection.
create or replace function public.lf_before_insert_report() returns trigger
language plpgsql security definer set search_path = public as $$
declare recent int; dup int;
begin
  new.report_code := 'LF-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8));
  if auth.uid() is not null then
    if tg_table_name = 'lost_reports' then
      select count(*) into recent from lost_reports where user_id = new.user_id and created_at > now() - interval '1 hour';
      select count(*) into dup from lost_reports
        where user_id = new.user_id and category = new.category and lower(item_name) = lower(new.item_name)
          and date_lost = new.date_lost and created_at > now() - interval '1 day'
          and abs(latitude - new.latitude) < 0.002 and abs(longitude - new.longitude) < 0.002;
    else
      select count(*) into recent from found_reports where user_id = new.user_id and created_at > now() - interval '1 hour';
      select count(*) into dup from found_reports
        where user_id = new.user_id and category = new.category and lower(item_name) = lower(new.item_name)
          and date_found = new.date_found and created_at > now() - interval '1 day'
          and abs(latitude - new.latitude) < 0.002 and abs(longitude - new.longitude) < 0.002;
    end if;
    if recent >= 8 then raise exception 'rate_limit: too many reports submitted in the last hour'; end if;
    if dup > 0 then raise exception 'duplicate: you already submitted a very similar report in the last 24 hours'; end if;
  end if;
  return new;
end $$;

create trigger lost_before_insert  before insert on public.lost_reports  for each row execute function public.lf_before_insert_report();
create trigger found_before_insert before insert on public.found_reports for each row execute function public.lf_before_insert_report();

-- Update guard: end users cannot rewrite identity, AI state, or jump to protected statuses.
create or replace function public.lf_guard_report_update() returns trigger
language plpgsql as $$
begin
  if auth.uid() is not null then
    if new.user_id <> old.user_id or new.report_code <> old.report_code or new.created_at <> old.created_at then
      raise exception 'immutable fields cannot be changed';
    end if;
    if old.status in ('recovered') then raise exception 'recovered reports are locked'; end if;
    if new.status is distinct from old.status and new.status <> 'closed' then
      raise exception 'status can only be changed to closed by the owner';
    end if;
    new.ai_status := old.ai_status;
    new.last_processed_at := old.last_processed_at;
  end if;
  new.updated_at := now();
  return new;
end $$;

create trigger lost_guard_update  before update on public.lost_reports  for each row execute function public.lf_guard_report_update();
create trigger found_guard_update before update on public.found_reports for each row execute function public.lf_guard_report_update();

-- ------------------------------------------------------------------
-- Matches (written only by Edge Functions using the service role)
-- ------------------------------------------------------------------
create table public.matches (
  id               uuid primary key default gen_random_uuid(),
  lost_report_id   uuid not null references public.lost_reports(id) on delete cascade,
  found_report_id  uuid not null references public.found_reports(id) on delete cascade,
  visual_score     numeric(5,2),
  attribute_score  numeric(5,2) not null default 0,
  location_score   numeric(5,2) not null default 0,
  time_score       numeric(5,2) not null default 0,
  penalties        numeric(5,2) not null default 0,
  final_score      numeric(5,2) not null check (final_score between 0 and 100),
  classification   text not null check (classification in ('strong','possible','weak')),
  ai_explanation   text,
  reasons          jsonb not null default '[]',
  lost_summary     jsonb not null default '{}',   -- sanitised view of the lost report (shown to the finder)
  found_summary    jsonb not null default '{}',   -- sanitised view of the found item (shown to the claimant)
  ai_pending       boolean not null default false,
  status           text not null default 'suggested' check (status in ('suggested','verification_pending','verified','rejected','recovered','dismissed')),
  lost_confirmed   boolean not null default false,
  found_confirmed  boolean not null default false,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (lost_report_id, found_report_id)
);
create index matches_lost_idx  on public.matches (lost_report_id, final_score desc);
create index matches_found_idx on public.matches (found_report_id, final_score desc);
alter table public.matches enable row level security;

create policy matches_select_parties on public.matches for select to authenticated using (
  exists (select 1 from public.lost_reports  l where l.id = lost_report_id  and l.user_id = auth.uid())
  or exists (select 1 from public.found_reports f where f.id = found_report_id and f.user_id = auth.uid())
);

-- ------------------------------------------------------------------
-- Verification (written only by Edge Functions)
-- ------------------------------------------------------------------
create table public.verification (
  id                   uuid primary key default gen_random_uuid(),
  match_id             uuid not null unique references public.matches(id) on delete cascade,
  questions            jsonb not null default '[]',
  claimant_answers     jsonb,
  verification_status  text not null default 'questions_issued'
                       check (verification_status in ('questions_issued','answers_submitted','verified','rejected')),
  finder_note          text,
  finder_contact       text,      -- only populated when the finder explicitly opts to share it after approval
  generated_by         text not null default 'template',
  answered_at          timestamptz,
  reviewed_at          timestamptz,
  reviewed_by          uuid references public.profiles(id),
  created_at           timestamptz not null default now()
);
alter table public.verification enable row level security;
create policy verification_select_parties on public.verification for select to authenticated using (
  exists (
    select 1 from public.matches m
    where m.id = match_id and (
      exists (select 1 from public.lost_reports  l where l.id = m.lost_report_id  and l.user_id = auth.uid())
      or exists (select 1 from public.found_reports f where f.id = m.found_report_id and f.user_id = auth.uid())
    )
  )
);

-- ------------------------------------------------------------------
-- Notifications log, API usage, AI cache
-- ------------------------------------------------------------------
create table public.notifications (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references public.profiles(id) on delete cascade,
  notification_type text not null,
  delivery_status   text not null check (delivery_status in ('sent','failed','not_configured','skipped')),
  related_id        uuid,
  error             text,
  created_at        timestamptz not null default now()
);
create index notifications_user_idx on public.notifications (user_id, created_at desc);
alter table public.notifications enable row level security;
create policy notifications_select_own on public.notifications for select to authenticated using (auth.uid() = user_id);

create table public.api_usage (
  id         bigint generated always as identity primary key,
  user_id    uuid,
  kind       text not null,
  created_at timestamptz not null default now()
);
create index api_usage_kind_idx on public.api_usage (kind, created_at desc);
create index api_usage_user_idx on public.api_usage (user_id, kind, created_at desc);
alter table public.api_usage enable row level security;   -- no policies: service role only

create table public.ai_cache (
  key        text primary key,
  kind       text not null,
  result     jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.ai_cache enable row level security;    -- no policies: service role only

-- Table privileges for authenticated users (RLS policies still enforce row-level access) and service_role
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables    in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant select                         on public.profiles      to authenticated;
grant select, insert, update         on public.lost_reports  to authenticated;
grant select, insert, update         on public.found_reports to authenticated;
grant select                         on public.matches       to authenticated;
grant select                         on public.verification  to authenticated;
grant select                         on public.notifications to authenticated;

-- ------------------------------------------------------------------
-- Public aggregate counts for the homepage. Counts only — no report data.
-- ------------------------------------------------------------------
create or replace function public.public_stats() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'lost_open',  (select count(*) from lost_reports  where status not in ('recovered','closed')),
    'found_open', (select count(*) from found_reports where status not in ('recovered','closed'))
  );
$$;
revoke all on function public.public_stats() from public;
grant execute on function public.public_stats() to anon, authenticated;

-- ------------------------------------------------------------------
-- Private storage
-- ------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('lost-evidence', 'lost-evidence', false, 5242880, array['image/jpeg','image/png','image/webp','application/pdf']),
  ('found-photos',  'found-photos',  false, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

create policy lf_storage_insert on storage.objects for insert to authenticated
  with check (bucket_id in ('lost-evidence','found-photos') and (storage.foldername(name))[1] = auth.uid()::text);
create policy lf_storage_select on storage.objects for select to authenticated
  using (bucket_id in ('lost-evidence','found-photos') and (storage.foldername(name))[1] = auth.uid()::text);
create policy lf_storage_delete on storage.objects for delete to authenticated
  using (bucket_id in ('lost-evidence','found-photos') and (storage.foldername(name))[1] = auth.uid()::text);
