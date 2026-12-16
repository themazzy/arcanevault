-- Applied to production on 2026-07-26 but never committed; recovered verbatim from
-- supabase_migrations.schema_migrations on 2026-12-16 so the local history matches.

create or replace function public.safe_uuid(p_text text)
returns uuid
language plpgsql
immutable
strict
set search_path to ''
as $$
begin
  return p_text::uuid;
exception when others then
  return null;
end;
$$;

notify pgrst, 'reload schema';
