-- The inbox and the daily push job both use price:<printing>:<UTC day>:<finish>.
-- Keep that exact key after a dismissal, independently of the visible row.
-- Only price receipts expire. The longest alert window is seven days.
alter table private.notification_deliveries add column expires_at timestamptz;

create or replace function private.record_notification_delivery()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  -- BEFORE triggers run ahead of RLS. Let policy checks reject foreign rows
  -- without probing anyone else's history.
  if auth.uid() is not null and auth.uid() <> new.user_id then
    return new;
  end if;

  insert into private.notification_deliveries (user_id, milestone_id, expires_at)
  values (new.user_id, new.milestone_id,
          case when new.type = 'price_alert' then now() + interval '30 days' end)
  on conflict do nothing;
  if not found then return null; end if;
  return new;
end;
$$;

create or replace trigger remember_notification_delivery
  before insert on public.notifications
  for each row
  when (new.type in ('milestone', 'announcement', 'price_alert') and new.milestone_id is not null)
  execute function private.record_notification_delivery();

insert into private.notification_deliveries (user_id, milestone_id, expires_at)
select user_id, milestone_id, created_at + interval '30 days'
from public.notifications
where type = 'price_alert' and milestone_id is not null
  and created_at >= now() - interval '30 days'
on conflict do nothing;

-- The phone's background runner needs seen keys even after Clear all.
-- Only expose the caller's recent price keys, never the private table.
create function public.get_my_price_alert_keys()
returns setof text
language sql stable security definer set search_path = ''
as $$
  select d.milestone_id from private.notification_deliveries d
  where d.user_id = (select auth.uid()) and d.expires_at > now()
  order by d.expires_at desc
  limit 400;
$$;
revoke all on function public.get_my_price_alert_keys() from public, anon;
grant execute on function public.get_my_price_alert_keys() to authenticated;

-- Reuse the scheduled cleanup. Permanent receipts have NULL expires_at.
create or replace function private.prune_read_price_alert_notifications()
returns void
language sql security definer set search_path = ''
as $$
  delete from public.notifications
  where type = 'price_alert' and read and created_at < now() - interval '30 days';
  delete from private.notification_deliveries where expires_at <= now();
$$;
