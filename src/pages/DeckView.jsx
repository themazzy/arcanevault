import { lazy, Suspense, useState, useEffect, useMemo, useCallback } from 'react'
import { useParams, Link, useLocation, useNavigate } from 'react-router-dom'
import PublicPageFooter from '../components/PublicPageFooter'
import GuestCta from '../components/GuestCta'
import { sb } from '../lib/supabase'
import { useAuth } from '../components/Auth'
import { useSettings } from '../components/SettingsContext'
import OfficialBadge from '../components/OfficialBadge'
import { useOfficialAccounts } from '../lib/officialAccounts'
import { withNewDeckVisibility } from '../lib/newDeckVisibility'
import { makeDeckCopyMeta } from '../lib/deckDuplicate'
import { serializeDeckMeta, FORMATS, classifyCardType, groupDeckCards, TYPE_GROUPS } from '../lib/deckBuilderApi'
import { toDeckCardRow } from '../lib/deckBuilderWrites'
import { cardNameMatchKeys, getCommanderOracle } from '../lib/deckBuilderHelpers'
import { getCommanderRuleContext } from '../lib/deckCommanderRules'
import { isOathbreaker } from '../lib/commandZone'
import { lazyModal } from '../components/lazyModal'
import DeckStats, { CAT_ORDER, getCardCategory, normalizeDeckBuilderCards } from '../components/DeckStats'
import styles from './DeckView.module.css'
import uiStyles from '../components/UI.module.css'
import { loadCardMapWithSharedPrices } from '../lib/sharedCardPrices'
import { fetchDeckForView } from '../lib/deckViewData'
import { getPrice, formatPrice, getScryfallKey } from '../lib/scryfall'
import { Modal, ResponsiveMenu, SearchInput } from '../components/UI'
import { CardBrowserContent } from '../components/CardBrowserViews'
import CardImg from '../components/CardImg'
import { CardDetail } from '../components/CardComponents'
import { BuilderIcon, CheckIcon, ChevronDownIcon, GridViewIcon, SearchIcon, SortIcon, StacksViewIcon, TextViewIcon, TableViewIcon } from '../icons'
import BRAND_MARK from '../icons/DeckLoom_logo.png'
import Markdown, { extractHeadings } from '../lib/miniMarkdown.jsx'
import { DeckLikeButton, DeckComments } from '../components/community/DeckSocial'
import { resolveBracketChoice, EDH_FORMAT_IDS, isUnofficialBracketFormat } from '../lib/commanderBracket'
import DeckBracketPill from '../components/DeckBracketPill'
import { fetchDeckBracketStates } from '../lib/deckSync'
import { scryfallCardDetailUrls } from '../lib/cardDetailUrls'
import { useComboCardImage } from '../hooks/useComboCardImage'
import { useCardDetailNav, cardPeek } from '../hooks/useCardDetailNav'
import { lookupCombos } from '../lib/comboLookup'

// Tune on a shared deck runs the Build Assistant in its tune-only mode. Lazy:
// it is the builder's largest module and most visitors never open it.
const BuildAssistant = lazyModal(() => import('../components/deckBuilder/BuildAssistant'), 'BuildAssistant')
const FantasyDeckView = lazy(() => import('./FantasyDeckView'))

// Keep in sync with `.hoverPreview` in DeckView.module.css — CardImg picks the
// image tier from the width the preview actually paints at.
const HOVER_PREVIEW_W = 200

const RARITY_ORDER = ['mythic', 'rare', 'uncommon', 'common']
const RARITY_GROUP_ORDER = ['Mythic', 'Rare', 'Uncommon', 'Common', 'Unknown']
const BOARD_LABELS = { main: 'Mainboard', attraction: 'Attraction Deck', side: 'Sideboard', maybe: 'Maybeboard' }
const BOARD_ORDER = ['main', 'attraction', 'side', 'maybe']
const COLOR_GROUP_ORDER = ['W', 'U', 'B', 'R', 'G', 'Multicolor', 'Colorless']
// Deck-context order: Type/Color lead because grouping by them is the most
// useful deck-building view. Name pair next, then numeric sorts paired
// asc/desc, then Set and Quantity.
const SORT_OPTIONS = [
  { id: 'type', label: 'Type' },
  { id: 'color', label: 'Color' },
  { id: 'name', label: 'Name A→Z' },
  { id: 'name_desc', label: 'Name Z→A' },
  { id: 'cmc_asc', label: 'Mana Value ↑' },
  { id: 'cmc_desc', label: 'Mana Value ↓' },
  { id: 'rarity_desc', label: 'Rarity ↓' },
  { id: 'rarity_asc', label: 'Rarity ↑' },
  { id: 'price_desc', label: 'Price ↓' },
  { id: 'price_asc', label: 'Price ↑' },
  { id: 'set', label: 'Set' },
  { id: 'qty', label: 'Quantity' },
]
const GROUP_OPTIONS = [
  { id: 'type', label: 'Type' },
  { id: 'category', label: 'Category' },
  { id: 'rarity', label: 'Rarity' },
  { id: 'set', label: 'Set' },
  { id: 'board', label: 'Board' },
  { id: 'color', label: 'Color' },
  { id: 'none', label: 'None' },
]
const CARD_SIZE_OPTIONS = [
  { id: 'compact', label: 'Small' },
  { id: 'comfortable', label: 'Medium' },
  { id: 'cozy', label: 'Large' },
]

function normalizeBoard(board) {
  return board === 'attraction' || board === 'side' || board === 'maybe' ? board : 'main'
}

function rarityLabel(rarity) {
  if (!rarity) return 'Unknown'
  return rarity.charAt(0).toUpperCase() + rarity.slice(1)
}

function colorGroup(colors = []) {
  const list = Array.isArray(colors) ? colors.filter(Boolean) : []
  if (list.length === 0) return 'Colorless'
  if (list.length > 1) return 'Multicolor'
  return list[0]
}

function getSfCard(sfMap, card) {
  return sfMap[getScryfallKey(card)] || null
}

// ── Card detail modal ────────────────────────────────────────────────────────
// Delegates to the shared CardDetail (Prices / Rulings / Legality tabs), in
// read-only mode. `card` arrives two ways:
//   • a deck-card row  — has set_code/collector_number, sfCard comes from sfMap
//   • a bare card name — combo suggestions; we resolve it to a printing first so
//     it gets the same tabbed detail as deck cards.
function CardDetailModal({ card, sfMap, priceSource, onClose, navIndex, navTotal, onNavigate, navPrev, navNext }) {
  const isName = typeof card === 'string'
  const [combo, setCombo] = useState(null)   // { card, sf } once a name resolves
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!isName) return
    let cancelled = false
    setCombo(null)
    setFailed(false)
    ;(async () => {
      for (const url of scryfallCardDetailUrls(card)) {
        try {
          const r = await fetch(url)
          if (!r.ok) continue // stale id — try the next lookup
          const d = await r.json()
          if (!cancelled) {
            setCombo({
              card: {
                name: d.name,
                scryfall_id: d.id,
                set_code: d.set,
                collector_number: d.collector_number,
                qty: 1,
                foil: false,
                language: 'en',
              },
              sf: d, // Scryfall payload doubles as the sfCard (carries prices)
            })
          }
          return
        } catch { /* network hiccup — try the next lookup */ }
      }
      if (!cancelled) setFailed(true)
    })()
    return () => { cancelled = true }
  }, [card, isName])

  const detail = (c, sf) => (
    <CardDetail
      card={c}
      sfCard={sf}
      priceSource={priceSource}
      readOnly
      readOnlyDefaultTab="prices"
      onClose={onClose}
      navIndex={navIndex}
      navTotal={navTotal}
      onNavigate={onNavigate}
      navPrev={navPrev}
      navNext={navNext}
    />
  )

  if (!isName) return detail(card, getSfCard(sfMap, card))
  if (combo) return detail(combo.card, combo.sf)
  return (
    <Modal onClose={onClose} className={styles.modalBox}>
      {failed
        ? <div className={styles.modalError}>Could not load card data.</div>
        : <div className={styles.modalLoading}>Loading…</div>}
    </Modal>
  )
}

// ── Main page ─────────────────────────────────────────────────────────────────
function ComboThumb({ name, inDeck, imageUri, onOpenDetail }) {
  const img = useComboCardImage(name, imageUri)
  return (
    <button
      type="button"
      className={`${styles.comboThumb}${inDeck ? '' : ' ' + styles.comboThumbMissing}`}
      onClick={() => onOpenDetail?.(name)}
      title={name}
    >
      {img ? <img src={img} alt={name} loading="lazy" /> : <span>{name}</span>}
      <span className={styles.comboThumbName}>{name}</span>
    </button>
  )
}

function ComboCard({ combo, deckNames, deckImages, dim, onOpenDetail }) {
  const uses = (combo.uses || []).map(u => u.card?.name || u.template?.name || '').filter(Boolean)
  const requires = (combo.requires || []).map(r => ({
    name: r.template?.name || r.card?.name || '',
    quantity: r.quantity ?? 1,
    zone: (r.zoneLocations || []).join(''),
  })).filter(r => r.name)
  const results = (combo.produces || []).map(p => p.feature?.name || '').filter(Boolean)
  const prereqs = [combo.easyPrerequisites, combo.notablePrerequisites].filter(Boolean).join(' ')
  const steps = combo.description || ''
  // Full + front-face keys: Spellbook may name a DFC by front face while the
  // deck row carries the full "Front // Back" name (and vice versa).
  const deckSet = new Set([...deckNames].flatMap(name => cardNameMatchKeys(name)))

  return (
    <div className={`${styles.comboCard}${dim ? ' ' + styles.comboCardDim : ''}`}>
      <div className={styles.comboThumbs}>
        {uses.map((name, index) => (
          <ComboThumb
            key={`${name}-${index}`}
            name={name}
            inDeck={cardNameMatchKeys(name).some(k => deckSet.has(k))}
            imageUri={deckImages[name]}
            onOpenDetail={onOpenDetail}
          />
        ))}
      </div>
      {requires.length > 0 && (
        <div className={styles.comboResults}>
          {requires.map((r, index) => (
            <span key={`${r.name}-${index}`} className={styles.comboResult}>
              {r.quantity > 1 ? `${r.quantity}x ` : ''}{r.name}{r.zone ? ` (${r.zone})` : ''}
            </span>
          ))}
        </div>
      )}
      {results.length > 0 && (
        <div className={styles.comboResults}>
          {results.slice(0, 6).map((result, index) => (
            <span key={`${result}-${index}`} className={styles.comboResult}>{result}</span>
          ))}
        </div>
      )}
      {prereqs && <div className={styles.comboText}><span>Prerequisites: </span>{prereqs}</div>}
      {steps && <div className={styles.comboText}>{steps}</div>}
    </div>
  )
}

// Top bar + guest banner. Shared by the loaded page and the skeleton: none of
// it depends on deck data, so a visitor arriving on a share link gets the brand,
// the sign-in call to action and the banner on the very first paint instead of
// after two round trips.
function DeckViewChrome({ user, onBack, ownerAction = null }) {
  return (
    <>
      {/* Back sits in the left cluster, opposite the forward actions: it's a
          retreat, and grouping it with "Open in Deck Builder" on the right
          read as one more thing to do with the deck. The logo stays leftmost
          so the brand is anchored where it is on every other page. */}
      <div className={styles.topBar}>
        <div className={styles.topLeft}>
          <Link to="/" className={styles.logo}>
            <img className={styles.brandMark} src={BRAND_MARK} alt="" aria-hidden="true" />
            <span className={styles.logoText}>Deck<span>Loom</span></span>
          </Link>
          {user && (
            <button type="button" className={styles.backBtn} onClick={onBack}>
              <span aria-hidden="true" className={styles.backArrow}>←</span>
              <span>Back</span>
            </button>
          )}
        </div>

        <div className={styles.topActions}>
          {!user ? (
            <>
              <Link to="/login" className={styles.signInBtn}>Sign In</Link>
              <Link to="/login" className={styles.actionLink}>Create Account</Link>
            </>
          ) : ownerAction}
        </div>
      </div>

      {!user && (
        <div className={styles.guestBanner}>
          Want to try DeckLoom?{' '}
          <Link to="/login" className={styles.guestBannerLink}>Sign up.</Link>
        </div>
      )}
    </>
  )
}

// Shown while the deck loads. Deliberately not a branded splash: this is the
// public share landing page, and a centred logo made every shared link look
// like it was still booting the app rather than opening a deck.
function DeckViewSkeleton({ user, onBack }) {
  return (
    <div className={styles.page} aria-busy="true">
      <span className="sr-only" role="status">Loading deck</span>
      <DeckViewChrome user={user} onBack={onBack} />
      <div className={styles.deckHeader} aria-hidden="true">
        <div className={styles.deckHeaderInner}>
          <div className={styles.deckInfo}>
            <span className={`${styles.skelBar} ${styles.skelTitle}`} />
            <span className={`${styles.skelBar} ${styles.skelCreator}`} />
            <div className={styles.skelPillRow}>
              {Array.from({ length: 4 }).map((_, i) => (
                <span key={i} className={`${styles.skelBar} ${styles.skelPill}`} />
              ))}
            </div>
          </div>
          {/* A signed-out visitor always gets the viewer banner; a signed-in one
              gets the compact action row. Sizing the placeholder to whichever
              will land keeps the header from jumping on the swap. */}
          <div className={styles.skelHeaderAside}>
            <span
              className={`${styles.skelBar} ${user ? styles.skelHeaderAction : styles.skelHeaderBanner}`}
            />
          </div>
        </div>
      </div>

      {/* Same two-column body as the loaded page: the card grid is a third of
          the deck-list column, not a third of the viewport. */}
      <div className={styles.skelBody} aria-hidden="true">
        <div className={styles.skelListPanel}>
          <div className={styles.skelListHeader}>
            <span className={`${styles.skelBar} ${styles.skelListLabel}`} />
            <span className={`${styles.skelBar} ${styles.skelListToolbar}`} />
          </div>
          <div className={styles.skelGrid}>
            {Array.from({ length: 9 }).map((_, i) => (
              <span key={i} className={`${styles.skelBar} ${styles.skelCard}`} />
            ))}
          </div>
        </div>
        <div className={styles.skelSidebar}>
          <span className={`${styles.skelBar} ${styles.skelPanel}`} />
          <span className={`${styles.skelBar} ${styles.skelPanelShort}`} />
        </div>
      </div>
    </div>
  )
}

// Pointer movement should reposition only the preview, not re-render the deck.
function HoverPreview({ image }) {
  const [pos, setPos] = useState(null)
  useEffect(() => {
    if (!image) return
    const handler = ({ clientX: x, clientY: y }) => setPos({
      left: x + HOVER_PREVIEW_W + 18 > window.innerWidth ? x - HOVER_PREVIEW_W - 18 : x + 18,
      top: Math.max(4, Math.min(y - 60, window.innerHeight - 290)),
    })
    window.addEventListener('mousemove', handler)
    return () => window.removeEventListener('mousemove', handler)
  }, [image])
  return image && pos && <CardImg url={image} width={HOVER_PREVIEW_W} className={styles.hoverPreview} style={pos} />
}

export default function DeckViewPage() {
  const { id } = useParams()
  return <DeckView key={id} id={id} />
}

function DeckView({ id }) {
  const { search: query } = useLocation()
  const fantasy = new URLSearchParams(query).get('style') === 'fantasy'
  const [board, setBoard] = useState('main')
  const { user } = useAuth()
  const { price_source, new_decks_public } = useSettings()
  const navigate = useNavigate()

  // ── All state up top (before any conditional returns) ─────────────────────
  const [deck, setDeck]             = useState(null)
  const [deckMeta, setDeckMeta]     = useState({})
  const [cards, setCards]           = useState([])
  const [loading, setLoading]       = useState(true)
  const [error, setError]           = useState(null)
  const [creatorNick, setCreatorNick] = useState(null)
  const officialAccounts = useOfficialAccounts()

  const [detailCard, setDetailCard] = useState(null)
  const [viewMode, setViewMode]     = useState('grid')
  const [hoverImg, setHoverImg]     = useState(null)
  const [copying, setCopying]       = useState(false)
  const [copyDone, setCopyDone]     = useState(false)
  const [tuneOpen, setTuneOpen]     = useState(false)

  const [search,    setSearch]    = useState('')
  const [sortBy,    setSortBy]    = useState('price_desc')
  const [groupBy,   setGroupBy]   = useState('type')
  // Default to the medium tile size. Viewers can still pick a smaller or larger
  // size from the card-size control.
  const [cardSize,  setCardSize]  = useState('comfortable')
  const [showDecklist, setShowDecklist] = useState(false)
  const [decklistCopied, setDecklistCopied] = useState(false)
  const [sfMap,     setSfMap]     = useState({})
  const [combosIncluded, setCombosIncluded] = useState([])
  const [combosLoading, setCombosLoading] = useState(false)
  const [combosFetched, setCombosFetched] = useState(false)
  const [combosCollapsed, setCombosCollapsed] = useState(false)

  // The owner's deck_bracket_state row (RLS hides it from everyone else, who
  // read the description mirror instead). Undefined until fetched.
  const [bracketState, setBracketState] = useState(undefined)

  // ── Load deck data ──────────────────────────────────────────────────────────
  useEffect(() => {
    let active = true
    ;(async () => {
      const { deck: folder, meta, cards: deckCards, error: loadErr } = await fetchDeckForView({
        id,
        viewerId: user?.id ?? null,
      })
      if (!active) return
      if (loadErr) {
        setError(loadErr)
        setLoading(false)
        return
      }

      setDeck(folder)
      setDeckMeta(meta)
      setBracketState(undefined)
      if (user?.id && folder.user_id === user.id) {
        fetchDeckBracketStates([id])
          .then(rows => { if (active) setBracketState(rows[0] || null) })
          .catch(() => { if (active) setBracketState(null) })
      }

      // Guests can only look up a creator through the public deck.
      const byline = user
        ? sb.rpc('get_user_nickname', { p_user_id: folder.user_id })
        : sb.rpc('get_deck_og_meta', { p_deck_id: id })
      byline.then(({ data }) => { if (active) setCreatorNick(user ? data : data?.creator) })
        .catch(() => {})

      setCards(deckCards)
      setLoading(false)
      if (deckCards.length) {
        loadCardMapWithSharedPrices(deckCards).then(map => { if (active) setSfMap(map) }).catch(() => {})
      }
    })()
    return () => { active = false }
  }, [id, user])

  const fetchCombos = useCallback(async () => {
    if (combosLoading || !cards.length) return
    setCombosLoading(true)
    setCombosCollapsed(false)
    try {
      const body = {
        commanders: cards.filter(c => c.is_commander).map(c => ({ card: c.name })),
        main: cards
          .filter(c => !c.is_commander && normalizeBoard(c.board) === 'main')
          .map(c => ({ card: c.name })),
      }
      const data = await lookupCombos(body)
      const results = data.results || {}
      setCombosIncluded(results.included || [])
    } catch (e) {
      console.warn('[DeckView combos]', e)
    } finally {
      setCombosFetched(true)
      setCombosLoading(false)
    }
  }, [cards, combosLoading])

  // ── Copy deck to own builder ────────────────────────────────────────────────
  async function copyDeck() {
    if (!user || copying) return
    setCopying(true)
    try {
      // makeDeckCopyMeta drops the source's visibility and pair links: copying
      // a public deck used to carry is_public (and the owner's linked ids) over.
      const newMeta = serializeDeckMeta(makeDeckCopyMeta({ ...deckMeta, copiedFrom: id }))
      const { data: existingDecks, error: namesErr } = await sb
        .from('folders')
        .select('name')
        .eq('user_id', user.id)
        .eq('type', 'builder_deck')
      if (namesErr) throw namesErr

      const existingNames = new Set((existingDecks || []).map(row => row.name))
      const baseName = deck.name?.trim() || 'Copied Deck'
      let nextName = baseName
      if (existingNames.has(nextName)) {
        let copyIndex = 2
        nextName = `${baseName} (Copy)`
        while (existingNames.has(nextName)) {
          nextName = `${baseName} (Copy ${copyIndex})`
          copyIndex += 1
        }
      }

      const { data: newFolder, error: folderErr } = await sb
        .from('folders')
        .insert(withNewDeckVisibility({ name: nextName, type: 'builder_deck', user_id: user.id, description: newMeta }, new_decks_public))
        .select()
        .single()
      if (folderErr) throw folderErr

      if (cards.length > 0) {
        const categoryRows = [...new Map(
          cards
            .filter(c => c.category_name)
            .map(c => [c.category_id || c.category_name.toLowerCase(), {
              sourceId: c.category_id || null,
              name: c.category_name,
              sort_order: c.category_sort_order ?? 0,
            }])
        ).values()]
        const categoryIdMap = new Map()
        if (categoryRows.length) {
          const { data: createdCategories, error: catErr } = await sb
            .from('deck_categories')
            .insert(categoryRows.map(category => ({
              deck_id: newFolder.id,
              user_id: user.id,
              name: category.name,
              sort_order: category.sort_order,
            })))
            .select('id,name')
          if (catErr) throw catErr
          categoryRows.forEach((category, index) => {
            const created = createdCategories?.[index]
            if (!created) return
            if (category.sourceId) categoryIdMap.set(category.sourceId, created.id)
            categoryIdMap.set(category.name.toLowerCase(), created.id)
          })
        }
        const rows = cards.map(c => ({
          deck_id:          newFolder.id,
          user_id:          user.id,
          card_print_id:    c.card_print_id || null,
          scryfall_id:      c.scryfall_id || null,
          name:             c.name,
          set_code:         c.set_code || null,
          collector_number: c.collector_number || null,
          mana_cost:        c.mana_cost || null,
          cmc:              c.cmc ?? null,
          color_identity:   c.color_identity || [],
          image_uri:        c.image_uri || null,
          qty:              c.qty,
          foil:             c.foil || false,
          is_commander:     c.is_commander || false,
          board:            c.board || 'main',
          type_line:        c.type_line || null,
          category_id:      c.category_id ? (categoryIdMap.get(c.category_id) || null) : (c.category_name ? (categoryIdMap.get(c.category_name.toLowerCase()) || null) : null),
        }))
        const { error: cardsErr } = await sb.from('deck_cards').insert(rows.map(toDeckCardRow))
        if (cardsErr) throw cardsErr
      }

      setCopyDone(true)
      setTimeout(() => navigate(`/builder/${newFolder.id}`), 900)
    } catch (e) {
      console.error('[DeckView] copyDeck error:', e)
      setCopying(false)
    }
  }

  // ── Derived values ─────────────────────────────────────────────────────────
  const isOwner    = user && deck?.user_id === user.id
  const isViewer   = user && deck?.user_id !== user.id
  const builderEditId = deck?.type === 'deck' && deckMeta?.linked_builder_id ? deckMeta.linked_builder_id : id
  const format     = FORMATS.find(f => f.id === deckMeta.format)
  const isBracketFormat = EDH_FORMAT_IDS.has(deckMeta.format || 'commander')
  // Only a choice stamped with the current rules counts as declared. An older
  // manual pick is a legacy marker: the owner sees it for review, nobody else.
  // The bracket is read-only here, owner included: choosing one saves an
  // estimate, and only the builder has the full inputs for that (Oracle text,
  // the combo check, the builder half of a linked pair). This page used to
  // offer the picker and only ever changed its own state.
  const bracketChoice = resolveBracketChoice(isOwner ? bracketState ?? null : null, deckMeta)
  const bracketLegacy = isOwner ? bracketChoice.legacy : null
  const statsCards = useMemo(
    () => normalizeDeckBuilderCards(cards.filter(card => normalizeBoard(card.board) === 'main'), sfMap, { price_source }),
    [cards, sfMap, price_source],
  )
  const totalCards = useMemo(() => cards.filter(c => normalizeBoard(c.board) === 'main').reduce((s, c) => s + c.qty, 0), [cards])

  // ── Tune deck on someone else's list ───────────────────────────────────────
  // Same inputs DeckBuilder hands the assistant: the main board, who it builds
  // around (Oathbreaker: the planeswalker alone, not the Signature Spell), and
  // the commander rule context for Rulebreaker / chosen-color commanders. The
  // owner's list is only read; saving makes a private copy for the viewer.
  const commanderRows = useMemo(() => cards.filter(c => c.is_commander), [cards])
  const tuneRulebreakers = useMemo(() => {
    if (!isBracketFormat || !commanderRows.length) return null
    const ctx = getCommanderRuleContext({
      commanders: commanderRows.map(dc => ({ name: dc.name, oracle_text: getCommanderOracle(getSfCard(sfMap, dc)) || dc.oracle_text || '' })),
      chosenColors: deckMeta.rulebreaker_colors || {},
    })
    return ctx.active ? ctx : null
  }, [isBracketFormat, commanderRows, sfMap, deckMeta.rulebreaker_colors])
  const tuneCommander = useMemo(() => {
    if (!isBracketFormat || !commanderRows.length) return null
    const cols = new Set()
    for (const c of commanderRows) for (const col of (c.color_identity || [])) cols.add(col)
    for (const col of tuneRulebreakers?.identityColors || []) cols.add(col)
    const colorIdentity = [...cols]
    if (deckMeta.format === 'oathbreaker') {
      const walker = commanderRows.find(dc => isOathbreaker({ ...dc, type_line: getSfCard(sfMap, dc)?.type_line || dc.type_line }))
      return walker ? { name: walker.name, color_identity: colorIdentity, partnerName: null } : null
    }
    return { name: commanderRows[0].name, color_identity: colorIdentity, partnerName: commanderRows[1]?.name || null }
  }, [isBracketFormat, commanderRows, tuneRulebreakers, deckMeta.format, sfMap])
  const tuneDeckCards = useMemo(() => cards.filter(c => normalizeBoard(c.board) === 'main'), [cards])
  const canTune = !!(isViewer && tuneCommander)

  async function saveTunedCopy({ swaps, goal, target }) {
    if (!user?.id) throw new Error('Sign in to save a copy.')
    // Loaded on save: the write path pulls in the builder's printing resolver.
    const { saveTunedDeckCopy, categoriesFromRows } = await import('../lib/tunedDeckCopy')
    const sourceRows = cards.map(c => ({
      ...c,
      category_id: c.category_id || (c.category_name ? `name:${c.category_name.toLowerCase()}` : null),
    }))
    const saved = await saveTunedDeckCopy({
      userId: user.id,
      priceSource: price_source,
      sourceRows,
      sourceCategories: categoriesFromRows(cards),
      sourceName: deck?.name || 'Deck',
      sourceMeta: deckMeta,
      swaps,
      goal,
      target,
      copiedFrom: id,
    })
    setTuneOpen(false)
    navigate(`/builder/${saved.id}`)
  }
  const allCardsTotal = useMemo(() => cards.reduce((s, c) => s + c.qty, 0), [cards])
  const attractionCount = useMemo(() => cards.filter(c => normalizeBoard(c.board) === 'attraction').reduce((s, c) => s + c.qty, 0), [cards])
  const boards = useMemo(() => BOARD_ORDER.map(key => ({
    board: key,
    label: BOARD_LABELS[key],
    count: cards.reduce((sum, c) => normalizeBoard(c.board) === key ? sum + c.qty : sum, 0),
  })).filter(item => item.count > 0), [cards])
  const activeBoard = boards.find(item => item.board === board) || boards[0]
  const visibleCards = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return cards
    return cards.filter(card => {
      const sf = getSfCard(sfMap, card)
      return [
        card.name,
        card.type_line,
        card.mana_cost,
        card.set_code,
        card.collector_number,
        card.category_name,
        sf?.type_line,
        sf?.oracle_text,
        sf?.set_name,
        sf?.rarity,
      ].join(' ').toLowerCase().includes(q)
    })
  }, [cards, search, sfMap])
  const categoryOrder = useMemo(() => {
    const custom = [...new Map(
      cards
        .filter(card => card.category_name)
        .sort((a, b) => (a.category_sort_order ?? 999) - (b.category_sort_order ?? 999) || a.category_name.localeCompare(b.category_name))
        .map(card => [card.category_name.toLowerCase(), card.category_name])
    ).values()]
    const inferred = CAT_ORDER.filter(name => !custom.some(category => category.toLowerCase() === name.toLowerCase()))
    return [...custom, ...inferred, 'Uncategorized']
  }, [cards])
  const groupOrder = useMemo(() => {
    if (groupBy === 'category') return categoryOrder
    if (groupBy === 'type') return TYPE_GROUPS
    if (groupBy === 'rarity') return RARITY_GROUP_ORDER
    if (groupBy === 'board') return ['Mainboard', 'Attraction Deck', 'Sideboard', 'Maybeboard']
    if (groupBy === 'color') return COLOR_GROUP_ORDER
    if (groupBy === 'set') {
      return [...new Set(visibleCards.map(card => getSfCard(sfMap, card)?.set_name || card.set_code?.toUpperCase() || 'Unknown'))]
        .sort((a, b) => a.localeCompare(b))
    }
    return []
  }, [categoryOrder, groupBy, sfMap, visibleCards])
  const groupResolver = useCallback((card, sf, mode) => {
    if (mode === 'type') return card.is_commander ? 'Commander' : classifyCardType(sf?.type_line || card.type_line || '')
    if (mode === 'category') {
      if (card.category_name) return card.category_name
      const oracle = [sf?.oracle_text, ...(sf?.card_faces || []).map(face => face.oracle_text)].filter(Boolean).join('\n')
      return getCardCategory(oracle, sf?.type_line || card.type_line || '', sf?.keywords || []) || 'Uncategorized'
    }
    if (mode === 'rarity') return rarityLabel(sf?.rarity)
    if (mode === 'set') return sf?.set_name || card.set_code?.toUpperCase() || 'Unknown'
    if (mode === 'board') return BOARD_LABELS[normalizeBoard(card.board)]
    if (mode === 'color') return colorGroup(sf?.color_identity || card.color_identity)
    return null
  }, [])

  // Sort cards according to sortBy
  const sortCards = useCallback((list) => {
    const copy = [...list]
    if (sortBy === 'name')      return copy.sort((a, b) => a.name.localeCompare(b.name))
    if (sortBy === 'name_desc') return copy.sort((a, b) => b.name.localeCompare(a.name))
    if (sortBy === 'qty') return copy.sort((a, b) => (b.qty ?? 1) - (a.qty ?? 1) || a.name.localeCompare(b.name))
    if (sortBy === 'cmc_asc')  return copy.sort((a, b) => (a.cmc ?? 0) - (b.cmc ?? 0) || a.name.localeCompare(b.name))
    if (sortBy === 'cmc_desc') return copy.sort((a, b) => (b.cmc ?? 0) - (a.cmc ?? 0) || a.name.localeCompare(b.name))
    if (sortBy === 'color') return copy.sort((a, b) => {
      const ca = (a.color_identity || []).join('') || 'Z'
      const cb = (b.color_identity || []).join('') || 'Z'
      return ca.localeCompare(cb) || a.name.localeCompare(b.name)
    })
    if (sortBy === 'rarity_desc' || sortBy === 'rarity') return copy.sort((a, b) => {
      const rA = RARITY_ORDER.indexOf(getSfCard(sfMap, a)?.rarity || 'common')
      const rB = RARITY_ORDER.indexOf(getSfCard(sfMap, b)?.rarity || 'common')
      return rA - rB || a.name.localeCompare(b.name)
    })
    if (sortBy === 'rarity_asc') return copy.sort((a, b) => {
      const rA = RARITY_ORDER.indexOf(getSfCard(sfMap, a)?.rarity || 'common')
      const rB = RARITY_ORDER.indexOf(getSfCard(sfMap, b)?.rarity || 'common')
      return rB - rA || a.name.localeCompare(b.name)
    })
    if (sortBy === 'set') return copy.sort((a, b) => {
      const sA = getSfCard(sfMap, a)?.set_name || a.set_code || ''
      const sB = getSfCard(sfMap, b)?.set_name || b.set_code || ''
      return sA.localeCompare(sB) || a.name.localeCompare(b.name)
    })
    if (sortBy === 'price_desc' || sortBy === 'price') return copy.sort((a, b) => {
      const pA = getPrice(getSfCard(sfMap, a), a.foil, { price_source }) ?? -1
      const pB = getPrice(getSfCard(sfMap, b), b.foil, { price_source }) ?? -1
      return pB - pA || a.name.localeCompare(b.name)
    })
    if (sortBy === 'price_asc') return copy.sort((a, b) => {
      const pA = getPrice(getSfCard(sfMap, a), a.foil, { price_source }) ?? Infinity
      const pB = getPrice(getSfCard(sfMap, b), b.foil, { price_source }) ?? Infinity
      return pA - pB || a.name.localeCompare(b.name)
    })
    return copy // 'type' — groupDeckCards handles ordering
  }, [price_source, sfMap, sortBy])

  const groupedCards  = useMemo(() => groupDeckCards(cards), [cards])
  const sortedFlat = useMemo(() => sortCards(fantasy
    ? visibleCards.filter(card => normalizeBoard(card.board) === activeBoard?.board)
    : visibleCards
  ), [activeBoard, fantasy, sortCards, visibleCards])
  // Split the deck into board sections (Mainboard / Attraction Deck / Sideboard /
  // Maybeboard) so supplementary boards never blend into the maindeck under the
  // chosen grouping. Headers only appear when a deck actually has more than one
  // board — the common single-board deck renders exactly as before.
  const boardSections = useMemo(() => {
    const buckets = new Map()
    for (const card of sortedFlat) {
      const board = normalizeBoard(card.board)
      if (!buckets.has(board)) buckets.set(board, [])
      buckets.get(board).push(card)
    }
    return BOARD_ORDER
      .filter(board => buckets.get(board)?.length)
      .map(board => ({
        board,
        label: BOARD_LABELS[board],
        cards: buckets.get(board),
        count: buckets.get(board).reduce((sum, card) => sum + (card.qty || 0), 0),
      }))
  }, [sortedFlat])
  const effectiveViewMode = viewMode === 'list' ? 'table' : viewMode

  // Detail-modal Prev/Next. Each board section renders its own browser, so the
  // page order is the sections' reported orders concatenated in render order.
  // A combo suggestion (opened by name, not part of the deck) reports no index
  // and gets no stepper.
  const [boardOrders, setBoardOrders] = useState({})
  const reportBoardOrder = useCallback((board, keys) => {
    setBoardOrders(prev => {
      const cur = prev[board]
      if (cur && cur.length === keys.length && cur.every((k, i) => k === keys[i])) return prev
      return { ...prev, [board]: keys }
    })
  }, [])
  const browseOrder = useMemo(
    () => boardSections.flatMap(section => boardOrders[section.board] || []),
    [boardSections, boardOrders]
  )
  const cardById = useMemo(() => new Map(cards.map(c => [c.id, c])), [cards])
  const openDetailByKey = useCallback(key => {
    const next = cardById.get(key)
    if (next) setDetailCard(next)
  }, [cardById])
  const getDetailPeek = useCallback(key => {
    const c = key == null ? null : cardById.get(key)
    return cardPeek(c, c ? getSfCard(sfMap, c) : null)
  }, [cardById, sfMap])
  const detailNav = useCardDetailNav(
    browseOrder,
    typeof detailCard === 'string' ? null : (detailCard?.id ?? null),
    openDetailByKey,
    getDetailPeek
  )

  // Total deck value
  const totalValueFmt = useMemo(() => {
    const v = cards.reduce((sum, c) => {
      const sfCard = sfMap[getScryfallKey(c)]
      const p = getPrice(sfCard, c.foil, { price_source })
      return p != null ? sum + p * c.qty : sum
    }, 0)
    return v > 0 ? formatPrice(v, price_source) : null
  }, [cards, sfMap, price_source])

  // Build plain-text decklist for copy
  const cardLine = (c) => {
    let line = `${c.qty} ${c.name}`
    if (c.set_code && c.collector_number) line += ` (${c.set_code.toUpperCase()}) ${c.collector_number}`
    if (c.foil) line += ' *F*'
    return line
  }
  const buildDecklist = useCallback(() => {
    const commander = cards.filter(c => c.is_commander)
    const main      = cards.filter(c => !c.is_commander && normalizeBoard(c.board) === 'main')
    const attractions = cards.filter(c => normalizeBoard(c.board) === 'attraction')
    const side      = cards.filter(c => c.board === 'side')
    const maybe     = cards.filter(c => c.board === 'maybe')
    const lines = []
    if (commander.length) {
      lines.push('// Commander')
      commander.forEach(c => lines.push(cardLine(c)))
      lines.push('')
    }
    if (groupBy === 'type') {
      TYPE_GROUPS.forEach(group => {
        const gc = groupedCards.get(group)?.filter(c => !c.is_commander && normalizeBoard(c.board) === 'main')
        if (!gc?.length) return
        lines.push(`// ${group}`)
        sortCards(gc).forEach(c => lines.push(cardLine(c)))
        lines.push('')
      })
    } else {
      if (main.length) {
        lines.push('// Main')
        sortCards(main).forEach(c => lines.push(cardLine(c)))
        lines.push('')
      }
    }
    if (attractions.length) {
      lines.push('// Attractions')
      sortCards(attractions).forEach(c => lines.push(cardLine(c)))
      lines.push('')
    }
    if (side.length) {
      lines.push('// Sideboard')
      sortCards(side).forEach(c => lines.push(cardLine(c)))
      lines.push('')
    }
    if (maybe.length) {
      lines.push('// Maybeboard')
      sortCards(maybe).forEach(c => lines.push(cardLine(c)))
    }
    return lines.join('\n').trim()
  }, [cards, groupBy, groupedCards, sortCards])

  // ── Loading / error states ─────────────────────────────────────────────────
  if (fantasy && (loading || error)) return (
    <Suspense fallback={null}>
      <FantasyDeckView loading={loading} error={error} user={user} />
    </Suspense>
  )
  if (loading) return <DeckViewSkeleton user={user} onBack={() => navigate('/decks')} />

  if (error) return (
    <div className={styles.signinPage}>
      <div className={styles.signinMsg}>{error}</div>
      <Link to="/" className={styles.signinLink}>Go to DeckLoom</Link>
    </div>
  )

  const onBack = () => {
    if (window.history.length > 1) navigate(-1)
    else navigate(deck?.type === 'builder_deck' ? '/builder' : '/decks')
  }
  const detail = detailCard && <CardDetailModal {...detailNav} card={detailCard} sfMap={sfMap} priceSource={price_source} onClose={() => setDetailCard(null)} />
  const preview = <HoverPreview image={hoverImg} />
  const tune = tuneOpen && canTune && (
    <BuildAssistant
      userId={user.id}
      commander={tuneCommander}
      format={deckMeta.format || 'commander'}
      deckCards={tuneDeckCards}
      rulebreakers={tuneRulebreakers}
      declaredBracket={bracketChoice.declared}
      tuneOnly
      ownerLabel={creatorNick || 'The owner'}
      onSaveTunedCopy={saveTunedCopy}
      onClose={() => setTuneOpen(false)}
    />
  )

  const primer = deckMeta.description?.trim() && (() => {
    const headings = extractHeadings(deckMeta.description)
    return (
      <div className={styles.primer}>
        <div className={styles.primerLabel}>Primer</div>
        {headings.length >= 2 && (
          <nav className={styles.primerToc} aria-label="Primer contents">
            {headings.map(h => (
              <button
                key={h.slug}
                className={styles.primerTocItem}
                style={{ paddingLeft: `${(h.level - 1) * 12}px` }}
                onClick={() => document.getElementById(h.slug)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              >
                {h.text}
              </button>
            ))}
          </nav>
        )}
        <Markdown source={deckMeta.description} headingSlugs className={styles.primerBody} />
      </div>
    )
  })()

  const combos = (
    <div className={styles.combosPanel}>
      <div className={styles.combosHeader}>
        <div>
          <div className={styles.combosEyebrow}>Commander Spellbook</div>
          <div className={styles.combosTitle}>Combos</div>
        </div>
        <div className={styles.combosActions}>
          {!combosLoading && combosFetched && (
            <button className={styles.comboRefreshBtn} onClick={() => setCombosCollapsed(v => !v)}>
              <ChevronDownIcon size={12} className={`${styles.comboCollapseIcon}${combosCollapsed ? ' ' + styles.comboCollapseIconClosed : ''}`} />
              {combosCollapsed ? 'Expand' : 'Collapse'}
            </button>
          )}
          {!combosLoading && (
            <button className={styles.comboRefreshBtn} onClick={fetchCombos}>
              {combosFetched ? 'Refresh' : 'Find Combos'}
            </button>
          )}
        </div>
      </div>
      {!combosFetched && !combosLoading && (
        <div className={styles.combosPrompt}>Check this deck for complete combo lines already included in the list.</div>
      )}
      {combosLoading && <div className={styles.combosLoading}>Checking Commander Spellbook...</div>}
      {!combosLoading && combosFetched && combosIncluded.length === 0 && (
        <div className={styles.combosEmpty}>No combos found for this deck.</div>
      )}
      {!combosLoading && combosFetched && combosIncluded.length > 0 && combosCollapsed && (
        <div className={styles.combosSummary}>
          {combosIncluded.length} complete combo{combosIncluded.length === 1 ? '' : 's'} found.
        </div>
      )}
      {!combosLoading && combosFetched && combosIncluded.length > 0 && !combosCollapsed && (
        <>
          <div className={styles.comboSubLabel}>
            Complete <span className={styles.comboCount}>{combosIncluded.length}</span>
          </div>
          {combosIncluded.map((combo, index) => (
            <ComboCard
              key={`included-${index}`}
              combo={combo}
              deckNames={cards.map(card => card.name)}
              deckImages={Object.fromEntries(cards.map(card => [card.name, card.image_uri]).filter(([, uri]) => uri))}
              onOpenDetail={setDetailCard}
            />
          ))}
        </>
      )}
    </div>
  )

  const stats = (
    <DeckStats
      cards={statsCards}
      price_source={price_source}
      showBracket={isBracketFormat}
      bracketUnofficial={isUnofficialBracketFormat(deckMeta.format)}
      bracketOverride={bracketChoice.declared}
      bracketLegacy={bracketLegacy}
    />
  )
  const renderBoard = (section, renderGroups) => (
    <CardBrowserContent
      renderGroups={renderGroups}
      cards={section.cards}
      sfMap={sfMap}
      priceSource={price_source}
      viewMode={effectiveViewMode}
      groupBy={groupBy}
      groupResolver={groupResolver}
      groupOrder={groupOrder}
      density={cardSize}
      onSelect={card => setDetailCard(card)}
      onHover={effectiveViewMode !== 'grid' ? img => setHoverImg(img) : undefined}
      onHoverEnd={effectiveViewMode !== 'grid' ? () => setHoverImg(null) : undefined}
      onVisibleOrder={keys => reportBoardOrder(section.board, keys)}
    />
  )

  if (fantasy) return (
    <Suspense fallback={null}>
      <FantasyDeckView
        deck={deck} meta={deckMeta} format={format} officialLabel={officialAccounts.get(deck.user_id)}
        user={user} creator={creatorNick} totalCards={totalCards} value={totalValueFmt}
        cards={cards} sfMap={sfMap} priceSource={price_source}
        onBack={onBack} builderId={isOwner ? builderEditId : null}
        onCopy={isViewer ? copyDeck : null} copying={copying} copyDone={copyDone}
        onTune={canTune ? () => setTuneOpen(true) : null}
        buildDecklist={buildDecklist}
        boards={boards} activeBoard={activeBoard} setBoard={setBoard}
        section={boardSections[0]} renderBoard={renderBoard}
        search={search} setSearch={setSearch}
        sort={{ value: sortBy, change: setSortBy, options: SORT_OPTIONS }}
        group={{ value: groupBy, change: setGroupBy, options: GROUP_OPTIONS }}
        size={{ value: cardSize, change: setCardSize, options: CARD_SIZE_OPTIONS }}
        view={effectiveViewMode} setView={setViewMode}
        onDetail={setDetailCard} onHover={setHoverImg}
        primer={primer} combos={combos} stats={stats}
      />
      {detail}
      {tune}
      {preview}
    </Suspense>
  )

  // ── Render ──────────────────────────────────────────────────────────────────
  return (
    <div className={styles.page}>

      {/* Card detail modal */}
      {detail}
      {tune}

      <DeckViewChrome
        user={user}
        onBack={onBack}
        ownerAction={isOwner ? (
          <Link to={`/builder/${builderEditId}`} className={styles.actionLink}>
            <BuilderIcon size={12} /> Open in Deck Builder
          </Link>
        ) : null}
      />

      {/* ── Deck header ── */}
      <div className={styles.deckHeader}>
        <div className={styles.deckHeaderInner}>
          <div className={styles.deckInfo}>
            <div className={styles.deckTitleRow}>
              <h1 className={styles.deckTitle}>{deck.name}</h1>
              {deckMeta.is_public && <DeckLikeButton deckId={id} user={user} />}
            </div>
            {creatorNick && (
              <div className={styles.deckCreator}>
                by{' '}
                <Link to={`/profile/${encodeURIComponent(creatorNick)}`} className={styles.deckCreatorLink}>
                  {creatorNick}
                </Link>
                {' '}<OfficialBadge label={officialAccounts.get(deck.user_id)} />
              </div>
            )}
            <div className={styles.deckMeta}>
              {format && <span className={styles.metaPill}>{format.label}</span>}
              <DeckBracketPill meta={deckMeta} className={styles.metaPill} />
              <span className={styles.metaPill}>{totalCards} cards</span>
              {attractionCount > 0 && <span className={styles.metaPill}>{attractionCount} attractions</span>}
              {totalValueFmt && <span className={`${styles.metaPill} ${styles.deckValue}`}>{totalValueFmt}</span>}
              {deckMeta.commanders?.length > 0 && (
                <span className={styles.commanderBadge}>⚔ {deckMeta.commanders.map(c => c.name).join(' + ')}</span>
              )}
              {!deckMeta.commanders?.length && deckMeta.commanderName && (
                <span className={styles.commanderBadge}>⚔ {deckMeta.commanderName}</span>
              )}
            </div>
          </div>

          {isViewer ? (
            <div className={styles.viewerBanner}>
              <div className={styles.viewerCopy}>
                <div className={styles.viewerEyebrow}>Shared Deck</div>
                <div className={styles.viewerText}>Copy this list straight into your deckbuilder.</div>
              </div>
              <div className={styles.viewerActions}>
                <button
                  onClick={copyDeck}
                  disabled={copying || copyDone}
                  className={`${styles.actionBtn}${copyDone ? ' ' + styles.actionBtnDone : ''}`}
                >
                  {copyDone ? 'Added to Deckbuilder' : copying ? 'Copying...' : '+ Copy to My Deckbuilder'}
                </button>
                {canTune && (
                  <button
                    className={styles.actionBtn}
                    onClick={() => setTuneOpen(true)}
                    title="Preview swaps that make this deck stronger, softer, or fit another bracket, using your collection. Saves as your own private copy."
                  >
                    Tune a Copy
                  </button>
                )}
                <button
                  className={`${styles.actionBtn}${showDecklist ? ' ' + styles.actionBtnActive : ''}`}
                  onClick={() => setShowDecklist(v => !v)}
                >
                  Copy Decklist
                </button>
              </div>
            </div>
          ) : (
            <div className={styles.deckHeaderActions}>
              <button
                className={`${styles.actionBtn}${showDecklist ? ' ' + styles.actionBtnActive : ''}`}
                onClick={() => setShowDecklist(v => !v)}
              >
                Copy Decklist
              </button>
            </div>
          )}
        </div>
      </div>

      {primer}

      {/* ── Inline decklist panel ── */}
      {showDecklist && (() => {
        const text = buildDecklist()
        return (
          <div className={styles.decklistInline}>
            <div className={styles.decklistInlineHeader}>
              <span className={styles.decklistTitle}>Decklist</span>
              <button
                className={`${styles.actionBtn}${decklistCopied ? ' ' + styles.actionBtnDone : ''}`}
                onClick={() => {
                  navigator.clipboard.writeText(text)
                  setDecklistCopied(true)
                  setTimeout(() => setDecklistCopied(false), 2000)
                }}
              >
                {decklistCopied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className={styles.decklistText}>{text}</pre>
          </div>
        )
      })()}

      {/* ── Body: deck list (dominant) + right sidebar ── */}
      <div className={styles.body}>

        {/* ── Left: deck list — the star of the page ── */}
        <div className={styles.deckListPanel}>

          {/* Header: label + controls */}
          <div className={styles.listHeader}>
            <div className={styles.listHeading}>
              <span className={styles.listLabel}>Decklist</span>
              <span className={styles.listCount}>
                {visibleCards.reduce((sum, card) => sum + (card.qty || 0), 0)} / {allCardsTotal}
              </span>
            </div>
            <div className={styles.listToolbar}>
              <label className={styles.searchBox}>
                <SearchIcon size={14} />
                <SearchInput
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  onClear={() => setSearch('')}
                  placeholder="Search deck..."
                  aria-label="Search deck"
                />
              </label>
              {/* Sort menu */}
              <ResponsiveMenu
                title="Sort"
                trigger={({ open, toggle }) => (
                  <button
                    className={`${styles.controlBtn} ${open ? styles.controlBtnActive : ''}`}
                    onClick={toggle}
                    aria-label={`Sort deck by ${SORT_OPTIONS.find(option => option.id === sortBy)?.label || 'Type'}`}
                  >
                    <SortIcon size={14} />
                    <span>Sort</span>
                    <ChevronDownIcon size={12} className={`${styles.controlChevron}${open ? ' ' + styles.controlChevronOpen : ''}`} />
                  </button>
                )}
              >
                {({ close }) => (
                  <div className={uiStyles.responsiveMenuList}>
                    {SORT_OPTIONS.map(opt => (
                      <button
                        key={opt.id}
                        className={`${uiStyles.responsiveMenuAction}${sortBy === opt.id ? ' ' + uiStyles.responsiveMenuActionActive : ''}`}
                        onClick={() => { setSortBy(opt.id); close() }}
                      >
                        {opt.label}
                        <span className={uiStyles.responsiveMenuCheck}>{sortBy === opt.id ? <CheckIcon size={12} /> : ''}</span>
                      </button>
                    ))}
                  </div>
                )}
              </ResponsiveMenu>
              <ResponsiveMenu
                title="Group"
                trigger={({ open, toggle }) => (
                  <button
                    className={`${styles.controlBtn} ${open ? styles.controlBtnActive : ''}`}
                    onClick={toggle}
                    aria-label={`Group deck by ${GROUP_OPTIONS.find(option => option.id === groupBy)?.label || 'None'}`}
                  >
                    <StacksViewIcon size={14} />
                    <span>Group</span>
                    <ChevronDownIcon size={12} className={`${styles.controlChevron}${open ? ' ' + styles.controlChevronOpen : ''}`} />
                  </button>
                )}
              >
                {({ close }) => (
                  <div className={uiStyles.responsiveMenuList}>
                    {GROUP_OPTIONS.map(opt => (
                      <button
                        key={opt.id}
                        className={`${uiStyles.responsiveMenuAction}${groupBy === opt.id ? ' ' + uiStyles.responsiveMenuActionActive : ''}`}
                        onClick={() => { setGroupBy(opt.id); close() }}
                      >
                        {opt.label}
                        <span className={uiStyles.responsiveMenuCheck}>{groupBy === opt.id ? <CheckIcon size={12} /> : ''}</span>
                      </button>
                    ))}
                  </div>
                )}
              </ResponsiveMenu>
              <ResponsiveMenu
                title="Card Size"
                trigger={({ open, toggle }) => (
                  <button
                    className={`${styles.controlBtn} ${open ? styles.controlBtnActive : ''}`}
                    onClick={toggle}
                    aria-label={`Card size ${CARD_SIZE_OPTIONS.find(option => option.id === cardSize)?.label || 'Medium'}`}
                  >
                    <GridViewIcon size={14} />
                    <span>Size</span>
                    <ChevronDownIcon size={12} className={`${styles.controlChevron}${open ? ' ' + styles.controlChevronOpen : ''}`} />
                  </button>
                )}
              >
                {({ close }) => (
                  <div className={uiStyles.responsiveMenuList}>
                    {CARD_SIZE_OPTIONS.map(opt => (
                      <button
                        key={opt.id}
                        className={`${uiStyles.responsiveMenuAction}${cardSize === opt.id ? ' ' + uiStyles.responsiveMenuActionActive : ''}`}
                        onClick={() => { setCardSize(opt.id); close() }}
                      >
                        {opt.label}
                        <span className={uiStyles.responsiveMenuCheck}>{cardSize === opt.id ? <CheckIcon size={12} /> : ''}</span>
                      </button>
                    ))}
                  </div>
                )}
              </ResponsiveMenu>
              {/* View toggle — all 5 modes */}
              <div className={styles.viewToggles}>
                {[
                  { id: 'stacks', Icon: StacksViewIcon, label: 'Stacks' },
                  { id: 'text',   Icon: TextViewIcon,   label: 'Text' },
                  { id: 'grid',   Icon: GridViewIcon,   label: 'Grid' },
                  { id: 'table',  Icon: TableViewIcon,  label: 'Table' },
                ].map(m => (
                  <button
                    key={m.id}
                    className={`${styles.vBtn}${effectiveViewMode === m.id ? ' ' + styles.vBtnActive : ''}`}
                    title={m.label}
                    onClick={() => setViewMode(m.id)}
                  ><m.Icon size={13} /></button>
                ))}
              </div>
            </div>
          </div>

          {/* ── Card browser content (one section per board) ── */}
          <div className={styles.browserContent}>
            {boardSections.map(section => (
              <div key={section.board} className={styles.boardSection}>
                {boardSections.length > 1 && (
                  <div className={styles.boardHeader}>
                    <span>{section.label}</span>
                    <span className={styles.boardCount}>{section.count}</span>
                  </div>
                )}
                {renderBoard(section)}
              </div>
            ))}
          </div>

          {cards.length === 0 && (
            <div className={styles.emptyDeck}>This deck has no cards yet.</div>
          )}
          {cards.length > 0 && visibleCards.length === 0 && (
            <div className={styles.emptyDeck}>No cards match this search.</div>
          )}
        </div>

        {preview}

        {/* ── Right sidebar ── */}
        <div className={styles.sidebar}>
          {cards.length > 0 && combos}
          {cards.length > 0 && (
            <div>
              <div className={styles.sectionLabel}>Stats</div>
              {stats}
            </div>
          )}
        </div>
      </div>

      {deckMeta.is_public && <DeckComments deckId={id} user={user} />}
      <GuestCta show={!user} />
      <PublicPageFooter />
    </div>
  )
}
