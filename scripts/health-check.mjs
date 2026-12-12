// Health check for deckloom.app, run hourly by .github/workflows/health-check.yml.
// A non-zero exit fails the run, and GitHub emails the owner about it.
//
// Node built-ins only, so the workflow needs no `npm ci`. Every probe is
// retried once after a pause: a single network blip from a GitHub runner must
// not send an email. The rules for what counts as broken live in
// scripts/lib/health-core.mjs.
//
// Env: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
//      GITHUB_TOKEN + GITHUB_REPOSITORY (optional, for workflow freshness),
//      HEALTH_DAILY=1 to fail on warnings too.

import tls from 'node:tls'
import https from 'node:https'
import { appendFileSync } from 'node:fs'
import {
  SCHEDULED_WORKFLOWS, decide, evaluateAuth, evaluateCert, evaluateDatabase,
  evaluateOriginCert, evaluateServiceWorker, evaluateSite, evaluateWorker, evaluateWorkflows,
} from './lib/health-core.mjs'

const SITE = 'https://deckloom.app'
// GitHub Pages' published A records; the origin cert is checked on the first that answers.
const PAGES_IPS = ['185.199.108.153', '185.199.109.153', '185.199.110.153', '185.199.111.153']
const PROBE_DECK = '00000000-0000-0000-0000-000000000000'
const RETRY_DELAY_MS = 20_000
// Browser-style "compatible" form, as uptime monitors use: Cloudflare's Browser
// Integrity Check answers a bare tool UA with 403 on HTML pages.
const UA = 'Mozilla/5.0 (compatible; deckloom-health-check; +https://github.com/themazzy/arcanevault)'

const env = process.env
const daily = env.HEALTH_DAILY === '1'

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function get(url, { headers = {}, method = 'GET', body } = {}) {
  try {
    const res = await fetch(url, {
      method, body, redirect: 'manual',
      headers: { 'user-agent': UA, ...headers },
      signal: AbortSignal.timeout(15_000),
    })
    return { status: res.status, headers: res.headers, text: await res.text() }
  } catch (err) {
    return { status: null, error: err.cause?.code || err.name || String(err), headers: new Headers(), text: '' }
  }
}

function peerCert(host, servername) {
  return new Promise(resolve => {
    const socket = tls.connect({ host, port: 443, servername, rejectUnauthorized: false, timeout: 15_000 }, () => {
      const c = socket.getPeerCertificate()
      // Connecting by IP makes Node check the cert's names against the IP, so an
      // ALTNAME error here only means "chain fine, name not checked yet". Check
      // the name against the SNI host ourselves.
      let authError = socket.authorizationError ? String(socket.authorizationError) : null
      if (authError === 'ERR_TLS_CERT_ALTNAME_INVALID') {
        const idErr = tls.checkServerIdentity(servername, c)
        authError = idErr ? (idErr.code || idErr.message) : null
      }
      resolve({ validTo: c?.valid_to ? new Date(c.valid_to).toISOString() : null, authorized: !authError, authError, names: c?.subjectaltname || null })
      socket.end()
    })
    socket.on('timeout', () => { socket.destroy(); resolve({ error: 'timeout' }) })
    socket.on('error', err => resolve({ error: err.code || err.message }))
  })
}

async function originCert() {
  let last
  for (const ip of PAGES_IPS) {
    last = await peerCert(ip, 'deckloom.app')
    if (!last.error) return last
  }
  return last
}

// GET from GitHub Pages directly, as Cloudflare does under SSL mode Full:
// SNI + Host deckloom.app, certificate not verified.
function originGet(path) {
  return new Promise(resolve => {
    const req = https.request({
      host: PAGES_IPS[0], port: 443, path, servername: 'deckloom.app', rejectUnauthorized: false,
      headers: { host: 'deckloom.app', 'user-agent': UA, accept: 'text/html' }, timeout: 15_000,
    }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', d => { text += d })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', err => resolve({ status: null, error: err.code || err.message, text: '' }))
    req.end()
  })
}

async function checkSite() {
  let home = await get(`${SITE}/`, { headers: { accept: 'text/html' } })
  const mitigated = home.headers.get('cf-mitigated')
  const challenged = home.status === 403 && mitigated === 'challenge'
  if (challenged) home = await originGet('/')
  const entry = home.text.match(/assets\/index-[^"']+\.js/)?.[0] || null
  const entryRes = entry ? await get(`${SITE}/${entry}`) : null
  // A Cloudflare block names itself in cf-mitigated or an error code; say so,
  // since that is a WAF/bot setting rather than the site being down.
  const cfCode = home.text.match(/error code:?\s*(\d{4})/i)?.[1]
  const why = !challenged && mitigated ? `Cloudflare ${mitigated}` : cfCode ? `Cloudflare error ${cfCode}` : null
  const status = home.status == null ? home.error : why ? `${home.status} (${why})` : home.status
  return evaluateSite({ status: home.status === 200 ? 200 : status, challenged, entry, entryStatus: entryRes?.status })
}

async function checkServiceWorker() {
  const sw = await get(`${SITE}/sw.js`)
  return evaluateServiceWorker({ status: sw.status ?? sw.error, cacheStatus: sw.headers.get('cf-cache-status') })
}

async function checkWorker() {
  const res = await get(`${SITE}/api/decklist/${PROBE_DECK}.txt`)
  return evaluateWorker({ status: res.status ?? res.error, body: res.text })
}

async function checkAuth() {
  const headers = { apikey: env.SUPABASE_ANON_KEY }
  const health = await get(`${env.SUPABASE_URL}/auth/v1/health`, { headers })
  const settingsRes = await get(`${env.SUPABASE_URL}/auth/v1/settings`, { headers })
  let settings = null
  try { settings = JSON.parse(settingsRes.text) } catch { /* reported as missing */ }
  return evaluateAuth({ healthStatus: health.status ?? health.error, settings })
}

async function checkDatabase() {
  const key = env.SUPABASE_SERVICE_ROLE_KEY
  const res = await get(`${env.SUPABASE_URL}/rest/v1/rpc/monitoring_status`, {
    method: 'POST', body: '{}',
    headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  })
  let status = null
  if (res.status === 200) {
    try { status = JSON.parse(res.text) } catch { status = { error: 'unreadable JSON' } }
  } else {
    status = { error: `HTTP ${res.status ?? res.error} ${res.text.slice(0, 200)}` }
  }
  return evaluateDatabase(status)
}

async function checkWorkflows() {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) return evaluateWorkflows(null)
  const latest = {}
  for (const w of SCHEDULED_WORKFLOWS) {
    const res = await get(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/${w.file}/runs?status=success&per_page=1`, {
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' },
    })
    if (res.status !== 200) return evaluateWorkflows(null)
    latest[w.file] = JSON.parse(res.text).workflow_runs?.[0]?.created_at || null
  }
  return evaluateWorkflows(latest)
}

const CHECKS = [
  ['Site', checkSite],
  ['Service worker', checkServiceWorker],
  ['Origin certificate', async () => evaluateOriginCert(await originCert())],
  ['Edge certificate', async () => evaluateCert('Edge certificate (Cloudflare)', await peerCert('deckloom.app', 'deckloom.app'))],
  ['og Worker', checkWorker],
  ['Supabase Auth', checkAuth],
  ['Database', checkDatabase],
  ['Actions', checkWorkflows],
]

async function runCheck(name, fn) {
  let findings = await fn()
  if (findings.some(f => f.level === 'critical')) {
    await sleep(RETRY_DELAY_MS)
    findings = await fn()
  }
  return { name, findings }
}

for (const key of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']) {
  if (!env[key]) { console.log(`::error::${key} is not set`); process.exit(1) }
}

const results = await Promise.all(CHECKS.map(([name, fn]) => runCheck(name, fn)))
const all = results.flatMap(r => r.findings)
const { failed, failing } = decide(all, { daily })

const lines = [`## Deckloom health ${failed ? 'FAILED' : 'OK'} (${daily ? 'daily' : 'hourly'} run)`, '']
for (const r of results) {
  const lv = r.findings.map(f => f.level)
  const mark = lv.includes('critical') ? 'CRITICAL' : lv.includes('warn') ? 'warn' : 'ok'
  lines.push(`- **${r.name}**: ${mark}`)
  for (const f of r.findings) lines.push(`  - ${f.message}`)
}
console.log(lines.join('\n'))
if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n')

for (const f of all) {
  const kind = f.level === 'info' ? 'notice' : f.level === 'critical' || daily ? 'error' : 'warning'
  console.log(`::${kind} title=${f.check}::${f.message}`)
}
if (failed) {
  console.log(`\n${failing.length} problem(s) fail this run.`)
  process.exit(1)
}
