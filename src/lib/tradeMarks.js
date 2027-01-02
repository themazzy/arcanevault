import { sb } from './supabase'

// Trade marks: what a user offers on their Trade Post, without moving anything.
//
// Two scopes and one override, read together by private.trade_have_rows():
//   * a folder   — folders.for_trade, every copy in that binder or collection
//                  deck, including cards added later;
//   * everything — user_settings.trade_all;
//   * a copy     — folder_cards.trade_qty / deck_allocations.trade_qty. null
//                  follows the scopes; a number overrides them for that one
//                  placement: 2 offers two copies of an unmarked binder, 0
//                  excludes a card from a marked binder or collection.
//
// The helpers below mirror that rule for the client (tile badges, counts), so
// the two must stay in step with the SQL in 20270102120000_trade_marks.sql.

export const TRADE_MARK_LIMIT = 5000

/** Folder types that can carry a trade mark: binders and collection decks. */
export function canMarkFolderForTrade(folder) {
  if (!folder) return false
  if (folder.type !== 'binder' && folder.type !== 'deck') return false
  try {
    return JSON.parse(folder.description || '{}')?.isGroup !== true
  } catch {
    return true
  }
}

export function isFolderForTrade(folder) {
  return !!folder?.for_trade && canMarkFolderForTrade(folder)
}

/**
 * Copies of one placement on offer: its own override when it has one (0 is an
 * exclusion), else all of them when the folder or collection is marked.
 */
export function placementTradeQty({ qty, tradeQty = null, folderForTrade = false, tradeAll = false }) {
  const held = Math.max(0, Number(qty) || 0)
  if (tradeQty != null) return Math.min(held, Math.max(0, Number(tradeQty) || 0))
  return tradeAll || folderForTrade ? held : 0
}

/**
 * The override to store for one placement when the user marks (`forTrade`) or
 * unmarks a selection. Inside a marked scope, offering every copy is just
 * following the scope (null) and unmarking is an exclusion (0); outside one,
 * a mark is a count and unmarking clears it.
 */
export function tradeOverrideFor({ forTrade, selectedQty, placementQty, scopeActive }) {
  const held = Math.max(1, Number(placementQty) || 1)
  if (!forTrade) return scopeActive ? 0 : null
  const want = Math.min(held, Math.max(1, Math.floor(Number(selectedQty) || 1)))
  return scopeActive && want >= held ? null : want
}

/**
 * Rows for set_trade_marks from a selection. `entries` are
 * { folderId, cardId, qty } with qty = the override (null follows the scope,
 * 0 excludes). Duplicate folder+card pairs keep the last one.
 */
export function buildTradeMarkRows(entries) {
  const byKey = new Map()
  for (const entry of entries || []) {
    if (!entry?.folderId || !entry?.cardId) continue
    const q = entry.qty == null ? null : Math.max(0, Math.floor(Number(entry.qty) || 0))
    byKey.set(`${entry.folderId}:${entry.cardId}`, { f: entry.folderId, c: entry.cardId, q })
  }
  return [...byKey.values()]
}

export async function setTradeMarks(entries) {
  const rows = buildTradeMarkRows(entries)
  if (!rows.length) return 0
  let changed = 0
  for (let i = 0; i < rows.length; i += TRADE_MARK_LIMIT) {
    const { data, error } = await sb.rpc('set_trade_marks', { p_marks: rows.slice(i, i + TRADE_MARK_LIMIT) })
    if (error) throw error
    changed += Number(data) || 0
  }
  return changed
}

// Marking a folder or the whole collection drops the positive copy counts
// inside it server-side (the scope covers them); exclusions stay.
export async function setFolderForTrade(folderId, forTrade) {
  if (!folderId) return
  const { error } = await sb.rpc('set_trade_scope', { p_folder_id: folderId, p_on: !!forTrade })
  if (error) throw error
  if (forTrade) await clearFolderExclusions(folderId)
}

// A fresh tick offers everything in the folder (Jan, 2027-01-02): cards stopped
// one by one earlier stay excluded otherwise, so re-ticking a binder whose
// cards were all stopped offered nothing. set_trade_scope keeps exclusions, so
// this clears them afterwards; Stop still excludes while the folder stays on.
export async function clearFolderExclusions(folderId) {
  const [fc, da] = await Promise.all([
    sb.from('folder_cards').select('card_id').eq('folder_id', folderId).eq('trade_qty', 0),
    sb.from('deck_allocations').select('card_id').eq('deck_id', folderId).eq('trade_qty', 0),
  ])
  if (fc.error) throw fc.error
  if (da.error) throw da.error
  const rows = [...(fc.data || []), ...(da.data || [])].map(r => ({ folderId, cardId: r.card_id, qty: null }))
  return setTradeMarks(rows)
}

export async function setTradeAll(forTrade) {
  const { error } = await sb.rpc('set_trade_scope', { p_folder_id: null, p_on: !!forTrade })
  if (error) throw error
}

// One note per owned card row, written to every placement of it so the joined
// note the post shows is exactly this text.
export async function setTradeNote(cardId, note) {
  if (!cardId) return
  const value = (note || '').trim().slice(0, 500) || null
  const [fc, da] = await Promise.all([
    sb.from('folder_cards').update({ trade_note: value }).eq('card_id', cardId),
    sb.from('deck_allocations').update({ trade_note: value }).eq('card_id', cardId),
  ])
  if (fc.error) throw fc.error
  if (da.error) throw da.error
}

/**
 * Rows for set_trade_marks that stop offering every copy of the given cards.
 * `placements` are { folderId, cardId, folderForTrade }; an exclusion (0) is
 * stored only where a scope would otherwise offer the copy, so unmarking a
 * card never leaves an exclusion behind that a later *Mark all* would keep.
 */
export function stopOfferingRows(placements, tradeAll = false) {
  return (placements || []).map(p => ({
    folderId: p.folderId,
    cardId: p.cardId,
    qty: tradeOverrideFor({ forTrade: false, scopeActive: tradeAll || !!p.folderForTrade }),
  }))
}

/** Stop offering the given owned card rows, wherever they are placed. */
export async function stopOfferingCards(cardIds, { tradeAll = false } = {}) {
  const ids = [...new Set((cardIds || []).filter(Boolean))]
  if (!ids.length) return 0
  const [fc, da] = await Promise.all([
    sb.from('folder_cards').select('folder_id,card_id').in('card_id', ids),
    sb.from('deck_allocations').select('deck_id,card_id').in('card_id', ids),
  ])
  if (fc.error) throw fc.error
  if (da.error) throw da.error
  const rows = [
    ...(fc.data || []).map(r => ({ folderId: r.folder_id, cardId: r.card_id })),
    ...(da.data || []).map(r => ({ folderId: r.deck_id, cardId: r.card_id })),
  ]
  const folderIds = [...new Set(rows.map(r => r.folderId))]
  const marked = new Set()
  if (folderIds.length) {
    const { data, error } = await sb.from('folders').select('id').in('id', folderIds).eq('for_trade', true)
    if (error) throw error
    for (const f of data || []) marked.add(f.id)
  }
  return setTradeMarks(stopOfferingRows(
    rows.map(r => ({ ...r, folderForTrade: marked.has(r.folderId) })),
    tradeAll,
  ))
}

// The caller's own offered cards: [{ card_id, qty, note }], the same rows the
// public post lists.
export async function getMyTradeHaves() {
  const { data, error } = await sb.rpc('get_my_trade_haves')
  if (error) throw error
  return (data || []).map(row => ({ cardId: row.card_id, qty: Number(row.qty) || 0, note: row.note || '' }))
}

/**
 * Copies on offer for a Collection-style tile: `placement` is the tile's
 * folder entry ({ qty, tradeQty, forTrade }) or null for a card without one.
 */
export function tileTradeQty(card, placement, tradeAll) {
  if (placement) {
    return placementTradeQty({
      qty: placement.qty,
      tradeQty: placement.tradeQty,
      folderForTrade: placement.forTrade,
      tradeAll,
    })
  }
  return tradeAll ? Math.max(0, Number(card?.qty) || 0) : 0
}

// One row per placement of an owned card (its copies in one binder or
// collection deck) with how many of them the post offers, for the Trade Post
// wizard's card list. `overrides` (placement key → trade_qty) holds writes made
// in this session, so a row shows what was just saved before the placements
// refetch lands. Folders carry `for_trade`; placements in a folder not passed
// (a wishlist, a group) are left out.
export function buildTradePlacementRows({ cards, folders, folderCards, deckAllocations, tradeAll = false, overrides = null }) {
  const cardById = new Map((cards || []).map(c => [c.id, c]))
  const folderById = new Map((folders || []).map(f => [f.id, f]))
  const rows = []
  const add = (folderId, p) => {
    const card = cardById.get(p?.card_id)
    const folder = folderById.get(folderId)
    const qty = Math.max(0, Number(p?.qty) || 0)
    if (!card || !folder || !qty) return
    const key = `${folderId}:${p.card_id}`
    const tradeQty = overrides?.has(key) ? overrides.get(key) : (p.trade_qty ?? null)
    const folderForTrade = !!folder.for_trade
    rows.push({
      key, folderId, cardId: p.card_id, qty, tradeQty, folderForTrade,
      folderName: folder.name || '', folderType: folder.type,
      name: card.name || '', set_code: card.set_code, collector_number: card.collector_number,
      foil: !!card.foil, image_uri: card.image_uri,
      offered: placementTradeQty({ qty, tradeQty, folderForTrade, tradeAll }),
    })
  }
  for (const p of folderCards || []) add(p.folder_id, p)
  for (const p of deckAllocations || []) add(p.deck_id, p)
  rows.sort((a, b) => a.name.localeCompare(b.name) || a.folderName.localeCompare(b.folderName))
  return rows
}

// The trade_qty to store so a placement offers `count` of its copies.
export function tradeQtyForCount(row, count, tradeAll = false) {
  const n = Math.max(0, Math.min(row.qty, Math.floor(Number(count) || 0)))
  return tradeOverrideFor({
    forTrade: n > 0, selectedQty: n, placementQty: row.qty,
    scopeActive: tradeAll || !!row.folderForTrade,
  })
}
