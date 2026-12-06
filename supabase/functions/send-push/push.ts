// Pure helpers for send-push: what a notification says, where tapping it goes,
// and how a Google service account signs in to FCM. No Deno APIs here, so the
// app's Vitest suite can test them (src/lib/sendPush.test.js).

export const SOCIAL_TYPES = ['like', 'comment', 'follow', 'trade_proposal', 'trade_response'] as const

const VERB: Record<string, string> = {
  like: 'liked your deck',
  comment: 'commented on your deck',
  follow: 'started following you',
  trade_proposal: 'sent you a trade proposal',
  trade_response: 'updated a trade with you',
}

export interface NotificationRow {
  id: string
  type: string
  deck_id: string | null
}

/**
 * Where tapping the notification lands. Mirrors NotificationBell's `go()` so
 * the phone and the bell open the same place.
 */
export function routeFor(row: NotificationRow, actorName: string | null): string {
  if (row.type === 'trade_proposal' || row.type === 'trade_response') return '/trading?tab=post'
  if (row.type === 'follow') return actorName ? `/profile/${encodeURIComponent(actorName)}` : '/'
  if (row.deck_id) return `/d/${row.deck_id}`
  return '/'
}

/** Title and body, in the same words as the background runner uses. */
export function buildPushText(row: NotificationRow, actorName: string | null, deckName: string | null) {
  const who = actorName || 'Someone'
  const title = `${who} ${VERB[row.type] || 'interacted with you'}`
  let body = 'Open DeckLoom to see it'
  if ((row.type === 'like' || row.type === 'comment') && deckName) body = deckName
  else if (row.type === 'trade_proposal') body = 'Open DeckLoom to review it'
  return { title, body }
}

/** The FCM HTTP v1 request body for one device. */
export function buildFcmMessage(token: string, row: NotificationRow, actorName: string | null, deckName: string | null) {
  const { title, body } = buildPushText(row, actorName, deckName)
  return {
    message: {
      token,
      notification: { title, body },
      // Strings only: FCM rejects any non-string value in `data`.
      data: { route: routeFor(row, actorName), type: row.type, notification_id: row.id },
      android: {
        priority: 'high',
        notification: {
          // Created by the app (src/lib/pushNotifications.js) at high
          // importance, so it can pop up rather than land silently.
          channel_id: 'social',
          // One live notification per source row: a retried delivery replaces
          // rather than stacks.
          tag: row.id,
        },
      },
    },
  }
}

/**
 * True when FCM says this token will never work again, so it should be deleted.
 * Deliberately narrow: a malformed request (INVALID_ARGUMENT) is OUR bug, and
 * reading it as a dead token would wipe every device on the first bad deploy.
 */
export function isDeadTokenResponse(status: number, body: unknown): boolean {
  if (status === 404) return true
  const details = (body as { error?: { details?: Array<{ errorCode?: string }> } })?.error?.details
  if (!Array.isArray(details)) return false
  return details.some(d => d?.errorCode === 'UNREGISTERED' || d?.errorCode === 'SENDER_ID_MISMATCH')
}

/** Constant-time string compare for the shared webhook secret. */
export function secretsMatch(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

// ── service-account sign-in ─────────────────────────────────────────────────

export interface ServiceAccount {
  project_id: string
  client_email: string
  private_key: string
}

export function parseServiceAccount(raw: string | undefined): ServiceAccount | null {
  if (!raw) return null
  try {
    const sa = JSON.parse(raw)
    if (sa?.project_id && sa?.client_email && sa?.private_key) return sa
  } catch {
    // fall through
  }
  return null
}

export function base64url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function pemToDer(pem: string): Uint8Array {
  const b64 = pem
    .replace(/-----BEGIN [^-]+-----/, '')
    .replace(/-----END [^-]+-----/, '')
    .replace(/\\n/g, '')
    .replace(/\s+/g, '')
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/**
 * A signed JWT assertion for Google's token endpoint (RFC 7523), scoped to FCM
 * sending only — the service account itself can do no more than that if its
 * role is "Firebase Cloud Messaging API Admin".
 */
export async function signServiceAccountJwt(sa: ServiceAccount, nowSeconds: number): Promise<string> {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = base64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  }))
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const unsigned = `${header}.${claims}`
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned))
  return `${unsigned}.${base64url(new Uint8Array(signature))}`
}
