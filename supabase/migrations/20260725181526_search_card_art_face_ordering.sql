-- Applied to production on 2026-07-25 but never committed; recovered verbatim from
-- supabase_migrations.schema_migrations on 2026-12-16 so the local history matches.

create or replace function public.search_card_art(
  search_term text,
  max_results integer default 24
)
returns table (
  scryfall_id text,
  card_name text,
  face_name text,
  face_index integer,
  set_code text,
  set_name text,
  collector_number text,
  artist text,
  art_crop_uri text,
  released_at date
)
language sql
stable
set search_path to 'public', 'extensions'
as $$
  with input as (
    select
      trim(coalesce(search_term, '')) as raw,
      '%' || replace(replace(replace(trim(coalesce(search_term, '')),
        '\', '\\'), '%', '\%'), '_', '\_') || '%' as pattern,
      replace(replace(replace(trim(coalesce(search_term, '')),
        '\', '\\'), '%', '\%'), '_', '\_') || '%' as prefix_pattern
  ),
  matched as (
    select
      p.scryfall_id,
      p.name,
      p.set_code,
      p.set_name,
      p.collector_number,
      p.artist,
      p.art_crop_uri,
      p.released_at,
      coalesce(p.illustration_id, p.scryfall_id) as art_key,
      p.card_faces -> 0 ->> 'name' as front_face_name,
      p.card_faces -> 1 ->> 'name' as back_face_name,
      p.card_faces -> 1 -> 'image_uris' ->> 'normal' as back_normal,
      case
        when lower(p.name) = lower(i.raw) then 0
        when lower(split_part(p.name, ' // ', 1)) = lower(i.raw) then 0
        when p.name ilike i.prefix_pattern then 1
        else 2
      end as relevance
    from public.card_prints p, input i
    where length(i.raw) >= 3
      and (p.lang = 'en' or p.lang is null)
      and p.art_crop_uri is not null
      and p.name ilike i.pattern
    order by relevance, p.released_at desc nulls last
    limit 400
  ),
  faces as (
    select
      m.scryfall_id,
      m.name as card_name,
      coalesce(nullif(m.front_face_name, ''), m.name) as face_name,
      0 as face_index,
      m.set_code, m.set_name, m.collector_number, m.artist,
      m.art_crop_uri,
      m.released_at,
      m.relevance,
      m.art_key as dedupe_key
    from matched m
    union all
    select
      m.scryfall_id,
      m.name as card_name,
      coalesce(nullif(m.back_face_name, ''), m.name) as face_name,
      1 as face_index,
      m.set_code, m.set_name, m.collector_number, m.artist,
      replace(m.back_normal, '/normal/', '/art_crop/') as art_crop_uri,
      m.released_at,
      m.relevance,
      m.art_key || ':back' as dedupe_key
    from matched m
    where m.back_normal is not null
  ),
  ranked as (
    select
      f.*,
      row_number() over (
        partition by f.dedupe_key
        order by f.relevance, f.released_at desc nulls last, f.scryfall_id
      ) as rn
    from faces f
  )
  select
    r.scryfall_id,
    r.card_name,
    r.face_name,
    r.face_index,
    r.set_code,
    r.set_name,
    r.collector_number,
    r.artist,
    r.art_crop_uri,
    r.released_at
  from ranked r
  where r.rn = 1
  order by r.relevance, r.released_at desc nulls last, r.card_name, r.scryfall_id, r.face_index
  limit greatest(1, least(coalesce(max_results, 24), 60));
$$;

grant execute on function public.search_card_art(text, integer) to anon, authenticated;

notify pgrst, 'reload schema';
