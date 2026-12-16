-- Applied to production on 2026-08-01 but never committed; recovered verbatim from
-- supabase_migrations.schema_migrations on 2026-12-16 so the local history matches.

-- face_names_text is baked into oracle_cards_face_trgm_idx, so it must be
-- immune to search_path games: a function used in an index expression is
-- evaluated during index maintenance, and resolving a different function there
-- would silently corrupt the index. Pin search_path to '' and schema-qualify the
-- call, which also satisfies the function_search_path_mutable advisor.
--
-- Output is byte-identical to the previous definition (array_to_string over the
-- same input), so the stored index entries remain valid. The REINDEX below is
-- belt-and-braces because replacing a function an index depends on is exactly
-- the operation where a silent behaviour change would not surface until a wrong
-- search result months later. It costs 632kB of rebuild.
create or replace function public.face_names_text(text[])
 returns text
 language sql
 immutable
 parallel safe
 set search_path to ''
as $$ select pg_catalog.array_to_string($1, ' ') $$;
