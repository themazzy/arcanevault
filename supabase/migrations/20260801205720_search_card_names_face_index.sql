-- Applied to production on 2026-08-01 but never committed; recovered verbatim from
-- supabase_migrations.schema_migrations on 2026-12-16 so the local history matches.

create or replace function public.face_names_text(text[])
 returns text language sql immutable parallel safe
as $$ select array_to_string($1, ' ') $$;

create index if not exists oracle_cards_face_trgm_idx on public.oracle_cards
  using gin (public.face_names_text(face_names) extensions.gin_trgm_ops)
  where array_length(face_names, 1) > 0;

create or replace function public.search_card_names(search_term text, max_results integer default 20)
 returns setof oracle_cards
 language sql
 stable
 set search_path to 'public', 'extensions'
as $function$
  with input as (
    select
      trim(coalesce(search_term, '')) as raw,
      '%' || replace(replace(replace(trim(coalesce(search_term, '')),
        '\', '\\'), '%', '\%'), '_', '\_') || '%' as pattern,
      replace(replace(replace(trim(coalesce(search_term, '')),
        '\', '\\'), '%', '\%'), '_', '\_') || '%' as prefix_pattern
  ),
  candidates as (
    select oc.oracle_id from public.oracle_cards oc, input i
    where length(i.raw) >= 2 and oc.name ilike i.pattern
    union
    select oc.oracle_id from public.oracle_cards oc, input i
    where length(i.raw) >= 2 and oc.name % i.raw
    union
    select oc.oracle_id from public.oracle_cards oc, input i
    where length(i.raw) >= 2
      and array_length(oc.face_names, 1) > 0
      and public.face_names_text(oc.face_names) ilike i.pattern
      and exists (select 1 from unnest(oc.face_names) fn where fn ilike i.pattern)
  )
  select oc.*
  from public.oracle_cards oc
  join candidates c on c.oracle_id = oc.oracle_id
  cross join input i
  where coalesce(oc.type_line, '') not ilike 'token%'
    and coalesce(oc.type_line, '') not ilike 'emblem%'
    and coalesce(oc.type_line, '') not ilike 'card%'
    and coalesce(oc.type_line, '') not ilike 'vanguard%'
    and coalesce(oc.type_line, '') not ilike 'scheme%'
    and coalesce(oc.type_line, '') not ilike 'ongoing scheme%'
    and coalesce(oc.type_line, '') not ilike 'plane %'
    and coalesce(oc.type_line, '') not ilike 'phenomenon%'
    and coalesce(oc.type_line, '') not ilike 'sticker%'
  order by
    (lower(oc.name) = lower(i.raw)) desc,
    (oc.name ilike i.prefix_pattern) desc,
    similarity(oc.name, i.raw) desc,
    oc.name asc
  limit greatest(1, least(coalesce(max_results, 20), 50))
$function$;

drop function if exists public.search_card_names_v3(text, integer);

notify pgrst, 'reload schema';
