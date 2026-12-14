-- set_deck_bracket_state: keep a manual pick that exists only in the
-- description. Duplicating a deck (duplicateBuilderDeck) or restoring a backup
-- (buildFolderInsertRows) copies folders.description, including
-- { bracket, bracketManual: true, bracketRules }, but not the
-- deck_bracket_state row; tabs still on the pre-December bundle keep writing
-- manual picks with no rules stamp. The first estimate on such a deck found no
-- row and wrote declared = null, silently turning the owner's choice into Auto.
-- Found by Codex review on PR #3. Only the seeding block below is new: a pick
-- stamped with the current rules becomes the declaration, any other becomes a
-- legacy marker for the owner to review.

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
  v_seed_bracket smallint;
  v_seed_rules text;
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
    -- No row for either half yet, but a description already carries a
    -- manual pick: a duplicated deck or a backup restore copies the
    -- description and not the row, and an older bundle still writes manual
    -- picks without a rules stamp. Seed the row from it, so the first
    -- estimate does not turn the owner's choice back into Auto: a pick
    -- stamped with these rules is the declaration, any other is legacy.
    if v_state.folder_id is null then
      select (public.safe_jsonb(f.description)->>'bracket')::smallint,
             public.safe_jsonb(f.description)->>'bracketRules'
        into v_seed_bracket, v_seed_rules
      from public.folders f
      where f.id = any(v_ids) and f.user_id = v_uid
        and public.safe_jsonb(f.description)->>'bracketManual' = 'true'
        and public.safe_jsonb(f.description)->>'bracket' ~ '^[1-5]$'
      order by (f.id = p_deck_id) desc
      limit 1;
      if v_seed_bracket is not null then
        if v_seed_rules is not distinct from p_rules_version then
          v_state.declared := v_seed_bracket;
        else
          v_state.legacy_bracket := v_seed_bracket;
        end if;
      end if;
    end if;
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
