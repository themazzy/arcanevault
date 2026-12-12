import { getProdAppUrl } from './publicUrl'

// Commander Spellbook combo lookup, shared by the deck builder's Combos tab
// and the public deck view.
//
// Production goes through our Cloudflare Worker (deckloom.app/api/combos),
// which caches identical decks and sits behind Cloudflare's rate limiting.
// Until 2026-12-12 it went to the `combo-proxy` Supabase Edge Function, which
// took unauthenticated calls against the project's shared invocation quota.
// That function stays as a fallback for as long as it is deployed, so this
// code can ship before `wrangler deploy` adds the route: without the route,
// GitHub Pages answers the POST with a 405 and the fallback takes over.
//
// Dev keeps the Vite proxy (`/api/combos` in vite.config.js), which spoofs
// Spellbook's Origin header.

export const COMBO_WORKER_PATH = '/api/combos'

function edgeFunctionUrl() {
  return `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/combo-proxy`
}

async function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

/**
 * POSTs `{ commanders, main }` and resolves to Spellbook's parsed JSON.
 * Throws when no route answers successfully.
 */
export async function lookupCombos(body, { accessToken, isDev = import.meta.env.DEV } = {}) {
  if (isDev) {
    const res = await postJson('/api/combos/find-my-combos/', body)
    if (!res.ok) throw new Error(`API ${res.status}`)
    return res.json()
  }

  let workerStatus = 'network error'
  try {
    const res = await postJson(getProdAppUrl(COMBO_WORKER_PATH), body)
    if (res.ok) return res.json()
    workerStatus = res.status
    // A 400/413 is the worker rejecting this body; the edge function applies
    // the same checks, so retrying there would only spend its quota.
    if (res.status === 400 || res.status === 413) throw new Error(`API ${res.status}`)
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('API ')) throw e
  }

  const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY
  const res = await postJson(edgeFunctionUrl(), body, {
    apikey: anonKey,
    Authorization: `Bearer ${accessToken ?? anonKey}`,
  })
  if (!res.ok) throw new Error(`API ${res.status} (worker: ${workerStatus})`)
  return res.json()
}
