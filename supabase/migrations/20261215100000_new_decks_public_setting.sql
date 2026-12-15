-- "Make new decks public": an opt-in account setting, off by default.
--
-- user_settings.new_decks_public: when true, the app stamps is_public into the
-- description of every deck the user creates or copies (src/lib/newDeckVisibility.js).
-- Existing decks are never changed. A boolean with a constant default is a
-- metadata-only column add in Postgres 11+: no table rewrite, ~1 byte a row.
--
-- get_community_decks: also hides public decks with no cards. With the setting
-- on, a deck is listed from the moment it exists, while it is still empty.
-- Measured 2026-12-15: the browser lists 119 decks before and after this
-- filter, so nothing listed today disappears.
--
-- The function body is the one 20261215001000_bracket_filters_current_rules
-- (PR #4) put in production, plus the one emptiness predicate. Production
-- already has this 11-argument signature, so there it is a plain replace. On a
-- replay where #4's migration is not in the history yet, the 10-argument
-- version from 20260903103000 still exists and would become an ambiguous
-- overload for PostgREST, so drop it first, exactly as #4 does. A no-op in
-- production.

alter table public.user_settings
  add column if not exists new_decks_public boolean not null default false;

comment on column public.user_settings.new_decks_public is
  'New and copied decks start public (is_public in the folder description). Off by default; existing decks are never changed.';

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
      -- An empty deck is not a deck to browse. With "Make new decks public" on,
      -- a deck is public from the moment it is created, before any card is in
      -- it. Same source per type as card_count above (deck_cards for a builder
      -- deck, deck_allocations for a collection deck), not the deck_card_count
      -- rollup: that prefers leftover deck_cards rows on a collection deck, so
      -- it can stay positive after the last allocation is gone and the tile
      -- would read "0 cards". Here, before 'tags' and 'total', so neither
      -- counts a deck the page will not show.
      and case f.type
        when 'builder_deck' then exists (
          select 1 from deck_cards dc where dc.deck_id = f.id and dc.qty > 0
        )
        else exists (
          select 1 from deck_allocations da where da.deck_id = f.id and da.qty > 0
        )
      end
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
