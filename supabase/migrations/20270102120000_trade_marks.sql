-- Trade marks replace the protected "For Trade" binder.
--
-- The binder made "for trade" a place: to offer a card you had to move it out of
-- the binder or deck it physically lives in. A mark leaves every card where it is.
-- Two scopes and one override, all read by private.trade_have_rows():
--
--   * a binder/deck: folders.for_trade — everything in it, now and later;
--   * everything:    user_settings.trade_all;
--   * a copy:        folder_cards.trade_qty / deck_allocations.trade_qty. NULL
--                    follows the scopes above; a number overrides them for that
--                    placement: 2 offers two copies of an unmarked binder, and 0
--                    excludes a card from a marked one. Clamped to qty at read
--                    time, so a later qty drop never needs a write here.
--
-- A card row's offered quantity is the sum over its placements, capped at
-- cards.qty. Notes stay per placement (folder_cards.trade_note already existed)
-- and are joined per card row.
--
-- Size budget: two booleans with constant defaults and nullable columns are
-- catalog-only additions (no table rewrite); an updated row grows by <= 8 bytes.
-- Measured 2027-01-02: 11 trade binders, 2 with cards (131 placements, 145
-- copies, 0 notes), 1 open trade post, 0 proposals.

alter table public.folders
  add column if not exists for_trade boolean not null default false;

alter table public.user_settings
  add column if not exists trade_all boolean not null default false;

alter table public.folder_cards
  add column if not exists trade_qty integer;
alter table public.folder_cards
  drop constraint if exists folder_cards_trade_check;
alter table public.folder_cards
  add constraint folder_cards_trade_check
  check ((trade_qty is null or trade_qty between 0 and 100000)
         and (trade_note is null or char_length(trade_note) <= 500));

alter table public.deck_allocations
  add column if not exists trade_qty integer,
  add column if not exists trade_note text;
alter table public.deck_allocations
  drop constraint if exists deck_allocations_trade_check;
alter table public.deck_allocations
  add constraint deck_allocations_trade_check
  check ((trade_qty is null or trade_qty between 0 and 100000)
         and (trade_note is null or char_length(trade_note) <= 500));

-- The deck view carries the copy-level mark so a collection deck can badge it.
-- Appended last: create or replace view can only add columns at the end.
create or replace view public.deck_allocations_view
with (security_invoker = true) as
 SELECT da.id,
    da.deck_id,
    da.user_id,
    da.card_id,
    da.qty,
    da.created_at,
    da.updated_at,
    c.card_print_id,
    cp.scryfall_id,
    cp.name,
    cp.set_code,
    cp.collector_number,
    c.foil,
    c.condition,
    c.language,
    cp.type_line,
    cp.mana_cost,
    cp.cmc,
    cp.color_identity,
    cp.image_uri,
    cp.art_crop_uri,
    cp.attraction_lights,
        CASE
            WHEN cp.type_line ~* '\mAttraction\M'::text THEN 'attraction'::text
            ELSE 'main'::text
        END AS board,
    da.trade_qty
   FROM deck_allocations da
     JOIN cards c ON c.id = da.card_id
     JOIN card_prints cp ON cp.id = c.card_print_id;

-- One row per owned card that is offered: how many copies, and the notes of
-- its placements. The single definition both the public post and the owner's
-- own view read, so they can never disagree.
create or replace function private.trade_have_rows(p_uid uuid)
returns table (card_id uuid, qty integer, note text)
language sql
stable
security definer
set search_path = public
as $$
  with s as (
    select coalesce((select us.trade_all from user_settings us where us.user_id = p_uid), false) as all_
  ),
  pl as (
    select fc.card_id,
           case when fc.trade_qty is not null then least(fc.trade_qty, fc.qty)
                when f.for_trade or s.all_ then fc.qty else 0 end as tq,
           nullif(btrim(fc.trade_note), '') as note
    from folder_cards fc
    join folders f on f.id = fc.folder_id
    cross join s
    where f.user_id = p_uid and f.type = 'binder'
    union all
    select da.card_id,
           case when da.trade_qty is not null then least(da.trade_qty, da.qty)
                when f.for_trade or s.all_ then da.qty else 0 end,
           nullif(btrim(da.trade_note), '')
    from deck_allocations da
    join folders f on f.id = da.deck_id
    cross join s
    where da.user_id = p_uid and f.type = 'deck'
  ),
  agg as (
    select pl.card_id, sum(pl.tq)::integer as tq, string_agg(distinct pl.note, ' · ') as note
    from pl
    group by pl.card_id
  )
  select c.id, least(c.qty, a.tq)::integer, a.note
  from cards c
  join agg a on a.card_id = c.id
  where c.user_id = p_uid
    and a.tq > 0
    and c.qty > 0;
$$;

revoke all on function private.trade_have_rows(uuid) from public, anon, authenticated;

-- A whole collection can be offered now, so the post is capped: the largest
-- collection (12.5k rows) took 3.5-9 s and 3.5 MB as one uncapped list with
-- prices. The first HAVES_LIMIT (1000) by name come back with haves_total, and
-- p_query narrows by card name across all of them. Prices are joined for the
-- returned page only.
drop function if exists public.get_trade_post(text);

create or replace function public.get_trade_post(p_username text, p_query text default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
set statement_timeout to '15s'
as $function$
declare
  v_uid uuid; v_open boolean; v_nick text; v_accent text;
  v_wants_json jsonb; v_want_ids uuid[]; v_haves jsonb; v_wants jsonb;
  v_total integer; v_pattern text;
  c_limit constant integer := 1000;
begin
  select user_id, trade_open, nickname, profile_accent, trade_wants
    into v_uid, v_open, v_nick, v_accent, v_wants_json
  from user_settings where lower(nickname) = lower(p_username) limit 1;
  if v_uid is null then return null; end if;
  if not coalesce(v_open, false) then
    return jsonb_build_object('open', false, 'nickname', v_nick);
  end if;

  v_pattern := nullif(btrim(left(coalesce(p_query, ''), 100)), '');
  if v_pattern is not null then
    v_pattern := '%' || replace(replace(replace(v_pattern, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;

  select coalesce(array_agg(f.id), '{}') into v_want_ids
  from folders f
  where f.user_id = v_uid and f.type = 'list'
    and f.id::text in (select jsonb_array_elements_text(coalesce(v_wants_json, '[]'::jsonb)));

  with offered as (
    select h.qty, h.note, c.foil, cp.name, cp.set_code, cp.collector_number, cp.image_uri, cp.scryfall_id
    from private.trade_have_rows(v_uid) h
    join cards c on c.id = h.card_id
    join card_prints cp on cp.id = c.card_print_id
    where v_pattern is null or cp.name ilike v_pattern
  ),
  page as (
    select o.*, count(*) over () as total
    from offered o
    order by o.name, o.set_code, o.collector_number, o.foil
    limit c_limit
  )
  select coalesce(max(p.total), 0)::integer,
         coalesce(jsonb_agg(jsonb_build_object(
           'name', p.name, 'set_code', p.set_code, 'collector_number', p.collector_number,
           'image_uri', p.image_uri, 'scryfall_id', p.scryfall_id, 'foil', p.foil, 'qty', p.qty,
           'note', p.note,
           'price', case when p.foil then coalesce(pr.price_foil_eur, pr.price_regular_eur)
                         else coalesce(pr.price_regular_eur, pr.price_foil_eur) end
         ) order by p.name, p.set_code, p.collector_number, p.foil), '[]'::jsonb)
    into v_total, v_haves
  from page p
  left join card_prices pr on pr.scryfall_id = p.scryfall_id and pr.snapshot_date = current_date;

  select coalesce(jsonb_agg(jsonb_build_object(
           'name', cp.name, 'set_code', cp.set_code, 'collector_number', cp.collector_number,
           'image_uri', cp.image_uri, 'scryfall_id', cp.scryfall_id, 'foil', li.foil, 'qty', li.qty
         ) order by cp.name), '[]'::jsonb) into v_wants
  from list_items li
  join card_prints cp on cp.id = li.card_print_id
  where li.folder_id = any(v_want_ids);

  return jsonb_build_object('open', true, 'nickname', v_nick, 'accent', coalesce(v_accent, ''),
    'haves', coalesce(v_haves, '[]'::jsonb), 'haves_total', coalesce(v_total, 0),
    'haves_limit', c_limit, 'query', coalesce(btrim(p_query), ''),
    'wants', coalesce(v_wants, '[]'::jsonb));
end;
$function$;

revoke all on function public.get_trade_post(text, text) from public;
grant execute on function public.get_trade_post(text, text) to anon, authenticated;

-- The caller's own offered cards, with card ids so the trade post setup can
-- edit notes. Same rows the public post shows.
create or replace function public.get_my_trade_haves()
returns table (card_id uuid, qty integer, note text)
language sql
stable
security definer
set search_path = public
set statement_timeout to '15s'
as $$
  select h.card_id, h.qty, h.note
  from private.trade_have_rows((select auth.uid())) h
  where (select auth.uid()) is not null;
$$;

revoke all on function public.get_my_trade_haves() from public, anon;
grant execute on function public.get_my_trade_haves() to authenticated;

-- Sets copy overrides from a selection in one round trip: [{f: folder id,
-- c: card id, q: copies offered}]. q null = follow the binder/deck/collection
-- mark, 0 = exclude, n = offer n. Runs as the caller, so RLS scopes every row to
-- their own placements; q is clamped to the placement's qty. (least() skips a
-- null, so a null q is written as null explicitly.)
create or replace function public.set_trade_marks(p_marks jsonb)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare v_fc integer; v_da integer;
begin
  if jsonb_typeof(p_marks) is distinct from 'array' then
    raise exception 'Marks must be a list.';
  end if;
  if jsonb_array_length(p_marks) > 5000 then
    raise exception 'Mark at most 5000 cards at a time.';
  end if;

  with m as (
    select distinct on (x.f, x.c) x.f, x.c, case when x.q is null then null else greatest(x.q, 0) end as q
    from jsonb_to_recordset(p_marks) as x(f uuid, c uuid, q integer)
    where x.f is not null and x.c is not null
  )
  update folder_cards fc set trade_qty = case when m.q is null then null else least(m.q, fc.qty) end
  from m
  where fc.folder_id = m.f and fc.card_id = m.c and fc.trade_qty is distinct from (case when m.q is null then null else least(m.q, fc.qty) end);
  get diagnostics v_fc = row_count;

  with m as (
    select distinct on (x.f, x.c) x.f, x.c, case when x.q is null then null else greatest(x.q, 0) end as q
    from jsonb_to_recordset(p_marks) as x(f uuid, c uuid, q integer)
    where x.f is not null and x.c is not null
  )
  update deck_allocations da set trade_qty = case when m.q is null then null else least(m.q, da.qty) end
  from m
  where da.deck_id = m.f and da.card_id = m.c and da.trade_qty is distinct from (case when m.q is null then null else least(m.q, da.qty) end);
  get diagnostics v_da = row_count;

  return v_fc + v_da;
end;
$$;

revoke all on function public.set_trade_marks(jsonb) from public, anon;
grant execute on function public.set_trade_marks(jsonb) to authenticated;

-- Turns a binder/deck mark (p_folder_id) or the whole-collection mark
-- (p_folder_id null) on or off. Turning one on drops the positive copy counts
-- inside it, which the scope now covers, so "mark all" really offers all;
-- exclusions (0) are kept. Runs as the caller under RLS.
create or replace function public.set_trade_scope(p_folder_id uuid, p_on boolean)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare v_uid uuid := (select auth.uid()); v_type text;
begin
  if v_uid is null then raise exception 'Sign in to mark cards for trade.'; end if;

  if p_folder_id is null then
    update user_settings set trade_all = coalesce(p_on, false) where user_id = v_uid;
    if coalesce(p_on, false) then
      update folder_cards fc set trade_qty = null
      from folders f
      where f.id = fc.folder_id and f.user_id = v_uid and fc.trade_qty > 0;
      update deck_allocations set trade_qty = null where user_id = v_uid and trade_qty > 0;
    end if;
    return;
  end if;

  select type into v_type from folders
  where id = p_folder_id and user_id = v_uid and type in ('binder', 'deck');
  if v_type is null then raise exception 'Only your binders and decks can be marked for trade.'; end if;

  update folders set for_trade = coalesce(p_on, false) where id = p_folder_id;
  if coalesce(p_on, false) then
    if v_type = 'deck' then
      update deck_allocations set trade_qty = null where deck_id = p_folder_id and trade_qty > 0;
    else
      update folder_cards set trade_qty = null where folder_id = p_folder_id and trade_qty > 0;
    end if;
  end if;
end;
$$;

revoke all on function public.set_trade_scope(uuid, boolean) from public, anon;
grant execute on function public.set_trade_scope(uuid, boolean) to authenticated;

-- Existing For Trade binders all become ordinary binders (Jan, 2027-01-02):
-- renameable, deletable, nothing deleted. One that holds cards keeps them
-- listed by being marked for trade, so a live trade post doesn't empty; an
-- empty one (created automatically on a first visit to Trading) is left
-- unmarked, so it doesn't start offering whatever is put in it later.
update public.folders f
set for_trade = exists (select 1 from public.folder_cards fc where fc.folder_id = f.id),
    description = nullif(
      (public.safe_jsonb(f.description) - 'isTradeBinder')::text, '{}')
where f.type = 'binder'
  and (public.safe_jsonb(f.description) ->> 'isTradeBinder') = 'true';
