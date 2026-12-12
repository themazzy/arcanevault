-- Card-name searches need three characters, matching search_card_art.
--
-- A trigram index produces no candidates for a 1-2 character term, so
-- `name ilike '%so%'` scanned all ~40k oracle_cards rows and the `%`
-- similarity branch rechecked ~12k more: 12 ms for 'lightning', up to 5.6 s
-- for 'so'. Two of the four statement timeouts logged on 2026-12-11/12 were
-- search_deck_builder_cards. No MTG card name is shorter than three
-- characters, so the only thing lost is the in-between keystroke. Chosen by
-- Jan 2026-12-12 (docs/review-2026-12-12.md P2); the client mirrors it as
-- MIN_NAME_SEARCH_LENGTH in src/lib/cardSearch.js.
--
-- Both bodies are the live definitions with only the length check changed
-- (2 → 3). create or replace keeps the existing grants. No storage change.

create or replace function public.search_deck_builder_cards(
  search_term text,
  page_size integer default 41,
  page_offset integer default 0
)
returns setof oracle_cards
language plpgsql
stable
set search_path to 'public', 'extensions'
as $function$
declare
  v_raw     text := trim(coalesce(search_term, ''));
  v_pattern text;
  v_prefix  text;
  v_limit   int  := greatest(1, least(coalesce(page_size, 41), 51));
  v_offset  int  := greatest(0, coalesce(page_offset, 0));
begin
  if length(v_raw) < 3 then
    return;
  end if;

  v_pattern := '%' || replace(replace(replace(v_raw, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  v_prefix  :=        replace(replace(replace(v_raw, '\', '\\'), '%', '\%'), '_', '\_') || '%';

  return query
  with cand as (
    select oc.oracle_id from public.oracle_cards oc where oc.name ilike v_pattern
    union
    select oc.oracle_id from public.oracle_cards oc where oc.name % v_raw
    union
    select oc.oracle_id from public.oracle_cards oc
     where array_length(oc.face_names, 1) > 0
       and public.face_names_text(oc.face_names) ilike v_pattern
  )
  select oc.*
    from public.oracle_cards oc
    join cand c on c.oracle_id = oc.oracle_id
   where coalesce(oc.type_line, '') not ilike 'token%'
     and coalesce(oc.type_line, '') not ilike 'emblem%'
     and coalesce(oc.type_line, '') not ilike 'card%'
     and coalesce(oc.type_line, '') not ilike 'vanguard%'
     and coalesce(oc.type_line, '') not ilike 'scheme%'
     and coalesce(oc.type_line, '') not ilike 'ongoing scheme%'
     and coalesce(oc.type_line, '') not ilike 'plane %'
     and coalesce(oc.type_line, '') not ilike 'phenomenon%'
     and coalesce(oc.type_line, '') not ilike 'sticker%'
   order by (lower(oc.name) = lower(v_raw)) desc,
            (oc.name ilike v_prefix)        desc,
            similarity(oc.name, v_raw)      desc,
            oc.name                         asc
   limit v_limit
  offset v_offset;
end
$function$;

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
    where length(i.raw) >= 3 and oc.name ilike i.pattern
    union
    select oc.oracle_id from public.oracle_cards oc, input i
    where length(i.raw) >= 3 and oc.name % i.raw
    union
    select oc.oracle_id from public.oracle_cards oc, input i
    where length(i.raw) >= 3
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
