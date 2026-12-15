// Pure rules for the Health Check workflow (scripts/health-check.mjs).
// Tested in src/lib/healthCheck.test.js. No I/O here: the runner gathers the
// facts, these functions decide what counts as broken.
//
// Three levels:
//   critical — users are affected now (site, cert, auth, worker, DB nearly
//              read-only). Fails every run, so it emails every hour until fixed.
//   warn     — slow-burning (cron stopped, prices stale, quotas filling, DB
//              growing). Logged hourly, fails only the once-a-day run, so one
//              email a day instead of 24.
//   info     — worth knowing, never fails a run.

export const MB = 1024 * 1024

export const THRESHOLDS = {
  dbWarnBytes: 450 * MB,
  dbCriticalBytes: 475 * MB,       // the free plan goes read-only at 500 MB
  certWarnDays: 21,                // GitHub / Cloudflare renew ~30 days out
  certCriticalDays: 7,
  signupsWarn24h: 25,              // highest real day so far: 5
  pricesMaxAgeDays: 1,             // 03:20 sync, which GitHub starts up to ~17 h late
  movesMaxAgeDays: 2,              // 15:30 movers sync, started as late as next morning
}

// Scheduled Actions workflows and how long since their last success is too long.
// GitHub has started the 03:20 sync as late as 19:50, so daily gets 40 h.
export const SCHEDULED_WORKFLOWS = [
  { file: 'card-price-sync.yml', label: 'Card price sync', maxAgeHours: 40 },
  { file: 'price-history-sync.yml', label: 'Price movers sync', maxAgeHours: 40 },
  { file: 'db-backup.yml', label: 'Database backup', maxAgeHours: 40 },
  { file: 'oracle-card-sync.yml', label: 'Oracle card sync', maxAgeHours: 8 * 24 + 12 },
  { file: 'precon-sync.yml', label: 'Commander precon sync', maxAgeHours: 40 },
]

export const AUTH_PROVIDERS = ['email', 'google', 'discord']

const DAY_MS = 24 * 3600 * 1000

const finding = (level, check, message) => ({ level, check, message })

export function utcDate(d) {
  return new Date(d).toISOString().slice(0, 10)
}

export function daysBetweenDates(fromYmd, toYmd) {
  return Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / DAY_MS)
}

export function evaluateCert(label, cert, now = Date.now()) {
  if (!cert || cert.error) return [finding('critical', label, `TLS handshake failed: ${cert?.error || 'no certificate'}`)]
  const daysLeft = (Date.parse(cert.validTo) - now) / DAY_MS
  const shown = `${Math.floor(daysLeft)} days left (expires ${cert.validTo})`
  if (!cert.authorized) return [finding('critical', label, `certificate not trusted: ${cert.authError || 'unknown'}; ${shown}`)]
  if (daysLeft < THRESHOLDS.certCriticalDays) return [finding('critical', label, `certificate nearly expired: ${shown}`)]
  if (daysLeft < THRESHOLDS.certWarnDays) return [finding('warn', label, `certificate not renewed yet: ${shown}`)]
  return []
}

// The origin (GitHub Pages) behind Cloudflare's SSL mode "Full". Full accepts
// any certificate, so what must hold is only that the TLS handshake works.
// Measured 2026-12-12: Pages answers SNI deckloom.app with GitHub's shared
// *.github.io certificate, not a deckloom.app one, so "Full (strict)" would
// 526 every visitor. If a deckloom.app cert ever appears, its expiry is graded.
export function evaluateOriginCert(cert, host = 'deckloom.app', now = Date.now()) {
  const label = 'Origin certificate (GitHub Pages)'
  if (!cert || cert.error) return [finding('critical', label, `TLS handshake failed: ${cert?.error || 'no certificate'}; Cloudflare cannot reach the origin`)]
  if (cert.names && !certCoversHost(cert.names, host)) {
    return [finding('info', label, `origin serves a certificate for ${cert.names} — fine under SSL mode Full, Full (strict) would answer 526`)]
  }
  return evaluateCert(label, cert, now)
}

export function certCoversHost(names, host) {
  return String(names).split(/,\s*/).some(n => {
    const name = n.replace(/^DNS:/, '').toLowerCase()
    if (name === host) return true
    return name.startsWith('*.') && host.endsWith(name.slice(1)) && host.split('.').length === name.split('.').length
  })
}

// The homepage must answer 200 and name an entry bundle that itself loads.
// Cloudflare challenges GitHub's datacenter runners on HTML (measured
// 2026-12-12: cf-mitigated: challenge while /sw.js and the Worker answer), so
// a challenged homepage is read from the origin instead; that is reported as
// info, since real visitors are not affected and UptimeRobot covers the edge.
export function evaluateSite({ status, challenged, entry, entryStatus } = {}) {
  if (status !== 200) return [finding('critical', 'Site', `https://deckloom.app/ answered ${status ?? 'nothing'}`)]
  if (!entry) return [finding('critical', 'Site', 'homepage HTML names no assets/index-*.js bundle')]
  if (entryStatus !== 200) return [finding('critical', 'Site', `entry bundle ${entry} answered ${entryStatus ?? 'nothing'}`)]
  if (challenged) return [finding('info', 'Site', 'Cloudflare challenged the runner on HTML; homepage checked at the origin, bundle through Cloudflare')]
  return []
}

// /sw.js must bypass the Cloudflare cache (CLAUDE.md, "/sw.js must bypass").
export function evaluateServiceWorker({ status, cacheStatus } = {}) {
  if (status !== 200) return [finding('critical', 'Service worker', `/sw.js answered ${status ?? 'nothing'}`)]
  if (cacheStatus && cacheStatus.toUpperCase() === 'HIT') {
    return [finding('warn', 'Service worker', 'cf-cache-status HIT: the Cloudflare bypass rule for /sw.js is gone, deploys will land hours late')]
  }
  return []
}

// A random deck id through /api/decklist/ exercises Cloudflare → Worker →
// Supabase RPC. The Worker answers exactly "deck not found" with 404; GitHub
// Pages' 404 page means the Worker route is gone, 502 means Supabase failed.
export function evaluateWorker({ status, body } = {}) {
  if (status === 404 && String(body || '').trim() === 'deck not found') return []
  if (status === 404) return [finding('critical', 'og Worker', 'route /api/* is not reaching the deckloom-og Worker (got the Pages 404)')]
  return [finding('critical', 'og Worker', `decklist probe answered ${status ?? 'nothing'}${status === 502 ? ' (Worker could not reach Supabase)' : ''}`)]
}

export function evaluateAuth({ healthStatus, settings } = {}) {
  if (healthStatus !== 200) return [finding('critical', 'Supabase Auth', `/auth/v1/health answered ${healthStatus ?? 'nothing'}`)]
  if (!settings) return [finding('critical', 'Supabase Auth', '/auth/v1/settings returned no JSON')]
  const out = []
  const off = AUTH_PROVIDERS.filter(p => settings.external?.[p] !== true)
  if (off.length) out.push(finding('critical', 'Supabase Auth', `sign-in provider disabled: ${off.join(', ')}`))
  if (settings.disable_signup) out.push(finding('critical', 'Supabase Auth', 'new signups are disabled'))
  return out
}

// `status` is public.monitoring_status() (migration 20261212113633).
export function evaluateDatabase(status, now = Date.now()) {
  if (!status || status.error) {
    return [finding('critical', 'Database', `monitoring_status() failed: ${status?.error || 'no response'}`)]
  }
  const out = []
  const today = utcDate(now)
  const mb = (status.db_bytes / MB).toFixed(0)

  if (status.db_bytes >= THRESHOLDS.dbCriticalBytes) out.push(finding('critical', 'Database size', `${mb} MB of 500 MB; read-only at 500`))
  else if (status.db_bytes >= THRESHOLDS.dbWarnBytes) out.push(finding('warn', 'Database size', `${mb} MB of 500 MB`))

  for (const f of status.cron_failures || []) {
    out.push(finding('warn', 'pg_cron', `${f.job} ${f.status} at ${f.start}: ${f.message}`))
  }
  for (const o of status.cron_overdue || []) {
    out.push(finding('warn', 'pg_cron', `${o.job} has not run since ${o.last_start || 'ever'}`))
  }

  const staleness = [
    ['Card prices', status.prices_latest, THRESHOLDS.pricesMaxAgeDays],
    ['Price movers', status.moves_latest, THRESHOLDS.movesMaxAgeDays],
  ]
  for (const [label, latest, maxAge] of staleness) {
    if (!latest) out.push(finding('warn', label, 'no rows at all'))
    else if (daysBetweenDates(latest, today) > maxAge) out.push(finding('warn', label, `newest data is from ${latest}`))
  }

  for (const q of status.quotas || []) {
    const hit = q.n >= q.limit
    out.push(finding('warn', 'Write quota', `${q.bucket} (${q.who}) at ${q.n}/${q.limit} today${hit ? ', limit reached' : ''}`))
  }
  if (status.signups_24h > THRESHOLDS.signupsWarn24h) {
    out.push(finding('warn', 'Signups', `${status.signups_24h} new accounts in 24 h`))
  }
  if (status.push_errors > 0) {
    out.push(finding('warn', 'Push', `${status.push_errors} failed calls to send-push in the last hours`))
  }
  return out
}

// `latest` maps workflow file → ISO time of its newest successful run (or null).
export function evaluateWorkflows(latest, now = Date.now()) {
  if (!latest) return [finding('warn', 'Actions', 'could not read workflow runs')]
  const out = []
  for (const w of SCHEDULED_WORKFLOWS) {
    const at = latest[w.file]
    if (!at) { out.push(finding('warn', 'Actions', `${w.label}: no successful run found`)); continue }
    const hours = (now - Date.parse(at)) / 3600000
    if (hours > w.maxAgeHours) out.push(finding('warn', 'Actions', `${w.label}: last success ${Math.round(hours)} h ago`))
  }
  return out
}

export function decide(findings, { daily = false } = {}) {
  const failing = findings.filter(f => f.level === 'critical' || (daily && f.level === 'warn'))
  return { failed: failing.length > 0, failing }
}
