-- Trade post prices follow the post owner's own price source (Jan, 2027-01-02):
-- the cards on the post are theirs, so they are valued the way the owner values
-- them. get_trade_post now returns the owner's user_settings.price_source; the
-- client reprices the shown cards from card_prices in that source. The old
-- Cardmarket-only `price` field stays for bundles still open in a tab.
-- Same signature and grants as 20270102120000_trade_marks.sql; body otherwise unchanged.

create or replace function public.get_trade_post(p_username text, p_query text default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
set statement_timeout to '15s'
as $function$
declare
  v_uid uuid; v_open boolean; v_nick text; v_accent text; v_source text;
  v_wants_json jsonb; v_want_ids uuid[]; v_haves jsonb; v_wants jsonb;
  v_total integer; v_pattern text;
  c_limit constant integer := 1000;
begin
  select user_id, trade_open, nickname, profile_accent, trade_wants, price_source
    into v_uid, v_open, v_nick, v_accent, v_wants_json, v_source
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
    'price_source', coalesce(nullif(v_source, ''), 'cardmarket_trend'),
    'haves', coalesce(v_haves, '[]'::jsonb), 'haves_total', coalesce(v_total, 0),
    'haves_limit', c_limit, 'query', coalesce(btrim(p_query), ''),
    'wants', coalesce(v_wants, '[]'::jsonb));
end;
$function$;

revoke all on function public.get_trade_post(text, text) from public;
grant execute on function public.get_trade_post(text, text) to anon, authenticated;

notify pgrst, 'reload schema';
