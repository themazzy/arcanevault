-- Applied to production on 2026-07-25 but never committed; recovered verbatim from
-- supabase_migrations.schema_migrations on 2026-12-16 so the local history matches.

alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (type = any (array['like', 'comment', 'follow', 'trade_proposal', 'milestone']));
