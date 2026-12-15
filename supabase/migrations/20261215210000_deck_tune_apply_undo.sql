-- Tune deck, in place (section 9 of the bracket update).
--
-- Until now Tune only ever wrote a new private copy. This lets the owner of a
-- builder deck apply the reviewed swaps to the deck itself, in one
-- transaction, and take them back once.
--
--   apply_deck_tune(deck, op_id, cuts, adds, summary)
--     cuts  [{ id, qty, expected_qty }]  copies to take out of a main-board row;
--           the row must still hold expected_qty copies, or nothing happens
--     adds  [{ card_print_id, foil, qty, category }]  copies to add to the main
--           board; a row of that printing and finish gains copies, otherwise a
--           new row is inserted (in the named category, created if missing)
--   undo_deck_tune(deck)
--     restores exactly the rows the last apply touched, with their original
--     ids, quantities and categories, as long as the deck has not been edited
--     since (compared by a digest of every deck_cards row)
--   deck_tune_undo_status(deck) -> { applied_at, summary, available } or null
--
-- The undo record is one row per deck, replaced by the next apply and deleted
-- by undo. A record whose deck has since been edited stays until then, but
-- reports available = false and undo refuses it.
--
-- Size: one row per builder deck that has ever applied a tune. A journal holds
-- the full rows a tune removed (~300 bytes each) plus ids and quantities of the
-- rest, so ~2-10 KB for a 5-30 swap tune, capped at 64 KB by a CHECK. Never
-- rewritten except by another apply or an undo.
--
-- Refusals raise P0001 with the message 'deck_changed' (or P0002
-- 'nothing_to_undo') and a readable hint. Not 40001: that is a serialization
-- failure, which clients and PostgREST may treat as safe to retry.
--
-- Linked pairs: only the builder deck's deck_cards change. The builder's sync
-- review diffs the builder list against the collection deck on every change,
-- so the pair shows as out of sync and the owner settles physical cards there.

create table public.deck_tune_undo (
  deck_id      uuid primary key references public.folders(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  op_id        uuid not null,
  applied_at   timestamptz not null default now(),
  after_digest text not null check (char_length(after_digest) <= 64),
  summary      text not null default '' check (char_length(summary) <= 300),
  journal      jsonb not null check (pg_column_size(journal) <= 65536)
);

create index deck_tune_undo_user_idx on public.deck_tune_undo (user_id);

-- No client policies: only the SECURITY DEFINER functions below touch it, so
-- a journal can't be edited into restoring rows the apply never removed.
alter table public.deck_tune_undo enable row level security;
revoke all on public.deck_tune_undo from public, anon, authenticated;

-- Everything that defines the deck's list, in a fixed order. Timestamps are
-- left out so a no-op touch doesn't count as an edit.
create or replace function private.deck_cards_digest(p_deck uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select md5(coalesce(string_agg(
    concat_ws(':', dc.id, dc.qty, dc.card_print_id, dc.foil, dc.board,
              coalesce(dc.category_id::text, '-'), dc.is_commander),
    ',' order by dc.id), ''))
  from public.deck_cards dc
  where dc.deck_id = p_deck
$$;

revoke all on function private.deck_cards_digest(uuid) from public, anon, authenticated;

create or replace function public.apply_deck_tune(
  p_deck uuid,
  p_op_id uuid,
  p_cuts jsonb,
  p_adds jsonb,
  p_summary text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid       uuid := auth.uid();
  v_existing  public.deck_tune_undo%rowtype;
  v_item      jsonb;
  v_row       public.deck_cards%rowtype;
  v_qty       int;
  v_expected  int;
  v_print     uuid;
  v_foil      boolean;
  v_cat_name  text;
  v_cat_id    uuid;
  v_new_id    uuid;
  v_removed   jsonb := '[]'::jsonb;
  v_reduced   jsonb := '[]'::jsonb;
  v_inserted  jsonb := '[]'::jsonb;
  v_increased jsonb := '[]'::jsonb;
  v_cats      jsonb := '[]'::jsonb;
begin
  if v_uid is null then
    raise exception 'Sign in to tune a deck.' using errcode = '42501';
  end if;
  if p_op_id is null
     or jsonb_typeof(p_cuts) is distinct from 'array'
     or jsonb_typeof(p_adds) is distinct from 'array'
     or jsonb_array_length(p_cuts) + jsonb_array_length(p_adds) = 0
     or jsonb_array_length(p_cuts) > 100
     or jsonb_array_length(p_adds) > 100 then
    raise exception 'Invalid tune.' using errcode = '22023';
  end if;

  -- Serialises applies and undos of one deck.
  perform 1 from public.folders
   where id = p_deck and user_id = v_uid and type = 'builder_deck'
   for update;
  if not found then
    raise exception 'Deck not found.' using errcode = '42501';
  end if;

  -- A retry of a call that already committed (lost response) answers with the
  -- committed result instead of applying twice.
  select * into v_existing from public.deck_tune_undo where deck_id = p_deck;
  if found and v_existing.op_id = p_op_id then
    return jsonb_build_object('op_id', p_op_id, 'replayed', true,
                              'inserted', v_existing.journal -> 'inserted');
  end if;

  for v_item in select value from jsonb_array_elements(p_cuts) loop
    v_qty := (v_item ->> 'qty')::int;
    v_expected := (v_item ->> 'expected_qty')::int;
    if v_qty is null or v_qty < 1 or v_expected is null then
      raise exception 'Invalid tune.' using errcode = '22023';
    end if;
    select * into v_row from public.deck_cards
     where id = (v_item ->> 'id')::uuid and deck_id = p_deck
     for update;
    if not found or v_row.qty <> v_expected or v_row.qty < v_qty
       or v_row.is_commander or v_row.board <> 'main' then
      raise exception 'deck_changed' using errcode = 'P0001',
        hint = 'The deck changed since this proposal. Nothing was applied.';
    end if;
    if v_row.qty = v_qty then
      v_removed := v_removed || to_jsonb(v_row);
      delete from public.deck_cards where id = v_row.id;
    else
      v_reduced := v_reduced || jsonb_build_object('id', v_row.id, 'qty', v_row.qty);
      update public.deck_cards set qty = qty - v_qty, updated_at = now() where id = v_row.id;
    end if;
  end loop;

  for v_item in select value from jsonb_array_elements(p_adds) loop
    v_qty := (v_item ->> 'qty')::int;
    v_print := (v_item ->> 'card_print_id')::uuid;
    v_foil := coalesce((v_item ->> 'foil')::boolean, false);
    v_cat_name := nullif(btrim(coalesce(v_item ->> 'category', '')), '');
    if v_qty is null or v_qty < 1 or v_print is null
       or char_length(coalesce(v_cat_name, '')) > 100 then
      raise exception 'Invalid tune.' using errcode = '22023';
    end if;

    select * into v_row from public.deck_cards
     where deck_id = p_deck and card_print_id = v_print and foil = v_foil and board = 'main'
     for update;
    if found then
      if v_row.is_commander then
        raise exception 'deck_changed' using errcode = 'P0001',
          hint = 'The deck changed since this proposal. Nothing was applied.';
      end if;
      v_increased := v_increased || jsonb_build_object('id', v_row.id, 'qty', v_row.qty);
      update public.deck_cards set qty = qty + v_qty, updated_at = now() where id = v_row.id;
      continue;
    end if;

    v_cat_id := null;
    if v_cat_name is not null then
      select id into v_cat_id from public.deck_categories
       where deck_id = p_deck and lower(btrim(name)) = lower(v_cat_name);
      if v_cat_id is null then
        insert into public.deck_categories (deck_id, user_id, name, sort_order)
        values (p_deck, v_uid, v_cat_name,
                coalesce((select max(sort_order) + 1 from public.deck_categories where deck_id = p_deck), 0))
        returning id into v_cat_id;
        v_cats := v_cats || to_jsonb(v_cat_id);
      end if;
    end if;

    insert into public.deck_cards (deck_id, user_id, card_print_id, foil, qty, board, is_commander, category_id)
    values (p_deck, v_uid, v_print, v_foil, v_qty, 'main', false, v_cat_id)
    returning id into v_new_id;
    v_inserted := v_inserted || to_jsonb(v_new_id);
  end loop;

  insert into public.deck_tune_undo (deck_id, user_id, op_id, after_digest, summary, journal)
  values (p_deck, v_uid, p_op_id, private.deck_cards_digest(p_deck), left(coalesce(p_summary, ''), 300),
          jsonb_build_object('removed', v_removed, 'reduced', v_reduced, 'inserted', v_inserted,
                             'increased', v_increased, 'categories', v_cats))
  on conflict (deck_id) do update
    set user_id = excluded.user_id, op_id = excluded.op_id, applied_at = now(),
        after_digest = excluded.after_digest, summary = excluded.summary, journal = excluded.journal;

  return jsonb_build_object('op_id', p_op_id, 'replayed', false, 'inserted', v_inserted);
end
$$;

create or replace function public.undo_deck_tune(p_deck uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_undo public.deck_tune_undo%rowtype;
  v_item jsonb;
begin
  if v_uid is null then
    raise exception 'Sign in to undo a tune.' using errcode = '42501';
  end if;
  perform 1 from public.folders
   where id = p_deck and user_id = v_uid and type = 'builder_deck'
   for update;
  if not found then
    raise exception 'Deck not found.' using errcode = '42501';
  end if;

  select * into v_undo from public.deck_tune_undo
   where deck_id = p_deck and user_id = v_uid
   for update;
  if not found then
    raise exception 'nothing_to_undo' using errcode = 'P0002',
      hint = 'There is no tune to undo on this deck.';
  end if;
  if private.deck_cards_digest(p_deck) <> v_undo.after_digest then
    raise exception 'deck_changed' using errcode = 'P0001',
      hint = 'The deck was edited after the tune, so it can no longer be undone.';
  end if;

  -- Reverse order: what the apply did last is undone first.
  delete from public.deck_cards
   where deck_id = p_deck
     and id in (select value::uuid from jsonb_array_elements_text(v_undo.journal -> 'inserted'));

  for v_item in
    select value from jsonb_array_elements(v_undo.journal -> 'increased') with ordinality as t(value, n)
     order by n desc
  loop
    update public.deck_cards set qty = (v_item ->> 'qty')::int, updated_at = now()
     where id = (v_item ->> 'id')::uuid and deck_id = p_deck;
  end loop;

  for v_item in
    select value from jsonb_array_elements(v_undo.journal -> 'reduced') with ordinality as t(value, n)
     order by n desc
  loop
    update public.deck_cards set qty = (v_item ->> 'qty')::int, updated_at = now()
     where id = (v_item ->> 'id')::uuid and deck_id = p_deck;
  end loop;

  -- Removed rows come back with their own ids. A category deleted since then
  -- isn't recreated; its rows return uncategorised.
  insert into public.deck_cards (id, deck_id, user_id, qty, foil, is_commander, board,
                                 created_at, updated_at, card_print_id, category_id)
  select r.id, p_deck, v_uid, r.qty, r.foil, r.is_commander, r.board, r.created_at, now(), r.card_print_id,
         case when exists (select 1 from public.deck_categories c
                            where c.id = r.category_id and c.deck_id = p_deck)
              then r.category_id end
    from jsonb_populate_recordset(null::public.deck_cards, v_undo.journal -> 'removed') r;

  -- Categories the apply created go again, unless something now uses them.
  delete from public.deck_categories c
   where c.deck_id = p_deck
     and c.id in (select value::uuid from jsonb_array_elements_text(v_undo.journal -> 'categories'))
     and not exists (select 1 from public.deck_cards dc where dc.category_id = c.id);

  delete from public.deck_tune_undo where deck_id = p_deck;
  return jsonb_build_object('summary', v_undo.summary);
end
$$;

create or replace function public.deck_tune_undo_status(p_deck uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
           'applied_at', u.applied_at,
           'summary', u.summary,
           'available', u.after_digest = private.deck_cards_digest(p_deck))
    from public.deck_tune_undo u
   where u.deck_id = p_deck
     and u.user_id = (select auth.uid())
$$;

revoke all on function public.apply_deck_tune(uuid, uuid, jsonb, jsonb, text) from public, anon;
revoke all on function public.undo_deck_tune(uuid) from public, anon;
revoke all on function public.deck_tune_undo_status(uuid) from public, anon;
grant execute on function public.apply_deck_tune(uuid, uuid, jsonb, jsonb, text) to authenticated;
grant execute on function public.undo_deck_tune(uuid) to authenticated;
grant execute on function public.deck_tune_undo_status(uuid) to authenticated;
