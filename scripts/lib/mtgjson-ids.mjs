/**
 * MTGJSON uuid -> Scryfall id map, shared by every job that reads MTGJSON.
 *
 * MTGJSON keys everything by its own uuid, so this map is needed before any of
 * its prices mean anything to us.
 *
 * Not stored in Postgres: an mtgjson_uuid column on card_prints would cost
 * ~4.4 MB of the resource that is actually scarce here, while runner bandwidth
 * is free.
 *
 * It IS cached on the runner (actions/cache, key prefix `mtgjson-ids-v1-`,
 * shared by both price workflows), because AllIdentifiers is 219 MB and is the
 * slower half of any MTGJSON download — while the mapping itself only changes
 * when printings are added. The cache holds the derived pairs (~9 MB of TSV)
 * rather than the source file.
 */
import fs from 'node:fs'
import path from 'node:path'
import { streamBulkEntries } from './mtgjson-stream.mjs'

export const IDENTIFIERS_URL = 'https://mtgjson.com/api/v5/AllIdentifiers.json.gz'
export const DEFAULT_ID_MAP_CACHE = '.cache/mtgjson-scryfall-ids.tsv'
// How wrong a cached map may be before it is discarded. Steady state is ~22
// unmapped of 101k; a new set landing pushes that into the thousands.
const UNMAPPED_RATIO = 0.01
const UNMAPPED_FLOOR = 500

async function fetchScryfallIdMap({ userAgent, log }) {
  const map = new Map()
  let scanned = 0
  for await (const [uuid, card] of streamBulkEntries(IDENTIFIERS_URL, { userAgent })) {
    scanned++
    const sid = card?.identifiers?.scryfallId
    if (sid) map.set(uuid, sid)
  }
  log(`mapped ${map.size.toLocaleString()} of ${scanned.toLocaleString()} printings from AllIdentifiers.`)
  return map
}

function readCachedIdMap(cachePath, log) {
  if (!cachePath || !fs.existsSync(cachePath)) return null
  const map = new Map()
  for (const line of fs.readFileSync(cachePath, 'utf8').split('\n')) {
    if (!line) continue
    const tab = line.indexOf('\t')
    if (tab > 0) map.set(line.slice(0, tab), line.slice(tab + 1))
  }
  if (!map.size) return null
  log(`reusing cached id map (${map.size.toLocaleString()} printings) — AllIdentifiers not downloaded.`)
  return map
}

function writeCachedIdMap(cachePath, map) {
  if (!cachePath) return
  fs.mkdirSync(path.dirname(cachePath), { recursive: true })
  const out = []
  for (const [uuid, sid] of map) out.push(`${uuid}\t${sid}`)
  fs.writeFileSync(cachePath, out.join('\n'))
}

/**
 * The id map, validated against the uuids the caller actually holds.
 *
 * Cached map first, then a freshness check: a cached map cannot know about
 * printings added since it was built, and a new set release is exactly when it
 * would silently drop a few hundred cards. If too many uuids fail to resolve,
 * the cache is discarded and AllIdentifiers fetched for real — so the saving
 * never costs coverage.
 *
 * @param {Iterable<string>|{ keys(): Iterable<string>, size: number }} uuids
 * @returns {Promise<{ idMap: Map<string,string>, unmapped: number }>}
 */
export async function resolveScryfallIdMap(uuids, {
  cachePath = process.env.ID_MAP_CACHE || DEFAULT_ID_MAP_CACHE,
  userAgent,
  log = () => {},
} = {}) {
  const keys = typeof uuids?.keys === 'function' ? [...uuids.keys()] : [...uuids]
  const countUnmapped = map => {
    let n = 0
    for (const uuid of keys) if (!map.has(uuid)) n++
    return n
  }

  let idMap = readCachedIdMap(cachePath, log)
  let unmapped = idMap ? countUnmapped(idMap) : keys.length

  if (idMap && unmapped > Math.max(UNMAPPED_FLOOR, keys.length * UNMAPPED_RATIO)) {
    log(`cached map missed ${unmapped.toLocaleString()} printings — refreshing from AllIdentifiers.`)
    idMap = null
  }
  if (!idMap) {
    idMap = await fetchScryfallIdMap({ userAgent, log })
    writeCachedIdMap(cachePath, idMap)
    unmapped = countUnmapped(idMap)
  }
  return { idMap, unmapped }
}
