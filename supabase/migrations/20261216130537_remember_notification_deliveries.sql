-- Deleting an inbox row must not make an achievement eligible again.
-- Keep only its account and key, including for older clients that DELETE
-- directly. Price alerts have time-bounded keys and their own retention.
create table private.notification_deliveries (
  user_id uuid not null references auth.users(id) on delete cascade,
  milestone_id text not null,
  primary key (user_id, milestone_id)
);
alter table private.notification_deliveries enable row level security;
revoke all on private.notification_deliveries from public, anon, authenticated;

create function private.record_notification_delivery()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  -- BEFORE triggers run before the insert policy. Never probe another
  -- account's keys on behalf of a client. Let normal RLS reject the row.
  if auth.uid() is not null and auth.uid() <> new.user_id then
    return new;
  end if;

  insert into private.notification_deliveries (user_id, milestone_id)
  values (new.user_id, new.milestone_id)
  on conflict do nothing;
  if not found then return null; end if;
  return new;
end;
$$;
revoke all on function private.record_notification_delivery() from public, anon, authenticated;

create trigger remember_notification_delivery
  before insert on public.notifications
  for each row
  when (new.type in ('milestone', 'announcement') and new.milestone_id is not null)
  execute function private.record_notification_delivery();

-- Profile earn dates also recover achievements whose inbox rows have
-- already been cleared. The trigger takes effect in the same transaction.
insert into private.notification_deliveries (user_id, milestone_id)
select user_id, milestone_id from public.notifications
where type in ('milestone', 'announcement') and milestone_id is not null
union all
select s.user_id, earned.id
from public.user_settings s
cross join lateral jsonb_object_keys(
  case when jsonb_typeof(s.profile_config::jsonb->'milestone_earned_at') = 'object'
       then s.profile_config::jsonb->'milestone_earned_at' else '{}'::jsonb end
) as earned(id)
on conflict do nothing;
