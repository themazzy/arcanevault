-- Real push for social notifications (Firebase Cloud Messaging).
--
-- Likes, comments, follows and trade activity are written by server triggers,
-- so they happen while the recipient's app is closed. The background runner
-- only wakes every few hours, and Android decides when, so "someone commented"
-- could land half a day late. This sends it the moment the row is written:
--
--   notifications INSERT → push_on_notification() → pg_net POST → send-push
--   Edge Function → FCM HTTP v1 → the phone.
--
-- Size: one row per signed-in phone, at most five per account (the RPC prunes
-- the rest), ~300 bytes each. Nothing here grows with activity — pg_net keeps
-- its own response log for six hours and prunes it itself.

create extension if not exists pg_net with schema extensions;

-- ── device tokens ────────────────────────────────────────────────────────────
create table if not exists public.push_tokens (
  -- FCM registration tokens are ~160 characters; 4096 is the size bound every
  -- user-writable text column carries (see 20261011143421_bound_public_writes).
  token        text primary key check (char_length(token) between 20 and 4096),
  user_id      uuid not null references auth.users(id) on delete cascade,
  platform     text not null default 'android' check (platform in ('android', 'ios')),
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index if not exists push_tokens_user_idx on public.push_tokens (user_id, last_seen_at desc);

-- No policies at all: clients go through the two RPCs below, and only the
-- send-push function (service_role) reads the table.
alter table public.push_tokens enable row level security;
revoke all on public.push_tokens from public, anon, authenticated;
grant select, delete on public.push_tokens to service_role;

-- Called on every app open, so it only writes when something changed or the
-- row is a day stale: an unconditional upsert would leave a dead tuple per open.
-- A token re-registered by another account moves to it — a token is a device,
-- and the device now belongs to whoever is signed in.
create or replace function public.register_push_token(p_token text, p_platform text default 'android')
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not signed in' using errcode = '42501';
  end if;

  insert into public.push_tokens (token, user_id, platform)
  values (p_token, v_uid, coalesce(p_platform, 'android'))
  on conflict (token) do update
    set user_id = excluded.user_id,
        platform = excluded.platform,
        last_seen_at = now()
    where push_tokens.user_id is distinct from excluded.user_id
       or push_tokens.last_seen_at < now() - interval '1 day';

  -- Reinstalls mint new tokens and FCM never says so unprompted, so cap what one
  -- account can hold. Dead ones also get removed by send-push on first failure.
  delete from public.push_tokens t
  where t.user_id = v_uid
    and t.token not in (
      select k.token from public.push_tokens k
      where k.user_id = v_uid
      order by k.last_seen_at desc
      limit 5
    );
end;
$$;

create or replace function public.unregister_push_token(p_token text)
returns void
language sql
security definer
set search_path to 'public'
as $$
  delete from public.push_tokens where token = p_token and user_id = auth.uid();
$$;

revoke execute on function public.register_push_token(text, text) from public, anon;
revoke execute on function public.unregister_push_token(text) from public, anon;
grant execute on function public.register_push_token(text, text) to authenticated;
grant execute on function public.unregister_push_token(text) to authenticated;

-- ── the hand-off to send-push ────────────────────────────────────────────────
-- The function URL and the shared secret live in Vault, not here: the repo is
-- public. Until both exist this does nothing, so the migration is safe to apply
-- before Firebase is set up.
--
--   select vault.create_secret('https://<ref>.supabase.co/functions/v1/send-push', 'push_function_url');
--   select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'push_webhook_secret');
--
-- The secret never leaves the database: send-push checks a caller's header by
-- asking verify_push_secret() below, so there is no copy to keep in step.
create or replace function public.verify_push_secret(p_secret text)
returns boolean
language sql
stable
security definer
set search_path to ''
as $$
  select coalesce(
    (select s.decrypted_secret = p_secret
     from vault.decrypted_secrets s
     where s.name = 'push_webhook_secret'
       and length(coalesce(p_secret, '')) >= 32),
    false
  );
$$;

-- service_role only — and granted explicitly, because revoking from PUBLIC
-- takes service_role with it (see CLAUDE.md, admin_user_activity_summary).
revoke execute on function public.verify_push_secret(text) from public, anon, authenticated;
grant execute on function public.verify_push_secret(text) to service_role;

create or replace function private.push_on_notification()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_url text;
  v_secret text;
begin
  if not exists (select 1 from public.push_tokens t where t.user_id = new.user_id) then
    return new;
  end if;

  -- Like and follow can be toggled, and each re-like writes a fresh row. Without
  -- this, unlike/like on a loop would buzz someone's phone on every tap.
  if new.type in ('like', 'follow') and exists (
    select 1 from public.notifications n
    where n.user_id = new.user_id
      and n.id <> new.id
      and n.type = new.type
      and n.actor_id is not distinct from new.actor_id
      and n.deck_id is not distinct from new.deck_id
      and n.created_at > now() - interval '1 hour'
  ) then
    return new;
  end if;

  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'push_function_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'push_webhook_secret';
  if v_url is null or v_secret is null then
    return new;
  end if;

  -- Queued, not sent: pg_net posts after the transaction commits, so a slow or
  -- failing push never delays or rolls back the like that caused it.
  perform net.http_post(
    url := v_url,
    body := jsonb_build_object('notification_id', new.id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', v_secret),
    timeout_milliseconds := 5000
  );
  return new;
exception when others then
  -- A push is never worth failing the write that caused it.
  raise warning 'push_on_notification: %', sqlerrm;
  return new;
end;
$$;

revoke execute on function private.push_on_notification() from public, anon, authenticated;

-- Only the server-written types. milestone, announcement and price_alert are
-- written by the app while it is open and has already shown them.
drop trigger if exists trg_push_on_notification on public.notifications;
create trigger trg_push_on_notification
  after insert on public.notifications
  for each row
  when (new.type in ('like', 'comment', 'follow', 'trade_proposal', 'trade_response'))
  execute function private.push_on_notification();
