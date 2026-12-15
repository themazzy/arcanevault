import { getProdAppUrl } from './publicUrl'

// Commander Spellbook combo lookup, shared by the deck builder's Combos tab
// and the public deck view.
//
// Production goes through our Cloudflare Worker (deckloom.app/api/combos),
// which caches identical decks and sits behind Cloudflare's rate limiting.
// Until 2026-12-12 it went to the `combo-proxy` Supabase Edge Function; that
// function was undeployed on 2026-12-14, so there is no fallback route: a
// failed lookup is reported as failed, never retried somewhere else.
//
// Dev keeps the Vite proxy (`/api/combos` in vite.config.js), which spoofs
// Spellbook's Origin header.

export const COMBO_WORKER_PATH = '/api/combos'

async function postJson(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/**
 * POSTs `{ commanders, main }` and resolves to Spellbook's parsed JSON.
 * Throws `API <status>` on an error response, and lets a network error through.
 */
export async function lookupCombos(body, { isDev = import.meta.env.DEV } = {}) {
  const url = isDev ? '/api/combos/find-my-combos/' : getProdAppUrl(COMBO_WORKER_PATH)
  const res = await postJson(url, body)
  if (!res.ok) throw new Error(`API ${res.status}`)
  return res.json()
}
