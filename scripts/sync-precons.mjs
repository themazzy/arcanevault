// Publish every Commander precon under the official Deckloom account.
//
//   node scripts/sync-precons.mjs --dry-run      # report only, writes nothing
//   node scripts/sync-precons.mjs                # load every precon not yet loaded
//   node scripts/sync-precons.mjs --limit 3      # load at most 3 (a first trial)
//   node scripts/sync-precons.mjs --only ForcesOfTheImperium_40K
//
// Runs from the "Sync Commander Precons" workflow (manual) with the service
// role key. The target account is the single row of public.official_accounts,
// so the loader can only ever write to the account the database marks official.
//
// Idempotent: a loaded deck carries meta.precon.file, and a file already present
// on the account is skipped, so a re-run only adds precons MTGJSON has added
// since. It never edits or deletes a loaded deck.
//
// Each deck keeps the precon's exact printing (scryfallId) and finish. A deck
// whose printings can't all be resolved to card_prints rows is skipped whole
// rather than loaded with a substitute printing.

import 'dotenv/config'
import { createClient } from '@supabase/supabase-js'
import { withRetry } from './lib/sync-retry.mjs'
import { shouldInsertPrint, buildPrintRow } from './lib/print-sync-core.mjs'
import {
  selectCommanderDecks, planDeckNames, buildDeckLines, skippedBoards,
  releaseTimestamp, buildPreconMeta, preconFileOf, isReleased,
} from './lib/precon-core.mjs'

const MTGJSON = 'https://mtgjson.com/api/v5'
const SCRYFALL_COLLECTION = 'https://api.scryfall.com/cards/collection'
const USER_AGENT = 'DeckloomPreconSync/1.0'

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY

const args = process.argv.slice(2)
const DRY_RUN = args.includes('--dry-run')
const LIMIT = (() => {
  const i = args.indexOf('--limit')
  const n = i >= 0 ? Number(args[i + 1]) : NaN
  return Number.isFinite(n) && n > 0 ? n : Infinity
})()
const ONLY = (() => {
  const i = args.indexOf('--only')
  return i >= 0 && args[i + 1] ? new Set(args[i + 1].split(',').map(s => s.trim()).filter(Boolean)) : null
})()

if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.')
  process.exit(1)
}

const sb = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
})

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function fetchJson(url, init = {}, attempts = 4) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { ...init, headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(init.headers || {}) } })
      if (res.ok) return await res.json()
      if (res.status < 500 && res.status !== 429) throw Object.assign(new Error(`${res.status} ${res.statusText} for ${url}`), { fatal: true })
      throw new Error(`${res.status} ${res.statusText} for ${url}`)
    } catch (err) {
      if (err.fatal || attempt >= attempts) throw err
      await sleep(1000 * 2 ** (attempt - 1))
    }
  }
}

// Reads retry transient failures (sync-retry's classifier). Writes do not go
// through here: a retried insert whose first attempt actually landed would
// create a second deck.
async function read(builder) {
  const { data, error } = await withRetry(() => builder())
  if (error) throw error
  return data
}

async function write(builder, label) {
  const { data, error } = await builder()
  if (error) throw new Error(`${label}: ${error.message}`)
  return data
}

async function getOfficialUserId() {
  const rows = await read(() => sb.from('official_accounts').select('user_id, label'))
  if (rows.length !== 1) {
    throw new Error(`Expected exactly one row in official_accounts, found ${rows.length}. Add the Deckloom account first.`)
  }
  return rows[0].user_id
}

async function loadedPreconFiles(userId) {
  const rows = await read(() => sb.from('folders')
    .select('id, name, description, deck_card_count')
    .eq('user_id', userId)
    .eq('type', 'builder_deck'))
  const files = new Set()
  const names = new Set()
  for (const row of rows) {
    names.add(String(row.name).toLowerCase())
    // An empty precon folder is a load that failed after the folder insert and
    // whose cleanup also failed: not loaded. Its name still blocks a reload,
    // which the run reports as a skip.
    const file = preconFileOf(row.description)
    if (file && row.deck_card_count > 0) files.add(file)
  }
  return { files, names }
}

// scryfall_id -> card_prints row, for every id asked about that exists.
async function fetchPrints(scryfallIds) {
  const out = new Map()
  const ids = [...new Set(scryfallIds)]
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200)
    const rows = await read(() => sb.from('card_prints')
      .select('id, scryfall_id, name, color_identity, image_uri, art_crop_uri')
      .in('scryfall_id', chunk))
    for (const row of rows) out.set(row.scryfall_id, row)
  }
  return out
}

// card_prints is near-complete, but a print the daily sync has not inserted yet
// is fetched from Scryfall and inserted through the same gate and row builder.
// Returns the ids that are (or, in a dry run, would be) inserted.
async function insertMissingPrints(scryfallIds) {
  const inserted = new Set()
  for (let i = 0; i < scryfallIds.length; i += 75) {
    const chunk = scryfallIds.slice(i, i + 75)
    const body = await fetchJson(SCRYFALL_COLLECTION, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifiers: chunk.map(id => ({ id })) }),
    })
    const rows = (body.data || []).filter(shouldInsertPrint).map(buildPrintRow)
    if (rows.length && !DRY_RUN) {
      // ignoreDuplicates makes this safe to repeat, so it may retry like a read.
      await read(() => sb.from('card_prints').upsert(rows, { onConflict: 'scryfall_id', ignoreDuplicates: true }))
    }
    for (const row of rows) inserted.add(row.scryfall_id)
    await sleep(120)
  }
  return inserted
}

async function loadDeck({ userId, deck, name, setName, data, prints }) {
  const lines = buildDeckLines(data)
  const commanderPrints = lines.filter(l => l.isCommander).map(l => prints.get(l.scryfallId))
  const meta = buildPreconMeta({ deck, setName, commanderPrints })
  const released = releaseTimestamp(deck.releaseDate)

  const folder = await write(() => sb.from('folders').insert({
    user_id: userId,
    type: 'builder_deck',
    name,
    description: JSON.stringify(meta),
    ...(released ? { created_at: released, deck_modified_at: released } : {}),
  }).select('id').single(), `create ${deck.fileName}`)

  try {
    const rows = lines.map(line => ({
      deck_id: folder.id,
      user_id: userId,
      card_print_id: prints.get(line.scryfallId).id,
      qty: line.qty,
      foil: line.foil,
      board: line.board,
      is_commander: line.isCommander,
      ...(released ? { created_at: released, updated_at: released } : {}),
    }))
    await write(() => sb.from('deck_cards').insert(rows), `cards ${deck.fileName}`)
    // The deck_cards insert trigger stamps deck_modified_at = now(); put the
    // release date back so the browser's "recent" order reflects release order.
    if (released) {
      await write(() => sb.from('folders').update({ deck_modified_at: released }).eq('id', folder.id), `date ${deck.fileName}`)
    }
  } catch (err) {
    // Never leave a half-loaded deck public.
    await sb.from('folders').delete().eq('id', folder.id)
    throw err
  }
  return folder.id
}

async function main() {
  console.log(`[precons] ${DRY_RUN ? 'DRY RUN — nothing will be written' : 'Loading'}`)
  const userId = await getOfficialUserId()
  const [deckList, { files: loaded, names: takenNames }] = await Promise.all([
    fetchJson(`${MTGJSON}/DeckList.json`),
    loadedPreconFiles(userId),
  ])
  const decks = selectCommanderDecks(deckList.data)

  const today = new Date().toISOString().slice(0, 10)
  const unreleased = decks.filter(deck => !isReleased(deck, today))
  if (unreleased.length) console.log(`[precons] waiting for release: ${unreleased.map(d => `${d.name} (${d.releaseDate || 'no date'})`).join(', ')}`)
  const todo = decks
    .filter(deck => isReleased(deck, today))
    .filter(deck => !loaded.has(deck.fileName))
    .filter(deck => !ONLY || ONLY.has(deck.fileName))
    .slice(0, LIMIT)
  console.log(`[precons] ${decks.length} Commander precons on MTGJSON, ${loaded.size} already loaded, ${todo.length} to load`)
  if (!todo.length) return

  // SetList.json (~2.5 MB gzipped) only names reissues and fills the deck
  // description, so a day with nothing new (almost every day) skips it and
  // the run is the ~70 KB DeckList index plus one query.
  const setList = await fetchJson(`${MTGJSON}/SetList.json`)
  const setNames = new Map((setList.data || []).map(set => [set.code, set.name]))
  const names = planDeckNames(decks, setNames)

  const summary = { loaded: 0, skipped: 0, printsInserted: 0, cardLines: 0 }
  for (const deck of todo) {
    const data = (await fetchJson(`${MTGJSON}/decks/${encodeURIComponent(deck.fileName)}.json`)).data
    const lines = buildDeckLines(data)
    const size = lines.reduce((s, l) => s + l.qty, 0)
    let prints = await fetchPrints(lines.map(l => l.scryfallId))
    const missing = [...new Set(lines.map(l => l.scryfallId).filter(id => !prints.has(id)))]
    let fetched = new Set()
    if (missing.length) {
      fetched = await insertMissingPrints(missing)
      summary.printsInserted += fetched.size
      if (!DRY_RUN) prints = await fetchPrints(lines.map(l => l.scryfallId))
    }
    const unresolved = lines.filter(l => !prints.has(l.scryfallId) && !(DRY_RUN && fetched.has(l.scryfallId)))
    const extra = skippedBoards(data)
    const name = names.get(deck.fileName)
    const note = Object.keys(extra).length ? ` (not stored: ${Object.entries(extra).map(([k, n]) => `${n} ${k}`).join(', ')})` : ''

    if (unresolved.length) {
      summary.skipped += 1
      console.warn(`[precons] SKIP ${deck.fileName}: ${unresolved.length} printing(s) not in card_prints: ${unresolved.slice(0, 5).map(l => `${l.name} ${l.scryfallId}`).join('; ')}`)
      continue
    }
    if (takenNames.has(name.toLowerCase())) {
      summary.skipped += 1
      console.warn(`[precons] SKIP ${deck.fileName}: the account already has a deck named "${name}"`)
      continue
    }
    if (DRY_RUN) {
      console.log(`[precons] would load "${name}" ${deck.releaseDate} — ${size} cards in ${lines.length} lines${fetched.size ? `, ${fetched.size} print(s) to fetch from Scryfall` : ''}${note}`)
    } else {
      try {
        await loadDeck({ userId, deck, name, setName: setNames.get(deck.code) || null, data, prints })
      } catch (err) {
        summary.skipped += 1
        console.error(`[precons] FAILED ${deck.fileName}: ${err?.message || err}`)
        continue
      }
      takenNames.add(name.toLowerCase())
      console.log(`[precons] loaded "${name}" ${deck.releaseDate} — ${size} cards${note}`)
    }
    summary.loaded += 1
    summary.cardLines += lines.length
  }

  console.log(`[precons] done: ${summary.loaded} ${DRY_RUN ? 'would load' : 'loaded'}, ${summary.skipped} skipped, ${summary.cardLines} card lines, ${summary.printsInserted} print(s) ${DRY_RUN ? 'to insert' : 'inserted'}`)
  if (summary.skipped) process.exitCode = 1
}

main().catch(err => {
  console.error('[precons] failed:', err?.message || err)
  process.exit(1)
})
