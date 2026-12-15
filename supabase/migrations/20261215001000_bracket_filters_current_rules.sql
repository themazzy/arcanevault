-- Bracket filters and public projections only trust numbers stamped with the
-- current Commander Brackets rules.
--
-- A deck description's `bracket` was, until 2026-12-14, an estimate or pick
-- under the February rules, where 4 meant "Optimized". The December rules
-- reuse the numbers with different meanings (4 = High-Power, up to 6 Game
-- Changers and 3 Permanent Fast Mana), and set_deck_bracket_state now stamps
-- every number it mirrors with `bracketRules`. On 2026-12-15 none of the 375
-- deck descriptions that carried a bracket had a stamp yet: each one is
-- re-estimated the next time its owner opens the deck index.
--
-- get_community_decks: a new trailing p_bracket_rules. When given, the bracket
-- filter matches only descriptions stamped with that rules id, so an old B4
-- Optimized deck no longer turns up under "B4 High-Power". Left null (bundles
-- built before this change) it behaves exactly as before. The filter still
-- runs before 'total', offset and limit.
--
-- get_public_decks: also returns bracket_rules and bracket_manual, so the
-- profile can show only current numbers and say who set them.
--
-- The signature gains a parameter, so the 10-arg version has to go rather than
-- be left behind as an overload PostgREST could resolve to.
drop function if exists public.get_community_decks(text, text, text[], text, int, text[], text, int, int, int);

create or replace function public.get_community_decks(
  p_search      text    default null,
  p_format      text    default null,
  p_colors      text[]  default null,
  p_color_mode  text    default 'includes',
  p_bracket     int     default null,
  p_tags        text[]  default null,
  p_sort        text    default 'recent',
  p_limit       int     default 24,
  p_offset      int     default 0,
  p_recent_days int     default null,
  p_bracket_rules text  default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_result jsonb;
  v_limit  int  := least(greatest(coalesce(p_limit, 24), 1), 48);
  v_offset int  := greatest(coalesce(p_offset, 0), 0);
  v_search text := nullif(btrim(coalesce(p_search, '')), '');
  -- Window used for RANKING. Always applied, so the trending sort is
  -- time-aware even when the caller does not ask for filtering.
  v_days   int  := least(greatest(coalesce(p_recent_days, 30), 1), 365);
  -- Window used for FILTERING. Only when the caller explicitly asked.
  v_recent_only boolean := p_recent_days is not null;
  v_since  timestamptz;
begin
  v_since := now() - make_interval(days => v_days);

  with base as (
    select
      f.id, f.name, f.user_id, f.updated_at, f.deck_modified_at, f.created_at, f.type,
      meta,
      (
        meta
        - 'sync_state'
        - 'last_sync_at'
        - 'last_sync_snapshot'
        - 'unsynced_builder'
        - 'unsynced_collection'
      )::text as description,
      coalesce(meta->>'format', 'commander') as format,
      coalesce((
        select array_agg(tg order by tg)
        from jsonb_array_elements_text(
          case when jsonb_typeof(meta->'tags') = 'array' then meta->'tags' else '[]'::jsonb end
        ) tg
      ), '{}'::text[]) as tags,
      (select count(*)::int from public.deck_likes    dl  where dl.deck_id  = f.id) as like_count,
      -- Likes inside the window: what "trending" actually means.
      (
        select count(*)::int from public.deck_likes dl
        where dl.deck_id = f.id and dl.created_at >= v_since
      ) as recent_like_count,
      (select count(*)::int from public.deck_comments dc2 where dc2.deck_id = f.id) as comment_count,
      case f.type
        when 'builder_deck' then (
          select coalesce(sum(dc.qty),0)::int from deck_cards dc where dc.deck_id = f.id
        )
        else (
          select coalesce(sum(da.qty),0)::int from deck_allocations da where da.deck_id = f.id
        )
      end as card_count,
      -- Cached rollup, maintained by refresh_deck_rollups. Replaces the
      -- per-card card_prints union this function used to run per deck.
      coalesce(f.deck_color_identity, '{}'::text[]) as colors
    from folders f
    cross join lateral public.safe_jsonb(f.description) meta
    where f.type in ('builder_deck', 'deck')
      and meta->>'is_public' = 'true'
      and not (
        f.type = 'deck'
        and meta->>'linked_builder_id' is not null
        and meta->>'linked_builder_id' != ''
      )
  ),
  filtered as (
    select b.*,
      case when cardinality(b.colors) = 0 then array['C']::text[] else b.colors end as norm_colors
    from base b
    where
      (v_search is null
        or b.name ilike '%' || v_search || '%'
        or coalesce(b.meta->>'commanderName', '') ilike '%' || v_search || '%'
        or exists (
          select 1 from jsonb_array_elements(
            case when jsonb_typeof(b.meta->'commanders') = 'array' then b.meta->'commanders' else '[]'::jsonb end
          ) cm where cm->>'name' ilike '%' || v_search || '%'
        )
        or exists (
          select 1 from jsonb_array_elements_text(
            case when jsonb_typeof(b.meta->'tags') = 'array' then b.meta->'tags' else '[]'::jsonb end
          ) tg where tg ilike '%' || v_search || '%'
        ))
      and (p_format is null or p_format = 'all' or b.format = p_format)
      -- Only numbers stamped with the caller's rules id, when it passes one.
      and (p_bracket is null
        or (b.meta->>'bracket' ~ '^[0-9]+$' and (b.meta->>'bracket')::int = p_bracket
            and (p_bracket_rules is null or b.meta->>'bracketRules' = p_bracket_rules)))
      and (p_tags is null or cardinality(p_tags) = 0 or b.tags @> p_tags)
      -- Applied here, before the limit and before 'total', so a caller asking
      -- for a fixed number of trending decks gets that many whenever they exist.
      and (not v_recent_only or b.recent_like_count > 0)
  ),
  color_filtered as (
    select fl.* from filtered fl
    where p_colors is null or cardinality(p_colors) = 0
      or case coalesce(p_color_mode, 'includes')
           when 'exact'   then fl.norm_colors @> p_colors and fl.norm_colors <@ p_colors
           when 'at_most' then fl.norm_colors <@ p_colors
           else                fl.norm_colors @> p_colors
         end
  ),
  page as (
    select cf.*,
      row_number() over (
        order by
          -- Recent likes first, all-time likes only as the tiebreak.
          case when p_sort = 'trending'  then cf.recent_like_count end desc nulls last,
          case when p_sort = 'trending'  then cf.like_count        end desc nulls last,
          case when p_sort = 'commented' then cf.comment_count     end desc nulls last,
          case when p_sort = 'name'      then cf.name              end asc,
          case when p_sort = 'created'   then cf.created_at        end desc,
          -- Meaningful deck recency, NOT folders.updated_at: the latter moves
          -- on metadata backfills, cover-art caching and rollup refreshes.
          cf.deck_modified_at desc
      ) as rn
    from color_filtered cf
  )
  select jsonb_build_object(
    'total', (select count(*) from color_filtered),
    'tags', coalesce((
      select jsonb_agg(t order by t)
      from (select distinct unnest(b.tags) as t from base b) tag_list
      where t is not null and btrim(t) <> ''
    ), '[]'::jsonb),
    'decks', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id',                p.id,
          'name',              p.name,
          'user_id',           p.user_id,
          'updated_at',        p.updated_at,
          'deck_modified_at',  p.deck_modified_at,
          'created_at',        p.created_at,
          'type',              p.type,
          'description',       p.description,
          'like_count',        p.like_count,
          'recent_like_count', p.recent_like_count,
          'comment_count',     p.comment_count,
          'card_count',        p.card_count,
          'deck_color_identity',
            case when cardinality(p.colors) = 0 then null else to_jsonb(p.colors) end
        )
        order by p.rn
      )
      from page p
      where p.rn > v_offset and p.rn <= v_offset + v_limit
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$function$;

revoke execute on function public.get_community_decks(text, text, text[], text, int, text[], text, int, int, int, text) from public;
grant execute on function public.get_community_decks(text, text, text[], text, int, text[], text, int, int, int, text) to anon, authenticated;

create or replace function public.get_public_decks(p_username text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_user_id uuid;
  v_result  jsonb;
begin
  select user_id into v_user_id
  from user_settings
  where lower(nickname) = lower(p_username)
  limit 1;

  if v_user_id is null then
    return '[]'::jsonb;
  end if;

  select jsonb_agg(
    jsonb_build_object(
      'id',                    f.id,
      'name',                  f.name,
      'type',                  f.type,
      -- Rollup column first; the subquery only runs for a deck whose trigger has
      -- never fired (pre-rollup rows).
      'card_count',            coalesce(
                                 f.deck_card_count,
                                 case f.type
                                   when 'builder_deck' then (
                                     select coalesce(sum(dc.qty), 0)
                                     from deck_cards dc where dc.deck_id = f.id
                                   )
                                   else (
                                     select coalesce(sum(da.qty), 0)
                                     from deck_allocations da where da.deck_id = f.id
                                   )
                                 end
                               ),
      'commander_name',        meta->>'commanderName',
      'commander_scryfall_id', meta->>'commanderScryfallId',
      'commanders',            meta->'commanders',
      'color_identity',        coalesce(meta->'commanderColorIdentity',
                                        to_jsonb(f.deck_color_identity)),
      'format',                meta->>'format',
      'bracket',               meta->'bracket',
      'bracket_rules',         meta->>'bracketRules',
      'bracket_manual',        coalesce(meta->'bracketManual' = 'true'::jsonb, false),
      'cover_art_uri',         coalesce(
                                 meta->>'coverArtUri',
                                 -- Scryfall art_crop URLs are derivable from the
                                 -- id, so a known commander needs no lookup.
                                 case
                                   when meta->>'commanderScryfallId' is not null then
                                     'https://cards.scryfall.io/art_crop/front/'
                                       || left(meta->>'commanderScryfallId', 1) || '/'
                                       || substr(meta->>'commanderScryfallId', 2, 1) || '/'
                                       || (meta->>'commanderScryfallId') || '.jpg'
                                 end,
                                 -- Last resort: find the commander. CASE keeps
                                 -- this subquery unevaluated for every deck that
                                 -- resolved above.
                                 case
                                   when meta->>'coverArtUri' is null
                                    and meta->>'commanderScryfallId' is null
                                    and meta->'commanders' is null
                                   then (
                                     select coalesce(c.art_crop_uri, c.image_uri)
                                     from (
                                       select dcv.art_crop_uri, dcv.image_uri
                                       from deck_cards_view dcv
                                       where dcv.deck_id = f.id and dcv.is_commander
                                       union all
                                       select dav.art_crop_uri, dav.image_uri
                                       from deck_allocations_view dav
                                       where dav.deck_id = f.id
                                         and lower(dav.name) = lower(coalesce(meta->>'commanderName', ''))
                                     ) c
                                     limit 1
                                   )
                                 end
                               ),
      'deck_description',      meta->>'deckDescription',
      'tags',                  coalesce(meta->'tags', '[]'::jsonb)
    )
    order by f.created_at desc
  ) into v_result
  from folders f
  cross join lateral public.safe_jsonb(f.description) meta
  where f.user_id = v_user_id
    and f.type in ('deck', 'builder_deck')
    and meta->>'is_public' = 'true'
    and not (
      f.type = 'deck'
      and meta->>'linked_builder_id' is not null
      and meta->>'linked_builder_id' != ''
    )
  limit 100;

  return coalesce(v_result, '[]'::jsonb);
end;
$function$;

notify pgrst, 'reload schema';
