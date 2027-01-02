import { sb } from './supabase'
import { PRICE_SELECT, priceRowToPrices } from './priceColumns'

// Client wrappers for the Trade Post RPCs + the user_settings fields that drive
// it (trade_open opt-in flag, trade_wants = featured wishlist folder ids,
// trade_all = offer the whole collection). Card-level marks live in tradeMarks.js.
// These two columns are managed directly here rather than through SettingsContext,
// which only round-trips a fixed set of preference columns.

export async function getTradeSettings(userId) {
  if (!userId) return { trade_open: false, trade_wants: [], trade_all: false }
  const { data } = await sb
    .from('user_settings')
    .select('trade_open, trade_wants, trade_all')
    .eq('user_id', userId)
    .maybeSingle()
  return {
    trade_open: !!data?.trade_open,
    trade_wants: Array.isArray(data?.trade_wants) ? data.trade_wants : [],
    trade_all: !!data?.trade_all,
  }
}

export async function setTradeSettings(userId, patch) {
  if (!userId) return
  const { error } = await sb
    .from('user_settings')
    .update(patch)
    .eq('user_id', userId)
  if (error) throw error
}

// Public read of someone's trade post. Returns null if no such user, or
// { open:false, nickname } when they aren't accepting trades. `haves` holds at
// most `haves_limit` cards (by name) of `haves_total`; `query` narrows by name.
export async function getTradePost(username, query = '') {
  const params = { p_username: username }
  if (query && query.trim()) params.p_query = query.trim()
  const { data, error } = await sb.rpc('get_trade_post', params)
  if (error) throw error
  return data
}

export async function proposeTrade(ownerUsername, { requested, offered, note }) {
  const { data, error } = await sb.rpc('propose_trade', {
    p_owner_username: ownerUsername,
    p_requested: requested || [],
    p_offered: offered || [],
    p_note: note || null,
  })
  if (error) throw error
  return data // proposal id
}

// Both directions in one call: { incoming, outgoing }. `incoming` are proposals
// sent to you; `outgoing` are ones you sent. Each row carries `is_owner` so the
// caller can derive give/receive — see deriveProposalSides in tradeProposals.js.
export async function getTradeProposals() {
  const { data, error } = await sb.rpc('get_trade_proposals')
  if (error) throw error
  return {
    incoming: Array.isArray(data?.incoming) ? data.incoming : [],
    outgoing: Array.isArray(data?.outgoing) ? data.outgoing : [],
  }
}

// Owner accepts/declines. Accepting is a scheduling signal — it moves no cards.
export async function respondToTradeProposal(id, status) {
  const { error } = await sb.rpc('respond_to_trade_proposal', { p_id: id, p_status: status })
  if (error) throw error
}

export async function cancelTradeProposal(id) {
  const { error } = await sb.rpc('cancel_trade_proposal', { p_id: id })
  if (error) throw error
}

// Either party confirms the cards physically changed hands (accepted → completed).
// Still moves no cards; it only unlocks each side's own settlement.
export async function completeTradeProposal(id) {
  const { error } = await sb.rpc('complete_trade_proposal', { p_id: id })
  if (error) throw error
}

// Records that the caller has applied this trade to their own collection, so the
// same trade can't be committed twice. Called after commit_trade succeeds.
export async function markTradeSettled(id) {
  const { error } = await sb.rpc('mark_trade_settled', { p_id: id })
  if (error) throw error
}

const POST_PRICE_CHUNK = 200

function utcDate(daysOffset = 0) {
  const d = new Date()
  d.setUTCHours(0, 0, 0, 0)
  d.setUTCDate(d.getUTCDate() + daysOffset)
  return d.toISOString().slice(0, 10)
}

/**
 * Shared market prices for the cards a trade post shows, so a visitor sees
 * them in their own price source: Map scryfall_id -> Scryfall-shaped `prices`.
 * Today's snapshot wins, else yesterday's (the price sync runs at 03:20 UTC).
 */
export async function getTradePostPrices(scryfallIds) {
  const ids = [...new Set((scryfallIds || []).filter(Boolean))]
  const today = utcDate(0)
  const yesterday = utcDate(-1)
  const out = new Map()
  const chunks = []
  for (let i = 0; i < ids.length; i += POST_PRICE_CHUNK) chunks.push(ids.slice(i, i + POST_PRICE_CHUNK))
  const results = await Promise.all(chunks.map(chunk => sb.from('card_prices')
    .select(`scryfall_id,snapshot_date,${PRICE_SELECT}`)
    .in('scryfall_id', chunk)
    .in('snapshot_date', [today, yesterday])))
  const dateOf = new Map()
  for (const { data, error } of results) {
    if (error) throw error
    for (const row of data || []) {
      const seen = dateOf.get(row.scryfall_id)
      if (seen && seen >= row.snapshot_date) continue
      dateOf.set(row.scryfall_id, row.snapshot_date)
      out.set(row.scryfall_id, priceRowToPrices(row))
    }
  }
  return out
}

const OWNED_NAME_CHUNK = 100

/**
 * The signed-in visitor's own cards with any of these names (any printing),
 * so a trade post can offer what they hold from the owner's wants.
 */
export async function getMyCardsByNames(userId, names) {
  const list = [...new Set((names || []).map(n => (n || '').trim()).filter(Boolean))]
  if (!userId || !list.length) return []
  const chunks = []
  for (let i = 0; i < list.length; i += OWNED_NAME_CHUNK) chunks.push(list.slice(i, i + OWNED_NAME_CHUNK))
  const results = await Promise.all(chunks.map(chunk => sb.from('owned_cards_view')
    .select('id,name,set_code,collector_number,scryfall_id,foil,qty')
    .eq('user_id', userId)
    .in('name', chunk)))
  const rows = []
  for (const { data, error } of results) {
    if (error) throw error
    rows.push(...(data || []))
  }
  return rows
}
