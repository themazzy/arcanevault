-- Run against a migrated database with at least one account. No changes persist.
begin;
select set_config('request.jwt.claim.sub', (select id::text from auth.users limit 1), true);
set local role authenticated;
do $$
declare
  account uuid := auth.uid();
  key text := gen_random_uuid()::text;
  delivered int;
begin
  if account is null then raise exception 'Missing test account'; end if;
  insert into public.notifications(user_id, type, milestone_id) values
    (account, 'milestone', key), (account, 'announcement', 'announce:' || key);
  get diagnostics delivered = row_count;
  if delivered <> 2 then raise exception 'First delivery failed'; end if;

  delete from public.notifications where user_id = account and milestone_id = key;
  delete from public.notifications where user_id = account and milestone_id = 'announce:' || key;
  insert into public.notifications(user_id, type, milestone_id) values
    (account, 'milestone', key), (account, 'announcement', 'announce:' || key),
    (account, 'milestone', key || '-next')
  on conflict (user_id, milestone_id) do nothing;
  get diagnostics delivered = row_count;
  if delivered <> 1 or not exists (
    select 1 from public.notifications where user_id = account and milestone_id = key || '-next'
  ) or exists (
    select 1 from public.notifications where user_id = account and milestone_id in (key, 'announce:' || key)
  ) then raise exception 'Only the higher milestone should be visible'; end if;
end;
$$;
rollback;
