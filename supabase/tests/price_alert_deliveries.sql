-- Run against a migrated database with an account. No test rows persist.
begin;
do $$
begin
  perform set_config('request.jwt.claim.sub', (select id::text from auth.users limit 1), true);
end;
$$;
set local role authenticated;
do $$
declare
  account uuid := auth.uid();
  prefix text := 'price:' || gen_random_uuid()::text || ':';
  original text := prefix || '2026-12-15:normal';
  next_day text := prefix || '2026-12-16:normal';
  foil text := prefix || '2026-12-15:foil';
  inserted text[];
begin
  if account is null then raise exception 'Missing test account'; end if;
  insert into public.notifications(user_id, type, milestone_id)
    values (account, 'price_alert', original);
  delete from public.notifications where user_id = account and milestone_id = original;
  if not found then raise exception 'First alert did not arrive'; end if;

  -- The app and scheduled push job both use ON CONFLICT ... RETURNING.
  with deliveries as (
    insert into public.notifications(user_id, type, milestone_id)
    values (account, 'price_alert', original), (account, 'price_alert', next_day),
           (account, 'price_alert', foil)
    on conflict (user_id, milestone_id) do nothing returning milestone_id
  ) select array_agg(milestone_id) into inserted from deliveries;
  if cardinality(inserted) is distinct from 2 or not (inserted @> array[next_day, foil]) then
    raise exception 'Expected only the new date and the separate finish';
  end if;

  delete from public.notifications where user_id = account and milestone_id like prefix || '%';
  if (select count(*) from public.get_my_price_alert_keys() k where k like prefix || '%') <> 3 then
    raise exception 'Runner lost the cleared keys';
  end if;
  insert into public.notifications(user_id, type, milestone_id)
    values (account, 'price_alert', original), (account, 'price_alert', next_day),
           (account, 'price_alert', foil)
    on conflict (user_id, milestone_id) do nothing;
  if found then raise exception 'Cleared price alert returned'; end if;
end;
$$;
rollback;
