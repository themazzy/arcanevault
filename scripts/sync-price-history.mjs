import 'dotenv/config'
import { createClient } from '@supabase/supabase-js'
import { streamBulkEntries } from './lib/mtgjson-stream.mjs'
import { resolveScryfallIdMap } from './lib/mtgjson-ids.mjs'
import { upsertWithRetry } from './lib/sync-retry.mjs'
import {
  HISTORY_DAYS,
  SERIES_COLUMNS,
  STAGING_SPAN,
  daysBetween,
  fillSlots,
  foldEntryInto,
  globallyMissingSlots,
  priceMovesFor,
  isoDay,
  mergeAccumulators,
  rowFromAccumulator,
  stagingBase,
  windowStart,
} from './lib/price-history-core.mjs'

// Finds each day's price movers from MTGJSON's rolling AllPrices export and
// writes them to card_price_moves, which is what feeds price alerts.
//
// NOTHING IS PERSISTED PER PRINTING. This job used to fill card_price_history
// as well — one row per printing holding a 60-day array — and that table was
// dropped 2026-09-18 at 142 MB of a 500 MB database. The arrays were only ever
// read to draw a chart, and they could not be kept cheaply: the window slides
// daily, so every one of the 101,579 rows genuinely changed on every run and
// Postgres sat at ~1.6x the live size in churn space that no VACUUM returns.
// Do not reintroduce a per-printing table here without a space budget that
// accounts for a full daily rewrite, not just the live row size.
//
// The series are still built in memory, because a mover is a day-over-day
// comparison and needs yesterday's price next to today's. priceMovesFor reads
// only the last two slots of each one.
//
// Why MTGJSON and not our own accumulation: Scryfall publishes only today's
// price, so a day-over-day delta on the day we ship would have nothing to
// compare against. Its paper.cardmarket.retail numbers were verified identical
// to card_prices.price_regular_eur to the cent (both are Cardmarket trend), so
// an alert fires on the number the rest of the app already shows.
//
// Why bulk and not per-card: there is no per-card endpoint. The only artifact
// is a 143 MB gzip, which is also why both files are STREAMED — AllPrices
// uncompressed exceeds Node's maximum string length and cannot be JSON.parse'd.
//
// Streaming the file is not on its own enough to stream the JOB: what the
// stream retains decides the peak. Every date map is therefore folded into a
// dense Int32 cent array on arrival (see the staging-window note in
// price-history-core.mjs) and MTGJSON's own objects are dropped immediately.
// Retaining them instead exhausted the heap twice, the second time within one
// commit of the first fix.

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY
const USER_AGENT = 'DeckLoomPriceHistorySync/1.0'
const PRICES_URL = 'https://mtgjson.com/api/v5/AllPrices.json.gz'
// Mover rows are tiny, but a volatile day can produce thousands, so batches
// stay modest to keep each statement well inside the timeout. Same reasoning
// as the oracle sync's 100.
const UPSERT_BATCH = 250
const LOG_EVERY = 20000
// Movers are kept long enough for someone who opens the app weekly to still
// see what happened, and no longer — the table is regenerated daily anyway.
const MOVE_RETENTION_DAYS = 7

if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error('Missing SUPABASE_URL and/or SUPABASE_SERVICE_ROLE_KEY.')
  process.exit(1)
}

const sb = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
})

/**
 * Daily movers, computed once for the whole catalogue.
 *
 * This is what makes price alerts free: no per-user work happens anywhere. Each
 * client reads this short list and intersects it against the collection it
 * already holds, so tightening a threshold is a local filter rather than a
 * recompute. Stored at a floor looser than any sane setting — see MIN_MOVE_PCT.
 *
 * Rows older than the retention window are pruned here rather than on a cron,
 * so the table cannot outlive the job that fills it.
 */
async function writeMovers(rows, filled, moveDate) {
  const moves = []
  for (const row of rows) moves.push(...priceMovesFor(row, filled, moveDate))

  if (moves.length) {
    for (let i = 0; i < moves.length; i += UPSERT_BATCH) {
      await upsertWithRetry(
        moves.slice(i, i + UPSERT_BATCH),
        batch => sb.from('card_price_moves')
          .upsert(batch, { onConflict: 'scryfall_id,move_date,currency,finish' }),
      )
    }
  }

  const cutoff = isoDay(Date.parse(`${moveDate}T00:00:00Z`) - MOVE_RETENTION_DAYS * 86400000)
  const { error } = await sb.from('card_price_moves').delete().lt('move_date', cutoff)
  if (error) throw error

  const rises = moves.filter(m => m.delta > 0).length
  console.log(`[Price History] ${moves.length} movers on ${moveDate} (${rises} up, ${moves.length - rises} down); pruned before ${cutoff}.`)
}

async function main() {
  const started = Date.now()

  // Prices are read first and keyed by uuid, so the id map can be validated
  // against what the file actually contains before committing to it.
  console.log('[Price History] Streaming AllPrices…')
  const byUuid = new Map()
  const stats = { latest: null, outOfRange: 0 }
  let scanned = 0
  let buildDate = null
  let baseDate = null

  for await (const [uuid, entry] of streamBulkEntries(PRICES_URL, {
    userAgent: USER_AGENT,
    onMeta: meta => { buildDate = meta?.date || null },
  })) {
    scanned++
    if (scanned % LOG_EVERY === 0) {
      console.log(`[Price History] scanned ${scanned.toLocaleString()} printings…`)
    }
    if (!baseDate) {
      // Today only if the file declined to say — its own build date is both
      // more accurate and immune to the runner's clock.
      baseDate = stagingBase(buildDate || isoDay(Date.now()))
      console.log(`[Price History] AllPrices built ${buildDate || '(no meta)'} — staging ${STAGING_SPAN} days from ${baseDate}.`)
    }
    // Only the days we store survive this line. MTGJSON's own date maps are
    // dropped with the entry: keeping them is what exhausted the heap.
    const acc = foldEntryInto(null, entry, baseDate, STAGING_SPAN, stats)
    if (acc) byUuid.set(uuid, acc)
  }

  if (!stats.latest) throw new Error('No Cardmarket or TCGplayer dates found in AllPrices — has the format changed?')

  const latest = stats.latest
  const startDate = windowStart(latest, HISTORY_DAYS)
  // A window that does not fit the staging span means the anchor was wrong and
  // days have already been dropped on the floor. Fail rather than write a row
  // that is silently short of history.
  if (daysBetween(baseDate, startDate) < 0 || daysBetween(baseDate, latest) >= STAGING_SPAN) {
    throw new Error(
      `AllPrices is dated ${buildDate} but prices run to ${latest}; the ${STAGING_SPAN}-day staging window from ${baseDate} cannot hold ${startDate}..${latest}.`,
    )
  }

  // See scripts/lib/mtgjson-ids.mjs: cached map first, refreshed from
  // AllIdentifiers when too many of these uuids fail to resolve.
  const { idMap, unmapped } = await resolveScryfallIdMap(byUuid, {
    userAgent: USER_AGENT,
    log: msg => console.log(`[Price History] ${msg}`),
  })

  // Keyed by Scryfall id, not uuid: the mapping is many-to-one (MTGJSON gives
  // etched/foil variants their own uuids where Scryfall keeps one id), so the
  // finishes are merged here.
  //
  // Each staged entry is handed over and dropped as it goes, so the two maps
  // are never both fully populated — the peak is one of them, not their sum.
  const byScryfallId = new Map()
  let merged = 0

  for (const [uuid, acc] of byUuid) {
    byUuid.delete(uuid)
    const sid = idMap.get(uuid)
    if (!sid) continue
    const existing = byScryfallId.get(sid)
    if (existing) merged++
    byScryfallId.set(sid, mergeAccumulators(existing, acc))
  }

  const outOfRange = stats.outOfRange
    ? ` ${stats.outOfRange.toLocaleString()} dates outside the staging window,` : ''
  console.log(`[Price History] ${byScryfallId.size.toLocaleString()} printings; window ${startDate} -> ${latest} (${unmapped.toLocaleString()} unmapped,${outOfRange} ${merged.toLocaleString()} variant merges).`)

  // Narrow every staged card to one shared window before comparing any, so the
  // days MTGJSON simply failed to publish can be told apart from the days a
  // given card had no listing. Only the former are interpolated — see
  // globallyMissingSlots.
  const rows = []
  for (const [sid, acc] of byScryfallId) {
    byScryfallId.delete(sid)
    const row = rowFromAccumulator(sid, acc, baseDate, startDate, HISTORY_DAYS)
    if (row) rows.push(row)
  }

  // Per column: a day Cardmarket failed to publish is not necessarily a day
  // TCGplayer failed to publish, so the outage sets are computed independently.
  const asDates = slots => [...slots]
    .map(i => isoDay(Date.parse(`${startDate}T00:00:00Z`) + i * 86400000))
    .join(', ')

  // Kept per column so the mover pass can skip a day this run invented. An
  // alert must never fire on a price nobody published.
  const filled = {}
  for (const column of SERIES_COLUMNS) {
    const missing = globallyMissingSlots(rows.map(r => r[column]), HISTORY_DAYS)
    filled[column] = missing
    if (missing.size) {
      console.log(`[Price History] ${column}: source published nothing on ${missing.size} day(s): ${asDates(missing)}. Interpolating for every card.`)
    }
    for (const row of rows) fillSlots(row[column], missing)
  }

  // The staged series are never persisted — see the header note. They exist
  // only so writeMovers can compare the last two days of each one.
  await writeMovers(rows, filled, latest)

  const secs = Math.round((Date.now() - started) / 1000)
  const peakMb = Math.round(process.memoryUsage().heapTotal / 1048576)
  console.log(`[Price History] Done. Staged ${rows.length.toLocaleString()} printings in ${secs}s (heap ${peakMb} MB).`)
}

main().catch(error => {
  console.error(`[Price History] Failed: ${error.message}`)
  process.exit(1)
})
