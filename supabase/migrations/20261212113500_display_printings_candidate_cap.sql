-- Price only the newest 60 printings of a name when picking its display copy.
--
-- get_deck_builder_display_printings priced EVERY English printing of each
-- requested name (one backward probe into card_prices_pkey per printing) and
-- took the cheapest. The five basics have 756-787 printings each, so any batch
-- containing them did ~3,850 probes before reaching the real cards: 8 names
-- with the basics ran 3.4 s warm and 9.8 s cold against the 8 s authenticated
-- statement timeout, and were 2 of the 4 timeouts logged on 2026-12-11/12.
-- Every caller swallows the error, so auto-fill and the build assistant just
-- showed unpriced cards.
--
-- Capping the candidates at the newest 60 cuts that batch to ~480 probes
-- (8.7x fewer). Only ~20 names have more than 60 English paper printings
-- (basics, a few tokens, Sol Ring, Command Tower, Arcane Signet, Swords,
-- Counterspell, Bolt, Evolving Wilds…), and for those the cheapest of the
-- newest 60 is still a sensible display copy. Everything else picks exactly
-- what it picked before. Chosen by Jan 2026-12-12 (docs/review-2026-12-12.md P1).
--
-- Body is the 20261207123444 definition with one change: the `chosen` lateral
-- reads from a capped subquery instead of card_prints directly. Size: no new
-- storage; card_prints_name_released_idx (name, released_at desc) serves the
-- subquery's order + limit.

create or replace function public.get_deck_builder_display_printings(
  card_names text[],
  price_source text default 'cardmarket_trend'::text
)
returns table(
  requested_name text, scryfall_id text, oracle_id text, name text, set_code text,
  collector_number text, lang text, image_uri text, art_crop_uri text,
  released_at date, selected_price numeric, selected_foil boolean
)
language sql
stable
set search_path to 'public'
as $function$
  with requested as (
    select
      min(trim(input.card_name)) as requested_name,
      min(input.ordinality) as ord
    from unnest(coalesce(card_names, '{}'::text[])) with ordinality
      as input(card_name, ordinality)
    where trim(coalesce(input.card_name, '')) <> ''
    group by lower(trim(input.card_name))
  ),
  resolved as (
    select
      requested.requested_name,
      requested.ord,
      coalesce(canonical.name, requested.requested_name) as canonical_name
    from requested
    left join lateral (
      select oc.name
      from public.oracle_cards oc
      where oc.name = requested.requested_name
         or oc.face_names @> array[requested.requested_name]
      order by
        (oc.name = requested.requested_name) desc,
        public.is_nonplayable_print_type(oc.type_line) asc,
        oc.name
      limit 1
    ) canonical on true
  )
  select
    resolved.requested_name,
    chosen.scryfall_id,
    chosen.oracle_id,
    chosen.name,
    chosen.set_code,
    chosen.collector_number,
    chosen.lang,
    chosen.image_uri,
    chosen.art_crop_uri,
    chosen.released_at,
    chosen.selected_price,
    case when chosen.selected_price is null then null else chosen.selected_foil end
  from resolved
  join lateral (
    select
      cp.scryfall_id,
      cp.oracle_id,
      cp.name,
      cp.set_code,
      cp.collector_number,
      cp.lang,
      cp.image_uri,
      cp.art_crop_uri,
      cp.released_at,
      finish.selected_price,
      finish.selected_foil
    from (
      -- The cap. Filters moved in here so the limit counts only eligible prints.
      select c.*
      from public.card_prints c
      where c.lang = 'en'
        and c.name = resolved.canonical_name
        and not public.is_nonplayable_print_type(c.type_line)
        and not c.digital
      order by c.released_at desc nulls last, c.created_at desc, c.scryfall_id asc
      limit 60
    ) cp
    left join lateral (
      select
        case price_source
          when 'tcgplayer_market'   then nullif(prices.price_regular_usd, 0)
          when 'cardkingdom_retail' then nullif(prices.price_regular_usd_ck, 0)
          when 'cardsphere'         then nullif(prices.price_regular_usd_cs, 0)
          else nullif(prices.price_regular_eur, 0)
        end as regular_price,
        case price_source
          when 'tcgplayer_market'   then nullif(prices.price_foil_usd, 0)
          when 'cardkingdom_retail' then nullif(prices.price_foil_usd_ck, 0)
          when 'cardsphere'         then nullif(prices.price_foil_usd_cs, 0)
          else nullif(prices.price_foil_eur, 0)
        end as foil_price
      from public.card_prices prices
      where prices.scryfall_id = cp.scryfall_id
      order by prices.snapshot_date desc
      limit 1
    ) latest_price on true
    cross join lateral (
      select
        least(latest_price.regular_price, latest_price.foil_price) as selected_price,
        -- Foil only wins when it exists AND is strictly cheaper (or is the only
        -- price we have). An exact tie goes to regular, as it did before.
        coalesce(
          latest_price.foil_price is not null
            and (latest_price.regular_price is null
                 or latest_price.foil_price < latest_price.regular_price),
          false
        ) as selected_foil
    ) finish
    order by
      (finish.selected_price is null) asc,
      finish.selected_price asc nulls last,
      finish.selected_foil asc,
      cp.released_at desc nulls last,
      cp.created_at desc,
      cp.scryfall_id asc
    limit 1
  ) chosen on true
  order by resolved.ord
$function$;

-- create or replace keeps existing grants; restated so the file stands alone.
revoke all on function public.get_deck_builder_display_printings(text[], text) from public;
grant execute on function public.get_deck_builder_display_printings(text[], text) to anon, authenticated;
