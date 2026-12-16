-- Applied to production on 2026-07-26 but never committed; recovered verbatim from
-- supabase_migrations.schema_migrations on 2026-12-16 so the local history matches.

create or replace function public.change_owned_card_printing(
  p_card_id uuid,
  p_new_print_id uuid,
  p_folder_id uuid default null,
  p_qty integer default null
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_src         cards%rowtype;
  v_target      cards%rowtype;
  v_has_target  boolean := false;
  v_folder_type text;
  v_place_qty   integer;
  v_move        integer;
  v_result_id   uuid;
  v_merged      boolean := false;
begin
  select * into v_src from cards where id = p_card_id for update;
  if not found then
    raise exception 'Owned card not found.' using errcode = 'P0002';
  end if;

  if p_new_print_id is null or not exists (select 1 from card_prints where id = p_new_print_id) then
    raise exception 'That printing could not be found.' using errcode = 'P0002';
  end if;

  if v_src.card_print_id = p_new_print_id then
    return jsonb_build_object('card_id', v_src.id, 'moved_qty', 0, 'merged', false, 'split', false);
  end if;

  if p_folder_id is not null then
    select type into v_folder_type from folders where id = p_folder_id;
    if v_folder_type = 'deck' then
      select qty into v_place_qty from deck_allocations where deck_id = p_folder_id and card_id = v_src.id;
    elsif v_folder_type is not null then
      select qty into v_place_qty from folder_cards where folder_id = p_folder_id and card_id = v_src.id;
    end if;
    if v_place_qty is null then
      p_folder_id := null;
      v_folder_type := null;
    end if;
  end if;

  v_move := least(greatest(coalesce(p_qty, v_place_qty, v_src.qty), 1), v_src.qty);

  select * into v_target from cards
   where user_id = v_src.user_id
     and card_print_id = p_new_print_id
     and foil is not distinct from v_src.foil
     and language is not distinct from v_src.language
     and condition is not distinct from v_src.condition
   for update;
  v_has_target := found;

  if v_has_target then
    if p_folder_id is null or not (
         (v_folder_type = 'deck' and exists (
            select 1 from deck_allocations where deck_id = p_folder_id and card_id = v_target.id))
      or (v_folder_type <> 'deck' and exists (
            select 1 from folder_cards where folder_id = p_folder_id and card_id = v_target.id))
    ) then
      raise exception 'You already own that printing somewhere else. Move those copies here first, or pick another printing.'
        using errcode = '23505';
    end if;
  end if;

  if not v_has_target and (p_folder_id is null or v_move >= v_src.qty) then
    update cards set card_print_id = p_new_print_id, updated_at = now() where id = v_src.id;
    return jsonb_build_object('card_id', v_src.id, 'moved_qty', v_src.qty, 'merged', false, 'split', false);
  end if;

  if v_has_target then
    update cards set qty = qty + v_move, updated_at = now() where id = v_target.id;
    v_result_id := v_target.id;
    v_merged := true;
  else
    insert into cards (user_id, card_print_id, qty, foil, language, condition, purchase_price, currency)
    values (v_src.user_id, p_new_print_id, v_move, v_src.foil, v_src.language, v_src.condition,
            v_src.purchase_price, v_src.currency)
    returning id into v_result_id;
  end if;

  update cards set qty = qty - v_move, updated_at = now() where id = v_src.id;

  if v_folder_type = 'deck' then
    update deck_allocations set qty = qty - v_move, updated_at = now()
     where deck_id = p_folder_id and card_id = v_src.id;
    delete from deck_allocations where deck_id = p_folder_id and card_id = v_src.id and qty <= 0;
    insert into deck_allocations (deck_id, user_id, card_id, qty)
    values (p_folder_id, v_src.user_id, v_result_id, v_move)
    on conflict (deck_id, card_id) do update
      set qty = deck_allocations.qty + excluded.qty, updated_at = now();
  else
    update folder_cards set qty = qty - v_move, updated_at = now()
     where folder_id = p_folder_id and card_id = v_src.id;
    delete from folder_cards where folder_id = p_folder_id and card_id = v_src.id and qty <= 0;
    insert into folder_cards (folder_id, card_id, qty)
    values (p_folder_id, v_result_id, v_move)
    on conflict (folder_id, card_id) do update
      set qty = folder_cards.qty + excluded.qty, updated_at = now();
  end if;

  delete from cards where id = v_src.id and qty <= 0;

  return jsonb_build_object('card_id', v_result_id, 'moved_qty', v_move, 'merged', v_merged, 'split', true);
end;
$$;

revoke execute on function public.change_owned_card_printing(uuid, uuid, uuid, integer) from anon;
grant execute on function public.change_owned_card_printing(uuid, uuid, uuid, integer) to authenticated;

notify pgrst, 'reload schema';
