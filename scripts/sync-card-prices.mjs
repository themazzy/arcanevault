import 'dotenv/config'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { shouldInsertPrint, buildPrintRow, printNeedsCorrection } from './lib/print-sync-core.mjs'
import { downloadBulkData, streamBulkCardsFromFile } from './lib/scryfall-bulk.mjs'
import { upsertWithRetry, withRetry } from './lib/sync-retry.mjs'
import { streamBulkEntries } from './lib/mtgjson-stream.mjs'
import { resolveScryfallIdMap } from './lib/mtgjson-ids.mjs'
import { MTGJSON_PRICE_COLUMNS, extractMtgjsonPrices, mergeMtgjsonPrices } from './lib/mtgjson-today-prices.mjs'

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
const BULK_DATA_TYPE = 'all_cards'
const USER_AGENT = 'DeckLoomPriceSync/1.0'
// Card Kingdom + Cardsphere. Today's prices only (~1 day per printing), unlike
// AllPrices' 90-day window that the alert job streams.
const MTGJSON_TODAY_URL = 'https://mtgjson.com/api/v5/AllPricesToday.json.gz'
const UPSERT_BATCH_SIZE = 500
const DELETE_BATCH_SIZE = 500
const FETCH_BATCH_SIZE = 1000
const BULK_DOWNLOAD_DIR = path.join(process.cwd(), '.tmp')
// Rows already in card_prints but missing the search-metadata columns
// (released_at etc.) get re-upserted from the same bulk stream, capped per run
// so the one-time backfill of ~119k legacy rows is spread over several days —
// a single full-table update would double the heap with dead tuples and risk
// the 500 MB free-tier cap. Steady state is ~0 backfills per run.
const PRINT_BACKFILL_LIMIT = Number(process.env.PRINT_BACKFILL_LIMIT ?? 20000)
// card_prints upserts write every index including the trigram GIN, so batches
// of 500 can exceed the statement timeout (bit us on the first backfill run —
// the standalone backfill script uses 100 for the same reason).
const PRINT_UPSERT_BATCH_SIZE = 100
// Rows whose name disagrees with Scryfall (see printNeedsCorrection) are
// rewritten from the bulk row, capped per run like the metadata backfill so a
// large one-off disagreement can't flood the table with dead tuples.
const PRINT_CORRECTION_LIMIT = Number(process.env.PRINT_CORRECTION_LIMIT ?? 2000)

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL and/or SUPABASE_SERVICE_ROLE_KEY.')
  process.exit(1)
}

const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
})

function isoDateUtc(daysOffset = 0) {
  const date = new Date()
  date.setUTCHours(0, 0, 0, 0)
  date.setUTCDate(date.getUTCDate() + daysOffset)
  return date.toISOString().slice(0, 10)
}

function normalizePrice(value) {
  if (value == null || value === '') return null
  const parsed = Number.parseFloat(value)
  if (!Number.isFinite(parsed)) return null
  return Number(parsed.toFixed(2))
}

function hasSupportedPrice(card) {
  return [
    card?.prices?.eur,
    card?.prices?.eur_foil,
    card?.prices?.usd,
    card?.prices?.usd_foil,
  ].some(value => normalizePrice(value) != null)
}

function shouldKeepCard(card) {
  if (!card?.id || !card?.set || !card?.collector_number) return false
  if (card.object !== 'card') return false
  if (card.digital) return false
  if (Array.isArray(card.games) && !card.games.includes('paper')) return false
  if (!hasSupportedPrice(card)) return false

  const excludedLayouts = new Set([
    'token',
    'double_faced_token',
    'emblem',
    'art_series',
    'vanguard',
    'scheme',
    'planar',
  ])
  if (excludedLayouts.has(card.layout)) return false

  const excludedSetTypes = new Set([
    'token',
    'memorabilia',
    'minigame',
    'treasure_chest',
    'alchemy',
  ])
  if (excludedSetTypes.has(card.set_type)) return false

  return true
}

// ── card_prints sync (same bulk stream, separate table) ─────────────────────
// The daily bulk pass doubles as the card_prints freshness pipeline: prints
// missing from the table are inserted (new sets become searchable the day
// Scryfall publishes them) and legacy rows missing search metadata are
// re-upserted, capped by PRINT_BACKFILL_LIMIT. Failures here must never break
// the price sync — the whole feature degrades to the client's Scryfall
// fallback.

async function loadCardPrintState() {
  const existingIds = new Set()
  const needsMetadataIds = new Set()
  const storedNames = new Map()
  let lastScryfallId = null
  while (true) {
    // Retried: this walk took one of the three 504s that killed the
    // 2026-09-13 run. See scripts/lib/sync-retry.mjs.
    const { data } = await withRetry(
      () => {
        let query = sb
          .from('card_prints')
          .select('scryfall_id,released_at,name')
          .not('scryfall_id', 'is', null)
          .order('scryfall_id', { ascending: true })
          .limit(FETCH_BATCH_SIZE)
        if (lastScryfallId) query = query.gt('scryfall_id', lastScryfallId)
        return query
      },
      {
        onRetry: ({ attempt, attempts, delay, error }) =>
          console.warn(`[Price Sync] card_prints read failed (${error?.message}) — retry ${attempt} of ${attempts} in ${delay}ms.`),
      },
    )
    if (!data?.length) break
    for (const row of data) {
      existingIds.add(row.scryfall_id)
      storedNames.set(row.scryfall_id, row.name)
      if (row.released_at == null) needsMetadataIds.add(row.scryfall_id)
    }
    if (data.length < FETCH_BATCH_SIZE) break
    lastScryfallId = data[data.length - 1].scryfall_id
  }
  return { existingIds, needsMetadataIds, storedNames }
}

function createPrintSync(printState) {
  const state = {
    pending: [],
    inserted: 0,
    backfilled: 0,
    corrected: 0,
    // Known rows the bulk export also carries. Whatever is left over at the end
    // is a scryfall_id Scryfall has never heard of: reported, never deleted.
    seen: new Set(),
    failed: false,
  }

  async function flush() {
    if (!state.pending.length) return
    const rows = state.pending
    state.pending = []
    for (let i = 0; i < rows.length; i += PRINT_UPSERT_BATCH_SIZE) {
      await upsertWithRetry(
        rows.slice(i, i + PRINT_UPSERT_BATCH_SIZE),
        batch => sb.from('card_prints').upsert(batch, { onConflict: 'scryfall_id', ignoreDuplicates: false }),
      )
    }
  }

  async function offer(card) {
    if (state.failed || !card?.id || card.object !== 'card') return
    try {
      const known = printState.existingIds.has(card.id)
      if (known) state.seen.add(card.id)
      if (!known) {
        if (!shouldInsertPrint(card)) return
        printState.existingIds.add(card.id)
        state.seen.add(card.id)
        state.pending.push(buildPrintRow(card))
        state.inserted++
      } else if (printNeedsCorrection(printState.storedNames.get(card.id), card) && state.corrected < PRINT_CORRECTION_LIMIT) {
        printState.needsMetadataIds.delete(card.id)
        state.pending.push(buildPrintRow(card))
        state.corrected++
      } else if (printState.needsMetadataIds.has(card.id) && state.backfilled < PRINT_BACKFILL_LIMIT) {
        printState.needsMetadataIds.delete(card.id)
        state.pending.push(buildPrintRow(card))
        state.backfilled++
      } else {
        return
      }
      if (state.pending.length >= UPSERT_BATCH_SIZE) await flush()
    } catch (error) {
      state.failed = true
      state.pending = []
      console.error('[Price Sync] card_prints sync failed (prices continue):', error.message)
    }
  }

  async function finish() {
    if (state.failed) return state
    try {
      await flush()
    } catch (error) {
      state.failed = true
      console.error('[Price Sync] card_prints final flush failed:', error.message)
    }
    state.unknown = Math.max(0, printState.existingIds.size - state.seen.size)
    return state
  }

  return { offer, finish }
}

/**
 * Card Kingdom and Cardsphere prices keyed by Scryfall id, from MTGJSON.
 *
 * Never fatal: if MTGJSON is down the run still writes the Scryfall prices and
 * leaves these columns null for the day, and the job goes red so it is seen.
 * Users on those sources then see "—" until the next run rather than losing
 * every price in the app.
 */
async function loadMtgjsonPrices() {
  const byUuid = new Map()
  let buildDate = null
  for await (const [uuid, entry] of streamBulkEntries(MTGJSON_TODAY_URL, {
    userAgent: USER_AGENT,
    onMeta: meta => { buildDate = meta?.date || null },
  })) {
    const prices = extractMtgjsonPrices(entry)
    if (prices) byUuid.set(uuid, prices)
  }
  console.log(`[Price Sync] MTGJSON AllPricesToday built ${buildDate || '(no meta)'}: ${byUuid.size.toLocaleString()} printings with Card Kingdom or Cardsphere prices.`)

  const { idMap, unmapped } = await resolveScryfallIdMap(byUuid, {
    userAgent: USER_AGENT,
    log: msg => console.log(`[Price Sync] ${msg}`),
  })

  const bySid = new Map()
  for (const [uuid, prices] of byUuid) {
    const sid = idMap.get(uuid)
    if (!sid) continue
    bySid.set(sid, mergeMtgjsonPrices(bySid.get(sid), prices))
  }
  console.log(`[Price Sync] MTGJSON prices for ${bySid.size.toLocaleString()} Scryfall printings (${unmapped.toLocaleString()} uuids unmapped).`)
  return bySid
}

// Every row carries every column, so a PostgREST batch never mixes shapes.
const EMPTY_EXTRA_PRICES = Object.freeze(
  Object.fromEntries(Object.keys(MTGJSON_PRICE_COLUMNS).map(column => [column, null])),
)

async function processBulkFile(bulk, snapshotDate, printSync, extraPrices) {
  let skipped = 0
  let processed = 0
  let duplicateRows = 0
  let pendingRows = []

  for await (const card of streamBulkCardsFromFile(bulk.path, bulk.format)) {
    if (printSync) await printSync.offer(card)

    if (!shouldKeepCard(card)) {
      skipped++
      continue
    }

    pendingRows.push({
      scryfall_id: card.id,
      set_code: card.set,
      collector_number: card.collector_number,
      snapshot_date: snapshotDate,
      price_regular_eur: normalizePrice(card.prices?.eur),
      price_foil_eur: normalizePrice(card.prices?.eur_foil),
      price_regular_usd: normalizePrice(card.prices?.usd),
      price_foil_usd: normalizePrice(card.prices?.usd_foil),
      price_tix: normalizePrice(card.prices?.tix),
      ...EMPTY_EXTRA_PRICES,
      ...extraPrices.get(card.id),
      updated_at: new Date().toISOString(),
    })

    if (pendingRows.length >= UPSERT_BATCH_SIZE) {
      const result = await upsertRows(pendingRows)
      processed += result.written
      duplicateRows += result.duplicates
      pendingRows = []
      if (processed % 5000 === 0) {
        console.log(`[Price Sync] Upserted ${processed.toLocaleString()} rows so far.`)
      }
    }
  }

  if (pendingRows.length) {
    const result = await upsertRows(pendingRows)
    processed += result.written
    duplicateRows += result.duplicates
  }

  return { processed, skipped, duplicateRows }
}

async function upsertRows(rows) {
  let written = 0
  let duplicates = 0

  for (let i = 0; i < rows.length; i += UPSERT_BATCH_SIZE) {
    const { batch, duplicateCount } = dedupePriceRows(rows.slice(i, i + UPSERT_BATCH_SIZE))
    // A single 504 on batch 201 of ~203 threw away the 2026-09-13 run with
    // 100,000 rows already written and the retention prune still to come.
    await upsertWithRetry(
      batch,
      rows => sb.from('card_prices').upsert(rows, { onConflict: 'scryfall_id,snapshot_date' }),
      {
        onRetry: ({ reason, size, next, attempt, delay, error }) => {
          const detail = reason === 'split'
            ? `splitting into ${next}`
            : `retry ${attempt} in ${delay}ms`
          console.warn(`[Price Sync] write of ${size} rows failed (${error?.message}) — ${detail}.`)
        },
      },
    )
    written += batch.length
    duplicates += duplicateCount
  }

  return { written, duplicates }
}

function dedupePriceRows(rows) {
  const byConflictKey = new Map()

  for (const row of rows) {
    byConflictKey.set(`${row.scryfall_id}:${row.snapshot_date}`, row)
  }

  return {
    batch: [...byConflictKey.values()],
    duplicateCount: rows.length - byConflictKey.size,
  }
}

async function clearRows(table, label, applyFilter) {
  let cleared = 0

  while (true) {
    // Built inside the retry callback, not hoisted: a PostgREST builder is
    // one-shot, so re-awaiting the same object would replay the settled promise
    // instead of issuing a new request and the retry would be a no-op.
    const { data } = await withRetry(() => applyFilter(
      sb
        .from(table)
        .select('scryfall_id')
        .order('scryfall_id', { ascending: true })
        .limit(DELETE_BATCH_SIZE)
    ), {
      onRetry: ({ attempt, delay, error }) =>
        console.warn(`[Price Sync] ${label} prune read failed (${error?.message}) — retry ${attempt} in ${delay}ms.`),
    })
    if (!data?.length) break

    const ids = data.map(row => row.scryfall_id)
    await withRetry(() => applyFilter(sb.from(table).delete().in('scryfall_id', ids)), {
      onRetry: ({ attempt, delay, error }) =>
        console.warn(`[Price Sync] ${label} prune delete failed (${error?.message}) — retry ${attempt} in ${delay}ms.`),
    })

    cleared += data.length
    if (cleared % 5000 === 0) {
      console.log(`[Price Sync] Cleared ${cleared.toLocaleString()} ${label} rows so far.`)
    }
  }

  console.log(`[Price Sync] Cleared ${cleared.toLocaleString()} ${label} rows.`)
}

async function pruneLiveRows(snapshotDate, retentionCutoff) {
  await clearRows(
    'card_prices',
    `stale live rows before ${retentionCutoff}`,
    query => query.lt('snapshot_date', retentionCutoff)
  )

  console.log(`[Price Sync] Live rows for ${snapshotDate} are up to date.`)
}

async function main() {
  const snapshotDate = isoDateUtc(0)
  const retentionCutoff = isoDateUtc(-1)
  let bulk = null

  try {
    await clearRows(
      'card_prices',
      `rows for ${snapshotDate} live`,
      query => query.eq('snapshot_date', snapshotDate)
    )

    console.log(`[Price Sync] Fetching Scryfall ${BULK_DATA_TYPE} manifest...`)
    console.log('[Price Sync] Downloading bulk card data to disk...')
    bulk = await downloadBulkData(BULK_DATA_TYPE, { dir: BULK_DOWNLOAD_DIR, userAgent: USER_AGENT })
    console.log(`[Price Sync] Bulk export ${bulk.format}${bulk.gzipped ? '.gz' : ''}, updated ${bulk.updatedAt ?? 'unknown'}.`)

    let printSync = null
    try {
      console.log('[Price Sync] Loading card_prints state...')
      const printState = await loadCardPrintState()
      console.log(`[Price Sync] card_prints: ${printState.existingIds.size.toLocaleString()} known prints, ${printState.needsMetadataIds.size.toLocaleString()} awaiting metadata backfill.`)
      printSync = createPrintSync(printState)
    } catch (error) {
      console.error('[Price Sync] Could not load card_prints state — skipping print sync:', error.message)
      process.exitCode = 1
    }

    let extraPrices = new Map()
    try {
      console.log('[Price Sync] Streaming MTGJSON AllPricesToday...')
      extraPrices = await loadMtgjsonPrices()
    } catch (error) {
      console.error('[Price Sync] MTGJSON prices unavailable — Card Kingdom and Cardsphere stay empty today:', error.message)
      process.exitCode = 1
    }

    console.log('[Price Sync] Streaming bulk card data...')
    const { processed, skipped, duplicateRows } = await processBulkFile(bulk, snapshotDate, printSync, extraPrices)
    console.log(`[Price Sync] Finished writing ${processed.toLocaleString()} live rows (${skipped.toLocaleString()} skipped).`)
    if (duplicateRows) {
      console.log(`[Price Sync] Collapsed ${duplicateRows.toLocaleString()} duplicate rows while staging.`)
    }

    if (printSync) {
      const printResult = await printSync.finish()
      console.log(`[Price Sync] card_prints: inserted ${printResult.inserted.toLocaleString()} new prints, backfilled ${printResult.backfilled.toLocaleString()} rows, corrected ${printResult.corrected.toLocaleString()} names.`)
      if (!printResult.failed && printResult.unknown) {
        // Rows with no scryfall_id never enter existingIds, so this counts only
        // ids Scryfall's export doesn't carry: a removed printing, or a planted row.
        console.log(`[Price Sync] card_prints: ${printResult.unknown.toLocaleString()} stored scryfall_ids are not in the bulk export (left in place).`)
      }
      if (printResult.failed) process.exitCode = 1
    }

    await pruneLiveRows(snapshotDate, retentionCutoff)
  } finally {
    try {
      if (bulk?.path) fs.rmSync(bulk.path, { force: true })
      fs.rmSync(BULK_DOWNLOAD_DIR, { recursive: true, force: true })
    } catch {}
  }

  console.log('[Price Sync] Complete.')
}

main().catch((error) => {
  console.error('[Price Sync] Failed:', error.message)
  process.exit(1)
})
