-- deck_bracket_state: a row must always belong to a deck its user owns.
--
-- The insert policy checked folder ownership, but the update policy checked
-- only user_id, and authenticated had UPDATE on every column. A signed-in user
-- could therefore insert a row for their own deck and then move its folder_id
-- (the primary key) onto someone else's deck that had no row yet. The owner
-- never sees that row (select is owner-only), and set_deck_bracket_state's
-- ON CONFLICT ... WHERE s.user_id = auth.uid() turns every later write for
-- that deck into a silent no-op. Found by Codex review on PR #3.
--
-- Two layers, either of which closes it:
--   1. folder_id and user_id can no longer be updated at all. The RPC's
--      ON CONFLICT DO UPDATE only sets the value columns below.
--   2. The update policy's WITH CHECK repeats the insert policy's ownership
--      and deck-type check.

revoke update on public.deck_bracket_state from authenticated;
grant update (rules_version, estimate, declared, legacy_bracket, legacy_reviewed_at, updated_at)
  on public.deck_bracket_state to authenticated;

drop policy deck_bracket_state_update_own on public.deck_bracket_state;
create policy deck_bracket_state_update_own on public.deck_bracket_state
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.folders f
      where f.id = folder_id
        and f.user_id = (select auth.uid())
        and f.type in ('builder_deck', 'deck')
    )
  );
