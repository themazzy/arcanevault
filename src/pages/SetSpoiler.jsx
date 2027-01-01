import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import PublicPageFooter from '../components/PublicPageFooter'
import GuestCta from '../components/GuestCta'
import CardImg from '../components/CardImg'
import { useAuth } from '../components/Auth'
import { useToast } from '../components/ToastContext'
import { Button, EmptyState, ErrorBox, SearchInput, Select } from '../components/UI'
import { CardDetail } from '../components/CardComponents'
import { useCardDetailNav, cardPeek } from '../hooks/useCardDetailNav'
import { useWindowScrollMemory } from '../hooks/useWindowScrollMemory'
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, FilterIcon, SearchIcon, WishlistsIcon } from '../icons'
import { sb } from '../lib/supabase'
import { addMissingToWishlist } from '../lib/setCompletion'
import { rarityColor } from '../lib/rarity'
import { needsNoveltyLookup } from '../lib/establishedKeywords'
import { useSettings } from '../components/SettingsContext'
import { getPrice, formatPrice } from '../lib/scryfall'
import { useCardPreview, HOVER_PREVIEW_W } from '../components/deckBuilder/useCardPreview'
import {
  EMPTY_SPOILER_FILTERS,
  RARITIES,
  PRINTING_MODES,
  SPOILER_SORTS,
  cardOracleText,
  countdownLabel,
  daysUntil,
  extractMechanics,
  fetchAllSets,
  fetchMechanicHistory,
  fetchSetPrices,
  fetchSpoiledCards,
  attachPrices,
  applyPrintingMode,
  countUniqueCards,
  filterSpoilerCards,
  formatReleaseDate,
  isCardListCut,
  isNewMechanic,
  isReleased,
  mechanicReminderText,
  setTypeLabel,
  sortSpoilerCards,
  summarizeSpoilers,
  todayIso,
} from '../lib/upcomingSets'
import styles from './SetSpoiler.module.css'

// Public spoiler page at /sets/:code — every card Scryfall knows about in one
// set, with the set's own facts derived from those cards rather than from a
// blurb someone has to write per release.
//
// The cards are the page. Rarity, colour, type and mechanic counts are filters
// rather than statistics, so they live in a rail beside the grid: as full-width
// panels above it they pushed the first card below the fold and were read once
// and never used.

// The painted width of a grid tile; CardImg needs the real CSS width to pick a
// Scryfall image tier, and it must match .grid in the stylesheet.
const TILE_WIDTH = 208
// Novelty is one Scryfall request per candidate keyword, so the page needs a
// hard ceiling — and Universes Beyond sets are the reason it has to be low.
// Scryfall's `keywords` array carries per-card flavor ability names there:
// Final Fantasy reports 108 of them ("Blizzaga", "Selfie Shot",
// "GOOOOAAAALLL!"), 67 of which postdate the established list, against 1 for
// Star Trek and 2 for The Hobbit.
//
// Candidates arrive sorted by how many cards in the set carry them, so the
// budget is spent on the ones most likely to be real: a set mechanic is on many
// cards (Station 91 printings, Offspring 50, Mayhem 43) while a flavor name is
// on two or three. Sets that behave have fewer candidates than this anyway, so
// the cap only ever bites where it should.
const MAX_MECHANIC_LOOKUPS = 12
// Enough mechanics to say what a set is about; the rest are one click away
// rather than turning the rail into a column of evergreen keywords.
const MECHANICS_BEFORE_FOLD = 8

// Matches the collection grid: a card image is not a draggable asset, and the
// long-press callout fights the tap target on touch.
const NON_DRAGGABLE_IMG_PROPS = {
  draggable: false,
  onDragStart: e => e.preventDefault(),
  onContextMenu: e => e.preventDefault(),
}

function faceImages(card) {
  if (card?.image_uris?.normal) return [{ label: card.name, url: card.image_uris.normal }]
  const faces = (card?.card_faces || []).filter(f => f.image_uris?.normal)
  return faces.map(f => ({ label: f.name, url: f.image_uris.normal }))
}

// ── Add to wishlist ──────────────────────────────────────────────────────────

function WishlistAdder({ card }) {
  const { user } = useAuth()
  const toast = useToast()
  const [lists, setLists] = useState(null)
  const [target, setTarget] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!user) { setLists([]); return }
    let cancelled = false
    sb.from('folders').select('id,name').eq('user_id', user.id).eq('type', 'list').order('name')
      .then(({ data, error: err }) => {
        if (cancelled) return
        if (err) { setLists([]); setError('Could not load your wishlists.'); return }
        setLists(data || [])
        setTarget(prev => prev || data?.[0]?.id || '')
      })
    return () => { cancelled = true }
  }, [user])

  if (!user) {
    return (
      <p className={styles.signedOutNote}>
        <Link to="/">Sign in</Link> to add spoiled cards to a wishlist.
      </p>
    )
  }

  if (lists && lists.length === 0) {
    return (
      <p className={styles.signedOutNote}>
        <Link to="/lists">Create a wishlist</Link> to track cards from this set.
      </p>
    )
  }

  const add = async () => {
    if (!target) return
    setSaving(true); setError('')
    try {
      // The card has no card_prints row until the set syncs, so this path
      // inserts one on the way through (requireCardPrintIds -> ensureCardPrints)
      // exactly as any other add of an unseen printing does.
      await addMissingToWishlist({ folderId: target, userId: user.id, sfCards: [card] })
      const list = lists.find(l => l.id === target)
      toast.showToast(`Added ${card.name} to ${list?.name || 'your wishlist'}`)
    } catch (err) {
      setError(err?.message || 'Could not add this card.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={styles.wishlistRow}>
      <Select
        value={target}
        onChange={e => setTarget(e.target.value)}
        className={styles.wishlistSelect}
        title="Choose a wishlist"
        disabled={!lists}
        portal
      >
        {(lists || []).map(list => <option key={list.id} value={list.id}>{list.name}</option>)}
      </Select>
      <Button size="sm" onClick={add} disabled={!target || saving}>
        <WishlistsIcon size={13} />
        {saving ? 'Adding…' : 'Add to wishlist'}
      </Button>
      {error && <span className={styles.wishlistError}>{error}</span>}
    </div>
  )
}

// ── Card detail ──────────────────────────────────────────────────────────────

// The same read-only CardDetail that Card Lookup and shared decks open, so a
// card here gets Prices, Rulings and Legality tabs, printing and artist facts
// and Prev/Next through the grid — not a cut-down popup of its own. It fetches
// the full Scryfall card when opened (one request per card, cached for the
// session), which is what the slimmed set list leaves out. Prices stay the
// card_prices overlay the tile showed. The wishlist action and Scryfall's
// preview credit ride along in the footer.
function SpoilerCardModal({ card, priceSource, nav, onClose }) {
  return (
    <CardDetail
      {...nav}
      card={spoilerDetailRow(card)}
      sfCard={card}
      priceSource={priceSource}
      readOnly
      onClose={onClose}
      actions={(
        <div className={styles.detailActions}>
          {card.preview?.source && (
            <p className={styles.previewSource}>
              Previewed by{' '}
              {card.preview.source_uri
                ? <a href={card.preview.source_uri} target="_blank" rel="noopener noreferrer">{card.preview.source}</a>
                : card.preview.source}
              {card.preview.previewed_at ? ` on ${formatReleaseDate(card.preview.previewed_at)}` : ''}
            </p>
          )}
          <WishlistAdder card={card} />
        </div>
      )}
    />
  )
}

// CardDetail takes an owned-card row plus its Scryfall card; a set card is only
// the latter, so this is the row it would have if it were in a collection.
function spoilerDetailRow(card) {
  return {
    name: card.name,
    scryfall_id: card.id,
    set_code: card.set,
    collector_number: card.collector_number,
    qty: 1,
    foil: false,
    language: card.lang || 'en',
  }
}

// ── Card grid ────────────────────────────────────────────────────────────────

function SpoilerCardTile({ card, onOpen, previewProps, priceSource }) {
  const image = faceImages(card)[0]
  const price = getPrice(card, false, { price_source: priceSource })
  return (
    <button
      type="button"
      className={styles.cardTile}
      onClick={() => onOpen(card)}
      // aria-label, not title: a native tooltip fires on the same hover that
      // opens the card preview, so both appear at once and the tooltip lands on
      // top of the image it is describing. Same fix as 6a8be86 in the build
      // assistant. The tile already renders the name, and the preview shows the
      // whole card, so nothing is lost visually.
      aria-label={card.name}
      {...previewProps}
    >
      <span className={styles.imgContainer}>
        {image
          ? <CardImg
              url={image.url}
              width={TILE_WIDTH}
              alt={card.name}
              className={styles.cardImg}
              loading="lazy"
              {...NON_DRAGGABLE_IMG_PROPS}
            />
          : <span className={styles.cardImgEmpty}>{card.name}</span>}
      </span>
      <span className={styles.cardCaption}>
        <span
          className={styles.rarityDot}
          style={{ background: rarityColor(card.rarity) }}
          aria-hidden="true"
        />
        <span className={styles.cardName}>{card.name}</span>
        {/* No price is the normal state on an unreleased set, so it reads as
            absent rather than as an error. */}
        {price != null && (
          <span className={styles.cardPrice}>{formatPrice(price, priceSource)}</span>
        )}
      </span>
    </button>
  )
}

// ── Filter rail ──────────────────────────────────────────────────────────────

function RailGroup({ title, children, action = null }) {
  return (
    <div className={styles.railGroup}>
      <h2 className={styles.railTitle}>{title}</h2>
      <ul className={styles.railList}>{children}</ul>
      {action}
    </div>
  )
}

function RailRow({ label, count, active, onClick, dotColor = null, badge = null, title }) {
  return (
    <li>
      <button
        type="button"
        title={title}
        aria-pressed={active}
        className={`${styles.railRow} ${active ? styles.railRowActive : ''}`}
        onClick={onClick}
      >
        {dotColor && <span className={styles.rarityDot} style={{ background: dotColor }} aria-hidden="true" />}
        <span className={styles.railRowName}>{label}</span>
        {badge}
        <span className={styles.railRowCount}>{count}</span>
      </button>
    </li>
  )
}

// Some ability words only appear on an individual card's ability line. Quote
// that line as an example, never as the general definition of the mechanic.
function MechanicRules({ cards, name }) {
  const reminder = mechanicReminderText(cards, name)
  if (reminder) return <p>{reminder}</p>

  for (const card of cards) {
    if (!card.keywords?.includes(name)) continue
    const example = cardOracleText(card).split('\n').find(line =>
      line.toLowerCase().startsWith(`${name.toLowerCase()} — `))
    if (example) return (
      <p><strong>Example from {card.name}</strong>{example}</p>
    )
  }
  return null
}

function NewMechanics({ mechanics, cards, countsPrintings, active }) {
  const [expanded, setExpanded] = useState('')
  const [params] = useSearchParams()
  if (!mechanics.length) return null
  return (
    <section className={styles.newMechanics} aria-label="New mechanics">
      <h2>New mechanics</h2>
      <div className={styles.mechanicList}>
        {mechanics.map(({ name, count }) => {
          const open = expanded === name
          // "printing" only when the counts really are printings: with every
          // printing shown, a set with no variants still counts cards.
          const unit = countsPrintings ? 'printing' : 'card'
          const next = new URLSearchParams(params)
          if (active === name) next.delete('mechanic')
          else next.set('mechanic', name)
          return (
            <Fragment key={name}>
              <button
                type="button"
                className={styles.mechanicToggle}
                aria-label={`${name}, ${count} ${unit}${count === 1 ? '' : 's'}`}
                aria-expanded={open}
                onClick={() => setExpanded(open ? '' : name)}
              >
                <span>{name}</span>
                <span className={styles.mechanicCount}>{count}</span>
                <ChevronDownIcon size={14} />
              </button>
              {open && (
                <div className={styles.mechanicDetail}>
                  <MechanicRules cards={cards} name={name} />
                  <Link to={{ search: next.toString() }} replace>
                    {active === name ? 'Clear mechanic filter' : `Show cards with ${name}`}
                    <ChevronRightIcon size={14} />
                  </Link>
                </div>
              )}
            </Fragment>
          )
        })}
      </div>
    </section>
  )
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function SetSpoilerPage() {
  const { user } = useAuth() ?? {}
  const { code } = useParams()
  const setCode = String(code || '').toLowerCase()
  const [searchParams, setSearchParams] = useSearchParams()

  const [set, setSet] = useState(undefined)   // undefined = loading, null = unknown set
  const [siblings, setSiblings] = useState([])
  const [cards, setCards] = useState(null)
  const [error, setError] = useState('')
  const [mechanicHistory, setMechanicHistory] = useState({})
  const [selectedId, setSelectedId] = useState(null)
  // The app's shared card preview. It positions via a transform written
  // straight to the DOM rather than setState per pointer frame — see the header
  // of useCardPreview.js for the regression that shape exists to prevent.
  const { preview, hoverCapable, previewHandlers, anchorProps, clearPreview } = useCardPreview()

  const { price_source } = useSettings()
  const [prices, setPrices] = useState(null)
  const [filters, setFilters] = useState(EMPTY_SPOILER_FILTERS)
  // null until the user picks one: the default depends on the set, which has
  // not loaded yet. A released set reads best in collector-number order; for
  // one still in previews, the newest reveals are the point.
  const [sortChoice, setSort] = useState(null)
  const [printingMode, setPrintingMode] = useState('all')
  const [railOpen, setRailOpen] = useState(false)
  const [showAllMechanics, setShowAllMechanics] = useState(false)
  const today = todayIso()
  const released = !!set && isReleased(set, today)
  const sort = sortChoice ?? (released ? 'number' : 'spoiled')
  const sortOptions = released ? SPOILER_SORTS.filter(s => s.id !== 'spoiled') : SPOILER_SORTS

  // The mechanic filter is in the URL so a "here are the Station cards" link is
  // shareable; every other filter is transient enough not to be worth it.
  const mechanicParam = searchParams.get('mechanic') || ''
  const setMechanic = useCallback((next) => {
    setSearchParams(prev => {
      const params = new URLSearchParams(prev)
      if (next) params.set('mechanic', next)
      else params.delete('mechanic')
      return params
    }, { replace: true })
  }, [setSearchParams])

  useEffect(() => {
    let cancelled = false
    setSet(undefined); setSiblings([]); setCards(null); setError(''); setMechanicHistory({})
    fetchAllSets()
      .then(all => {
        if (cancelled) return
        const found = all.find(s => (s.code || '').toLowerCase() === setCode) || null
        setSet(found)
        if (!found) return
        // Products that ship together: the parent set and everything hanging
        // off it, minus this one.
        const family = found.parent_set_code || found.code
        setSiblings(all.filter(s =>
          s.code !== found.code
          && (s.code === family || s.parent_set_code === family)
          && s.card_count > 0))
      })
      .catch(() => { if (!cancelled) { setSet(null); setError('Could not load this set.') } })
    return () => { cancelled = true }
  }, [setCode])

  useEffect(() => {
    if (!set) return
    let cancelled = false
    fetchSpoiledCards(set.code)
      .then(list => { if (!cancelled) setCards(list) })
      .catch(() => { if (!cancelled) { setCards([]); setError('Could not load the spoiled cards for this set.') } })
    return () => { cancelled = true }
  }, [set])

  // Loaded separately from the cards so a price failure costs prices only, and
  // the grid paints before they arrive.
  useEffect(() => {
    if (!set) return
    let cancelled = false
    setPrices(null)
    fetchSetPrices(set.code)
      .then(map => { if (!cancelled) setPrices(map) })
      .catch(() => { if (!cancelled) setPrices(new Map()) })
    return () => { cancelled = true }
  }, [set])

  useEffect(() => {
    if (!set) document.title = 'Set spoilers | DeckLoom'
    else document.title = isReleased(set) ? `${set.name} card list | DeckLoom` : `${set.name} spoilers | DeckLoom`
  }, [set])

  const pricedCards = useMemo(() => attachPrices(cards, prices), [cards, prices])
  // Everything below works from the current printing mode, so the rail's counts
  // always describe what clicking them would actually give you.
  const pool = useMemo(() => applyPrintingMode(pricedCards, printingMode), [pricedCards, printingMode])
  const mechanics = useMemo(() => extractMechanics(pool), [pool])
  const poolHasVariants = useMemo(() => pool.length !== countUniqueCards(pool), [pool])

  // Novelty resolves after the cards are on screen; the rows render with their
  // counts immediately and grow a "New" flag as each answer lands.
  //
  // One at a time, not Promise.all. A big set carries 30+ keywords, and firing
  // them together pushed past Scryfall's rate limit — which used to surface as
  // evergreen keywords being labelled new. Nothing here is latency-sensitive:
  // the badges are enrichment on a page that already rendered.
  useEffect(() => {
    if (!set || !mechanics.length) return
    let cancelled = false
    // Only the keywords that could actually be new. Everything printed before
    // the cutoff is established by definition and cannot be new to a later set,
    // so asking Scryfall about it spends a request with one possible answer —
    // and spending 25 of those is what got the page rate-limited.
    //
    // `mechanics` is already ordered by in-set count, so slicing takes the most
    // widely used candidates rather than an arbitrary dozen.
    const wanted = mechanics
      .filter(m => needsNoveltyLookup(m.name, set.released_at))
      .slice(0, MAX_MECHANIC_LOOKUPS)
    if (!wanted.length) return
    ;(async () => {
      for (const { name } of wanted) {
        if (cancelled) return
        const history = await fetchMechanicHistory(name, { setCode: set.code, releasedAt: set.released_at })
        if (cancelled) return
        // null means the lookup could not be answered, not that the mechanic is
        // new — leave it unflagged. It also means we are being refused, so stop
        // asking: continuing the loop against a rate-limited endpoint fills the
        // console with failures and keeps the cooldown alive. The remaining
        // keywords stay unflagged and uncached, and the next visit retries.
        if (!history) return
        setMechanicHistory(prev => ({ ...prev, [name]: history }))
      }
    })().catch(() => { /* a missing novelty flag is not worth surfacing */ })
    return () => { cancelled = true }
  }, [set, mechanics])

  const summary = useMemo(() => summarizeSpoilers(pool), [pool])
  // Declared with the other hooks, above the unknown-set early return — a hook
  // after a conditional return runs on some renders and not others.
  const uniqueCardCount = useMemo(() => countUniqueCards(cards), [cards])
  const visible = useMemo(
    () => sortSpoilerCards(
      filterSpoilerCards(pool, { ...filters, mechanic: mechanicParam }),
      sort,
      price_source,
    ),
    [pool, filters, mechanicParam, sort, price_source],
  )

  // The open card is held by id and read from the priced list, so it keeps its
  // prices when they land after it opened, and survives a filter change that
  // drops it from the grid (Prev/Next then hides rather than jumping).
  const cardById = useMemo(() => new Map((pricedCards || []).map(c => [c.id, c])), [pricedCards])
  const selectedCard = selectedId ? cardById.get(selectedId) || null : null
  const visibleOrder = useMemo(() => visible.map(c => c.id), [visible])
  const getPeek = useCallback(id => {
    const c = cardById.get(id)
    return c ? cardPeek(spoilerDetailRow(c), c) : null
  }, [cardById])
  const detailNav = useCardDetailNav(visibleOrder, selectedId, setSelectedId, getPeek)

  // A link here always opens at the top (App resets the window on a path
  // change); Back restores the depth this entry was left at, once the cards
  // are there to scroll past.
  useWindowScrollMemory(set === null || cards !== null)

  // New mechanics float to the top of the rail: they are the reason to read the
  // list at all, and by raw count they sort below every evergreen keyword.
  const rankedMechanics = useMemo(() => {
    const rank = m => (isNewMechanic(mechanicHistory[m.name]) ? 0 : 1)
    return [...mechanics].sort((a, b) => rank(a) - rank(b))
  }, [mechanics, mechanicHistory])

  const newMechanics = rankedMechanics.filter(m => isNewMechanic(mechanicHistory[m.name]))
  const shownMechanics = showAllMechanics ? rankedMechanics : rankedMechanics.slice(0, MECHANICS_BEFORE_FOLD)

  const activeFilterCount = Object.values(filters).filter(Boolean).length + (mechanicParam ? 1 : 0)
  const filtersActive = activeFilterCount > 0
  const clearFilters = () => { setFilters(EMPTY_SPOILER_FILTERS); setMechanic('') }
  // The preview sits above the modal in the stacking order, so it has to go
  // before the card opens.
  const openCard = (card) => { clearPreview(); setSelectedId(card.id) }
  const toggleFilter = (key, value) => setFilters(f => ({ ...f, [key]: f[key] === value ? '' : value }))

  if (set === null) {
    return (
      <div className={styles.page}>
      <nav className={styles.breadcrumb} aria-label="Breadcrumb">
        <Link to="/" className={styles.back}><ChevronLeftIcon size={12} /> Home</Link>
        <Link to="/sets" className={styles.crumbLink}>Upcoming sets</Link>
      </nav>
        <EmptyState>
          Scryfall has no set with the code “{setCode}”. It may not have been announced yet, or the
          code may be one only an older import used.
        </EmptyState>
        <PublicPageFooter />
      </div>
    )
  }

  const days = set ? daysUntil(set.released_at, today) : null

  return (
    <div className={styles.page}>
      <nav className={styles.breadcrumb} aria-label="Breadcrumb">
        <Link to="/" className={styles.back}><ChevronLeftIcon size={12} /> Home</Link>
        {released
          ? <Link to="/sets?tab=released" className={styles.crumbLink}>Released sets</Link>
          : <Link to="/sets" className={styles.crumbLink}>Upcoming sets</Link>}
      </nav>

      <header className={styles.header}>
        <div className={styles.headerCopy}>
          <div className={styles.eyebrow}>
            {set ? <><span>{set.code.toUpperCase()}</span>{setTypeLabel(set.set_type)}</> : 'Set'}
          </div>
          <h1 className={styles.title}>{set?.name || '…'}</h1>
        </div>
        {set?.icon_svg_uri && <img className={styles.setSymbol} src={set.icon_svg_uri} alt="" />}
        {set && (
          <p className={styles.headerMeta}>
            <span>{formatReleaseDate(set.released_at)}</span>
            {days != null && days >= 0 && <span>{countdownLabel(days)}</span>}
            {cards && (
              <span>
                {uniqueCardCount} {released
                  ? (uniqueCardCount === 1 ? 'card' : 'cards')
                  : (uniqueCardCount === 1 ? 'card revealed' : 'cards revealed')}
              </span>
            )}
            {cards && cards.length > uniqueCardCount && <span>{cards.length} printings</span>}
          </p>
        )}
      </header>

      {siblings.length > 0 && (
        <details key={setCode} className={styles.siblings}>
          <summary>Related sets <span>{siblings.length}</span><ChevronDownIcon size={16} /></summary>
          <nav aria-label="Products that ship with this set">
            {siblings.map(s => (
              <Link key={s.code} to={`/sets/${s.code}`} className={styles.siblingLink}>
                <span>{s.code.toUpperCase()}</span>{s.name}<ChevronRightIcon size={14} />
              </Link>
            ))}
          </nav>
        </details>
      )}

      {error && <ErrorBox>{error}</ErrorBox>}
      {isCardListCut(set, cards) && (
        <p className={styles.cutNote}>
          This set has {set.card_count.toLocaleString('en')} printings. The first{' '}
          {cards.length.toLocaleString('en')} are shown here, and the filters and search work within them.
        </p>
      )}

      <div className={styles.layout}>
        <NewMechanics
          key={setCode}
          mechanics={newMechanics}
          cards={cards}
          countsPrintings={poolHasVariants}
          active={mechanicParam}
        />

        <div className={styles.toolbar}>
          <div className={styles.searchRow}>
            <SearchInput
              value={filters.search}
              onChange={e => setFilters(f => ({ ...f, search: e.target.value }))}
              placeholder="Search cards"
              aria-label="Search name or rules text"
              className={styles.search}
              wrapClassName={styles.searchWrap}
              leadingIcon={<SearchIcon size={13} />}
            />
            <button
              type="button"
              className={styles.railToggle}
              aria-expanded={railOpen}
              aria-controls="set-filters"
              onClick={() => setRailOpen(open => !open)}
            >
              <FilterIcon size={13} />
              <span>Filters</span>
              {activeFilterCount > 0 && <span className={styles.railToggleCount}>{activeFilterCount}</span>}
            </button>
          </div>
          <Select
            value={printingMode}
            onChange={e => setPrintingMode(e.target.value)}
            title="Printings"
            className={styles.sortSelect}
          >
            {PRINTING_MODES.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
          </Select>
          <Select value={sort} onChange={e => setSort(e.target.value)} title="Sort" className={styles.sortSelect}>
            {sortOptions.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
          </Select>
          {filtersActive && cards && (
            <div className={styles.results}>
              {mechanicParam && (
                <button type="button" onClick={() => setMechanic('')} aria-label={`Remove ${mechanicParam} filter`}>
                  {mechanicParam}<CloseIcon size={14} />
                </button>
              )}
              <span className={styles.resultCount} role="status">{visible.length} of {summary.total}</span>
            </div>
          )}
        </div>

        <aside id="set-filters" className={`${styles.rail} ${railOpen ? styles.railOpen : ''}`} aria-label={released ? 'Filter the cards' : 'Filter the revealed cards'}>
          {rankedMechanics.length > 0 && (
            <RailGroup
              title="Mechanics"
              action={rankedMechanics.length > MECHANICS_BEFORE_FOLD ? (
                <button type="button" className={styles.railMore} onClick={() => setShowAllMechanics(v => !v)}>
                  {showAllMechanics ? 'Show fewer' : `Show all ${rankedMechanics.length}`}
                </button>
              ) : null}
            >
              {shownMechanics.map(m => {
                const history = mechanicHistory[m.name]
                return (
                  <RailRow
                    key={m.name}
                    label={m.name}
                    count={m.count}
                    active={mechanicParam === m.name}
                    onClick={() => setMechanic(mechanicParam === m.name ? '' : m.name)}
                    badge={isNewMechanic(history) ? <span className={styles.newFlag}>New</span> : null}
                    title={history && !isNewMechanic(history)
                      ? `Also on ${history.priorCount} earlier card${history.priorCount === 1 ? '' : 's'}`
                      : undefined}
                  />
                )
              })}
            </RailGroup>
          )}

          {summary.total > 0 && (
            <>
              <RailGroup title="Rarity">
                {RARITIES.filter(r => summary.rarity[r]).map(r => (
                  <RailRow
                    key={r}
                    label={r}
                    count={summary.rarity[r]}
                    dotColor={rarityColor(r)}
                    active={filters.rarity === r}
                    onClick={() => toggleFilter('rarity', r)}
                  />
                ))}
              </RailGroup>

              <RailGroup title="Colour">
                {summary.colors.filter(c => c.count > 0).map(c => (
                  <RailRow
                    key={c.id}
                    label={c.label}
                    count={c.count}
                    active={filters.color === c.id}
                    onClick={() => toggleFilter('color', c.id)}
                  />
                ))}
              </RailGroup>

              <RailGroup title="Card type">
                {summary.types.map(t => (
                  <RailRow
                    key={t.type}
                    label={t.type}
                    count={t.count}
                    active={filters.type === t.type}
                    onClick={() => toggleFilter('type', t.type)}
                  />
                ))}
              </RailGroup>
            </>
          )}

          {filtersActive && (
            <Button size="sm" variant="ghost" block onClick={clearFilters}>Clear filters</Button>
          )}
        </aside>

        <div className={styles.content}>
          {!cards ? (
            <div className={styles.grid}>
              {Array.from({ length: 12 }).map((_, i) => <div key={i} className={styles.tileSkeleton} />)}
            </div>
          ) : summary.total === 0 ? (
            <EmptyState>
              {released
                ? 'Scryfall lists no cards for this set.'
                : 'Nothing has been previewed from this set yet. Spoilers appear here as they are revealed.'}
            </EmptyState>
          ) : visible.length === 0 ? (
            <EmptyState>{released ? 'No card matches these filters.' : 'No revealed card matches these filters.'}</EmptyState>
          ) : (
            <div className={styles.grid}>
              {visible.map(card => (
                <SpoilerCardTile
                  key={card.id}
                  card={card}
                  onOpen={openCard}
                  priceSource={price_source}
                  // Only on pointer devices: on touch the hook's handlers are an
                  // onClick, which would fight the tile's own click. Tapping a
                  // tile opens the detail modal instead — a better answer than a
                  // lightbox, since it carries the rules text and the wishlist
                  // action as well as the art.
                  previewProps={hoverCapable
                    ? previewHandlers({ name: card.name, img: faceImages(card)[0]?.url })
                    : {}}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Two nodes, not one: the anchor carries the cursor-follow transform and
          the inner card carries the entry animation. An animation overrides an
          inline transform for its whole duration, so sharing a node flashes the
          card at the top-left corner before it snaps to the cursor. Portaled so
          no ancestor's overflow can clip it. */}
      {hoverCapable && preview?.img && createPortal(
        <div className={styles.hoverPreviewAnchor} {...anchorProps(1)}>
          <div className={styles.hoverPreview}>
            <CardImg
              url={preview.img}
              width={HOVER_PREVIEW_W}
              alt={preview.name}
              className={styles.hoverPreviewImg}
              {...NON_DRAGGABLE_IMG_PROPS}
            />
          </div>
        </div>,
        document.body,
      )}

      {selectedCard && (
        <SpoilerCardModal card={selectedCard} priceSource={price_source} nav={detailNav} onClose={() => setSelectedId(null)} />
      )}

      <p className={styles.sourceNote}>
        Card data from <a href="https://scryfall.com" target="_blank" rel="noopener noreferrer">Scryfall</a>.
        {!released && ' Unreleased cards can change before release.'}
      </p>

      <GuestCta show={!user} />
      <PublicPageFooter />
    </div>
  )
}
