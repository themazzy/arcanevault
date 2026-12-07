// send-push — delivers one social notification to the recipient's phones.
//
// Called by the database, never by a browser: private.push_on_notification()
// posts { notification_id } through pg_net the moment a like, comment, follow
// or trade notification row is written (migration 20261206113500).
//
// Deployed with verify_jwt = false because the caller is pg_net, which has no
// user JWT. The x-push-secret header is what authenticates it instead: the
// database sends the Vault value push_webhook_secret, and this function asks
// verify_push_secret() whether that is what it got. The secret therefore exists
// in one place only.
//
// It takes only an id and looks everything else up itself with service_role,
// so a forged call could at most re-send a real notification to its real
// recipient — and even that needs the secret.
//
// Secret: FCM_SERVICE_ACCOUNT (the Firebase service-account JSON, whole).
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are built in.
//
// A body of { "notification_ids": [...] } comes from the daily price-alert job
// (private.queue_price_alert_pushes, migration 20261207171500): one person's
// new price_alert rows, sent as a single push.
//
// A body of { "check": true } (still behind the secret) sends nothing: it signs
// in to Google and asks FCM to validate a message to a dummy token, so the
// whole credential chain can be tested before any phone is registered.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  SOCIAL_TYPES,
  buildFcmMessage,
  buildPriceAlertMessage,
  buildPriceAlertText,
  parsePriceAlertKey,
  type PriceAlert,
  isDeadTokenResponse,
  parseServiceAccount,
  signServiceAccountJwt,
  type ServiceAccount,
} from './push.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const SERVICE_ACCOUNT = parseServiceAccount(Deno.env.get('FCM_SERVICE_ACCOUNT'))

// Google access tokens last an hour; reuse one across warm invocations rather
// than signing a fresh JWT per like.
let cachedToken: { value: string; expiresAt: number } | null = null

async function googleAccessToken(sa: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  if (cachedToken && cachedToken.expiresAt - 60 > now) return cachedToken.value

  const assertion = await signServiceAccountJwt(sa, now)
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  })
  if (!res.ok) throw new Error(`google token ${res.status}: ${await res.text()}`)
  const json = await res.json()
  cachedToken = { value: json.access_token, expiresAt: now + Number(json.expires_in || 3600) }
  return cachedToken.value
}

function reply(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function checkCredentials(sa: ServiceAccount) {
  const accessToken = await googleAccessToken(sa)
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      validate_only: true,
      message: { token: 'deckloom-credential-check', notification: { title: 'check', body: 'check' } },
    }),
  })
  const body = await res.json().catch(() => null)
  // A 400 about the dummy token means sign-in AND the FCM API both work; a
  // 401/403 means the key or the API is the problem.
  return { project: sa.project_id, google_token: 'ok', fcm_status: res.status, fcm_error: body?.error?.status ?? null }
}

type Client = ReturnType<typeof createClient>

/** Sends one message per token, and drops the tokens FCM says are dead. */
async function deliver(sb: Client, tokens: string[], messageFor: (token: string) => unknown) {
  const accessToken = await googleAccessToken(SERVICE_ACCOUNT as ServiceAccount)
  const endpoint = `https://fcm.googleapis.com/v1/projects/${(SERVICE_ACCOUNT as ServiceAccount).project_id}/messages:send`

  let sent = 0
  const dead: string[] = []
  const errors: string[] = []
  for (const token of tokens) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(messageFor(token)),
    })
    if (res.ok) {
      sent++
      continue
    }
    const body = await res.json().catch(() => null)
    if (isDeadTokenResponse(res.status, body)) dead.push(token)
    else errors.push(`${res.status} ${JSON.stringify(body)?.slice(0, 300)}`)
  }

  // Uninstalls and reinstalls leave tokens behind; FCM only says so when asked.
  if (dead.length) await sb.from('push_tokens').delete().in('token', dead)
  if (errors.length) console.error('send-push FCM errors', errors)
  return { sent, removed: dead.length, failed: errors.length }
}

/**
 * One push summarising a person's new price_alert rows. Everything is looked up
 * here from the ids alone, so the caller can say nothing about whom to notify
 * or what to tell them.
 */
async function sendPriceAlerts(sb: Client, ids: string[]) {
  const { data: rows } = await sb
    .from('notifications')
    .select('id, user_id, type, milestone_id, read')
    .in('id', ids)
  const unread = (rows || []).filter(r => r.type === 'price_alert' && !r.read)
  if (!unread.length) return { sent: 0, skipped: true }
  const userId = unread[0].user_id
  const keys = unread
    .filter(r => r.user_id === userId)
    .map(r => parsePriceAlertKey(r.milestone_id))
    .filter((k): k is NonNullable<typeof k> => !!k)
  if (!keys.length) return { sent: 0, skipped: true }

  const { data: tokens } = await sb.from('push_tokens').select('token').eq('user_id', userId)
  if (!tokens?.length) return { sent: 0 }

  const scryfallIds = [...new Set(keys.map(k => k.scryfall_id))]
  const [{ data: settings }, { data: moves }, { data: prints }] = await Promise.all([
    sb.from('user_settings').select('price_source').eq('user_id', userId).maybeSingle(),
    sb.from('card_price_moves')
      .select('scryfall_id, move_date, currency, finish, price_to, delta, pct')
      .in('scryfall_id', scryfallIds),
    sb.from('card_prints').select('scryfall_id, name').in('scryfall_id', scryfallIds),
  ])
  // Same rule as HISTORY_SOURCES: only Cardmarket is euro.
  const euro = ((settings as { price_source?: string } | null)?.price_source || 'cardmarket_trend') === 'cardmarket_trend'
  const currency = euro ? 'eur' : 'usd'
  const names = new Map((prints || []).map(p => [p.scryfall_id, p.name]))

  const alerts: PriceAlert[] = []
  for (const k of keys) {
    const move = (moves || []).find(m =>
      m.scryfall_id === k.scryfall_id && m.move_date === k.move_date && m.finish === k.finish && m.currency === currency)
    if (!move) continue
    alerts.push({ name: names.get(k.scryfall_id) ?? null, delta: move.delta, pct: move.pct, price_to: move.price_to })
  }
  if (!alerts.length) return { sent: 0, skipped: true }

  const text = buildPriceAlertText(alerts, euro ? '€' : '$')
  // One live price notification a day: a retry replaces rather than stacks.
  const tag = `price:${keys[0].move_date}`
  return deliver(sb, tokens.map(t => t.token), token => buildPriceAlertMessage(token, text, tag))
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return reply(405, { error: 'method not allowed' })

  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
  const { data: authorized } = await sb.rpc('verify_push_secret', {
    p_secret: req.headers.get('x-push-secret') ?? '',
  })
  if (authorized !== true) return reply(401, { error: 'unauthorized' })
  if (!SERVICE_ACCOUNT) return reply(503, { error: 'FCM_SERVICE_ACCOUNT is not set or not valid JSON' })

  let payload: { notification_id?: string; notification_ids?: unknown; check?: boolean } | null = null
  try {
    payload = await req.json()
  } catch {
    // handled below
  }
  if (payload?.check === true) {
    try {
      return reply(200, await checkCredentials(SERVICE_ACCOUNT))
    } catch (e) {
      return reply(502, { error: String((e as Error)?.message ?? e).slice(0, 500) })
    }
  }

  if (Array.isArray(payload?.notification_ids)) {
    const ids = payload.notification_ids.filter((x): x is string => typeof x === 'string').slice(0, 10)
    return reply(200, ids.length ? await sendPriceAlerts(sb, ids) : { sent: 0, skipped: true })
  }

  const notificationId = payload?.notification_id
  if (!notificationId) return reply(400, { error: 'notification_id required' })

  const { data: row } = await sb
    .from('notifications')
    .select('id, user_id, actor_id, type, deck_id, read')
    .eq('id', notificationId)
    .maybeSingle()
  // Already read means the recipient saw it in the app before this ran.
  if (!row || row.read || !(SOCIAL_TYPES as readonly string[]).includes(row.type)) {
    return reply(200, { sent: 0, skipped: true })
  }

  const { data: tokens } = await sb.from('push_tokens').select('token').eq('user_id', row.user_id)
  if (!tokens?.length) return reply(200, { sent: 0 })

  // Flat lookups joined here, never a nested select (see CLAUDE.md).
  const [{ data: actor }, { data: deck }] = await Promise.all([
    row.actor_id
      ? sb.from('user_settings').select('nickname').eq('user_id', row.actor_id).maybeSingle()
      : Promise.resolve({ data: null }),
    row.deck_id
      ? sb.from('folders').select('name').eq('id', row.deck_id).maybeSingle()
      : Promise.resolve({ data: null }),
  ])
  const actorName = (actor as { nickname?: string } | null)?.nickname || null
  const deckName = (deck as { name?: string } | null)?.name || null

  return reply(200, await deliver(sb, tokens.map(t => t.token), token => buildFcmMessage(token, row, actorName, deckName)))
})
