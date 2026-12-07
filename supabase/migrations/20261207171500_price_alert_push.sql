-- Price alerts as instant push, sent by the database every morning.
--
-- Until now a price alert reached a closed app only through the on-device
-- background runner, which Android (Samsung above all) is free to defer or never
-- run. High-priority FCM messages are delivered through Doze with no battery
-- exemption, so the server now does what the runner did, for every account with
-- a registered phone:
--
--   08:00 UTC pg_cron → queue_price_alert_pushes() → notifications rows
--   (type price_alert, the same `price:<scryfall_id>:<move_date>:<finish>` keys
--   the app writes) → one pg_net POST per person → send-push → FCM.
--
-- Why a fixed morning time rather than "right after the movers sync": that
-- workflow is scheduled for 15:30 UTC but GitHub has started it anywhere from
-- 17:25 to 22:41, i.e. past midnight in Sofia. Nobody wants a price buzz then.
--
-- Dedupe is the existing UNIQUE (user_id, milestone_id): a move the app already
-- recorded on open is skipped here, and one recorded here is "known" to the app,
-- so nothing ever buzzes twice. Thresholds, currency and the 10-alert cap mirror
-- alertsFor() in src/lib/priceAlerts.js.
--
-- Size: no new table. At most 10 notification rows per person per day, the same
-- rows the app would have written on its next open.

create or replace function private.queue_price_alert_pushes()
returns integer
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_url text;
  v_secret text;
  v_batches jsonb;
  v_batch jsonb;
  v_sent integer := 0;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'push_function_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'push_webhook_secret';
  if v_url is null or v_secret is null then
    return 0;
  end if;

  with recipients as (
    select s.user_id,
           coalesce(s.price_alert_pct, 20)::numeric as min_pct,
           coalesce(s.price_alert_min_value, 1)::numeric as min_value,
           -- HISTORY_SOURCES: only Cardmarket prices in euro; every other
           -- source follows the TCGplayer (usd) movers.
           case when coalesce(s.price_source, 'cardmarket_trend') = 'cardmarket_trend'
                then 'eur' else 'usd' end as currency
    from public.user_settings s
    where coalesce(s.price_alerts_enabled, true)
      and coalesce(s.phone_notifications_enabled, true)
      and exists (select 1 from public.push_tokens t where t.user_id = s.user_id)
  ),
  -- Two days back, so a movers run that GitHub started after midnight UTC is
  -- still caught; anything older is stale news and stays in the app's panel.
  moves as (
    select m.*
    from public.card_price_moves m
    where m.move_date >= current_date - 2
  ),
  owned as (
    select c.user_id,
           p.scryfall_id,
           case when c.foil then 'foil' else 'normal' end as finish,
           sum(c.qty) as qty
    from public.cards c
    join public.card_prints p on p.id = c.card_print_id
    where c.user_id in (select user_id from recipients)
      and p.scryfall_id in (select scryfall_id from moves)
    group by 1, 2, 3
  ),
  alerts as (
    select o.user_id,
           'price:' || m.scryfall_id || ':' || m.move_date || ':' || m.finish as key,
           row_number() over (
             partition by o.user_id
             order by abs(m.delta * o.qty) desc
           ) as rn
    from owned o
    join recipients r on r.user_id = o.user_id
    join moves m
      on m.scryfall_id = o.scryfall_id
     and m.finish = o.finish
     and m.currency = r.currency
    where abs(m.pct) >= r.min_pct
      and abs(m.delta) >= r.min_value
  ),
  inserted as (
    insert into public.notifications (user_id, type, milestone_id)
    select a.user_id, 'price_alert', a.key
    from alerts a
    where a.rn <= 10
    on conflict (user_id, milestone_id) do nothing
    returning id, user_id
  )
  select coalesce(jsonb_agg(jsonb_build_object('ids', b.ids)), '[]'::jsonb)
    into v_batches
  from (select user_id, jsonb_agg(id) as ids from inserted group by user_id) b;

  for v_batch in select * from jsonb_array_elements(v_batches) loop
    perform net.http_post(
      url := v_url,
      body := jsonb_build_object('notification_ids', v_batch -> 'ids'),
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', v_secret),
      timeout_milliseconds := 10000
    );
    v_sent := v_sent + 1;
  end loop;

  return v_sent;
end;
$$;

revoke execute on function private.queue_price_alert_pushes() from public, anon, authenticated;

-- 08:00 UTC = 09:00 Prague, 10:00 Sofia. After the nightly maintenance jobs.
select cron.schedule('daily-price-alert-pushes', '0 8 * * *', 'select private.queue_price_alert_pushes()');
