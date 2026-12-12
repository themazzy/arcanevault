-- Read price-alert notifications older than 30 days answer nothing, so they
-- are pruned daily (docs/review-2026-12-12.md P4). Push users get up to 10
-- price_alert rows a day from queue_price_alert_pushes, and nothing deleted
-- them.
--
-- Safe to delete: every key is price:<id>:<date>:<finish>, and
-- card_price_moves keeps 7 days (sync-price-history.mjs), so neither the
-- morning push nor PriceAlertWatcher can raise a 30-day-old move again.
--
-- Milestones and announcements are left alone on purpose: they are detected
-- client-side from state that persists (an unlocked milestone stays
-- unlocked), and the (user_id, milestone_id) unique index is the only thing
-- that stops them being raised again. Unread alerts are kept too.
create or replace function private.prune_read_price_alert_notifications()
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.notifications
  where type = 'price_alert'
    and read
    and created_at < now() - interval '30 days';
$$;
revoke all on function private.prune_read_price_alert_notifications() from public, anon, authenticated;

-- After daily-write-quota-prune (05:10) and the Sunday card_prices reindex (05:20).
select cron.schedule(
  'daily-price-alert-notification-prune',
  '30 5 * * *',
  'select private.prune_read_price_alert_notifications()'
);
