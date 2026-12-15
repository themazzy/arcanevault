-- Commander bracket state under the December 2026 rules (section 2 of the
-- bracket update).
--
-- Until now a deck's bracket lived only in folders.description as
-- { bracket, bracketManual }. The 14 Dec 2026 update changed what the numbers
-- mean (old B4 "Optimized" and B5 "cEDH" are now both inside Unlimited; the
-- new B4 sits partly in old B3), so a stored number no longer says which rules
-- produced it, and an owner's old manual choice cannot be silently re-read as
-- a December declaration.
--
-- This table keeps, per deck folder:
--   estimate        the analyzer's December estimate (derived, recomputable)
--   declared        the owner's December declaration (null = Auto)
--   legacy_bracket  a manual choice made under the pre-December rules,
--                   snapshotted once below so no later write can lose it
--   legacy_reviewed_at  set when the owner confirms a bracket or picks Auto
--
-- The description keys stay, as a mirror of the effective value
-- (declared ?? estimate) plus a `bracketRules` stamp, so every existing reader
-- (index tiles, community/profile RPCs, the public deck view) keeps working
-- unchanged. A legacy choice is never mirrored as a declaration: public lists
-- see the December estimate until the owner decides.
--
-- Size: one ~100-byte row per Commander deck (383 decks on 2026-12-14),
-- rewritten only when the estimate or the owner's choice changes.

create table public.deck_bracket_state (
  folder_id          uuid primary key references public.folders(id) on delete cascade,
  user_id            uuid not null references auth.users(id) on delete cascade,
  rules_version      text not null check (char_length(rules_version) <= 40),
  estimate           smallint check (estimate between 1 and 5),
  declared           smallint check (declared between 1 and 5),
  legacy_bracket     smallint check (legacy_bracket between 1 and 5),
  legacy_reviewed_at timestamptz,
  updated_at         timestamptz not null default now()
);

create index deck_bracket_state_user_idx on public.deck_bracket_state (user_id);

alter table public.deck_bracket_state enable row level security;

-- Owners read their own rows. Writes go through set_deck_bracket_state(),
-- which runs as the caller, so the owner policies below are what authorise it;
-- the folder check stops a row being attached to someone else's deck.
create policy deck_bracket_state_select_own on public.deck_bracket_state
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy deck_bracket_state_insert_own on public.deck_bracket_state
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.folders f
      where f.id = folder_id
        and f.user_id = (select auth.uid())
        and f.type in ('builder_deck', 'deck')
    )
  );

create policy deck_bracket_state_update_own on public.deck_bracket_state
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create policy deck_bracket_state_delete_own on public.deck_bracket_state
  for delete to authenticated
  using (user_id = (select auth.uid()));

revoke all on public.deck_bracket_state from anon;
grant select, insert, update, delete on public.deck_bracket_state to authenticated;

-- ── Writer ──────────────────────────────────────────────────────────────────
-- One call updates both halves of a linked deck pair in one transaction, with
-- the same counterpart resolution and locking as set_linked_deck_bracket.
--
--   p_op = 'estimate'  record the analyzer's estimate (never touches a choice)
--   p_op = 'declare'   owner declares p_value; reviews any legacy choice
--   p_op = 'auto'      owner clears the declaration; reviews any legacy choice
--   p_op = 'clear'     deck left the Commander formats: drop state and keys
--
-- Returns { deck_id, state, deck_meta, counterpart_id, changed }.
create or replace function public.set_deck_bracket_state(
  p_deck_id uuid,
  p_op text,
  p_value integer default null,
  p_rules_version text default null
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $function$
declare
  v_uid uuid := auth.uid();
  v_source public.folders%rowtype;
  v_source_meta jsonb;
  v_counterpart_id uuid;
  v_reverse_ids uuid[];
  v_ids uuid[];
  v_id uuid;
  v_state public.deck_bracket_state%rowtype;
  v_meta jsonb;
  v_new_meta jsonb;
  v_effective integer;
  v_existing public.deck_bracket_state%rowtype;
  v_changed boolean := false;
  v_result_state jsonb;
  v_result_meta jsonb;
begin
  if v_uid is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;
  if p_op is null or p_op not in ('estimate', 'declare', 'auto', 'clear') then
    raise exception 'Unknown bracket operation' using errcode = '22023';
  end if;
  if p_op in ('estimate', 'declare') and (p_value is null or p_value not between 1 and 5) then
    raise exception 'Bracket must be between 1 and 5' using errcode = '22023';
  end if;
  if p_op <> 'clear' and (p_rules_version is null or char_length(p_rules_version) not between 1 and 40) then
    raise exception 'Rules version required' using errcode = '22023';
  end if;

  select * into v_source from public.folders where id = p_deck_id;
  if v_source.id is null or v_source.user_id is distinct from v_uid
     or v_source.type not in ('builder_deck', 'deck') then
    raise exception 'Deck not found' using errcode = '42501';
  end if;

  v_source_meta := public.safe_jsonb(v_source.description);
  if v_source.type = 'builder_deck' then
    select f.id into v_counterpart_id
    from public.folders f
    where f.id::text = nullif(v_source_meta->>'linked_deck_id', '')
      and f.user_id = v_uid and f.type = 'deck';
    if v_counterpart_id is null then
      select array_agg(f.id order by f.id) into v_reverse_ids
      from public.folders f
      where f.user_id = v_uid and f.type = 'deck'
        and public.safe_jsonb(f.description)->>'linked_builder_id' = p_deck_id::text;
    end if;
  else
    select f.id into v_counterpart_id
    from public.folders f
    where f.id::text = nullif(v_source_meta->>'linked_builder_id', '')
      and f.user_id = v_uid and f.type = 'builder_deck';
    if v_counterpart_id is null then
      select array_agg(f.id order by f.id) into v_reverse_ids
      from public.folders f
      where f.user_id = v_uid and f.type = 'builder_deck'
        and public.safe_jsonb(f.description)->>'linked_deck_id' = p_deck_id::text;
    end if;
  end if;
  if v_counterpart_id is null and coalesce(array_length(v_reverse_ids, 1), 0) > 1 then
    raise exception 'Deck has multiple linked counterparts' using errcode = '23505';
  end if;
  v_counterpart_id := coalesce(v_counterpart_id, v_reverse_ids[1]);

  v_ids := array_remove(array[p_deck_id, v_counterpart_id], null);

  -- Lock both folders in id order, as set_linked_deck_bracket does, so two
  -- writers on the same pair cannot deadlock.
  perform 1 from public.folders f
  where f.id = any(v_ids) and f.user_id = v_uid
  order by f.id
  for update;

  -- One state for the whole pair. The deck the caller is on is the authority;
  -- when it has no row yet (a counterpart created or linked later) the other
  -- half's row is used, so the two halves never disagree about the owner's
  -- choice and a legacy marker is never dropped by a link.
  if p_op <> 'clear' then
    select s.* into v_state
    from public.deck_bracket_state s
    where s.folder_id = any(v_ids) and s.user_id = v_uid
    order by (s.folder_id = p_deck_id) desc
    limit 1;
    if p_op = 'estimate' then
      v_state.estimate := p_value;
    else
      v_state.declared := case when p_op = 'declare' then p_value else null end;
      if v_state.legacy_bracket is not null and v_state.legacy_reviewed_at is null then
        v_state.legacy_reviewed_at := now();
      end if;
    end if;
    v_state.rules_version := p_rules_version;
  end if;

  foreach v_id in array v_ids loop
    if p_op = 'clear' then
      delete from public.deck_bracket_state where folder_id = v_id and user_id = v_uid;
      if found then v_changed := true; end if;
    else
      select * into v_existing from public.deck_bracket_state where folder_id = v_id;
      -- Same values already stored: nothing to write.
      if v_existing.folder_id is null
         or v_existing.rules_version is distinct from v_state.rules_version
         or v_existing.estimate is distinct from v_state.estimate
         or v_existing.declared is distinct from v_state.declared
         or v_existing.legacy_bracket is distinct from v_state.legacy_bracket
         or v_existing.legacy_reviewed_at is distinct from v_state.legacy_reviewed_at then
        v_changed := true;
        insert into public.deck_bracket_state as s
          (folder_id, user_id, rules_version, estimate, declared, legacy_bracket, legacy_reviewed_at, updated_at)
        values
          (v_id, v_uid, v_state.rules_version, v_state.estimate, v_state.declared,
           v_state.legacy_bracket, v_state.legacy_reviewed_at, now())
        on conflict (folder_id) do update set
          rules_version = excluded.rules_version,
          estimate = excluded.estimate,
          declared = excluded.declared,
          legacy_bracket = excluded.legacy_bracket,
          legacy_reviewed_at = excluded.legacy_reviewed_at,
          updated_at = now()
        where s.user_id = v_uid;
      end if;
      v_existing := null;
    end if;

    -- Mirror the effective value into the description. Re-read after the lock
    -- so unrelated concurrent metadata edits are kept.
    select public.safe_jsonb(f.description) into v_meta from public.folders f where f.id = v_id;
    if p_op = 'clear' then
      v_new_meta := v_meta - 'bracket' - 'bracketManual' - 'bracketRules';
    else
      v_effective := coalesce(v_state.declared, v_state.estimate);
      if v_effective is null then
        v_new_meta := v_meta - 'bracket' - 'bracketManual' - 'bracketRules';
      else
        v_new_meta := v_meta || jsonb_build_object(
          'bracket', v_effective,
          'bracketManual', v_state.declared is not null,
          'bracketRules', v_state.rules_version
        );
      end if;
    end if;
    if v_new_meta is distinct from v_meta then
      v_changed := true;
      update public.folders
      set description = v_new_meta::text, updated_at = now()
      where id = v_id and user_id = v_uid;
    end if;

    if v_id = p_deck_id then
      v_result_meta := v_new_meta;
    end if;
  end loop;

  if p_op <> 'clear' then
    v_result_state := jsonb_build_object(
      'folder_id', p_deck_id,
      'rules_version', v_state.rules_version,
      'estimate', v_state.estimate,
      'declared', v_state.declared,
      'legacy_bracket', v_state.legacy_bracket,
      'legacy_reviewed_at', v_state.legacy_reviewed_at
    );
  end if;

  return jsonb_build_object(
    'deck_id', p_deck_id,
    'state', v_result_state,
    'deck_meta', v_result_meta,
    'counterpart_id', v_counterpart_id,
    'changed', v_changed
  );
end;
$function$;

revoke all on function public.set_deck_bracket_state(uuid, text, integer, text) from public;
grant execute on function public.set_deck_bracket_state(uuid, text, integer, text) to authenticated;

-- ── Legacy snapshot ─────────────────────────────────────────────────────────
-- Every manual choice made before today, captured once, before any client can
-- overwrite the description. 9 decks in production on 2026-12-14 (2 of them
-- B4). Linked halves were mirrored by set_linked_deck_bracket, so each half
-- gets the same snapshot.
insert into public.deck_bracket_state (folder_id, user_id, rules_version, legacy_bracket)
select f.id,
       f.user_id,
       'wotc-2026-02-09',
       (public.safe_jsonb(f.description)->>'bracket')::smallint
from public.folders f
where f.type in ('builder_deck', 'deck')
  and public.safe_jsonb(f.description)->>'bracketManual' = 'true'
  and public.safe_jsonb(f.description)->>'bracket' ~ '^[1-5]$'
  and public.safe_jsonb(f.description)->>'bracketRules' is null
on conflict (folder_id) do nothing;

-- Their descriptions still say "manual"; flip them to an estimate-in-waiting so
-- public lists stop treating an old-rules number as a December declaration.
-- The number stays until the owner's next visit re-estimates it.
update public.folders f
set description = (public.safe_jsonb(f.description) || jsonb_build_object('bracketManual', false))::text
where f.type in ('builder_deck', 'deck')
  and exists (
    select 1 from public.deck_bracket_state s
    where s.folder_id = f.id and s.legacy_bracket is not null and s.legacy_reviewed_at is null
  )
  and public.safe_jsonb(f.description)->>'bracketManual' = 'true';
