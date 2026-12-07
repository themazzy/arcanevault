import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { generateKeyPairSync, createVerify } from 'node:crypto'
import {
  SOCIAL_TYPES,
  buildFcmMessage,
  buildPushText,
  buildPriceAlertMessage,
  buildPriceAlertText,
  isDeadTokenResponse,
  parsePriceAlertKey,
  parseServiceAccount,
  routeFor,
  signServiceAccountJwt,
} from '../../supabase/functions/send-push/push.ts'

const row = (over = {}) => ({ id: 'n-1', type: 'like', deck_id: 'deck-1', ...over })

describe('what a push says', () => {
  it('names the actor and the deck', () => {
    expect(buildPushText(row(), 'Jan', 'Atraxa Superfriends')).toEqual({
      title: 'Jan liked your deck',
      body: 'Atraxa Superfriends',
    })
  })

  it('survives a missing nickname or deck', () => {
    expect(buildPushText(row({ type: 'comment' }), null, null)).toEqual({
      title: 'Someone commented on your deck',
      body: 'Open DeckLoom to see it',
    })
  })

  it('asks for a review on a trade proposal', () => {
    expect(buildPushText(row({ type: 'trade_proposal', deck_id: null }), 'Ana', null).body)
      .toBe('Open DeckLoom to review it')
  })
})

describe('where tapping a push goes', () => {
  // Must match NotificationBell's go(), so the phone and the bell agree.
  it('opens the deck for likes and comments', () => {
    expect(routeFor(row(), 'Jan')).toBe('/d/deck-1')
    expect(routeFor(row({ type: 'comment' }), 'Jan')).toBe('/d/deck-1')
  })

  it('opens the follower profile, encoded', () => {
    expect(routeFor(row({ type: 'follow', deck_id: null }), 'Jan K')).toBe('/profile/Jan%20K')
  })

  it('opens the trade post for trade activity', () => {
    expect(routeFor(row({ type: 'trade_response', deck_id: null }), 'Jan')).toBe('/trading?tab=post')
  })
})

describe('the FCM message', () => {
  it('carries only string data and targets the social channel', () => {
    const { message } = buildFcmMessage('tok', row(), 'Jan', 'Deck')
    expect(message.token).toBe('tok')
    for (const value of Object.values(message.data)) expect(typeof value).toBe('string')
    expect(message.android.notification.channel_id).toBe('social')
    expect(message.android.priority).toBe('high')
  })
})

describe('dead tokens', () => {
  it('drops unregistered tokens', () => {
    expect(isDeadTokenResponse(404, null)).toBe(true)
    expect(isDeadTokenResponse(400, { error: { details: [{ errorCode: 'UNREGISTERED' }] } })).toBe(true)
  })

  it('keeps tokens on our own malformed request or a Google outage', () => {
    // Reading INVALID_ARGUMENT as dead would wipe every device after one bad deploy.
    expect(isDeadTokenResponse(400, { error: { details: [{ errorCode: 'INVALID_ARGUMENT' }] } })).toBe(false)
    expect(isDeadTokenResponse(503, null)).toBe(false)
    expect(isDeadTokenResponse(401, { error: {} })).toBe(false)
  })
})

describe('service-account sign-in', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const sa = { project_id: 'deckloom-test', client_email: 'push@deckloom-test.iam.gserviceaccount.com', private_key: pem }

  it('reads a service account and rejects anything else', () => {
    expect(parseServiceAccount(JSON.stringify(sa))?.project_id).toBe('deckloom-test')
    expect(parseServiceAccount('{"project_id":"x"}')).toBeNull()
    expect(parseServiceAccount('not json')).toBeNull()
    expect(parseServiceAccount(undefined)).toBeNull()
  })

  it('signs an RS256 assertion Google can verify, scoped to FCM only', async () => {
    const jwt = await signServiceAccountJwt(sa, 1_700_000_000)
    const [header, claims, signature] = jwt.split('.')
    const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))

    expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT' })
    expect(decode(claims)).toMatchObject({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      exp: 1_700_003_600,
    })

    const verifier = createVerify('RSA-SHA256')
    verifier.update(`${header}.${claims}`)
    expect(verifier.verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(true)
  })

  it('accepts a key whose newlines arrived escaped', async () => {
    const escaped = { ...sa, private_key: pem.replace(/\n/g, '\\n') }
    await expect(signServiceAccountJwt(escaped, 1_700_000_000)).resolves.toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/)
  })
})

describe('the database trigger', () => {
  const sql = readFileSync(resolve(process.cwd(), 'supabase/migrations/20261206113500_push_notifications.sql'), 'utf8')

  it('fires for exactly the types send-push will deliver', () => {
    const when = sql.match(/when \(new\.type in \(([^)]*)\)\)/)[1]
    const types = when.split(',').map(t => t.trim().replace(/'/g, ''))
    expect(types.sort()).toEqual([...SOCIAL_TYPES].sort())
  })

  it('keeps the secret and URL out of the repo', () => {
    expect(sql).toContain("vault.decrypted_secrets where name = 'push_webhook_secret'")
    expect(sql).not.toMatch(/https:\/\/[a-z0-9]{20}\.supabase\.co/)
  })

  it('lets only service_role check the webhook secret', () => {
    expect(sql).toContain('revoke execute on function public.verify_push_secret(text) from public, anon, authenticated')
    expect(sql).toContain('grant execute on function public.verify_push_secret(text) to service_role')
  })

  it('gives clients no direct access to the token table', () => {
    expect(sql).toContain('revoke all on public.push_tokens from public, anon, authenticated')
    expect(sql).not.toMatch(/create policy[^;]*push_tokens/)
  })
})

// Price alerts are pushed by a daily database job, one push per person.
describe('price alert pushes', () => {
  const alert = (over = {}) => ({ name: 'Sol Ring', delta: 0.62, pct: 31.2, price_to: 2.6, ...over })

  it('words one mover like the app does', () => {
    expect(buildPriceAlertText([alert()], '€')).toEqual({ title: 'Sol Ring rose 31%', body: 'Up to €2.60' })
    expect(buildPriceAlertText([alert({ delta: -1.5, pct: -22 })], '$').title).toBe('Sol Ring fell 22%')
  })

  it('summarises several movers, biggest first, in one push', () => {
    const text = buildPriceAlertText([
      alert({ name: 'A', delta: 0.5 }),
      alert({ name: 'B', delta: -3 }),
      alert({ name: 'C', delta: 1 }),
      alert({ name: 'D', delta: 0.2 }),
    ], '€')
    expect(text.title).toBe('4 cards moved in price')
    expect(text.body.split('\n')).toEqual(['B: −€3.00', 'C: +€1.00', 'A: +€0.50'])
  })

  it('reads the same keys the app writes', () => {
    expect(parsePriceAlertKey('price:abc:2026-12-06:foil')).toEqual({ scryfall_id: 'abc', move_date: '2026-12-06', finish: 'foil' })
    expect(parsePriceAlertKey('milestone:1')).toBeNull()
    expect(parsePriceAlertKey('price:abc:2026-12-06:etched')).toBeNull()
  })

  it('posts high priority on the price alert channel and opens Home', () => {
    const { message } = buildPriceAlertMessage('tok', { title: 't', body: 'b' }, 'price:2026-12-06')
    expect(message.android).toEqual({ priority: 'high', notification: { channel_id: 'price_alerts', tag: 'price:2026-12-06' } })
    expect(message.data).toEqual({ route: '/', type: 'price_alert' })
  })
})

describe('the daily price alert job', () => {
  const sql = readFileSync(resolve(process.cwd(), 'supabase/migrations/20261207171500_price_alert_push.sql'), 'utf8')

  it('runs in the morning, not when GitHub happens to finish the movers sync', () => {
    expect(sql).toMatch(/cron\.schedule\('daily-price-alert-pushes', '0 8 \* \* \*'/)
  })

  it('never notifies twice about a move the app already recorded', () => {
    expect(sql).toMatch(/on conflict \(user_id, milestone_id\) do nothing/)
  })

  it('only reaches people with a phone, alerts and phone notifications on', () => {
    expect(sql).toMatch(/price_alerts_enabled/)
    expect(sql).toMatch(/phone_notifications_enabled/)
    expect(sql).toMatch(/from public\.push_tokens/)
  })

  it('caps a day at 10 alerts per person, like the app', () => {
    expect(sql).toMatch(/a\.rn <= 10/)
  })

  it('is not callable by clients', () => {
    expect(sql).toMatch(/revoke execute on function private\.queue_price_alert_pushes\(\) from public, anon, authenticated/)
  })
})

