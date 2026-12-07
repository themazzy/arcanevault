-- More price sources: Card Kingdom and Cardsphere (from MTGJSON's daily
-- AllPricesToday, MIT licensed), plus MTGO tickets (Scryfall's `tix`, which the
-- sync already downloaded and dropped).
--
-- Card Kingdom and Cardsphere become selectable price sources; the buylist and
-- tix columns are comparison-only (card detail's Prices tab).
--
-- Size budget: card_prices holds two snapshot days (~210k rows, 76 MB with
-- indexes on 2026-12-07). Seven nullable numeric columns add at most ~6 bytes
-- each per row, ~9 MB with every value present and ~5 MB at real coverage;
-- the daily delete+insert roughly doubles that in churn space. No new index.
alter table public.card_prices
  add column if not exists price_regular_usd_ck      numeric(10,2),
  add column if not exists price_foil_usd_ck         numeric(10,2),
  add column if not exists price_buylist_usd_ck      numeric(10,2),
  add column if not exists price_buylist_foil_usd_ck numeric(10,2),
  add column if not exists price_regular_usd_cs      numeric(10,2),
  add column if not exists price_foil_usd_cs         numeric(10,2),
  add column if not exists price_tix                 numeric(10,2);

-- The deck builder's cheapest-printing pick prices by the user's source, so it
-- learns the two new selectable ones. Unknown sources still fall back to EUR.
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
    from public.card_prints cp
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
    where cp.lang = 'en'
      and cp.name = resolved.canonical_name
      and not public.is_nonplayable_print_type(cp.type_line)
      and not cp.digital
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

grant execute on function public.get_deck_builder_display_printings(text[], text) to anon, authenticated;
