import { useState, useEffect, useRef, useCallback, useMemo, startTransition } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { sb } from '../lib/supabase'
import { getInstantCache, getPriceSource, formatPrice, getPrice, sfGet } from '../lib/scryfall'
import { sortByNameRelevance } from '../lib/scryfallSearch'
import { fetchAutocomplete, buildLookupQuery, hasLookupFilters, fetchLookupPage } from '../lib/cardLookup'
import { hasSearchSyntax } from '../lib/searchSyntax'
import { rarityColor as rarityDotColor } from '../lib/rarity'
import { SearchSyntaxHelp } from '../components/SearchSyntaxHelp'
import { loadCardMapWithSharedPrices } from '../lib/sharedCardPrices'
import { getLocalCards, getLocalFolders } from '../lib/db'
import { syncOwnedCards } from '../lib/collectionFetchers'
import { cardsContentHash } from '../lib/cardsHash'
import { perfSpan } from '../lib/perf'
import { getProdAppUrl } from '../lib/publicUrl'
import { CAN_HOVER } from '../lib/deckBuilderConstants'
import { lastInputWasTouch } from '../lib/inputType'
import { useAuth } from '../components/Auth'
import { useSettings } from '../components/SettingsContext'
import { FloatingPreview } from '../components/deckBuilder/FloatingPreview'
import styles from './Home.module.css'
import uiStyles from '../components/UI.module.css'
import { EMPTY_FILTERS, FilterBar } from '../components/CardComponents'
import { getHomeMode } from '../lib/homeLayout'
import { fetchUpcomingSets, setTypeLabel, formatReleaseDate } from '../lib/upcomingSets'
import { loadHomeMode } from '../lib/homeMode'
import { shouldOfferCardScanner } from '../lib/scannerAvailability'
import { PAYMENTS_ENABLED } from '../lib/premiumCheckout'
import { parseDeckMeta, FORMATS } from '../lib/deckBuilderApi'
import { enrichDecksWithCommanderArt, useDeckArt } from '../lib/deckArt'
import { fetchTrendingDeckRows } from '../lib/trendingDecks'
import MoversPanel from '../components/MoversPanel'
import { sanitizeHtml } from '../lib/sanitizeHtml'
import {
  CloseIcon, CheckIcon, WarningIcon, BannedIcon, ChevronDownIcon, ChevronUpIcon,
  ChevronLeftIcon, ChevronRightIcon, SearchIcon, FilterIcon,
  BinderIcon, BuilderIcon, CollectionIcon, DeckIcon, ScannerIcon, StarIcon,
} from '../icons'

// ── Recently Viewed (localStorage + custom event for live update) ─────────────
const VIEWED_KEY = 'arcanevault_recently_viewed'
function getRecentlyViewed() {
  try { return JSON.parse(localStorage.getItem(VIEWED_KEY) || '[]') } catch { return [] }
}
function toSmallScryfallImage(url) {
  return typeof url === 'string'
    ? url.replace('/normal/', '/small/').replace('/large/', '/small/')
    : url
}
function addRecentlyViewed(card) {
  if (!card?.id) return
  const entry = {
    id:       card.id,
    name:     card.name,
    set_name: card.set_name || '',
    image:    card.image_uris?.small || card.card_faces?.[0]?.image_uris?.small || toSmallScryfallImage(card.image_uri) || null,
    eur:      card.prices?.eur  || null,
    usd:      card.prices?.usd  || null,
  }
  const prev = getRecentlyViewed().filter(c => c.id !== card.id)
  localStorage.setItem(VIEWED_KEY, JSON.stringify([entry, ...prev].slice(0, 24)))
  window.dispatchEvent(new CustomEvent('av:viewed'))
}

// ── Collection data loader ────────────────────────────────────────────────────
// Uses IDB (same store Collection.jsx syncs into) — no Supabase RLS issues.
// Falls back to a fresh Supabase pull if IDB is empty (first visit on device).
// Feeds CollectionPulse only, so it is free to resolve after first paint.
async function loadCollectionData(userId) {
  const endLoad = perfSpan('home-collection-load')
  // IDB reads + price cache in parallel — fast
  const endIdb = perfSpan('home-idb-read')
  const [idbCards, idbFolders, sfMap] = await Promise.all([
    getLocalCards(userId),
    getLocalFolders(userId),
    getInstantCache(),
  ])
  endIdb()

  let safeSfMap = sfMap || {}

  // Nothing here depends on anything else, so a cold cache pays one round trip
  // rather than stacking the folders read in front of the card walk.
  const endFetch = perfSpan('home-collection-fetch')
  const [allFolders, allCards] = await Promise.all([
    (async () => {
      if (idbFolders?.length) return idbFolders
      const { data } = await sb.from('folders').select('id, name, type').eq('user_id', userId)
      return data || []
    })(),

    (async () => {
      if (idbCards?.length) return idbCards
      // syncOwnedCards, not a raw fetch: it seeds IDB and the sync cursor, so
      // the background sync right after this is incremental instead of
      // downloading the whole collection a second time.
      try {
        return await syncOwnedCards(userId)
      } catch (error) {
        console.warn('[Home] cards fallback error:', error.message)
        return []
      }
    })(),
  ])
  endFetch()

  if (allCards.length) {
    const endPrices = perfSpan('home-price-map')
    safeSfMap = await loadCardMapWithSharedPrices(allCards, { priceLookup: 'set' })
    endPrices()
  }

  endLoad()
  return { folders: allFolders, cards: allCards, sfMap: safeSfMap }
}

// Syncs cards from Supabase into IDB and returns updated cards array if anything changed.
// Returns null when offline or when the data matches what we already have.
// Delegates to syncOwnedCards, which only pulls what changed since the last
// sync (a full re-fetch of a large collection previously took 10s+).
async function syncCardsFromSupabase(userId, currentCards) {
  if (!navigator.onLine) return null
  try {
    const fresh = await syncOwnedCards(userId)
    if (cardsContentHash(fresh) === cardsContentHash(currentCards)) return null
    return fresh
  } catch (e) {
    console.warn('[Home] sync exception:', e)
    return null
  }
}

// ── Scryfall sets cache (used by SetCompletionSection) ────────────────────────
const SETS_CACHE_KEY = 'av_scryfall_sets'
const SETS_CACHE_TTL = 24 * 60 * 60 * 1000
async function fetchScryfallSetsMap() {
  try {
    const raw = localStorage.getItem(SETS_CACHE_KEY)
    if (raw) {
      const { ts, data } = JSON.parse(raw)
      if (Date.now() - ts < SETS_CACHE_TTL) return data
    }
    const r = await fetch('https://api.scryfall.com/sets')
    const json = await r.json()
    const data = {}
    for (const s of (json.data || [])) data[s.code] = { name: s.name, count: s.card_count }
    localStorage.setItem(SETS_CACHE_KEY, JSON.stringify({ ts: Date.now(), data }))
    return data
  } catch { return {} }
}

// ── Scryfall API helpers ──────────────────────────────────────────────────────
async function fetchByName(name) {
  return sfGet(`https://api.scryfall.com/cards/named?fuzzy=${encodeURIComponent(name)}`)
}
async function fetchPrintings(cardName) {
  const q = `!"${cardName}"`
  const data = await sfGet(`https://api.scryfall.com/cards/search?q=${encodeURIComponent(q)}&unique=prints&order=released`)
  return data?.data || []
}
function getScryfallSort(sort) {
  switch (sort) {
    case 'released': return { order: 'released', dir: 'desc' }
    case 'set': return { order: 'set', dir: 'auto' }
    case 'rarity': return { order: 'rarity', dir: 'auto' }
    case 'cmc_asc': return { order: 'cmc', dir: 'asc' }
    case 'cmc_desc': return { order: 'cmc', dir: 'desc' }
    case 'price_desc': return { order: 'eur', dir: 'desc' }
    case 'price_asc': return { order: 'eur', dir: 'asc' }
    default: return { order: 'name', dir: 'auto' }
  }
}
async function fetchSearchResults(q, nextPageUrl = null, sort = 'name') {
  const { order, dir } = getScryfallSort(sort)
  const url = nextPageUrl || `https://api.scryfall.com/cards/search?q=${encodeURIComponent(q)}&order=${order}&dir=${dir}&unique=cards`
  return fetchLookupPage(url)
}
async function fetchRulings(card) {
  const url = card.rulings_uri || `https://api.scryfall.com/cards/${card.set}/${card.collector_number}/rulings`
  const data = await sfGet(url)
  return data?.data || []
}
// Verified working feeds (2026-03-18):
//   MTGGoldfish → Atom format  (entries, link[href] attribute)
//   EDHREC      → RSS 2.0      (items, link text content)
//   MTGArenaZone→ RSS 2.0      (items, link text content)
// Proxy: api.codetabs.com/v1/proxy — returns raw feed text, no JSON wrapper
// Feeds are proxied through our own Cloudflare Worker (deckloom.app/api/rss,
// allow-listed + edge-cached 15 min) — the free public CORS proxies this used
// before (codetabs, corsproxy.io) kept breaking. Adding a feed here requires
// adding its URL to RSS_ALLOWED_FEEDS in cloudflare/og-worker/worker.js too.
const NEWS_FEEDS = [
  { url: 'https://www.mtggoldfish.com/feed', label: 'MTGGoldfish',    color: '#5a9a6a' },
  { url: 'https://edhrec.com/articles/feed', label: 'EDHREC',         color: '#9a7acc' },
  { url: 'https://mtgazone.com/feed',        label: 'MTG Arena Zone', color: '#5aafcc' },
]

// How many stories the Home news panel renders (fetch keeps 12 so a feed being
// down still leaves enough to fill the list).
const NEWS_STORY_COUNT = 6

// WordPress serves the RSS "featured image" at its generated crop size
// (e.g. "...-150x150.jpg", visibly blurry at card size) — stripping the size
// suffix recovers the full-resolution original at the same URL.
function upgradeWpThumbnail(url) {
  return url.replace(/-\d{2,4}x\d{2,4}(?=\.\w+(?:[?#]|$))/, '')
}

function parseRssFeed(xmlText, label, color) {
  try {
    const doc    = new DOMParser().parseFromString(xmlText, 'text/xml')
    if (doc.querySelector('parsererror')) return []

    // Atom uses <feed>/<entry>; RSS 2.0 uses <rss>/<channel>/<item>
    const isAtom = !!doc.querySelector('feed')
    const nodes  = isAtom
      ? [...doc.querySelectorAll('entry')]
      : [...doc.querySelectorAll('item')]

    return nodes.slice(0, 8).map(node => {
      const text = (...tags) => {
        for (const tag of tags) {
          const v = node.querySelector(tag)?.textContent?.trim()
          if (v) return v
        }
        return ''
      }

      // Atom <link> has href attribute; RSS <link> has text content or <guid>
      let link
      if (isAtom) {
        const el = node.querySelector('link[rel="alternate"], link[type="text/html"], link')
        link = el?.getAttribute('href') || el?.textContent?.trim() || ''
      } else {
        link = text('link', 'guid')
      }

      const desc   = isAtom ? text('content', 'summary') : text('description', 'summary')
      const pubDate = isAtom ? text('published', 'updated') : text('pubDate', 'updated')
      const author  = isAtom
        ? node.querySelector('author > name')?.textContent?.trim() || text('author')
        : node.getElementsByTagNameNS('http://purl.org/dc/elements/1.1/', 'creator')[0]
            ?.textContent?.trim() || text('author', 'creator')

      // Thumbnail: enclosure → any [url] attr (media:*) → first <img> in description
      let thumbnail = null
      const enc = node.querySelector('enclosure[url]')
      if (enc?.getAttribute('type')?.startsWith('image')) thumbnail = enc.getAttribute('url')
      if (!thumbnail) thumbnail = node.querySelector('[url]')?.getAttribute('url') || null
      if (!thumbnail && desc) thumbnail = desc.match(/<img[^>]+src=["']([^"']+)["']/)?.[1] ?? null

      return {
        title:       text('title'),
        link:        link.startsWith('http') ? link : '',
        pubDate,
        description: desc,
        thumbnail:   thumbnail?.startsWith('http') ? upgradeWpThumbnail(thumbnail) : null,
        author,
        _source:     label,
        _sourceColor: color,
      }
    }).filter(a => a.title && a.link)
  } catch { return [] }
}

const NEWS_CACHE_KEY = 'av_mtg_news_v2'
const NEWS_CACHE_TTL_MS = 15 * 60 * 1000

async function fetchMTGNews() {
  // Session cache: repeat Home visits within 15 min skip the network entirely
  // (the worker edge-caches feeds for the same window).
  try {
    const cached = JSON.parse(sessionStorage.getItem(NEWS_CACHE_KEY) || 'null')
    if (cached?.articles?.length && Date.now() - cached.at < NEWS_CACHE_TTL_MS) {
      return cached.articles
    }
  } catch { /* corrupt cache — refetch */ }

  const results = await Promise.allSettled(
    NEWS_FEEDS.map(async feed => {
      const res = await fetch(`${getProdAppUrl('/api/rss')}?feed=${encodeURIComponent(feed.url)}`)
      if (!res.ok) return []
      const text = await res.text()    // worker returns the raw feed XML
      return parseRssFeed(text, feed.label, feed.color)
    })
  )
  const articles = results
    .filter(r => r.status === 'fulfilled')
    .flatMap(r => r.value)
    .sort((a, b) => new Date(b.pubDate) - new Date(a.pubDate))
    .slice(0, 12)

  if (articles.length) {
    try { sessionStorage.setItem(NEWS_CACHE_KEY, JSON.stringify({ at: Date.now(), articles })) } catch { /* storage full */ }
  }
  return articles
}

// ── Mana symbol renderer ──────────────────────────────────────────────────────
function ManaSymbol({ sym, size = 18 }) {
  const key = sym.replace(/\//g, '').toUpperCase()
  return (
    <img src={`https://svgs.scryfall.io/card-symbols/${key}.svg`} alt={`{${sym}}`}
      style={{ width: size, height: size, verticalAlign: 'middle', display: 'inline-block', flexShrink: 0 }} />
  )
}
function ManaCost({ cost, size = 18 }) {
  if (!cost) return null
  const syms = [...cost.matchAll(/\{([^}]+)\}/g)].map(m => m[1])
  return <span className={styles.manaCostRow}>{syms.map((s, i) => <ManaSymbol key={i} sym={s} size={size} />)}</span>
}
function renderWithSymbols(text, symSize = 16) {
  if (!text) return null
  return text.split(/(\{[^}]+\})/g).map((part, i) => {
    const m = part.match(/^\{([^}]+)\}$/)
    if (m) {
      const key = m[1].replace(/\//g, '').toUpperCase()
      return <img key={i} src={`https://svgs.scryfall.io/card-symbols/${key}.svg`} alt={part}
        style={{ width: symSize, height: symSize, verticalAlign: 'middle', display: 'inline-block', margin: '0 1px' }} />
    }
    return part
  })
}
function OracleText({ text }) {
  if (!text) return <p className={styles.oracleEmpty}>No oracle text.</p>
  return (
    <>
      {text.split('\n').map((line, i) => (
        <p key={i} className={styles.oracleLine}>{renderWithSymbols(line)}</p>
      ))}
    </>
  )
}
function getCardImage(card, size = 'normal', face = 0) {
  if (!card) return null
  if (card.card_faces?.[face]?.image_uris) return card.card_faces[face].image_uris[size] || card.card_faces[face].image_uris.normal
  return card.image_uris?.[size] || card.image_uris?.normal || null
}
function rarityColor(r) {
  return r === 'mythic' ? '#e8942a' : r === 'rare' ? '#c0a060' : r === 'uncommon' ? '#9ab4cc' : 'var(--text-faint)'
}

// ── Card Detail View ──────────────────────────────────────────────────────────
function CardView({ card: initialCard, onClose, badge, variant = 'page' }) {
  const [card, setCard]   = useState(initialCard)
  const [tab, setTab]     = useState('rules')
  const [face, setFace]   = useState(0)
  const [rulings, setRulings]   = useState(null)
  const [printings, setPrintings] = useState([])

  // Reset when the initial card changes (new search result)
  useEffect(() => { setCard(initialCard); setTab('rules'); setFace(0); setRulings(null); setPrintings([]) }, [initialCard.id])

  // Fetch all printings for this card
  useEffect(() => {
    let cancelled = false
    fetchPrintings(initialCard.name).then(list => { if (!cancelled) setPrintings(list) })
    return () => { cancelled = true }
  }, [initialCard.name])

  useEffect(() => {
    if (tab === 'rulings' && rulings === null) fetchRulings(card).then(setRulings)
  }, [tab, card, rulings])

  const hasFaces    = card.card_faces?.length > 1
  const img         = getCardImage(card, 'normal', face)
  const displayFace = hasFaces ? (card.card_faces[face] || card) : card
  const oracle      = displayFace.oracle_text || card.oracle_text || ''
  const flavor      = displayFace.flavor_text  || card.flavor_text  || ''
  const typeLine    = displayFace.type_line    || card.type_line    || ''
  const manaCost    = displayFace.mana_cost    || card.mana_cost    || ''
  const power       = displayFace.power        ?? card.power
  const toughness   = displayFace.toughness    ?? card.toughness
  const loyalty     = displayFace.loyalty      ?? card.loyalty
  const prices      = card.prices || {}

  return (
    <div className={`${styles.cardView}${variant === 'panel' ? ' ' + styles.cardViewPanel : ''}`}>
      {onClose && <button className={styles.cvClose} onClick={onClose}><CloseIcon size={14} /></button>}
      {badge && <div className={styles.cvBadge}>{badge}</div>}
      <div className={styles.cvLayout}>
        <div className={styles.cvArtCol}>
          <div className={styles.cvArtWrap}>
            {img
              ? <img src={img} alt={card.name} className={styles.cvImg} />
              : <div className={styles.cvImgPlaceholder}>{card.name}</div>}
          </div>
          {hasFaces && <button className={styles.cvFlipBtn} onClick={() => setFace(f => 1 - f)}>Flip</button>}
          <div className={styles.cvArtCaption}>
            <span style={{ color: rarityColor(card.rarity) }}>
              {card.rarity ? card.rarity.charAt(0).toUpperCase() + card.rarity.slice(1) : ''}
            </span>
            <span>{card.set_name}</span>
            <span style={{ color: 'var(--text-faint)' }}>#{card.collector_number}</span>
          </div>
          {/* Printings strip */}
          {printings.length > 1 && (
            <div className={styles.printingsLabel}>
              {printings.length} printings
            </div>
          )}
          {printings.length > 1 && (
            <div className={styles.printingsStrip}>
              {printings.map(p => {
                const thumb = getCardImage(p, 'small')
                const active = p.id === card.id
                return (
                  <button key={p.id}
                    className={`${styles.printingThumb} ${active ? styles.printingThumbActive : ''}`}
                    onClick={() => { setCard(p); setFace(0); setRulings(null) }}
                    title={`${p.set_name} #${p.collector_number}`}>
                    {thumb
                      ? <img src={thumb} alt={p.set_name} />
                      : <span>{p.set?.toUpperCase()}</span>}
                  </button>
                )
              })}
            </div>
          )}
        </div>
        <div className={styles.cvBody}>
          <div className={styles.cvHeader}>
            <div className={styles.cvName}>{displayFace.name || card.name}</div>
            <ManaCost cost={manaCost} size={18} />
          </div>
          <div className={styles.cvType}>{typeLine}</div>
          {(power != null || loyalty != null) && (
            <div className={styles.cvStats}>
              {power   != null && <span className={styles.cvStatBadge}>{power}/{toughness}</span>}
              {loyalty != null && <span className={styles.cvStatBadge}>{loyalty}</span>}
            </div>
          )}
          <div className={styles.tabBar}>
            {['rules', 'prices', 'legality', 'rulings'].map(t => (
              <button key={t} className={`${styles.tabBtn} ${tab === t ? styles.tabActive : ''}`} onClick={() => setTab(t)}>
                {t.charAt(0).toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
          {tab === 'rules' && (
            <div className={`${styles.tabContent} ${uiStyles.tabSwap}`}>
              <div className={styles.oracleBox}><OracleText text={oracle} /></div>
              {flavor && <div className={styles.flavorText}>{renderWithSymbols(flavor)}</div>}
              {card.artist && <div className={styles.artistLine}>Illustrated by <em>{card.artist}</em></div>}
              <a href={card.scryfall_uri} target="_blank" rel="noopener noreferrer" className={styles.scryfallLink}>
                View on Scryfall ↗
              </a>
            </div>
          )}
          {tab === 'prices' && (
            <div className={`${styles.tabContent} ${uiStyles.tabSwap}`}>
              <div className={styles.pricesGrid}>
                {[
                  { label: 'EUR (Non-foil)', val: prices.eur },
                  { label: 'EUR (Foil)',     val: prices.eur_foil },
                  { label: 'USD (Non-foil)', val: prices.usd },
                  { label: 'USD (Foil)',     val: prices.usd_foil },
                  { label: 'USD (Etched)',   val: prices.usd_etched },
                  { label: 'MTGO (tix)',     val: prices.tix, tix: true },
                ].filter(p => p.val && parseFloat(p.val) > 0).map(p => (
                  <div key={p.label} className={styles.priceBlock}>
                    <div className={styles.priceLabel}>{p.label}</div>
                    <div className={styles.priceVal} style={{ color: p.tix ? 'var(--text-dim)' : 'var(--green)' }}>
                      {p.tix ? `${parseFloat(p.val).toFixed(2)} tix` : p.label.includes('EUR') ? `€${parseFloat(p.val).toFixed(2)}` : `$${parseFloat(p.val).toFixed(2)}`}
                    </div>
                  </div>
                ))}
              </div>
              {card.purchase_uris?.tcgplayer && (
                <a href={card.purchase_uris.tcgplayer} target="_blank" rel="noopener noreferrer" className={styles.scryfallLink} style={{ marginTop: 12 }}>Buy on TCGPlayer ↗</a>
              )}
              {card.purchase_uris?.cardmarket && (
                <a href={card.purchase_uris.cardmarket} target="_blank" rel="noopener noreferrer" className={styles.scryfallLink} style={{ marginTop: 8 }}>Buy on Cardmarket ↗</a>
              )}
            </div>
          )}
          {tab === 'legality' && (
            <div className={`${styles.tabContent} ${uiStyles.tabSwap}`}>
              <div className={styles.legalGrid}>
                {[
                  ['standard','Standard'],['pioneer','Pioneer'],['explorer','Explorer'],
                  ['modern','Modern'],['legacy','Legacy'],['vintage','Vintage'],
                  ['commander','Commander'],['oathbreaker','Oathbreaker'],
                  ['pauper','Pauper'],['penny','Penny Dreadful'],['historic','Historic'],
                  ['alchemy','Alchemy'],
                ].map(([fmt, label]) => {
                  const status = card.legalities?.[fmt]
                  if (!status || status === 'not_legal') return null
                  const color = status === 'legal' ? '#4a9a5a' : status === 'restricted' ? '#c9a84c' : '#7a4a4a'
                  const bg    = status === 'legal' ? 'rgba(74,154,90,0.1)' : status === 'restricted' ? 'rgba(201,168,76,0.1)' : 'rgba(200,80,80,0.08)'
                  return (
                    <div key={fmt} className={styles.legalRow} style={{ background: bg, borderColor: color + '55' }}>
                      <span>{label}</span>
                      <span style={{ color, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        {status === 'legal'
                          ? <><CheckIcon size={12} /> Legal</>
                          : status === 'restricted'
                            ? <><WarningIcon size={12} /> Restricted</>
                            : <><BannedIcon size={12} /> Banned</>}
                      </span>
                    </div>
                  )
                }).filter(Boolean)}
              </div>
            </div>
          )}
          {tab === 'rulings' && (
            <div className={`${styles.tabContent} ${uiStyles.tabSwap}`}>
              {rulings === null
                ? <p className={styles.oracleEmpty}>Loading rulings…</p>
                : rulings.length === 0
                  ? <p className={styles.oracleEmpty}>No rulings on record.</p>
                  : <div className={styles.rulingsList}>
                      {rulings.map((r, i) => (
                        <div key={i} className={styles.rulingItem}>
                          <span className={styles.rulingDate}>{r.published_at}</span>
                          <span className={styles.rulingText}>{r.comment}</span>
                        </div>
                      ))}
                    </div>
              }
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Search Results Grid ───────────────────────────────────────────────────────
const GRID_SIZE_KEY = 'av_lookup_grid_size'
const GRID_SIZES = [
  { id: 'sm', label: 'S', title: 'Small cards' },
  { id: 'md', label: 'M', title: 'Medium cards' },
  { id: 'lg', label: 'L', title: 'Large cards' },
]
function readGridSize() {
  try {
    const v = localStorage.getItem(GRID_SIZE_KEY)
    return GRID_SIZES.some(s => s.id === v) ? v : 'md'
  } catch { return 'md' }
}

// A result's display price in the user's price source. Lookup results are raw
// Scryfall cards, so foil-only printings fall back to their foil price.
function resultPrice(card, priceSource) {
  return getPrice(card, false, { price_source: priceSource }) ?? getPrice(card, true, { price_source: priceSource })
}

function SearchResultGrid({ results, onSelect, selectedId, size, priceSource }) {
  const sizeClass = size === 'sm' ? styles.resultsGridSm : size === 'lg' ? styles.resultsGridLg : ''
  return (
    <div className={`${styles.resultsGrid} ${sizeClass}`}>
      {results.map(card => {
        const img = getCardImage(card, size === 'sm' ? 'small' : 'normal')
        const price = resultPrice(card, priceSource)
        const selected = card.id === selectedId
        return (
          <button
            type="button"
            key={card.id}
            className={`${styles.resultCard}${selected ? ' ' + styles.resultCardSelected : ''}`}
            onClick={() => onSelect(card)}
            aria-pressed={selected}
            aria-label={`${card.name}, ${card.set_name}`}
          >
            {img
              ? <img src={img} alt="" className={styles.resultImg} loading="lazy" />
              : <div className={styles.resultImgPlaceholder}>{card.name}</div>}
            <span className={styles.resultName}>{card.name}</span>
            <span className={styles.resultMeta}>
              <span className={styles.resultRarity} style={{ background: rarityDotColor(card.rarity) }} aria-hidden="true" />
              <span className={styles.resultSet}>{(card.set || '').toUpperCase()}</span>
              {price != null && <span className={styles.resultPrice}>{formatPrice(price, priceSource)}</span>}
            </span>
          </button>
        )
      })}
    </div>
  )
}

// ── Detail pane beside the results grid (desktop) / full-screen (mobile) ─────
function LookupDetailPane({ card, index, loadedCount, total, hasMore, onPrev, onNext, onClose }) {
  const paneRef = useRef(null)
  // Move focus into the pane when it opens so arrow keys and Escape work at
  // once, and so a screen reader announces the card. Only on open — moving
  // focus on every next/prev would yank the scroll position of the pane.
  useEffect(() => { paneRef.current?.focus({ preventScroll: true }) }, [])
  return (
    <aside ref={paneRef} className={styles.detailPane} tabIndex={-1} aria-label={`${card.name} details`}>
      <div className={styles.detailPaneBar}>
        <button type="button" className={styles.detailNavBtn} onClick={onClose} aria-label="Back to results">
          <ChevronLeftIcon size={14} /><span>Results</span>
        </button>
        <span className={styles.detailCount}>
          {index + 1} / {(total || loadedCount).toLocaleString()}
        </span>
        <span className={styles.detailNavGroup}>
          <button type="button" className={styles.detailNavBtn} onClick={onPrev} disabled={index <= 0} aria-label="Previous card">
            <ChevronLeftIcon size={14} />
          </button>
          <button type="button" className={styles.detailNavBtn} onClick={onNext}
            disabled={index >= loadedCount - 1 && !hasMore} aria-label="Next card">
            <ChevronRightIcon size={14} />
          </button>
          <button type="button" className={`${styles.detailNavBtn} ${styles.detailCloseBtn}`} onClick={onClose} aria-label="Close details">
            <CloseIcon size={12} />
          </button>
        </span>
      </div>
      <CardView card={card} variant="panel" />
    </aside>
  )
}

// ── Card Lookup Section ───────────────────────────────────────────────────────
function CardLookupSection() {
  const { price_source } = useSettings()
  const [query, setQuery]         = useState('')
  const [suggestions, setSuggs]   = useState([])
  const [showSuggs, setShowSuggs] = useState(false)
  const [activeSuggIndex, setActiveSuggIndex] = useState(-1)
  // A single card opened straight from a suggestion or an exact-name match.
  const [card, setCard]           = useState(null)
  const [results, setResults]     = useState([])
  // The results-grid card shown in the detail pane beside the grid.
  const [selectedId, setSelectedId] = useState(null)
  const [nextPage, setNextPage]   = useState(null)
  const [totalCards, setTotalCards] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [currentQuery, setCurrentQuery] = useState('')
  const [searchError, setSearchError] = useState(null)
  const [searchWarnings, setSearchWarnings] = useState([])
  const [mode, setMode]           = useState('idle')
  const [loading, setLoading]     = useState(false)
  const [sort, setSort]           = useState('name')
  const [filters, setFilters]     = useState({ ...EMPTY_FILTERS })
  const [lookupSets, setLookupSets] = useState([])
  const [gridSize, setGridSize]   = useState(readGridSize)
  const debounce = useRef(null)
  const wrapRef = useRef(null)
  const floatingPreviewRef = useRef(null)
  const sentinelRef = useRef(null)
  const loadMoreRef = useRef(null)

  useEffect(() => {
    let cancelled = false
    fetchScryfallSetsMap().then(map => {
      if (cancelled) return
      const sets = Object.entries(map || {})
        .map(([code, meta]) => ({ code, name: meta?.name || code.toUpperCase() }))
        .sort((a, b) => a.name.localeCompare(b.name))
      setLookupSets(sets)
    })
    return () => { cancelled = true }
  }, [])

  // Dismiss the suggestion dropdown on an outside click — without this it
  // stays open (and stale) once you click anywhere else on the page.
  useEffect(() => {
    if (!showSuggs) return
    const onDocMouseDown = e => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setShowSuggs(false); setActiveSuggIndex(-1)
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [showSuggs])

  // Bumped whenever suggestions become stale (search ran, suggestion picked,
  // cleared). An in-flight fetchAutocomplete from before the bump must not
  // re-open the dropdown when it resolves — without this, pressing Enter
  // quickly after typing left the suggestion list floating over the results.
  const suggEpoch = useRef(0)

  const closeSuggestions = () => {
    suggEpoch.current++
    clearTimeout(debounce.current)
    setSuggs([]); setShowSuggs(false); setActiveSuggIndex(-1)
  }

  const handleInput = e => {
    const v = e.target.value
    setQuery(v)
    setActiveSuggIndex(-1)
    clearTimeout(debounce.current)
    // Name suggestions are noise once the box holds syntax ("t:goblin c:r").
    if (v.length < 2 || hasSearchSyntax(v)) { suggEpoch.current++; setSuggs([]); setShowSuggs(false); return }
    const epoch = ++suggEpoch.current
    debounce.current = setTimeout(async () => {
      const r = await fetchAutocomplete(v)
      if (suggEpoch.current !== epoch) return
      setSuggs(r); setShowSuggs(r.length > 0); setActiveSuggIndex(-1)
    }, 250)
  }

  // suggestions are now card objects — pick directly, no extra fetch needed
  const pickSuggestion = cardObj => {
    setQuery(cardObj.name)
    closeSuggestions()
    setCard(cardObj); setResults([]); setSelectedId(null); setMode('card')
    addRecentlyViewed(cardObj)
  }

  // Arrow keys / Enter / Escape while the suggestion dropdown is open.
  // FilterBar calls this before its own Enter→submit handling and respects
  // e.preventDefault() to skip it, so this only changes behavior here.
  const handleSearchKeyDown = e => {
    if (!showSuggs || suggestions.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveSuggIndex(i => Math.min(i + 1, suggestions.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveSuggIndex(i => Math.max(i - 1, 0))
    } else if (e.key === 'Enter' && activeSuggIndex >= 0) {
      e.preventDefault()
      pickSuggestion(suggestions[activeSuggIndex])
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setShowSuggs(false); setActiveSuggIndex(-1)
    }
  }

  // `text` overrides the box — used when an example is picked from the syntax
  // help, before the state update for the new query has landed.
  const runSearch = async (text = query) => {
    const hasFilters = hasLookupFilters(filters)
    if (!text.trim() && !hasFilters) return
    const syntax = hasSearchSyntax(text)
    closeSuggestions(); setCard(null); setSelectedId(null); setLoading(true); setMode('idle')
    setSearchError(null); setSearchWarnings([])
    // A plain name jumps straight to the card when Scryfall knows it exactly.
    const exact = !hasFilters && !syntax ? await fetchByName(text.trim()) : null
    if (exact) { setCard(exact); setMode('card'); addRecentlyViewed(exact); setLoading(false); return }
    const scryfallQuery = buildLookupQuery(text, filters)
    setCurrentQuery(scryfallQuery)
    const res = await fetchSearchResults(scryfallQuery, null, sort)
    // Name relevance only means something for a name search; a syntax query
    // keeps Scryfall's (or its own order:) ordering.
    setResults(syntax ? res.data : sortByNameRelevance(res.data, text))
    setNextPage(res.nextPage); setTotalCards(res.total)
    setSearchError(res.error); setSearchWarnings(res.warnings)
    setMode('results'); setLoading(false)
  }

  const handleSearch = e => {
    e?.preventDefault?.()
    runSearch()
  }

  const handleSyntaxPick = q => {
    setQuery(q)
    runSearch(q)
  }

  const handleLoadMore = async () => {
    if (!nextPage || loadingMore) return
    setLoadingMore(true)
    const res = await fetchSearchResults(null, nextPage, sort)
    const syntax = hasSearchSyntax(query)
    setResults(prev => [...prev, ...(syntax ? res.data : sortByNameRelevance(res.data, query))])
    setNextPage(res.error ? null : res.nextPage)
    if (res.error) setSearchError(res.error)
    setLoadingMore(false)
  }
  useEffect(() => { loadMoreRef.current = handleLoadMore })

  // Infinite scroll: load the next page when the end of the grid comes into
  // view. The "Load more" button stays as the fallback (and for keyboards).
  useEffect(() => {
    if (mode !== 'results' || !nextPage) return
    const el = sentinelRef.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(entries => {
      if (entries.some(en => en.isIntersecting)) loadMoreRef.current?.()
    }, { rootMargin: '600px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [mode, nextPage, results.length])

  const selectedIndex = selectedId ? results.findIndex(c => c.id === selectedId) : -1
  const selectedCard = selectedIndex >= 0 ? results[selectedIndex] : null

  const selectResult = useCallback(c => {
    setSelectedId(c.id)
    addRecentlyViewed(c)
  }, [])

  const stepSelection = delta => {
    const next = results[selectedIndex + delta]
    if (next) selectResult(next)
  }

  // Keep a page ahead of the detail pane so "next" never dead-ends at the
  // last loaded card while Scryfall has more.
  useEffect(() => {
    if (selectedIndex >= 0 && selectedIndex >= results.length - 3) loadMoreRef.current?.()
  }, [selectedIndex, results.length])

  // ← / → step through results and Escape closes the pane, unless the user is
  // typing in a field.
  useEffect(() => {
    if (!selectedId) return
    const onKey = e => {
      const tag = e.target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return
      if (document.querySelector('[role="dialog"]')) return
      if (e.key === 'ArrowRight') { e.preventDefault(); setSelectedId(id => nextIdFrom(results, id, 1) ?? id) }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); setSelectedId(id => nextIdFrom(results, id, -1) ?? id) }
      else if (e.key === 'Escape') { setSelectedId(null) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectedId, results])

  const changeGridSize = id => {
    setGridSize(id)
    try { localStorage.setItem(GRID_SIZE_KEY, id) } catch { /* storage full or blocked */ }
  }

  const handleClear = () => {
    closeSuggestions()
    setCard(null); setResults([]); setSelectedId(null); setNextPage(null); setTotalCards(0)
    setMode('idle'); setQuery(''); setCurrentQuery('')
    setSearchError(null); setSearchWarnings([])
    setFilters({ ...EMPTY_FILTERS })
  }

  const handleSuggHoverEnter = useCallback((uri, e) => {
    floatingPreviewRef.current?.setPos(e.clientX, e.clientY)
    floatingPreviewRef.current?.setImages(uri ? [uri] : [])
  }, [])
  const handleSuggHoverMove = useCallback((e) => {
    floatingPreviewRef.current?.setPos(e.clientX, e.clientY)
  }, [])
  const handleSuggHoverLeave = useCallback(() => {
    floatingPreviewRef.current?.setImages([])
  }, [])

  const suggList = showSuggs && (
    <ul className={styles.suggList} role="listbox">
      {suggestions.map((c, i) => {
        const img = getCardImage(c, 'small')
        const hoverableProps = CAN_HOVER && !lastInputWasTouch && img
          ? {
              onMouseEnter: e => handleSuggHoverEnter(img, e),
              onMouseMove: handleSuggHoverMove,
              onMouseLeave: handleSuggHoverLeave,
            }
          : {}
        return (
          <li
            key={c.id}
            role="option"
            aria-selected={i === activeSuggIndex}
            className={`${styles.suggItem}${i === activeSuggIndex ? ' ' + styles.suggItemActive : ''}`}
            onMouseDown={() => pickSuggestion(c)}
            onMouseEnter={() => setActiveSuggIndex(i)}
          >
            <img src={img} alt="" className={styles.suggThumb} {...hoverableProps} />
            <span className={styles.suggName}>{c.name}</span>
            <span className={styles.suggSet}>{c.set_name}</span>
          </li>
        )
      })}
    </ul>
  )

  // Collapsed by default: a slim search bar. Expands into the full section
  // (FilterBar + results) the moment a search runs or filters are requested.
  if (mode === 'idle' && !loading) {
    return (
      <>
        <div className={styles.lookupWrap} ref={wrapRef}>
          <div className={styles.lookupSlim}>
            <SearchIcon size={15} className={styles.lookupSlimIcon} />
            <input
              className={styles.lookupSlimInput}
              type="text"
              placeholder="Look up any Magic card, or search like t:dragon c:r"
              value={query}
              onChange={handleInput}
              onKeyDown={e => {
                handleSearchKeyDown(e)
                if (!e.defaultPrevented && e.key === 'Enter') handleSearch(e)
              }}
            />
            <SearchSyntaxHelp context="scryfall" className={styles.lookupSlimHelp} onPick={handleSyntaxPick} />
            <button type="button" className={styles.lookupSlimBtn}
              title="Advanced search"
              aria-label="Advanced search"
              onClick={() => setMode('search')}>
              <FilterIcon size={14} />
            </button>
          </div>
          {suggList}
        </div>
        <FloatingPreview ref={floatingPreviewRef} />
      </>
    )
  }

  return (
    <section className={styles.section}>
      <div className={styles.sectionHeader}>
        <h2 className={styles.sectionTitle}>Card Lookup</h2>
        <div className={styles.sectionHeaderActions}>
          {mode !== 'idle' && (
            <button className={styles.clearBtn} onClick={handleClear}>Clear</button>
          )}
        </div>
      </div>

      <div className={styles.lookupFilterWrap} ref={wrapRef}>
        <FilterBar
          mode="lookup"
          search={query}
          setSearch={value => handleInput({ target: { value } })}
          sort={sort}
          setSort={setSort}
          filters={filters}
          setFilters={setFilters}
          sets={lookupSets}
          onSearchSubmit={handleSearch}
          onSearchKeyDown={handleSearchKeyDown}
          onSyntaxPick={handleSyntaxPick}
          extra={(
            <button className={styles.searchBtn} type="button"
              onClick={handleSearch}
              disabled={loading || (!query.trim() && !hasLookupFilters(filters))}>
              {loading ? '...' : 'Search'}
            </button>
          )}
        />
        {suggList}
      </div>
      {loading && <div className={styles.loadingMsg}>Searching Scryfall…</div>}
      {!loading && mode === 'card' && card && (
        <CardView card={card} onClose={() => { setCard(null); setMode('idle') }} />
      )}
      {!loading && mode === 'results' && searchError && (
        <div className={styles.searchErrorMsg} role="alert">{searchError}</div>
      )}
      {!loading && mode === 'results' && searchWarnings.length > 0 && (
        <ul className={styles.searchWarnings}>
          {searchWarnings.map(w => <li key={w}>{w}</li>)}
        </ul>
      )}
      {!loading && mode === 'results' && !searchError && results.length === 0 && (
        <div className={styles.emptyMsg}>No cards found for "{currentQuery}".</div>
      )}
      {!loading && mode === 'results' && results.length > 0 && (
        <div className={`${styles.lookupSplit}${selectedCard ? ' ' + styles.lookupSplitOpen : ''}`}>
          <div className={styles.lookupResultsCol}>
            <div className={styles.resultsHeader}>
              <span>
                {totalCards > 0 ? totalCards.toLocaleString() : results.length} result{(totalCards || results.length) !== 1 ? 's' : ''}
                {results.length < totalCards ? ` • showing ${results.length.toLocaleString()}` : ''}
              </span>
              <span className={`${uiStyles.segmented} ${styles.gridSizeToggle}`} role="group" aria-label="Card size">
                {GRID_SIZES.map(s => (
                  <button key={s.id} type="button" title={s.title} aria-label={s.title} aria-pressed={gridSize === s.id}
                    className={`${uiStyles.btn} ${uiStyles.sm} ${uiStyles.toggle}${gridSize === s.id ? ' ' + uiStyles.active : ''}`}
                    onClick={() => changeGridSize(s.id)}>
                    {s.label}
                  </button>
                ))}
              </span>
            </div>
            <SearchResultGrid
              results={results}
              onSelect={selectResult}
              selectedId={selectedId}
              size={gridSize}
              priceSource={price_source}
            />
            {nextPage && (
              <div className={styles.loadMoreWrap} ref={sentinelRef}>
                <button className={styles.loadMoreBtn} onClick={handleLoadMore} disabled={loadingMore}>
                  {loadingMore ? 'Loading…' : `Load more (${results.length} / ${totalCards.toLocaleString()})`}
                </button>
              </div>
            )}
          </div>
          {selectedCard && (
            <LookupDetailPane
              card={selectedCard}
              index={selectedIndex}
              loadedCount={results.length}
              total={totalCards}
              hasMore={!!nextPage}
              onPrev={() => stepSelection(-1)}
              onNext={() => stepSelection(1)}
              onClose={() => setSelectedId(null)}
            />
          )}
        </div>
      )}
      <FloatingPreview ref={floatingPreviewRef} />
    </section>
  )
}

function nextIdFrom(list, id, delta) {
  const i = list.findIndex(c => c.id === id)
  return i >= 0 ? list[i + delta]?.id ?? null : null
}

// ── Returning-user focus ──────────────────────────────────────────────────────
function formatDeckRecency(value) {
  const timestamp = Date.parse(value || '')
  if (!Number.isFinite(timestamp)) return null
  const days = Math.max(0, Math.floor((Date.now() - timestamp) / 86400000))
  if (days === 0) return 'Edited today'
  if (days === 1) return 'Edited yesterday'
  if (days < 14) return `Edited ${days} days ago`
  return `Edited ${new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`
}

function ContinueBuilding({ decks = [] }) {
  const navigate = useNavigate()
  const primary = decks[0] || null
  const recent = decks.slice(1, 3)
  const meta = useMemo(() => parseDeckMeta(primary?.description), [primary?.description])
  const art = useDeckArt(meta)
  const format = FORMATS.find(item => item.id === (meta.format || 'commander'))
  const edited = formatDeckRecency(primary?.deck_modified_at || primary?.updated_at || primary?.created_at)
  const showScanner = shouldOfferCardScanner()

  const primaryMeta = [
    format?.label,
    primary?.card_count != null ? `${primary.card_count} cards` : null,
    edited,
  ].filter(Boolean).join(' · ')

  return (
    <section className={styles.returningLead} aria-labelledby="returning-home-title">
      <div className={styles.returningLeadHeader}>
        <div>
          <div className={styles.returningEyebrow}>Your next move</div>
          <h1 id="returning-home-title">{primary ? 'Continue where you left off' : 'Build your next deck'}</h1>
          <p>{primary
            ? 'Jump back into your most recently edited deck.'
            : 'Start with a commander, then use Auto Build or choose every card with guidance.'}</p>
        </div>
      </div>

      <div className={styles.returningLeadGrid}>
        <button type="button" className={styles.continueDeck}
          onClick={() => navigate(primary ? `/builder/${primary.id}` : '/builder?new=1')}>
          {art && <span className={styles.continueDeckArt} style={{ backgroundImage: `url(${art})` }} />}
          <span className={styles.continueDeckScrim} />
          <span className={styles.continueDeckBody}>
            <span className={styles.continueDeckLabel}>{primary ? 'Most recently edited' : 'Build Assist'}</span>
            <span className={styles.continueDeckName}>{primary?.name || 'Build a Commander deck'}</span>
            <span className={styles.continueDeckMeta}>{primaryMeta || 'Auto Build or guided deck creation'}</span>
            <span className={styles.continueDeckCta}>
              {primary ? 'Continue deck' : 'Open Build Assist'} <ChevronRightIcon size={14} />
            </span>
          </span>
        </button>

        <div className={styles.returningSecondary}>
          {recent.length > 0 && (
            <div className={styles.recentDecks}>
              <div className={styles.recentDecksLabel}>Recent decks</div>
              {recent.map(deck => (
                <button key={deck.id} type="button" className={styles.recentDeck}
                  onClick={() => navigate(`/builder/${deck.id}`)}>
                  <span>{deck.name}</span>
                  <ChevronRightIcon size={12} />
                </button>
              ))}
            </div>
          )}

          <div className={styles.returningActions}>
            <button type="button" onClick={() => navigate('/builder?new=1')}>
              <BuilderIcon size={17} />
              <span>New deck</span>
            </button>
            <button type="button" onClick={() => navigate('/collection')}>
              <CollectionIcon size={17} />
              <span>Collection</span>
            </button>
            {showScanner && (
              <button type="button" onClick={() => navigate('/scanner')}>
                <ScannerIcon size={17} />
                <span>Scan cards</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}

// ── Feature Showcase (new users) ──────────────────────────────────────────────
// First-session onboarding: the three standout features as guided doors.
const EMPTY_ACCOUNT_ACTIONS = [
  {
    to: '/builder', icon: BuilderIcon, featured: true,
    eyebrow: 'Recommended first',
    title: 'Build a Commander deck',
    desc: 'Choose a commander, then let Build Assist create the complete list or guide every pick. You do not need a collection to begin.',
    cta: 'Open Build Assist',
  },
  {
    to: '/scanner', icon: ScannerIcon,
    title: 'Scan physical cards',
    desc: 'Use your phone camera to recognise exact printings and add them directly to your collection.',
    cta: 'Open Card Scanner',
  },
  {
    to: '/collection', icon: CollectionIcon,
    title: 'Import or add your collection',
    desc: 'Import a Manabox CSV or find cards by name, set, and printing. Organise them into binders and decks when you are ready.',
    cta: 'Start Your Collection',
  },
]

export function EmptyAccountStart({ premium }) {
  const navigate = useNavigate()
  const showScanner = shouldOfferCardScanner()
  const availableActions = showScanner
    ? EMPTY_ACCOUNT_ACTIONS
    : EMPTY_ACCOUNT_ACTIONS.filter(action => action.to !== '/scanner')

  return (
    <section className={styles.emptyStart} aria-labelledby="empty-account-title">
      <div className={styles.emptyIntro}>
        <div className={styles.emptyEyebrow}>Your cards, decks, and play tools in one place</div>
        <h1 id="empty-account-title">What would you like to do first?</h1>
        <p>Start anywhere. DeckLoom keeps each path connected as your collection and decks grow.</p>
      </div>

      <div className={`${styles.emptyActionGrid}${showScanner ? '' : ` ${styles.emptyActionGridDesktop}`}`}>
        {availableActions.map(({ to, icon: Icon, eyebrow, featured, title, desc, cta }) => (
          <button key={to} type="button"
            className={`${styles.emptyAction}${featured ? ' ' + styles.emptyActionFeatured : ''}`}
            onClick={() => navigate(to)}>
            <span className={styles.emptyActionHead}>
              <span className={styles.emptyActionIcon}><Icon size={featured ? 24 : 20} /></span>
              {eyebrow && <span className={styles.emptyActionEyebrow}>{eyebrow}</span>}
            </span>
            <span className={styles.emptyActionTitle}>{title}</span>
            <span className={styles.emptyActionDesc}>{desc}</span>
            <span className={styles.emptyActionCta}>{cta} <ChevronRightIcon size={13} /></span>
          </button>
        ))}
      </div>

      <button type="button" className={styles.emptySupport} onClick={() => navigate('/settings#support')}>
        <StarIcon size={16} />
        <span>
          <strong>Every product feature is free.</strong>{' '}
          {premium
            ? 'Thanks for supporting DeckLoom—your cosmetic supporter themes are available in Settings.'
            : PAYMENTS_ENABLED
              ? 'Optional donations support development and unlock cosmetic themes as a thank-you.'
              : 'Optional donations and the cosmetic supporter themes are coming soon.'}
        </span>
        <ChevronRightIcon size={13} />
      </button>
    </section>
  )
}

// ── Collection pulse ──────────────────────────────────────────────────────────
function CollectionPulse({ data, loading, priceSource }) {
  const navigate = useNavigate()
  const stats = useMemo(() => {
    if (!data) return null
    const { folders, cards, sfMap } = data
    const source = getPriceSource(priceSource)
    const field = source.field
    const foilField = source.foilField
    let binderCount = 0, deckCount = 0
    for (const f of folders) {
      if (f.type === 'binder') binderCount++
      else if (f.type === 'deck') deckCount++
    }
    const uniquePrints = new Set()
    const sets = new Set()
    let totalQty = 0
    let totalValue = 0

    for (const card of cards || []) {
      const qty = card.qty || 1
      totalQty += qty
      const sc = card.set_code, cn = card.collector_number
      if (sc) {
        sets.add(sc)
        if (cn) {
          uniquePrints.add(sc + '-' + cn)
          const sf = sfMap[sc + '-' + cn]
          const raw = sf?.prices?.[card.foil ? foilField : field]
          if (raw) {
            const p = +raw
            if (p) totalValue += p * qty
          }
        }
      }
    }

    return {
      binderCount,
      deckCount,
      totalQty,
      totalValue,
      uniquePrintCount: uniquePrints.size,
      uniqueSetCount: sets.size,
    }
  }, [data, priceSource])

  const tiles = stats ? [
    {
      label: 'Cards owned',
      val: stats.totalQty.toLocaleString(),
      meta: `${stats.uniquePrintCount.toLocaleString()} unique · ${stats.uniqueSetCount.toLocaleString()} sets`,
      color: 'var(--text)',
      to: '/collection',
    },
    {
      label: 'Collection Value',
      val: formatPrice(stats.totalValue, priceSource),
      meta: 'Open detailed analytics',
      color: 'var(--green)',
      to: '/stats',
    },
  ] : []

  if (!loading && stats?.totalQty === 0) {
    return (
      <section className={`${styles.section} ${styles.collectionEmpty}`}>
        <span className={styles.collectionEmptyIcon}><CollectionIcon size={21} /></span>
        <span className={styles.collectionEmptyCopy}>
          <span className={styles.collectionEmptyTitle}>Your decks do not require a collection</span>
          <span className={styles.collectionEmptyText}>Add cards when you want collection-aware suggestions, binders, and value tracking.</span>
        </span>
        <button type="button" className={styles.collectionEmptyCta} onClick={() => navigate('/collection')}>
          Add cards <ChevronRightIcon size={13} />
        </button>
      </section>
    )
  }

  return (
    <section className={styles.section}>
      <div className={styles.sectionHeader}>
        <h2 className={styles.sectionTitle}>Collection</h2>
      </div>
      <div className={styles.pulseGrid}>
        {/* `!stats` matters as much as `loading`: the page now paints before the
            collection snapshot resolves, so a failed snapshot query leaves us
            settled-but-empty rather than loading. */}
        {loading || !stats
          ? Array.from({ length: 3 }).map((_, i) => <div key={i} className={styles.snapshotSkeleton} />)
          : <>
              {tiles.map(t => (
                <button key={t.label} type="button" className={styles.pulseTile}
                  onClick={() => navigate(t.to)}>
                  <div className={styles.snapshotVal} style={{ color: t.color }}>{t.val}</div>
                  <div className={styles.snapshotLabel}>{t.label}</div>
                  {t.meta ? <div className={styles.snapshotMeta}>{t.meta}</div> : null}
                  <span className={styles.pulseTileArrow}><ChevronRightIcon size={11} /></span>
                </button>
              ))}
              <div className={styles.pulseSplit}>
                <button type="button" className={styles.pulseMiniTile} onClick={() => navigate('/binders')}>
                  <span className={styles.pulseMiniIcon}><BinderIcon size={16} /></span>
                  <span className={styles.pulseMiniCopy}>
                    <span className={styles.pulseMiniValue}>{stats.binderCount}</span>
                    <span className={styles.pulseMiniLabel}>Binders</span>
                  </span>
                  <ChevronRightIcon size={11} />
                </button>
                <button type="button" className={styles.pulseMiniTile} onClick={() => navigate('/decks')}>
                  <span className={styles.pulseMiniIcon}><DeckIcon size={16} /></span>
                  <span className={styles.pulseMiniCopy}>
                    <span className={styles.pulseMiniValue}>{stats.deckCount}</span>
                    <span className={styles.pulseMiniLabel}>Collection decks</span>
                  </span>
                  <ChevronRightIcon size={11} />
                </button>
              </div>
            </>
        }
      </div>
    </section>
  )
}

// ── MTG News ──────────────────────────────────────────────────────────────────
// v3: the payload gained recent_like_count and deck_modified_at, and the ranking
// changed — a v2 cache holds decks picked by the old all-time-likes rule.
// v3: the payload gained recent_like_count and deck_modified_at, and the ranking
// changed — a v2 cache holds decks picked by the old all-time-likes rule.
const TRENDING_CACHE_KEY = 'av_home_trending_decks_v3'
const TRENDING_CACHE_TTL_MS = 15 * 60 * 1000

export async function fetchTrendingDecks({
  client = sb,
  storage = typeof sessionStorage === 'undefined' ? null : sessionStorage,
  now = Date.now(),
} = {}) {
  try {
    const cached = JSON.parse(storage?.getItem(TRENDING_CACHE_KEY) || 'null')
    if (cached?.decks?.length && now - cached.at < TRENDING_CACHE_TTL_MS) return cached
  } catch { /* corrupt or unavailable session storage — refetch */ }

  // Rows arrive already windowed and ranked — do not filter them here.
  const rows = await fetchTrendingDeckRows({ client })
  const decks = (await enrichDecksWithCommanderArt(rows, { client }))
    .map(deck => ({ ...deck, __meta: deck.__meta || parseDeckMeta(deck.description) }))

  let nicks = {}
  const userIds = [...new Set(rows.map(deck => deck.user_id).filter(Boolean))]
  if (userIds.length) {
    const { data: nickRows } = await client.rpc('get_user_nicknames', { p_user_ids: userIds })
    nicks = Object.fromEntries((nickRows || []).map(row => [row.user_id, row.nickname]))
  }

  const result = { at: now, decks, nicks }
  if (decks.length) {
    try { storage?.setItem(TRENDING_CACHE_KEY, JSON.stringify(result)) } catch { /* storage full */ }
  }
  return result
}

function TrendingDeckTile({ deck, nick }) {
  const navigate = useNavigate()
  const meta = deck.__meta || parseDeckMeta(deck.description)
  const art = useDeckArt(meta)
  const format = FORMATS.find(item => item.id === (meta.format || 'commander'))
  const commanderNames = meta.commanders?.length
    ? meta.commanders.map(commander => commander.name).filter(Boolean).join(' + ')
    : (meta.commanderName || null)

  return (
    <button type="button" className={styles.featuredTile}
      onClick={() => navigate(`/d/${deck.id}`)} aria-label={`Open ${deck.name}`}>
      {art && <span className={styles.featuredArt} style={{ backgroundImage: `url(${art})` }} />}
      <span className={styles.featuredScrim} />
      <span className={styles.featuredBody}>
        <span className={styles.featuredName}>{deck.name}</span>
        {commanderNames && <span className={styles.featuredCommander}>{commanderNames}</span>}
        <span className={styles.featuredMetaRow}>
          {format && <span>{format.label}</span>}
          {deck.like_count > 0 && <span>♥ {deck.like_count}</span>}
          {nick && <span>by {nick}</span>}
        </span>
      </span>
    </button>
  )
}

function TrendingDecksPanel() {
  const navigate = useNavigate()
  const [data, setData] = useState(null)

  useEffect(() => {
    let alive = true
    fetchTrendingDecks()
      .then(result => { if (alive) setData(result) })
      .catch(() => { if (alive) setData({ decks: [], nicks: {} }) })
    return () => { alive = false }
  }, [])

  if (data && data.decks.length === 0) return null

  return (
    <div className={`${styles.discoverPanel} ${styles.trendingPanel}`}>
      <div className={styles.discoverPanelHeader}>
        <div>
          <div className={styles.discoverEyebrow}>Community decks</div>
          <h2>Trending Decks</h2>
        </div>
        <button type="button" className={styles.clearBtn}
          onClick={() => navigate('/builder?tab=browser')}>
          Browse all <ChevronRightIcon size={11} />
        </button>
      </div>
      <div className={styles.featuredGrid}>
        {data === null
          ? Array.from({ length: 3 }).map((_, index) => <div key={index} className={styles.featuredSkeleton} />)
          : data.decks.map(deck => (
              <TrendingDeckTile key={deck.id} deck={deck} nick={data.nicks[deck.user_id] || null} />
            ))}
      </div>
    </div>
  )
}

function MTGNewsPanel() {
  const [articles, setArticles] = useState([])
  const [loading,  setLoading]  = useState(true)

  useEffect(() => {
    fetchMTGNews().then(a => { setArticles(a); setLoading(false) })
  }, [])

  const fmtDate = d => {
    if (!d) return ''
    const date = new Date(d)
    return date.toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' })
  }

  if (!loading && articles.length === 0) return null

  return (
    <div className={styles.discoverPanel}>
      <div className={styles.discoverPanelHeader}>
        <div>
          <div className={styles.discoverEyebrow}>Latest stories</div>
          <h2>MTG News</h2>
        </div>
      </div>

      {loading ? (
        <div className={styles.compactNewsList}>
          {Array.from({ length: NEWS_STORY_COUNT }).map((_, i) => <div key={i} className={styles.compactRowSkeleton} />)}
        </div>
      ) : (
        <div className={styles.compactNewsList}>
          {articles.slice(0, NEWS_STORY_COUNT).map((article, i) => (
            <a key={article.guid || article.link || i}
              href={article.link} target="_blank" rel="noopener noreferrer"
              className={styles.compactNewsRow}>
              <span className={styles.compactNewsSource} style={{ color: article._sourceColor }}>
                {article._source}
              </span>
              <span className={styles.compactNewsTitle}>{article.title}</span>
              <span className={styles.compactNewsDate}>{fmtDate(article.pubDate)}</span>
              <ChevronRightIcon size={12} />
            </a>
          ))}
        </div>
      )}
    </div>
  )
}

// ── Upcoming sets ─────────────────────────────────────────────────────────────
function UpcomingSetsPanel() {
  const [sets, setSets]       = useState([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    fetchUpcomingSets().then(s => { setSets(s); setLoading(false) })
  }, [])

  if (!loading && sets.length === 0) return null

  return (
    <div className={styles.discoverPanel}>
      <div className={styles.discoverPanelHeader}>
        <div>
          <div className={styles.discoverEyebrow}>Release calendar</div>
          <h2>Upcoming Sets</h2>
        </div>
        {!loading && <Link to="/sets" className={styles.discoverLink}>{sets.length} announced</Link>}
      </div>
      {loading ? (
        <div className={styles.compactSetList}>
          {Array.from({ length: 5 }).map((_, i) => <div key={i} className={styles.compactRowSkeleton} />)}
        </div>
      ) : (
        <div className={styles.compactSetList}>
          {sets.map(s => (
            <Link key={s.code} to={`/sets/${s.code}`} className={styles.compactSetRow}>
              <img src={s.icon_svg_uri} alt="" className={styles.compactSetIcon} />
              <span className={styles.compactSetCopy}>
                <span className={styles.compactSetName}>{s.name}</span>
                <span className={styles.compactSetType}>{setTypeLabel(s.set_type)}</span>
              </span>
              <span className={styles.compactSetDate}>{formatReleaseDate(s.released_at)}</span>
              <ChevronRightIcon size={12} />
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}

function DiscoverSection({ changelog }) {
  return (
    <section className={styles.discoverSection} aria-label="Deck discovery, upcoming Magic releases, and news">
      <div className={styles.discoverGrid}>
        <UpcomingSetsPanel />
        <MTGNewsPanel />
      </div>
      <TrendingDecksPanel />
      <ChangelogPanel entries={changelog} />
    </section>
  )
}

// ── Changelog panel ──────────────────────────────────────────────────────────
const CL_CACHE_KEY = 'av_changelog_data'
const CL_CACHE_TTL = 60 * 60 * 1000 // 1 hour

const CHANGELOG_DEFAULT = [
  {
    version: 'July 11, 2026',
    label: 'New',
    updates: [
      'Build Assist got a major glow-up — one <strong>Auto build deck</strong> button now fills your Commander deck all the way to 100, pulling the best cards straight from your binders (or the top picks for your commander if you prefer to buy in).',
      'Shape the deck as it builds: choose a <strong>theme</strong>, target a <strong>power bracket</strong>, and set a <strong>per-card budget</strong> right from the build screen.',
      'The new summary shows your mana curve, combos you are one card away from, and a buy list for anything missing — with hover-to-preview card art and a one-click trim-to-100.',
      'Take it for a spin: open the <a href="/builder">Deck Builder</a>, start a new deck, and pick <strong>Build Assist</strong>. ✨',
    ],
  },
]

async function fetchChangelog() {
  try {
    const raw = localStorage.getItem(CL_CACHE_KEY)
    if (raw) {
      const { ts, data } = JSON.parse(raw)
      if (Date.now() - ts < CL_CACHE_TTL) return data
    }
    const { data, error } = await sb.from('app_config').select('value').eq('key', 'changelog').maybeSingle()
    if (error || !data?.value?.length) return CHANGELOG_DEFAULT
    localStorage.setItem(CL_CACHE_KEY, JSON.stringify({ ts: Date.now(), data: data.value }))
    return data.value
  } catch {
    return CHANGELOG_DEFAULT
  }
}

export function ChangelogPanel({ entries }) {
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem('av_changelog_open') === 'true' } catch { return false }
  })

  const toggle = () => {
    setOpen(v => {
      try { localStorage.setItem('av_changelog_open', String(!v)) } catch {}
      return !v
    })
  }

  const list = entries?.length ? entries : CHANGELOG_DEFAULT

  return (
    <div className={styles.changelog}>
      <button className={styles.changelogHeader} onClick={toggle}
        aria-expanded={open} aria-controls="home-changelog-content">
        <span className={styles.changelogTitle}>What's New</span>
        <span className={styles.changelogChevron}>{open ? <ChevronUpIcon size={10} /> : <ChevronDownIcon size={10} />}</span>
      </button>
      {open && (
        <div id="home-changelog-content" className={styles.changelogBody}>
          {list.map((section, idx) => (
            <div key={`${section.version}-${idx}`} className={styles.changelogSection}>
              <div className={styles.changelogSectionHead}>
                <span className={styles.changelogBadge}>
                  {section.label}
                </span>
                <span className={styles.changelogDate}>{section.version}</span>
              </div>
              <ul className={styles.changelogList}>
                {(section.updates || []).map((item, i) => (
                  <li key={i} className={styles.changelogItem} dangerouslySetInnerHTML={{ __html: sanitizeHtml(item) }} />
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// Neutral holding state while loadHomeMode decides the layout — one round trip,
// so this renders immediately rather than behind an anti-flash delay: a skeleton
// in the shape of the page it is about to become reads as loading content, not
// as a stalled screen the way a branded splash does.
//
// It deliberately does NOT guess between dashboard and onboarding (see
// getHomeMode) — the blocks are generic enough to resolve into either.
export function HomeSkeleton() {
  return (
    <div className={`${styles.home} ${styles.returningHome}`} aria-busy="true">
      <span className="sr-only" role="status">Loading your home</span>
      <section className={styles.returningLead} aria-hidden="true">
        <div className={styles.skelHead}>
          <span className={`${styles.skelBar} ${styles.skelBarEyebrow}`} />
          <span className={`${styles.skelBar} ${styles.skelBarTitle}`} />
          <span className={`${styles.skelBar} ${styles.skelBarLead}`} />
        </div>
        <div className={styles.returningLeadGrid}>
          <div className={`${styles.skelBlock} ${styles.skelHero}`} />
          <div className={styles.returningSecondary}>
            <div className={`${styles.skelBlock} ${styles.skelPanel}`} />
            <div className={`${styles.skelBlock} ${styles.skelPanelShort}`} />
          </div>
        </div>
      </section>
      <div className={`${styles.skelBlock} ${styles.skelSearch}`} aria-hidden="true" />
      <section className={styles.section} aria-hidden="true">
        <div className={styles.pulseGrid}>
          {Array.from({ length: 3 }).map((_, i) => <div key={i} className={styles.snapshotSkeleton} />)}
        </div>
      </section>
    </div>
  )
}

// ── Main ──────────────────────────────────────────────────────────────────────
export default function HomePage() {
  const { user }               = useAuth()
  const { price_source, premium } = useSettings()
  const queryClient = useQueryClient()
  const [changelog, setChangelog] = useState(CHANGELOG_DEFAULT)
  // Defer below-the-fold sections so they don't block the first paint.
  const [showBelowFold, setShowBelowFold] = useState(false)

  useEffect(() => { fetchChangelog().then(setChangelog) }, [])

  useEffect(() => {
    const idle = window.requestIdleCallback
      ? window.requestIdleCallback(() => setShowBelowFold(true), { timeout: 800 })
      : setTimeout(() => setShowBelowFold(true), 250)
    return () => {
      if (window.cancelIdleCallback) window.cancelIdleCallback(idle)
      else clearTimeout(idle)
    }
  }, [])

  // Which layout to render. One round trip, and the only thing first paint waits
  // on — keep it free of anything that walks the collection.
  const { data: modeData } = useQuery({
    queryKey: ['home-mode', user?.id],
    queryFn: () => loadHomeMode(user.id),
    enabled: !!user?.id,
    refetchOnMount: 'always',
  })

  // Cross-mount cached collection load. staleTime defaults to 5 min via queryClient defaults,
  // so Home → Collection → Home returns instantly from cache. Feeds CollectionPulse,
  // which skeletons its own tiles until this lands.
  const { data: collData, isLoading } = useQuery({
    queryKey: ['home-snapshot', user?.id],
    queryFn: () => loadCollectionData(user.id),
    enabled: !!user?.id,
    refetchOnMount: 'always',
  })
  const collLoading = isLoading && !collData

  // Trigger Home resync whenever the shared ['cards', userId] cache updates
  // (e.g. from Collection mutations, Scanner adds, Trading). Without this,
  // Home would only sync once per session and go stale.
  const [cardsCacheTick, setCardsCacheTick] = useState(0)
  useEffect(() => {
    if (!user?.id) return
    const unsub = queryClient.getQueryCache().subscribe(event => {
      if (event?.type !== 'updated') return
      const key = event.query?.queryKey
      if (Array.isArray(key) && key[0] === 'cards' && key[1] === user.id) {
        setCardsCacheTick(t => t + 1)
      }
    })
    return unsub
  }, [user?.id, queryClient])

  // Background sync after initial render. Only patches the parts that actually changed,
  // keeping sfMap reference stable when only qty drifted — avoids invalidating every memo.
  // Re-runs whenever the cards cache ticks; syncCardsFromSupabase hashes contents
  // and returns null when nothing changed, so repeat ticks are cheap.
  const lastSyncedHashRef = useRef(null)
  useEffect(() => {
    if (!user?.id || !collData) return
    let cancelled = false
    ;(async () => {
      const freshCards = await syncCardsFromSupabase(user.id, collData.cards)
      if (cancelled || !freshCards) return
      const freshHash = cardsContentHash(freshCards)
      if (freshHash === lastSyncedHashRef.current) return
      lastSyncedHashRef.current = freshHash

      // Check if the set of scryfall prints changed. If not, reuse sfMap reference.
      const prevKeys = new Set()
      for (const c of collData.cards) prevKeys.add(`${c.set_code}-${c.collector_number}`)
      let keysChanged = false
      const newKeys = new Set()
      for (const c of freshCards) {
        const k = `${c.set_code}-${c.collector_number}`
        newKeys.add(k)
        if (!prevKeys.has(k)) keysChanged = true
      }
      if (!keysChanged && newKeys.size !== prevKeys.size) keysChanged = true

      const sfMap = keysChanged
        ? await loadCardMapWithSharedPrices(freshCards, { priceLookup: 'set' })
        : collData.sfMap

      // Background sync is non-urgent — let React interrupt it for user input.
      startTransition(() => {
        queryClient.setQueryData(['home-snapshot', user.id], prev =>
          prev ? { ...prev, cards: freshCards, sfMap } : prev
        )
      })
    })()
    return () => { cancelled = true }
  }, [user?.id, collData, queryClient, cardsCacheTick])

  const homeMode = getHomeMode({
    loading: !modeData,
    cardCount: modeData?.cardCount ?? 0,
    builderDeckCount: modeData?.builderDecks?.length ?? 0,
  })

  if (homeMode === 'loading') {
    return <HomeSkeleton />
  }

  const isOnboarding = homeMode === 'onboarding'

  return (
    <div className={`${styles.home}${isOnboarding ? '' : ` ${styles.returningHome}`}`}>
      {isOnboarding ? (
        <EmptyAccountStart premium={premium} />
      ) : (
        <>
          <ContinueBuilding decks={modeData?.builderDecks} />
          <CardLookupSection />
          <CollectionPulse data={collData} loading={collLoading} priceSource={price_source} />
          {/* Hides itself when nothing in the collection moved, which at the
              default thresholds is most days. */}
          <MoversPanel />
          {showBelowFold && <DiscoverSection changelog={changelog} />}
        </>
      )}

      {/* ── Shared card detail modal ───────────────────────────────────── */}
    </div>
  )
}
