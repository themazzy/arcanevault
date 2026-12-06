import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { generateKeyPairSync, createVerify } from 'node:crypto'
import {
  SOCIAL_TYPES,
  buildFcmMessage,
  buildPushText,
  isDeadTokenResponse,
  parseServiceAccount,
  routeFor,
  secretsMatch,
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

describe('the webhook secret', () => {
  it('matches only the exact value, and never an empty one', () => {
    expect(secretsMatch('abc', 'abc')).toBe(true)
    expect(secretsMatch('abc', 'abd')).toBe(false)
    expect(secretsMatch('', '')).toBe(false)
    expect(secretsMatch('abc', 'abcd')).toBe(false)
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
  const sql = readFileSync(resolve(process.cwd(), 'supabase/migrations/20261206120000_push_notifications.sql'), 'utf8')

  it('fires for exactly the types send-push will deliver', () => {
    const when = sql.match(/when \(new\.type in \(([^)]*)\)\)/)[1]
    const types = when.split(',').map(t => t.trim().replace(/'/g, ''))
    expect(types.sort()).toEqual([...SOCIAL_TYPES].sort())
  })

  it('keeps the secret and URL out of the repo', () => {
    expect(sql).toContain("vault.decrypted_secrets where name = 'push_webhook_secret'")
    expect(sql).not.toMatch(/https:\/\/[a-z0-9]{20}\.supabase\.co/)
  })

  it('gives clients no direct access to the token table', () => {
    expect(sql).toContain('revoke all on public.push_tokens from public, anon, authenticated')
    expect(sql).not.toMatch(/create policy[^;]*push_tokens/)
  })
})
