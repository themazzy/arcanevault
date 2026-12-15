// Tune deck, in place: the reviewed swaps applied to the owner's own builder
// deck in one transaction (`apply_deck_tune`), and taken back once
// (`undo_deck_tune`) as long as the deck hasn't been edited since. The server
// keeps one undo record per deck; see
// supabase/migrations/20261215210000_deck_tune_apply_undo.sql.
import { sb } from './supabase'
import { requireCardPrintIds } from './deckBuilderWrites'
import { toAutomaticDeckPrintingRequests } from './deckPrintingResolution'
import { getCardCategoryFromCard, isTypeFallbackCategory } from './cardCategory'
import { prepareAutomaticDeckRows } from './deckAutomaticRows'
import { planApplyRows, tuneSummary } from './deckTuning'

const DECK_CHANGED = 'The deck changed since this proposal. Nothing was applied.'

/** A readable message for an RPC refusal; the server puts it in `hint`. */
export function tuneErrorMessage(error, fallback) {
  const message = error?.message || ''
  if (message === 'deck_changed' || message === 'nothing_to_undo') return error.hint || (message === 'deck_changed' ? DECK_CHANGED : 'There is no tune to undo on this deck.')
  if (message === 'Deck not found.' || message === 'Invalid tune.') return `${message} Nothing was changed.`
  return fallback
}

/**
 * The fields the server's undo digest covers, as a string. While it equals the
 * one taken right after an apply (or when the undo status was read), the deck
 * hasn't been edited, so an undo will be accepted.
 */
export function deckUndoSignature(rows = []) {
  return rows
    .map(r => [r.id, r.qty || 1, r.card_print_id || '', r.foil ? 1 : 0, r.board || 'main', r.category_id || '-', r.is_commander ? 1 : 0].join(':'))
    .sort()
    .join(',')
}

/**
 * Resolve the incoming cards and build the RPC payload. Nothing is written.
 * @returns {Promise<{ cuts: object[], adds: object[] }>}
 */
export async function prepareTuneApply({ deckId, userId, priceSource, sourceRows = [], swaps = [] }) {
  const { cuts, increases, incoming, incomingNames, missing } = planApplyRows(sourceRows, swaps)
  if (missing.length) throw new Error(DECK_CHANGED)
  const adds = increases.map(inc => ({ ...inc, category: null }))
  if (incomingNames.length) {
    const { prepared, skippedNames } = await prepareAutomaticDeckRows(
      toAutomaticDeckPrintingRequests(incomingNames),
      { userId, priceSource, targetDeckId: deckId },
    )
    if (skippedNames.length || prepared.length !== incomingNames.length) {
      throw new Error(`Couldn’t find a printing for ${(skippedNames.length ? skippedNames : incomingNames).join(', ')}. Nothing was applied.`)
    }
    const rows = await requireCardPrintIds(prepared.map(p => p.row), 'Deck card printing')
    const sfByRowId = new Map(prepared.map(p => [p.row.id, p.sfCard]))
    rows.forEach((row, i) => {
      // Same rule as a normal add: only a functional bucket becomes a
      // category; type-line fallbacks stay uncategorised.
      const inferred = getCardCategoryFromCard({ type_line: row.type_line }, sfByRowId.get(row.id))
      const category = inferred && inferred !== 'Other' && !isTypeFallbackCategory(inferred) ? inferred : null
      adds.push({ card_print_id: row.card_print_id, foil: !!row.foil, qty: incoming[i]?.qty || 1, category })
    })
  }
  return { cuts, adds }
}

/**
 * Apply the swaps to the deck. Throws an Error with a readable message; on
 * any failure the deck is unchanged (the RPC is one transaction).
 */
export async function applyTuneInPlace({ deckId, userId, priceSource, sourceRows, swaps, goal, target = null, opId = crypto.randomUUID() }) {
  const { cuts, adds } = await prepareTuneApply({ deckId, userId, priceSource, sourceRows, swaps })
  const summary = tuneSummary({ goal, target, swaps })
  const { data, error } = await sb.rpc('apply_deck_tune', {
    p_deck: deckId, p_op_id: opId, p_cuts: cuts, p_adds: adds, p_summary: summary,
  })
  if (error) throw new Error(tuneErrorMessage(error, 'Applying the tune failed. Your deck is unchanged.'))
  return { ...(data || {}), summary }
}

/** Take back the deck's last applied tune. Throws with a readable message. */
export async function undoLastTune(deckId) {
  const { data, error } = await sb.rpc('undo_deck_tune', { p_deck: deckId })
  if (error) throw new Error(tuneErrorMessage(error, 'Undoing the tune failed. The deck is as it was before you pressed Undo.'))
  return data || {}
}

/** `{ applied_at, summary, available }` or null; null too when the read fails. */
export async function fetchTuneUndoStatus(deckId) {
  const { data, error } = await sb.rpc('deck_tune_undo_status', { p_deck: deckId })
  if (error) return null
  return data || null
}
