-- Android app monitoring for the admin panel (Admin → Android App).
--
-- Jan chose "accounts, builds and totals" (2027-01-02):
--   * downloads: one counter row per day for everyone (signed in / signed
--     out), plus one row per signed-in account that tapped Download;
--   * app use: one row per account seen inside the Android app, with the
--     build it last opened, first/last seen and the number of days seen.
--
-- Size budget: at most one row per day plus two per account, ~100 bytes each,
-- updated in place at most once an hour per account. Well under 1 MB at
-- today's user count; no daily rewrite. Clients have no table access: writes
-- go through the two RPCs below, reads through the admin-only summary.
-- Rows go with the account (on delete cascade).

begin;

create table if not exists public.android_app_downloads_daily (
  day date primary key,
  signed_in integer not null default 0 check (signed_in >= 0),
  signed_out integer not null default 0 check (signed_out >= 0)
);

create table if not exists public.android_app_download_accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  taps integer not null default 1 check (taps >= 0),
  last_source text not null default 'other' check (last_source in ('android', 'desktop', 'other'))
);

create table if not exists public.android_app_installs (
  user_id uuid primary key references auth.users(id) on delete cascade,
  build integer not null check (build between 1 and 10000000),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  days_seen integer not null default 1 check (days_seen >= 0)
);

alter table public.android_app_downloads_daily enable row level security;
alter table public.android_app_download_accounts enable row level security;
alter table public.android_app_installs enable row level security;
revoke all on public.android_app_downloads_daily from anon, authenticated;
revoke all on public.android_app_download_accounts from anon, authenticated;
revoke all on public.android_app_installs from anon, authenticated;

-- A tap on Download on /android. Signed-out taps only move the day's counter,
-- so repeated calls cannot grow the table; counters are capped per day.
create or replace function public.record_android_download(p_source text default 'other')
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_source text := case when p_source in ('android', 'desktop') then p_source else 'other' end;
begin
  insert into public.android_app_downloads_daily as d (day, signed_in, signed_out)
  values (current_date, case when v_uid is null then 0 else 1 end, case when v_uid is null then 1 else 0 end)
  on conflict (day) do update
    set signed_in = least(d.signed_in + excluded.signed_in, 1000000),
        signed_out = least(d.signed_out + excluded.signed_out, 1000000);

  if v_uid is not null then
    insert into public.android_app_download_accounts as a (user_id, last_source)
    values (v_uid, v_source)
    on conflict (user_id) do update
      set last_at = now(),
          taps = least(a.taps + 1, 100000),
          last_source = excluded.last_source;
  end if;
end;
$$;

-- An open of the Android app by a signed-in account. The app sends it at most
-- once a day per build; the server also skips rewrites within the hour.
create or replace function public.record_android_app_open(p_build integer)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or p_build is null or p_build < 1 or p_build > 10000000 then
    return;
  end if;

  insert into public.android_app_installs as i (user_id, build)
  values (v_uid, p_build)
  on conflict (user_id) do update
    set build = excluded.build,
        last_seen_at = now(),
        days_seen = i.days_seen + case when i.last_seen_at::date < current_date then 1 else 0 end
    where i.build is distinct from excluded.build
       or i.last_seen_at < now() - interval '1 hour';
end;
$$;

-- Admin panel summary. Admins only (admin_users.active), like the other admin
-- views; it returns emails because the Users tab already shows them.
create or replace function public.admin_android_app_summary(p_days integer default 30)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_days integer := greatest(1, least(coalesce(p_days, 30), 366));
  v_latest integer;
begin
  if not exists (select 1 from public.admin_users a where a.user_id = auth.uid() and a.active) then
    raise exception 'Admins only' using errcode = '42501';
  end if;

  select max(build) into v_latest from public.android_app_installs;

  return jsonb_build_object(
    'latest_build', v_latest,
    'totals', jsonb_build_object(
      'downloads', (select coalesce(sum(signed_in + signed_out), 0) from public.android_app_downloads_daily),
      'downloads_range', (select coalesce(sum(signed_in + signed_out), 0) from public.android_app_downloads_daily
                          where day > current_date - v_days),
      'download_accounts', (select count(*) from public.android_app_download_accounts),
      'app_users', (select count(*) from public.android_app_installs),
      'active_7d', (select count(*) from public.android_app_installs where last_seen_at > now() - interval '7 days'),
      'active_30d', (select count(*) from public.android_app_installs where last_seen_at > now() - interval '30 days'),
      'on_latest', (select count(*) from public.android_app_installs where build = v_latest)
    ),
    -- Zero-filled: the admin charts use a categorical x-axis, so a missing
    -- day would be dropped rather than drawn as a gap.
    'daily', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'date', to_char(g.day, 'YYYY-MM-DD'),
               'downloads', coalesce(d.signed_in + d.signed_out, 0),
               'signed_in', coalesce(d.signed_in, 0),
               'signed_out', coalesce(d.signed_out, 0)) order by g.day), '[]'::jsonb)
      from (select (current_date - n) as day from generate_series(0, v_days - 1) n) g
      left join public.android_app_downloads_daily d on d.day = g.day
    ),
    'builds', (
      select coalesce(jsonb_agg(jsonb_build_object('build', b.build, 'users', b.users) order by b.build desc), '[]'::jsonb)
      from (select build, count(*) as users from public.android_app_installs group by build) b
    ),
    'app_users', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'user_id', i.user_id, 'email', u.email, 'nickname', s.nickname, 'build', i.build,
               'first_seen_at', i.first_seen_at, 'last_seen_at', i.last_seen_at, 'days_seen', i.days_seen)
             order by i.last_seen_at desc), '[]'::jsonb)
      from (select * from public.android_app_installs order by last_seen_at desc limit 500) i
      left join auth.users u on u.id = i.user_id
      left join public.user_settings s on s.user_id = i.user_id
    ),
    'downloaders', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'user_id', a.user_id, 'email', u.email, 'nickname', s.nickname, 'last_source', a.last_source,
               'first_at', a.first_at, 'last_at', a.last_at, 'taps', a.taps)
             order by a.last_at desc), '[]'::jsonb)
      from (select * from public.android_app_download_accounts order by last_at desc limit 500) a
      left join auth.users u on u.id = a.user_id
      left join public.user_settings s on s.user_id = a.user_id
    )
  );
end;
$$;

revoke execute on function public.record_android_download(text) from public;
revoke execute on function public.record_android_app_open(integer) from public;
revoke execute on function public.admin_android_app_summary(integer) from public;
grant execute on function public.record_android_download(text) to anon, authenticated;
grant execute on function public.record_android_app_open(integer) to authenticated;
grant execute on function public.admin_android_app_summary(integer) to authenticated;

commit;

notify pgrst, 'reload schema';
