-- One read-only health snapshot for the Health Check workflow.
--
-- The hourly workflow (.github/workflows/health-check.yml) calls this with the
-- service_role key and turns anything wrong into a failed run, which GitHub
-- emails to the owner. Everything here is something a failure would otherwise
-- hide until a user noticed:
--
--   db_bytes      the free plan turns the database read-only at 500 MB
--   cron          pg_cron runs that did not succeed in the last 25 h, and
--                 active jobs whose last start is overdue for their schedule
--   prices        newest card_prices snapshot and card_price_moves date, so a
--                 sync that "succeeds" without writing anything still shows
--   quotas        today's daily-write-quota buckets at >= 80% of their limit,
--                 the visible trace of someone hammering a public write path.
--                 Limits are read from the triggers' own arguments, so they
--                 stay defined in one place (bound_public_writes.sql). A hit
--                 rolls back its own increment, so n == limit means "hit".
--   signups_24h   a burst of new accounts is the usual signup-spam signature
--   push_errors   failed pg_net calls to send-push (pg_net keeps ~6 h)
--
-- No table, no writes, no per-user data leaves the function: quota rows are
-- reported as anon/user counts, never by account id. Cost is index lookups
-- plus a scan of cron.job_run_details for the last day.

create or replace function public.monitoring_status()
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $$
declare
  v_cron_failures jsonb;
  v_cron_overdue  jsonb;
  v_quotas        jsonb;
  v_push_errors   integer;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'job', j.jobname,
           'status', d.status,
           'start', d.start_time,
           'message', left(coalesce(d.return_message, ''), 200)
         ) order by d.start_time desc), '[]'::jsonb)
    into v_cron_failures
    from cron.job_run_details d
    join cron.job j on j.jobid = d.jobid
   where d.start_time > now() - interval '25 hours'
     and d.status not in ('succeeded', 'running', 'starting');

  -- Every job is daily or weekly today. A weekday field other than '*' marks
  -- weekly; allow an hour of slack on top of the period.
  select coalesce(jsonb_agg(jsonb_build_object('job', x.jobname, 'last_start', x.last_start)), '[]'::jsonb)
    into v_cron_overdue
    from (
      select j.jobname,
             (select max(d.start_time) from cron.job_run_details d where d.jobid = j.jobid) as last_start,
             case when split_part(j.schedule, ' ', 5) = '*' then interval '25 hours'
                  else interval '7 days 1 hour' end as period
        from cron.job j
       where j.active
    ) x
   where x.last_start is null or x.last_start < now() - x.period;

  select coalesce(jsonb_agg(jsonb_build_object(
           'bucket', q.bucket, 'who', q.who, 'n', q.n, 'limit', q.lim
         )), '[]'::jsonb)
    into v_quotas
    from (
      select w.bucket,
             case when w.actor = 'anon' then 'anon' else 'user' end as who,
             max(w.n) as n,
             max(case when w.actor = 'anon' then l.args[3] else l.args[2] end)::integer as lim
        from private.write_quota w
        join (
          select string_to_array(encode(t.tgargs, 'escape'), '\000') as args
            from pg_catalog.pg_trigger t
           where t.tgname like '%\_insert\_quota'
        ) l on l.args[1] = w.bucket
       where w.day = current_date
       group by 1, 2
    ) q
   where q.lim > 0 and q.n >= q.lim * 0.8;

  if to_regclass('net._http_response') is not null then
    execute $q$
      select count(*)::integer from net._http_response
       where created > now() - interval '25 hours'
         and (error_msg is not null or status_code not between 200 and 299)
    $q$ into v_push_errors;
  end if;

  return jsonb_build_object(
    'checked_at', now(),
    'db_bytes', pg_catalog.pg_database_size(current_database()),
    'cron_failures', v_cron_failures,
    'cron_overdue', v_cron_overdue,
    'prices_latest', (select max(snapshot_date) from public.card_prices),
    'moves_latest', (select max(move_date) from public.card_price_moves),
    'quotas', v_quotas,
    'signups_24h', (select count(*) from auth.users where created_at > now() - interval '24 hours'),
    'push_errors', v_push_errors
  );
end;
$$;

-- Revoking from PUBLIC also drops service_role, which is the only caller.
revoke execute on function public.monitoring_status() from public, anon, authenticated;
grant execute on function public.monitoring_status() to service_role;
