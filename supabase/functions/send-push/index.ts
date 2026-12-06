// send-push — delivers one social notification to the recipient's phones.
//
// Called by the database, never by a browser: private.push_on_notification()
// posts { notification_id } through pg_net the moment a like, comment, follow
// or trade notification row is written (migration 20261206120000).
//
// Deployed with verify_jwt = false because the caller is pg_net, which has no
// user JWT. The x-push-secret header is what authenticates it instead; the
// database reads the same value from Vault (push_webhook_secret).
//
// It takes only an id and looks everything else up itself with service_role,
// so a forged call could at most re-send a real notification to its real
// recipient — and even that needs the secret.
//
// Secrets: FCM_SERVICE_ACCOUNT (the Firebase service-account JSON, whole),
// PUSH_WEBHOOK_SECRET. SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are built in.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  SOCIAL_TYPES,
  buildFcmMessage,
  isDeadTokenResponse,
  parseServiceAccount,
  secretsMatch,
  signServiceAccountJwt,
  type ServiceAccount,
} from './push.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const PUSH_WEBHOOK_SECRET = Deno.env.get('PUSH_WEBHOOK_SECRET') ?? ''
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

Deno.serve(async (req) => {
  if (req.method !== 'POST') return reply(405, { error: 'method not allowed' })
  if (!secretsMatch(req.headers.get('x-push-secret') ?? '', PUSH_WEBHOOK_SECRET)) {
    return reply(401, { error: 'unauthorized' })
  }
  if (!SERVICE_ACCOUNT) return reply(503, { error: 'FCM_SERVICE_ACCOUNT is not set' })

  let notificationId: string | undefined
  try {
    notificationId = (await req.json())?.notification_id
  } catch {
    // handled below
  }
  if (!notificationId) return reply(400, { error: 'notification_id required' })

  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })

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

  const accessToken = await googleAccessToken(SERVICE_ACCOUNT)
  const endpoint = `https://fcm.googleapis.com/v1/projects/${SERVICE_ACCOUNT.project_id}/messages:send`

  let sent = 0
  const dead: string[] = []
  const errors: string[] = []
  for (const { token } of tokens) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(buildFcmMessage(token, row, actorName, deckName)),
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

  return reply(200, { sent, removed: dead.length, failed: errors.length })
})
