import { describe, expect, it } from 'vitest'
import {
  MB, certCoversHost, decide, evaluateAuth, evaluateCert, evaluateOriginCert, evaluateDatabase, evaluateServiceWorker,
  evaluateSite, evaluateWorker, evaluateWorkflows,
} from '../../scripts/lib/health-core.mjs'

const NOW = Date.parse('2026-12-12T09:00:00Z')
const days = n => new Date(NOW + n * 86400000).toISOString()
const levels = findings => findings.map(f => f.level)

const healthyDb = {
  db_bytes: 361 * MB,
  cron_failures: [],
  cron_overdue: [],
  prices_latest: '2026-12-11',
  moves_latest: '2026-12-11',
  quotas: [],
  signups_24h: 2,
  push_errors: 0,
}

describe('evaluateCert', () => {
  it('passes a trusted cert with a month left', () => {
    expect(evaluateCert('c', { validTo: days(40), authorized: true }, NOW)).toEqual([])
  })
  it('warns when renewal is overdue, goes critical in the last week', () => {
    expect(levels(evaluateCert('c', { validTo: days(15), authorized: true }, NOW))).toEqual(['warn'])
    expect(levels(evaluateCert('c', { validTo: days(3), authorized: true }, NOW))).toEqual(['critical'])
  })
  it('is critical for an untrusted or expired cert and a failed handshake', () => {
    // The 2026-07-27 outage: origin cert expired, Cloudflare answered 526.
    expect(levels(evaluateCert('c', { validTo: days(-1), authorized: false, authError: 'CERT_HAS_EXPIRED' }, NOW))).toEqual(['critical'])
    expect(levels(evaluateCert('c', { error: 'ECONNRESET' }, NOW))).toEqual(['critical'])
  })
})

describe('evaluateOriginCert', () => {
  const GITHUB_WILDCARD = 'DNS:*.github.com, DNS:*.github.io, DNS:*.githubusercontent.com, DNS:github.com, DNS:github.io, DNS:githubusercontent.com'
  it("notes GitHub's shared cert without failing, since SSL mode Full accepts it", () => {
    // What Pages actually served for SNI deckloom.app on 2026-12-12.
    expect(levels(evaluateOriginCert({ validTo: days(76), authorized: false, authError: 'ERR_TLS_CERT_ALTNAME_INVALID', names: GITHUB_WILDCARD }, 'deckloom.app', NOW))).toEqual(['info'])
  })
  it('grades a deckloom.app cert like any other and fails a dead handshake', () => {
    expect(evaluateOriginCert({ validTo: days(40), authorized: true, names: 'DNS:deckloom.app' }, 'deckloom.app', NOW)).toEqual([])
    expect(levels(evaluateOriginCert({ validTo: days(3), authorized: true, names: 'DNS:deckloom.app' }, 'deckloom.app', NOW))).toEqual(['critical'])
    expect(levels(evaluateOriginCert({ error: 'ECONNREFUSED' }, 'deckloom.app', NOW))).toEqual(['critical'])
  })
  it('matches wildcards one label deep only', () => {
    expect(certCoversHost('DNS:*.deckloom.app', 'www.deckloom.app')).toBe(true)
    expect(certCoversHost('DNS:*.deckloom.app', 'deckloom.app')).toBe(false)
    expect(certCoversHost('DNS:*.github.io', 'deckloom.app')).toBe(false)
  })
})

describe('evaluateSite', () => {
  it('reports a Cloudflare challenge on the runner as info once the origin checks out', () => {
    expect(levels(evaluateSite({ status: 200, challenged: true, entry: 'assets/index-abc.js', entryStatus: 200 }))).toEqual(['info'])
  })
  it('needs the homepage and its entry bundle', () => {
    expect(evaluateSite({ status: 200, entry: 'assets/index-abc.js', entryStatus: 200 })).toEqual([])
    expect(levels(evaluateSite({ status: 526 }))).toEqual(['critical'])
    expect(levels(evaluateSite({ status: 200, entry: null }))).toEqual(['critical'])
    expect(levels(evaluateSite({ status: 200, entry: 'assets/index-abc.js', entryStatus: 404 }))).toEqual(['critical'])
  })
})

describe('evaluateServiceWorker', () => {
  it('warns only when Cloudflare serves sw.js from cache', () => {
    expect(evaluateServiceWorker({ status: 200, cacheStatus: 'DYNAMIC' })).toEqual([])
    expect(evaluateServiceWorker({ status: 200, cacheStatus: 'BYPASS' })).toEqual([])
    expect(levels(evaluateServiceWorker({ status: 200, cacheStatus: 'HIT' }))).toEqual(['warn'])
    expect(levels(evaluateServiceWorker({ status: 503 }))).toEqual(['critical'])
  })
})

describe('evaluateWorker', () => {
  it("accepts only the Worker's own 404", () => {
    expect(evaluateWorker({ status: 404, body: 'deck not found' })).toEqual([])
    expect(evaluateWorker({ status: 404, body: '<html>Pages 404</html>' })[0].message).toMatch(/not reaching/)
    expect(evaluateWorker({ status: 502, body: 'deck lookup failed' })[0].message).toMatch(/Supabase/)
  })
})

describe('evaluateAuth', () => {
  const settings = { external: { email: true, google: true, discord: true }, disable_signup: false }
  it('passes with all three sign-in methods on', () => {
    expect(evaluateAuth({ healthStatus: 200, settings })).toEqual([])
  })
  it('flags a disabled provider, disabled signups and a down auth server', () => {
    expect(evaluateAuth({ healthStatus: 200, settings: { ...settings, external: { email: true, google: false, discord: true } } })[0].message).toMatch(/google/)
    expect(evaluateAuth({ healthStatus: 200, settings: { ...settings, disable_signup: true } })[0].message).toMatch(/signups/)
    expect(levels(evaluateAuth({ healthStatus: 503 }))).toEqual(['critical'])
  })
})

describe('evaluateDatabase', () => {
  it('passes a healthy snapshot', () => {
    expect(evaluateDatabase(healthyDb, NOW)).toEqual([])
  })
  it('grades database size against the 500 MB read-only cap', () => {
    expect(levels(evaluateDatabase({ ...healthyDb, db_bytes: 455 * MB }, NOW))).toEqual(['warn'])
    expect(levels(evaluateDatabase({ ...healthyDb, db_bytes: 480 * MB }, NOW))).toEqual(['critical'])
  })
  it('is critical when the RPC cannot be called at all', () => {
    expect(levels(evaluateDatabase({ error: 'HTTP 401' }, NOW))).toEqual(['critical'])
    expect(levels(evaluateDatabase(null, NOW))).toEqual(['critical'])
  })
  it('warns on cron failures, overdue jobs, stale prices, quotas, signup bursts and push errors', () => {
    const f = evaluateDatabase({
      ...healthyDb,
      cron_failures: [{ job: 'daily-profile-stats', status: 'failed', start: 'x', message: 'boom' }],
      cron_overdue: [{ job: 'weekly-card-prices-reindex', last_start: null }],
      prices_latest: '2026-12-10',
      moves_latest: '2026-12-09',
      quotas: [{ bucket: 'feedback', who: 'anon', n: 50, limit: 50 }],
      signups_24h: 40,
      push_errors: 3,
    }, NOW)
    expect(levels(f).every(l => l === 'warn')).toBe(true)
    expect(f.map(x => x.check)).toEqual(['pg_cron', 'pg_cron', 'Card prices', 'Price movers', 'Write quota', 'Signups', 'Push'])
    expect(f.find(x => x.check === 'Write quota').message).toMatch(/limit reached/)
  })
  it("tolerates yesterday's prices, since the 03:20 sync often starts in the evening", () => {
    expect(evaluateDatabase({ ...healthyDb, prices_latest: '2026-12-11', moves_latest: '2026-12-10' }, NOW)).toEqual([])
  })
})

describe('evaluateWorkflows', () => {
  const fresh = {
    'card-price-sync.yml': days(-1),
    'price-history-sync.yml': days(-1),
    'db-backup.yml': days(-1),
    'oracle-card-sync.yml': days(-6),
    'precon-sync.yml': days(-1),
  }
  it('allows for late GitHub schedules', () => {
    expect(evaluateWorkflows(fresh, NOW)).toEqual([])
  })
  it('flags a workflow that stopped succeeding', () => {
    const f = evaluateWorkflows({ ...fresh, 'db-backup.yml': days(-2.5) }, NOW)
    expect(f).toHaveLength(1)
    expect(f[0].message).toMatch(/Database backup/)
  })
  it('watches the daily precon sync', () => {
    const f = evaluateWorkflows({ ...fresh, 'precon-sync.yml': days(-2) }, NOW)
    expect(f.map(x => x.message)).toEqual([expect.stringMatching(/Commander precon sync/)])
  })
})

describe('decide', () => {
  const findings = [{ level: 'warn', check: 'a', message: '' }]
  it('never fails on info', () => {
    expect(decide([{ level: 'info', check: 'c', message: '' }], { daily: true }).failed).toBe(false)
  })
  it('fails hourly runs only on critical findings, daily runs on warnings too', () => {
    expect(decide(findings).failed).toBe(false)
    expect(decide(findings, { daily: true }).failed).toBe(true)
    expect(decide([{ level: 'critical', check: 'b', message: '' }]).failed).toBe(true)
  })
})
