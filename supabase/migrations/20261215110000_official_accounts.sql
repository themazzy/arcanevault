-- Official accounts: the "Deckloom" badge.
--
-- A user listed here is an account run by Deckloom itself (first: the one that
-- publishes every Commander precon, scripts/sync-precons.mjs). The app shows a
-- Deckloom badge next to its name on community deck tiles, deck pages and its
-- profile, so nobody mistakes it for a player, and nobody can pass as it.
--
-- Server-side only, like user_settings.premium: no client can insert, update or
-- delete a row. Rows are added from the SQL Editor (or service_role). Everyone,
-- signed out included, can read the list, because the badge shows on public
-- pages; the user ids it exposes are already public via get_community_decks.
--
-- Size: one row per official account (one today).

create table if not exists public.official_accounts (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  label      text not null default 'Deckloom' check (char_length(label) between 1 and 40),
  created_at timestamptz not null default now()
);

comment on table public.official_accounts is
  'Accounts run by Deckloom itself (precons publisher). Drives the Deckloom badge. Server-managed: clients can only read.';

alter table public.official_accounts enable row level security;

drop policy if exists official_accounts_read on public.official_accounts;
create policy official_accounts_read on public.official_accounts
  for select to anon, authenticated
  using (true);

-- Supabase's default privileges grant every new public table to anon and
-- authenticated. RLS already blocks writes (no write policy), but revoke them
-- too so a future permissive policy cannot open the table by accident.
revoke all on public.official_accounts from anon, authenticated;
grant select on public.official_accounts to anon, authenticated;
grant all on public.official_accounts to service_role;
