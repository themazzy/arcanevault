-- Applied to production on 2026-08-01 but never committed; recovered verbatim from
-- supabase_migrations.schema_migrations on 2026-12-16 so the local history matches.

-- auth.uid() bare in a USING clause is re-evaluated per row; wrapping it in a
-- scalar subquery makes Postgres hoist it to an InitPlan and evaluate it once.
-- Immaterial on a single-row PK lookup, but it is the house pattern and costs
-- nothing to get right.
drop policy if exists profile_stats_owner_select on public.profile_stats;
create policy profile_stats_owner_select on public.profile_stats
  for select to authenticated
  using (user_id = (select auth.uid()));
