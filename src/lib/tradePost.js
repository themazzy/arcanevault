import { sb } from './supabase'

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
