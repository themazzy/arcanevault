import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { formatAttractionLights } from '../lib/attractions'
import { cardDetailImageUrl, getImageUri, getPrice, formatPrice, getScryfallKey } from '../lib/scryfall'
import CardImg from './CardImg'
import CardLightbox from './CardLightbox'
import CardDetailFrame from './CardDetailFrame'
import { DropdownPanel, Modal, Badge, Button, Input, DropdownMenu, DropdownTrigger, Select, SearchInput } from './UI'
import { ValueSkeleton } from './Skeletons'
import styles from './CardComponents.module.css'
import uiStyles from './UI.module.css'
import { useBottomBarClearance, BULK_BAR_HEIGHT, BULK_BAR_QUERY } from './bottomBarClearance'
import { AddIcon, BinderIcon, CheckIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, DeckIcon, DeleteIcon, FilterIcon, FolderTypeIcon, SearchIcon, SortIcon, WishlistsIcon } from '../icons'
import fantasy from '../styles/fantasy.module.css'
import { sb } from '../lib/supabase'
import { putCards } from '../lib/db'
import { useLongPress } from '../hooks/useLongPress'
import { ensureCardPrints, getCardPrint, withCardPrint } from '../lib/cardPrints'
import { applyFilterSort as applyFilterSortCore } from '../lib/filterCore'
import { hasSearchSyntax, parseSearchQuery } from '../lib/searchSyntax'
import { SearchSyntaxHelp } from './SearchSyntaxHelp'
import { buyLinksForCard } from '../lib/buyLinks'
// The app-wide singleton rather than useQueryClient(): CardDetail renders in a
// dozen places (including tests) and must not require a provider in its tree.
import { queryClient } from '../lib/queryClient'
import { invalidateOwnedCollectionQueries } from '../lib/queryInvalidation'
import { changePrintingErrorMessage } from '../lib/changePrinting'
import { RARITY_META } from '../lib/rarity'

const NON_DRAGGABLE_IMG_PROPS = {
  draggable: false,
  onDragStart: e => e.preventDefault(),
  onContextMenu: e => e.preventDefault(),
  style: {
    WebkitUserDrag: 'none',
    WebkitTouchCallout: 'none',
    userSelect: 'none',
  },
}

const fmt = (v, currency = 'EUR') => {
  if (v == null || isNaN(v)) return '—'
  return currency === 'EUR' ? `€${v.toFixed(2)}` : `$${v.toFixed(2)}`
}

function isGroupFolder(folder) {
  try { return JSON.parse(folder?.description || '{}').isGroup === true } catch { return false }
}

// Keep in sync with `.grid`'s minmax in CardComponents.module.css. This grid
// asked for `small` (146) into a 168px tile, i.e. an upscale, until it went
// through CardImg.
const SHARE_GRID_IMG_W = 168

// `.printingImgGrid` in the same stylesheet.
const PRINTING_TILE_W = 120

// How long CardDetail holds a card's artwork and text back so they arrive
// together (see `revealed`). Long enough for a cached or quick Scryfall
// answer, short enough that a slow network still shows the card promptly.
const HERO_WAIT_MS = 700

// ── CardGrid ──────────────────────────────────────────────────────────────────
function CardItem({ card, sfCard, selectMode, isSelected, totalQty, onSelect, onToggleSelect, onEnterSelectMode, onAdjustQty, splitState, loading }) {
  const displayKey = card._displayKey || card.id
  const img = getImageUri(sfCard, 'normal') // CardImg re-tiers; detail view uses large
  // Market price only. purchase_price used to stand in when this was null,
  // which showed what the user PAID where the card's value belongs. It still
  // drives Stats' P&L and the CSV export; it just no longer impersonates a
  // market value. Matches Collection and the binder/deck browsers.
  const unitPrice = getPrice(sfCard, card.foil)
  const price = unitPrice != null ? unitPrice * totalQty : null
  const priceClass = price == null ? styles.priceNa : ''

  const selQty = splitState?.get(displayKey) ?? 1

  const longPress = useLongPress(() => {
    if (selectMode) return
    onEnterSelectMode?.()
    onToggleSelect?.(displayKey, totalQty)
  }, { delay: 500 })

  const { onMouseLeave: lpLeave, consumeFired, ...lpRest } = longPress

  const handleClick = () => {
    if (consumeFired()) return
    if (selectMode) {
      onToggleSelect?.(displayKey, totalQty)
    } else {
      onSelect?.(card)
    }
  }

  return (
    <div
      key={card.id || card._localId}
      className={`${styles.cardWrap}${isSelected ? ' ' + styles.cardSelected : ''}`}
      onClick={handleClick}
      onMouseLeave={lpLeave}
      {...lpRest}
    >
      {selectMode && (
        <div className={`${styles.checkbox}${isSelected ? ' ' + styles.checkboxChecked : ''}`}>
          {isSelected && <CheckIcon size={12} />}
        </div>
      )}
      <div className={`${styles.imgContainer}${isSelected ? ' ' + styles.imgSelected : ''}`}>
        {img
          ? <CardImg className={styles.img} url={img} width={SHARE_GRID_IMG_W} alt={card.name} loading="lazy" {...NON_DRAGGABLE_IMG_PROPS} />
          : <div className={styles.imgPlaceholder}>{card.name}</div>
        }
        {(card._folder_qty || card.qty) > 1 && <div className={styles.qty}>×{card._folder_qty || card.qty}</div>}
        {card.foil && <Badge variant="foil">Foil</Badge>}
        {selectMode && isSelected && totalQty > 1 && (
          <div className={styles.qtyOverlay}>
            <button className={styles.qtyOverlayBtn} onClick={e => { e.stopPropagation(); onAdjustQty?.(displayKey, +1, totalQty) }}>+</button>
            <div className={styles.qtyOverlayDisplay}>{selQty} of {totalQty}</div>
            <button className={styles.qtyOverlayBtn} onClick={e => { e.stopPropagation(); onAdjustQty?.(displayKey, -1, totalQty) }}>−</button>
          </div>
        )}
      </div>
      <div className={styles.cardInfo}>
        <div className={styles.cardNameRow}>
          <div className={styles.cardName}>{card.name}</div>
          {card.foil && <span className={styles.foilMark}>✦</span>}
        </div>
        <div className={styles.cardMeta}>
          <span className={styles.setCode}>{(card.set_code || '').toUpperCase()}</span>
          {price != null ? (
            <span className={`${styles.price} ${priceClass}`}>{fmt(price)}</span>
          ) : loading ? (
            // A static dash during loading is indistinguishable from a card
            // that genuinely has no market price, so shimmer instead.
            <ValueSkeleton label="Price loading" />
          ) : (
            <span className={`${styles.price} ${priceClass}`}>—</span>
          )}
        </div>
        {card._folderName && <div className={styles.folderName}>{card._folderName}</div>}
      </div>
    </div>
  )
}

export function CardGrid({ cards, sfMap, loading, onSelect, selectMode, selected, onToggleSelect, onEnterSelectMode, splitState, onAdjustQty }) {
  const cardsWithQty = useMemo(() =>
    cards.map(card => ({ ...card, _totalQty: card._folder_qty || card.qty || 1 }))
  , [cards])

  return (
    <div className={styles.grid}>
      {cardsWithQty.map(card => {
        const sfCard = sfMap?.[getScryfallKey(card)]
        const displayKey = card._displayKey || card.id
        const isSelected = selectMode && selected?.has(displayKey)
        return (
          <CardItem
            key={card.id || card._localId}
            card={card}
            sfCard={sfCard}
            selectMode={selectMode}
            isSelected={isSelected}
            totalQty={card._totalQty}
            onSelect={onSelect}
            onToggleSelect={onToggleSelect}
            onEnterSelectMode={onEnterSelectMode}
            onAdjustQty={onAdjustQty}
            splitState={splitState}
            loading={loading}
          />
        )
      })}
    </div>
  )
}

// ── MoveToDialog ──────────────────────────────────────────────────────────────
const TYPE_TABS = [
  { id: 'binder', noun: 'Binder',   plural: 'Binders',   Icon: BinderIcon },
  { id: 'deck',   noun: 'Deck',     plural: 'Decks',     Icon: DeckIcon },
  { id: 'list',   noun: 'Wishlist', plural: 'Wishlists', Icon: WishlistsIcon },
]

function MoveToDialog({ folders, onMoveToFolder, onCreateFolder, onClose, allowedFolderTypes = ['binder', 'deck'] }) {
  const [destType, setDestType] = useState(allowedFolderTypes[0] || 'binder')
  const [search, setSearch] = useState('')
  const [creating, setCreating] = useState(false)
  const [createName, setCreateName] = useState('')
  const [saving, setSaving] = useState(false)
  const searchRef = useRef(null)
  const createRef = useRef(null)

  useEffect(() => { searchRef.current?.focus() }, [])
  useEffect(() => { if (creating) createRef.current?.focus() }, [creating])

  const visible = useMemo(() =>
    (folders || [])
      .filter(f => f.type === destType && !isGroupFolder(f))
      .filter(f => !search.trim() || f.name.toLowerCase().includes(search.toLowerCase().trim()))
  , [folders, destType, search])

  const switchType = (type) => { setDestType(type); setSearch(''); setCreating(false); setCreateName('') }

  const handleMove = (f) => { onMoveToFolder(f); onClose() }

  const handleCreate = async () => {
    if (!createName.trim() || saving) return
    setSaving(true)
    try {
      await onCreateFolder?.(destType, createName.trim())
    } finally {
      setSaving(false)
    }
  }

  const tabs = TYPE_TABS.filter(tab => allowedFolderTypes.includes(tab.id))
  const activeTab = tabs.find(tab => tab.id === destType) || tabs[0]
  const nounSingular = activeTab?.noun || 'folder'
  const nounPlural = activeTab?.plural || 'folders'
  const DestIcon = activeTab?.Icon || BinderIcon

  return (
    <Modal onClose={onClose} className={styles.moveDialog}>
      <h2 className={styles.moveDialogTitle}>Move to</h2>

      {tabs.length > 1 && (
        <div
          className={styles.detailTabs}
          style={{ '--tab-count': tabs.length, '--tab-index': Math.max(0, tabs.findIndex(t => t.id === destType)) }}
        >
          {tabs.map(tab => (
            <button
              key={tab.id}
              className={`${styles.detailTab}${destType === tab.id ? ' ' + styles.detailTabActive : ''}`}
              onClick={() => switchType(tab.id)}
            >
              {tab.plural}
            </button>
          ))}
        </div>
      )}

      <SearchInput
        ref={searchRef}
        name="move-destination-search"
        className={styles.moveDialogSearch}
        wrapClassName={styles.moveDialogSearchWrap}
        leadingIcon={<SearchIcon size={13} />}
        value={search}
        onChange={e => setSearch(e.target.value)}
        onClear={() => setSearch('')}
        placeholder={`Search ${nounPlural.toLowerCase()}…`}
        aria-label={`Search ${nounPlural.toLowerCase()}`}
      />

      <div className={styles.moveDialogList}>
        {visible.map(f => (
          <button key={f.id} className={styles.moveDialogItem} onClick={() => handleMove(f)}>
            <span className={styles.moveDialogItemIcon} aria-hidden="true"><DestIcon size={14} /></span>
            <span className={styles.moveDialogItemName}>{f.name}</span>
            <span className={styles.moveDialogItemGo} aria-hidden="true"><ChevronRightIcon size={12} /></span>
          </button>
        ))}
        {!visible.length && (
          <div className={styles.moveDialogEmpty}>
            {search.trim() ? `No ${nounPlural.toLowerCase()} match “${search.trim()}”` : `No ${nounPlural.toLowerCase()} yet`}
          </div>
        )}
      </div>

      <div className={styles.moveDialogCreate}>
        {!creating ? (
          <Button variant="secondary" size="sm" block onClick={() => setCreating(true)}>
            <AddIcon size={12} /> Create new {nounSingular.toLowerCase()}
          </Button>
        ) : (
          <div className={styles.moveDialogCreateForm}>
            <Input
              ref={createRef}
              name="move-destination-name"
              className={styles.moveDialogCreateInput}
              value={createName}
              onChange={e => setCreateName(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') handleCreate()
                if (e.key === 'Escape') { setCreating(false); setCreateName('') }
              }}
              placeholder={`New ${nounSingular.toLowerCase()} name…`}
              maxLength={100}
              aria-label={`New ${nounSingular.toLowerCase()} name`}
            />
            <Button size="sm" onClick={handleCreate} disabled={saving || !createName.trim()}>
              {saving ? 'Creating…' : 'Create & Move'}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => { setCreating(false); setCreateName('') }}
              aria-label="Cancel creating a folder"
            >
              <CloseIcon size={13} />
            </Button>
          </div>
        )}
      </div>
    </Modal>
  )
}

// ── BulkActionBar ─────────────────────────────────────────────────────────────
// `onMarkForTrade(forTrade)` is optional: surfaces whose selection is made of
// owned placements pass it, and get a Trade menu that marks the selected copies
// for the Trade Post (or clears them) without moving anything.
export function BulkActionBar({ selected, total, onSelectAll, onDeselectAll, onDelete, onMoveToFolder, folders, onCreateFolder, selectedQty, allowedFolderTypes = ['binder', 'deck'], floatingMobile = false, onMarkForTrade = null }) {
  const [showMoveDialog, setShowMoveDialog] = useState(false)
  const [showDeleteDialog, setShowDeleteDialog] = useState(false)
  const count = selectedQty ?? selected.size

  // Every bottom-anchored floater (toast stack, activity badge, feedback nudge)
  // reserves room for this bar while it is up. This replaces the old
  // `body.has-bulk-bar` class, which only the activity badge knew to look for —
  // the toast stack and the nudge rendered straight through it.
  useBottomBarClearance({
    active: floatingMobile,
    height: BULK_BAR_HEIGHT,
    query: BULK_BAR_QUERY,
  })

  return (
    <div className={`${styles.bulkBar}${floatingMobile ? ` ${styles.bulkBarFloatingMobile}` : ''}`}>
      <div className={styles.bulkLeft}>
        <span className={styles.bulkCount}>{count} {count === 1 ? 'card' : 'cards'} selected</span>
        <button className={styles.bulkLink} onClick={onSelectAll}>Select all {total}</button>
        <button className={styles.bulkLink} onClick={onDeselectAll}>Deselect all</button>
      </div>
      <div className={styles.bulkActions}>
        {onMarkForTrade && (
          <DropdownMenu
            title="Trade"
            portal
            direction="up"
            trigger={({ toggle }) => (
              <button type="button" className={styles.bulkBtn} onClick={toggle}>Trade…</button>
            )}
          >
            {({ close }) => (
              <div className={uiStyles.responsiveMenuList}>
                <button type="button" className={uiStyles.responsiveMenuAction} onClick={() => { onMarkForTrade(true); close() }}>
                  <span>Mark {count} for trade</span>
                </button>
                <button type="button" className={uiStyles.responsiveMenuAction} onClick={() => { onMarkForTrade(false); close() }}>
                  <span>Stop offering {count === 1 ? 'it' : 'them'}</span>
                </button>
              </div>
            )}
          </DropdownMenu>
        )}
        <button className={styles.bulkBtn} onClick={() => setShowMoveDialog(true)}>Move to…</button>
        <button className={`${styles.bulkBtn} ${styles.bulkDelete}`} onClick={() => setShowDeleteDialog(true)}>
          Delete {count}
        </button>
      </div>
      {showMoveDialog && (
        <MoveToDialog
          folders={folders || []}
          onMoveToFolder={onMoveToFolder}
          onCreateFolder={onCreateFolder}
          allowedFolderTypes={allowedFolderTypes}
          onClose={() => setShowMoveDialog(false)}
        />
      )}
      {showDeleteDialog && (
        <Modal onClose={() => setShowDeleteDialog(false)} className={styles.moveDialog}>
          <div>
            <h2 className={styles.moveDialogTitle}>Delete {count} {count === 1 ? 'card' : 'cards'}?</h2>
            <p className={styles.moveDialogBody}>This cannot be undone.</p>
            <div className={styles.moveDialogActions}>
              <Button variant="secondary" size="sm" onClick={() => setShowDeleteDialog(false)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={async () => {
                  setShowDeleteDialog(false)
                  await onDelete?.()
                }}>
                Delete {count}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}

// ── CardDetail ────────────────────────────────────────────────────────────────

// ── Scryfall symbol SVGs ──────────────────────────────────────────────────────
// Scryfall hosts SVGs for every symbol at cards.scryfall.io/card-symbols/{SYM}.svg
// e.g. T.svg, W.svg, 2.svg, X.svg, S.svg (snow), E.svg (energy), PW.svg etc.

function symbolUrl(sym) {
  // Normalize: {W/U} → WU, {2/W} → 2W, {T} → T, etc.
  const s = sym.replace(/[{}]/g, '').replace('/', '')
  return `https://svgs.scryfall.io/card-symbols/${s}.svg`
}

// Single mana/tap symbol rendered as an inline SVG image
function Sym({ sym, size = 16 }) {
  const s = sym.replace(/[{}]/g, '')
  return (
    <img
      src={symbolUrl(sym)}
      alt={`{${s}}`}
      title={`{${s}}`}
      width={size}
      height={size}
      style={{ display: 'inline', verticalAlign: 'middle', marginBottom: 1, flexShrink: 0 }}
      onError={e => {
        // Fall back to text if SVG fails to load
        e.target.style.display = 'none'
        e.target.insertAdjacentText('afterend', `{${s}}`)
      }}
    />
  )
}

// Mana cost row — e.g. {2}{W}{U}
function ManaSymbols({ cost, size = 18 }) {
  if (!cost) return null
  // Handle double-faced separator ' // '
  const sides = cost.split(' // ')
  return (
    <span style={{ display: 'inline-flex', gap: 2, alignItems: 'center', flexWrap: 'wrap' }}>
      {sides.map((side, si) => (
        <span key={si} style={{ display: 'inline-flex', gap: 2, alignItems: 'center' }}>
          {si > 0 && <span style={{ color: 'var(--text-faint)', margin: '0 4px' }}>{'//'}</span>}
          {(side.match(/\{[^}]+\}/g) || []).map((sym, i) => (
            <Sym key={i} sym={sym} size={size} />
          ))}
        </span>
      ))}
    </span>
  )
}

// Oracle text — renders symbols inline, italicises reminder text in (parens)
function OracleText({ text }) {
  if (!text) return <span style={{ color: 'var(--text-faint)', fontStyle: 'italic' }}>—</span>
  const lines = text.split('\n')
  return (
    <div className={styles.oracleText}>
      {lines.map((line, i) => {
        // Split on (reminder text) and {symbols}
        const parts = line.split(/(\([^)]+\)|\{[^}]+\})/)
        return (
          <p key={i}>
            {parts.map((part, j) => {
              if (/^\{[^}]+\}$/.test(part)) return <Sym key={j} sym={part} size={14} />
              if (part.startsWith('(') && part.endsWith(')')) return <em key={j}>{part}</em>
              return <span key={j}>{part}</span>
            })}
          </p>
        )
      })}
    </div>
  )
}

const LEGALITY_FORMATS_ORDERED = [
  ['standard','Standard'], ['pioneer','Pioneer'], ['modern','Modern'],
  ['legacy','Legacy'],     ['vintage','Vintage'], ['commander','Commander'],
  ['oathbreaker','Oathbreaker'], ['pauper','Pauper'], ['paupercommander','Pauper EDH'],
  ['explorer','Explorer'], ['historic','Historic'], ['timeless','Timeless'],
  ['alchemy','Alchemy'],   ['brawl','Brawl'],      ['standardbrawl','Standard Brawl'],
  ['duel','Duel Commander'], ['premodern','Premodern'], ['penny','Penny Dreadful'],
]

const CONDITION_LABELS = {
  near_mint: 'Near Mint', lightly_played: 'Lightly Played',
  moderately_played: 'Moderately Played', heavily_played: 'Heavily Played', damaged: 'Damaged',
}

const LANG_NAMES_FULL = {
  en:'English', de:'German', fr:'French', it:'Italian', es:'Spanish', pt:'Portuguese',
  ja:'Japanese', ko:'Korean', ru:'Russian', zhs:'Simplified Chinese', zht:'Traditional Chinese',
  he:'Hebrew', la:'Latin', grc:'Ancient Greek', ar:'Arabic', sa:'Sanskrit', ph:'Phyrexian',
}

// A Scryfall card object doesn't list the other languages its printing exists
// in — only a multilingual prints search does. One call per printing, cached.
const _printLangCache = {}
async function fetchPrintingLanguages(setCode, collectorNumber) {
  if (!setCode || !collectorNumber) return null
  const key = `${setCode}-${collectorNumber}`
  if (_printLangCache[key]) return _printLangCache[key]
  try {
    const q = encodeURIComponent(`set:${setCode} cn:${collectorNumber}`)
    const res = await fetch(`https://api.scryfall.com/cards/search?q=${q}&unique=prints&include_multilingual=true`)
    if (!res.ok) return null
    const data = await res.json()
    const langs = [...new Set((data.data || []).map(c => c.lang).filter(Boolean))]
    if (!langs.length) return null
    _printLangCache[key] = langs
    return langs
  } catch { return null }
}

// Prefer the exact printing. Suggestions may have only a card name.
const _fullCardCache = {}
const _fullCardInFlight = new Map()

// Concurrent calls for one card share a request: the modal preloads the Prev/
// Next neighbours, and stepping onto one mid-preload must not fetch it twice.
function fetchFullCard(scryfallId, setCode, collectorNumber, name) {
  const cacheKey = scryfallId || (setCode && collectorNumber ? `${setCode}-${collectorNumber}` : name && `name:${name}`)
  if (!cacheKey) return Promise.resolve(null)
  if (_fullCardCache[cacheKey]) return Promise.resolve(_fullCardCache[cacheKey])
  if (_fullCardInFlight.has(cacheKey)) return _fullCardInFlight.get(cacheKey)
  const request = requestFullCard(scryfallId, setCode, collectorNumber, cacheKey, name)
    .finally(() => _fullCardInFlight.delete(cacheKey))
  _fullCardInFlight.set(cacheKey, request)
  return request
}

async function requestFullCard(scryfallId, setCode, collectorNumber, cacheKey, name) {
  try {
    const url = scryfallId
      ? `https://api.scryfall.com/cards/${scryfallId}`
      : setCode && collectorNumber
        ? `https://api.scryfall.com/cards/${setCode}/${collectorNumber}`
        : `https://api.scryfall.com/cards/named?exact=${encodeURIComponent(name)}`
    const res = await fetch(url)
    if (!res.ok) return null
    const data = await res.json()
    _fullCardCache[cacheKey] = data
    if (data.id) _fullCardCache[data.id] = data  // also cache by scryfall id
    return data
  } catch { return null }
}

async function fetchRulings(scryfallId, setCode, collectorNumber) {
  try {
    const url = scryfallId
      ? `https://api.scryfall.com/cards/${scryfallId}/rulings`
      : `https://api.scryfall.com/cards/${setCode}/${collectorNumber}/rulings`
    if (!scryfallId && (!setCode || !collectorNumber)) return []
    const res = await fetch(url)
    if (!res.ok) return []
    return (await res.json()).data || []
  } catch { return [] }
}

export function CardDetail(props) {
  if (!props.card) return null
  return <CardDetailContent {...props} />
}

// Gutter aside: the neighbouring card's art, desaturated, with its button
// beneath. Rendered outside the dialog (see Modal's `sideRails`) and only from
// 1000px up — below that the header stepper takes over. At the ends
// of the list the aside keeps its space but goes invisible, so reaching the
// last card doesn't shift the dialog sideways.
function CardDetailNavAside({ side, peek, disabled, onClick }) {
  const isPrev = side === 'prev'
  const label = `${isPrev ? 'Previous' : 'Next'} card${peek?.name ? `: ${peek.name}` : ''}`
  // The whole column is the control — the thumbnail lights up on hover, so it
  // has to be clickable too. The pill below is a span wearing the Button
  // primitive's classes (a real button can't nest inside a button), and the
  // outer element carries no chrome of its own.
  return (
    <button
      type="button"
      className={`${styles.detailNavAside}${disabled ? ' ' + styles.detailNavAsideEmpty : ''}`}
      onClick={onClick}
      disabled={disabled}
      aria-hidden={disabled || undefined}
      aria-label={label}
      title={label}
    >
      <span className={styles.detailNavThumb}>
        {peek?.image
          ? <img className={styles.detailNavThumbImg} src={peek.image} alt="" loading="lazy" />
          : <span className={styles.detailNavThumbFallback}>{peek?.name || ''}</span>}
      </span>
      <span className={`${uiStyles.btn} ${uiStyles.sm} ${uiStyles.secondary} ${styles.detailNavAsideBtn}`}>
        {isPrev
          ? <><ChevronLeftIcon size={13} /> Prev</>
          : <>Next <ChevronRightIcon size={13} /></>}
      </span>
    </button>
  )
}

// `navIndex` / `navTotal` / `onNavigate` drive the Prev/Next stepper: the caller
// owns the browse order (whatever its grid is actually showing) and swaps the
// `card` prop, so the modal never remounts and never has to know how the list
// was built. Omitting `onNavigate` hides the stepper entirely. `navPrev` /
// `navNext` are optional `{ name, image }` previews for the desktop rails.
function CardDetailContent({ card, sfCard, onClose, onDelete, deleteQty = null, folders, priceSource = 'cardmarket_trend', onSave, currentFolderId = null, currentFolderType = null, readOnly = false, readOnlyDefaultTab = 'prices', actions = null, navIndex = -1, navTotal = 0, onNavigate = null, navPrev = null, navNext = null }) {
  const navigate = useNavigate()
  const [zoomed, setZoomed] = useState(false)
  const scrollRef = useRef(null)
  const printsRequest = useRef(null)
  const [activeTab, setActiveTab] = useState(readOnly ? readOnlyDefaultTab : 'collection')

  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prev }
  }, [])

  // Everything fetched per printing is tagged with the printing it belongs
  // to, so after a Prev/Next step nothing from the previous card is ever
  // rendered against the new one (it used to be, for a frame or more, and a
  // late image load could even put the previous card's art back).
  const printKey = card.scryfall_id || (card.set_code && card.collector_number
    ? `${card.set_code}/${card.collector_number}` : `name:${card.name}`)
  const [fullState, setFullState] = useState({ key: null, data: null })
  const fullCard = fullState.key === printKey ? fullState.data : null
  const loadingFull = fullState.key !== printKey
  const [faceState, setFaceState] = useState({ key: printKey, face: 0 })
  const face = faceState.key === printKey ? faceState.face : 0
  const setFace = update => setFaceState(prev => {
    const current = prev.key === printKey ? prev.face : 0
    return { key: printKey, face: typeof update === 'function' ? update(current) : update }
  })
  const [rulings, setRulings] = useState(null)

  const [editQty, setEditQty] = useState(
    currentFolderId && card._folder_qty != null ? card._folder_qty : card.qty
  )
  const [editFoil, setEditFoil] = useState(card.foil)
  const [editCondition, setEditCondition] = useState(card.condition || 'near_mint')
  const [editLanguage, setEditLanguage] = useState(card.language || 'en')
  const [editBuyPrice, setEditBuyPrice] = useState(parseFloat(card.purchase_price) || 0)
  const [buyPriceInput, setBuyPriceInput] = useState(
    parseFloat(card.purchase_price) > 0 ? String(parseFloat(card.purchase_price)) : ''
  )
  const [printLanguages, setPrintLanguages] = useState(null)
  const [printings, setPrintings] = useState(null)
  const [loadingPrintings, setLoadingPrintings] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [flipPhase, setFlipPhase] = useState('idle')
  const flipTimers = useRef([])

  // One image URL per face, decided up front. It used to start on the cached
  // 'normal' image and swap to the fetched 'large' one, so every open and
  // every step showed the artwork two or three times over. The cached entry
  // can name the large image itself (card_prints stores the normal URL and the
  // size is derivable), so this rarely waits on the Scryfall fetch.
  const img = cardDetailImageUrl(sfCard, face)
    || cardDetailImageUrl(fullCard, face)
    || getImageUri(fullCard || sfCard, 'large')
    || null
  const [loadedImg, setLoadedImg] = useState(null)
  useEffect(() => {
    if (!img) return
    let cancelled = false
    const image = new Image()
    const done = () => { if (!cancelled) setLoadedImg(img) }
    image.src = img
    // decode() rather than onload, so the first paint doesn't stall on decoding
    // a 672x936 JPEG either. It rejects on a broken image, which also counts
    // as done: the <img> then shows its own broken state rather than nothing.
    if (typeof image.decode === 'function') image.decode().then(done, done)
    else { image.onload = done; image.onerror = done }
    return () => { cancelled = true }
  }, [img])

  useEffect(() => () => {
    flipTimers.current.forEach(clearTimeout)
    printsRequest.current?.abort()
  }, [])
  // Prev/Next swaps the `card` prop in place instead of remounting (so the
  // active tab survives the step), which means every piece of per-card state
  // has to be re-derived here. Keyed on the card's identity rather than the
  // object: a save replaces the object with the same card and must not reset
  // the form under the user.
  const cardIdentity = card._displayKey || card.id || `${printKey}|${card.foil ? 1 : 0}`
  const isFirstCard = useRef(true)
  useEffect(() => {
    if (isFirstCard.current) { isFirstCard.current = false; return }
    flipTimers.current.forEach(clearTimeout)
    flipTimers.current = []
    setFlipPhase('idle')
    setEditQty(currentFolderId && card._folder_qty != null ? card._folder_qty : card.qty)
    setEditFoil(card.foil)
    setEditCondition(card.condition || 'near_mint')
    setEditLanguage(card.language || 'en')
    setEditBuyPrice(parseFloat(card.purchase_price) || 0)
    setBuyPriceInput(parseFloat(card.purchase_price) > 0 ? String(parseFloat(card.purchase_price)) : '')
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    printsRequest.current?.abort()
    setZoomed(false)
    setPrintings(null)
    setLoadingPrintings(false)
    setSaved(false)
    setSaveError('')
  }, [cardIdentity])  // eslint-disable-line react-hooks/exhaustive-deps

  const canPrev = !!onNavigate && navIndex > 0
  const canNext = !!onNavigate && navIndex >= 0 && navIndex < navTotal - 1
  const showNav = !!onNavigate && navIndex >= 0 && navTotal > 1

  // Direction of travel, recorded when the step is requested so the incoming
  // card can slide in from the side it came from. The dialog itself never
  // moves — only the artwork and card text cross-fade across.
  const [stepDir, setStepDir] = useState(0)
  const step = useCallback(delta => {
    // Guarded for the keyboard path — the buttons are already disabled at the
    // ends, and animating a step that can't happen reads as a glitch.
    if (delta < 0 ? !canPrev : !canNext) return
    setStepDir(delta)
    onNavigate?.(delta)
  }, [onNavigate, canPrev, canNext])

  // ← / → step through the list. Ignored while a field has focus so the arrow
  // keys keep working inside the Edit tab's number inputs and the printing menu.
  useEffect(() => {
    if (!onNavigate || zoomed) return
    const onKeyDown = e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return
      const el = document.activeElement
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return
      e.preventDefault()
      step(e.key === 'ArrowLeft' ? -1 : 1)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onNavigate, step, zoomed])

  useEffect(() => {
    setRulings(null)
    let cancelled = false
    fetchFullCard(card.scryfall_id, card.set_code, card.collector_number, card.name).then(data => {
      if (!cancelled) setFullState({ key: printKey, data })
    })
    return () => { cancelled = true }
  }, [printKey])  // eslint-disable-line react-hooks/exhaustive-deps -- printKey is built from the printing or fallback name
  // The artwork and the card text are revealed together, once both the full
  // card and its image are in, so a step lands as one change rather than text
  // and art each re-rendering two or three times. HERO_WAIT_MS bounds the wait:
  // past it the hero shows what it has and the rest fills in.
  const [timedOutKey, setTimedOutKey] = useState(null)
  useEffect(() => {
    const timer = setTimeout(() => setTimedOutKey(cardIdentity), HERO_WAIT_MS)
    return () => clearTimeout(timer)
  }, [cardIdentity])
  const heroReady = (!loadingFull && (!img || loadedImg === img)) || timedOutKey === cardIdentity
  // Latched per card: flipping to a face whose image is still loading must not
  // hide the whole hero again.
  const [revealedKey, setRevealedKey] = useState(null)
  if (heroReady && revealedKey !== cardIdentity) setRevealedKey(cardIdentity)
  const revealed = heroReady || revealedKey === cardIdentity

  // Warm the neighbours once this card is showing, so the next step usually
  // finds its data and image already cached and lands immediately.
  const prevPreload = navPrev?.preload || null
  const nextPreload = navNext?.preload || null
  const preloadKey = [prevPreload, nextPreload]
    .map(p => (p ? `${p.scryfall_id || ''}|${p.set_code || ''}|${p.collector_number || ''}|${p.image || ''}` : ''))
    .join('~')
  useEffect(() => {
    if (!revealed) return
    for (const p of [nextPreload, prevPreload]) {
      if (!p) continue
      if (p.scryfall_id || (p.set_code && p.collector_number)) {
        fetchFullCard(p.scryfall_id, p.set_code, p.collector_number)
      }
      if (p.image) new Image().src = p.image
    }
  }, [revealed, preloadKey])  // eslint-disable-line react-hooks/exhaustive-deps -- preloadKey covers both preloads

  // The back face's art, so Flip Face doesn't flip onto an empty frame.
  const backImg = revealed && Array.isArray(fullCard?.card_faces) && fullCard.card_faces.length > 1
    ? (cardDetailImageUrl(sfCard, 1) || cardDetailImageUrl(fullCard, 1))
    : null
  useEffect(() => {
    if (backImg) new Image().src = backImg
  }, [backImg])

  const rulingId = card.scryfall_id || fullCard?.id
  const waitingForRulingId = !rulingId && !(card.set_code && card.collector_number) && loadingFull
  useEffect(() => {
    if (activeTab !== 'rulings' || rulings !== null || waitingForRulingId) return
    let cancelled = false
    fetchRulings(rulingId, card.set_code, card.collector_number).then(data => {
      if (!cancelled) setRulings(data)
    })
    return () => { cancelled = true }
  }, [activeTab, rulingId, card.set_code, card.collector_number, waitingForRulingId, rulings])
  // Tagged with the printing it describes, so a result for the previous card is
  // never read as this one's (and no reset-setState in the effect body).
  const langKey = `${card.set_code}-${card.collector_number}`
  useEffect(() => {
    if (readOnly || activeTab !== 'collection') return
    let cancelled = false
    fetchPrintingLanguages(card.set_code, card.collector_number)
      .then(langs => { if (!cancelled) setPrintLanguages({ key: `${card.set_code}-${card.collector_number}`, langs }) })
    return () => { cancelled = true }
  }, [readOnly, activeTab, card.set_code, card.collector_number])

  // Offer only the languages this printing was actually released in. The stored
  // language is always kept in the list so an existing value can never silently
  // disappear; a failed/empty lookup falls back to the full list.
  const languageOptions = useMemo(() => {
    const langs = printLanguages?.key === langKey ? printLanguages.langs : null
    const codes = langs
      ? [...new Set([...langs, editLanguage])]
      : Object.keys(LANG_NAMES_FULL)
    const order = Object.keys(LANG_NAMES_FULL)
    return codes
      .sort((a, b) => {
        const ia = order.indexOf(a), ib = order.indexOf(b)
        return (ia === -1 ? order.length : ia) - (ib === -1 ? order.length : ib)
      })
      .map(code => [code, LANG_NAMES_FULL[code] || code.toUpperCase()])
  }, [printLanguages, langKey, editLanguage])

  const fc = fullCard || sfCard || {}
  const setName = fc.set_name || sfCard?.set_name || ''
  const setCode = (card.set_code || fc.set || '').toUpperCase()
  const attractionLights = formatAttractionLights(card, fc)
  // Split and Adventure cards share a single image. Only a physical reverse
  // face changes the title, rules and stats when the card is turned over.
  const faces = fc.card_faces?.length ? fc.card_faces : null
  const hasFaces = faces?.length > 1 && !!cardDetailImageUrl(fc, 1)
  const displayFace = hasFaces ? (faces[face] || fc) : fc
  const displayName = displayFace.name || card.name
  const typeLine = displayFace.type_line || fc.type_line || sfCard?.type_line || ''
  const manaCost = displayFace.mana_cost ?? faces?.map(f => f.mana_cost).filter(Boolean).join(' // ')
  const oracleText = displayFace.oracle_text
  const flavorText = displayFace.flavor_text
  const ptVal = (faces && !hasFaces ? faces : [displayFace])
    .filter(f => f.power != null).map(f => `${f.power}/${f.toughness}`).join(' // ')
  const statItems = [
    fc.cmc != null && { label: 'Mana Value', val: fc.cmc },
    ptVal && { label: 'Power / Toughness', val: ptVal },
    displayFace.loyalty != null && { label: 'Loyalty', val: displayFace.loyalty },
    displayFace.defense != null && { label: 'Defense', val: displayFace.defense },
    fc.color_identity?.length > 0 && { label: 'Identity', val: <ManaSymbols cost={fc.color_identity.map(c => `{${c}}`).join('')} size={14} /> },
    attractionLights && { label: 'Lights', val: attractionLights },
    { label: 'Language', val: LANG_NAMES_FULL[card.language || 'en'] || (card.language || 'en').toUpperCase() },
    card.foil && { label: 'Finish', val: 'Foil' },
    card.misprint && { label: 'Misprint', val: 'Yes' },
    card.altered && { label: 'Altered', val: 'Yes' },
  ].filter(Boolean)
  const currentFolders = folders?.filter(Boolean) || []
  const scopedFolderType = currentFolderType || currentFolders[0]?.type || null
  const displayQty = currentFolderId && card._folder_qty != null ? card._folder_qty : (card.qty || 1)
  const deleteCount = deleteQty ?? displayQty
  const hasFoilVersion = card.foil ||
    fullCard?.finishes?.includes('foil') ||
    fullCard?.prices?.eur_foil != null ||
    fullCard?.prices?.usd_foil != null

  // A live Scryfall fetch only knows Scryfall's marketplaces. Card Kingdom,
  // Cardsphere and the buylist live in our card_prices overlay, so they are
  // kept underneath the live numbers, but only while both describe the same
  // printing (fullCard follows the edited printing, sfCard the stored one).
  const overlayPrices = fullCard && sfCard?.id && fullCard.id === sfCard.id ? sfCard.prices : null
  const livePrices = fullCard ? { ...(overlayPrices || {}), ...(fullCard.prices || {}) } : sfCard?.prices
  const liveSfCard = fullCard ? { ...sfCard, prices: livePrices } : sfCard
  const pricesAreLive = !!fullCard
  const scryPrice = getPrice(liveSfCard, card.foil, { price_source: priceSource })
  const buyPrice = editBuyPrice > 0 ? editBuyPrice : (parseFloat(card.purchase_price) || null)
  const price = scryPrice ?? buyPrice
  const priceIsBuyFallback = scryPrice == null && buyPrice != null
  const totalPrice = price != null ? price * displayQty : null
  const fmtOwned = v => formatPrice(v, priceSource)

  const eurPrice = getPrice(liveSfCard, card.foil, { price_source: 'cardmarket_trend' })
  const pl = eurPrice != null && editBuyPrice > 0 ? (eurPrice - editBuyPrice) * displayQty : null
  const plPct = eurPrice != null && editBuyPrice > 0 ? ((eurPrice - editBuyPrice) / editBuyPrice) * 100 : null

  const handleFlip = () => {
    if (flipPhase !== 'idle' || !hasFaces) return
    setFlipPhase('out')
    const t1 = setTimeout(() => {
      setFace(prev => (prev + 1) % faces.length)
      setFlipPhase('in')
      const t2 = setTimeout(() => setFlipPhase('idle'), 200)
      flipTimers.current.push(t2)
    }, 200)
    flipTimers.current.push(t1)
  }

  // Commits on blur/Enter. The field is always live now, so blur fires on every
  // tab-through — bail out when the value didn't actually change.
  const saveBuyPrice = async () => {
    const parsed = parseFloat(buyPriceInput)
    const val = !isNaN(parsed) && parsed >= 0 ? parsed : 0
    if (val === editBuyPrice) return
    setEditBuyPrice(val)
    const { error } = await sb.from('cards').update({ purchase_price: val }).eq('id', card.id)
    if (!error) {
      const updatedCard = { ...card, purchase_price: val }
      await putCards([updatedCard])
      onSave?.(updatedCard)
    }
  }

  // foil / language / condition are identity columns on the owned row, exactly
  // like the printing — see handleChangePrinting. Editing them from a tile that
  // represents one placement must not restamp every copy of the card.
  const identityChanged = (
    !!editFoil !== !!card.foil ||
    (editCondition || null) !== (card.condition || null) ||
    (editLanguage || null) !== (card.language || null)
  )

  const handleSave = async () => {
    setSaving(true)
    setSaveError('')
    let folderQty = card._folder_qty
    let ownedQty

    // Quantity first, identity second. Each step is self-consistent on its own,
    // so a failure between them leaves qty matching its placements rather than
    // a half-applied split.
    if (currentFolderId && card._folder_qty != null) {
      const table = scopedFolderType === 'deck' ? 'deck_allocations' : 'folder_cards'
      const key = scopedFolderType === 'deck' ? 'deck_id' : 'folder_id'
      const { error: folderError } = await sb.from(table)
        .update({ qty: editQty })
        .eq(key, currentFolderId)
        .eq('card_id', card.id)
      if (folderError) {
        setSaveError(folderError.message)
        setSaving(false)
        return
      }
      folderQty = editQty
      ownedQty = Math.max(0, (card.qty || 0) - (card._folder_qty || 0) + editQty)

      const { error: cardError } = await sb.from('cards').update({ qty: ownedQty }).eq('id', card.id)
      if (cardError) {
        setSaveError(cardError.message)
        setSaving(false)
        return
      }
    } else {
      const { error } = await sb.from('cards').update({ qty: editQty }).eq('id', card.id)
      if (error) {
        setSaveError(error.message)
        setSaving(false)
        return
      }
      ownedQty = editQty
    }

    if (identityChanged) {
      const { data, error } = await sb.rpc('change_owned_card_identity', {
        p_card_id: card.id,
        p_new_print_id: null,
        p_foil: editFoil,
        p_language: editLanguage,
        p_condition: editCondition,
        p_folder_id: currentFolderId || null,
        p_qty: null,
      })
      if (error) {
        setSaveError(changePrintingErrorMessage(error))
        setSaving(false)
        return
      }
      if (data?.split) {
        // These copies now live on a different owned row — nothing local to
        // patch, and the open modal is describing a card that moved.
        await invalidateOwnedCollectionQueries(queryClient, card.user_id, { includeCards: true })
        setSaving(false)
        onClose?.()
        return
      }
    }

    const updatedCard = {
      ...card,
      qty: ownedQty,
      foil: editFoil,
      condition: editCondition,
      language: editLanguage,
      ...(folderQty != null ? { _folder_qty: folderQty } : {}),
    }
    await putCards([updatedCard])
    onSave?.(updatedCard)
    setSaved(true)
    setTimeout(() => setSaved(false), 2500)
    setSaving(false)
  }

  const loadPrintings = async () => {
    if (printings || loadingPrintings) return
    const uri = fc.prints_search_uri
    if (!uri) return
    const request = new AbortController()
    printsRequest.current = request
    setLoadingPrintings(true)
    try {
      const sep = uri.includes('?') ? '&' : '?'
      const res = await fetch(uri + sep + 'order=released&unique=prints', { signal: request.signal })
      if (res.ok) {
        const data = await res.json()
        if (!request.signal.aborted) setPrintings(data.data || [])
      }
    } catch {}
    if (!request.signal.aborted) setLoadingPrintings(false)
  }
  const handleChangePrinting = async (newPrint) => {
    setSaving(true)
    setSaveError('')
    try {
      const printMap = await ensureCardPrints([newPrint])
      const enriched = withCardPrint({
        name: newPrint.name || card.name,
        set_code: newPrint.set,
        collector_number: newPrint.collector_number,
        scryfall_id: newPrint.id,
      }, getCardPrint(printMap, newPrint))
      if (!enriched.card_print_id) throw new Error('Could not resolve that printing.')

      // Scoped to the location this card was opened from. One `cards` row can
      // be placed in several folders, and the collection grid shows one tile
      // per placement — so re-pointing the row here used to change the printing
      // of every copy everywhere. The RPC splits the row instead: only the
      // copies in this folder move. It runs server-side because the change
      // spans cards + folder_cards/deck_allocations and `cards.qty` must stay
      // equal to the sum of its placements even if a step fails.
      const { data, error } = await sb.rpc('change_owned_card_identity', {
        p_card_id: card.id,
        p_new_print_id: enriched.card_print_id,
        p_foil: null,
        p_language: null,
        p_condition: null,
        p_folder_id: currentFolderId || null,
        p_qty: null,
      })
      if (error) throw error

      if (data?.split) {
        // The copies now live on a different (possibly brand-new) owned row, so
        // there is nothing local to patch — refetch cards and placements.
        await invalidateOwnedCollectionQueries(queryClient, card.user_id, { includeCards: true })
      } else {
        // Whole row re-pointed in place: patch it locally for an instant redraw.
        const updatedCard = { ...card, ...enriched }
        await putCards([updatedCard])
        onSave?.(updatedCard)
      }
      onClose?.()
    } catch (err) {
      setSaveError(changePrintingErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const rules = (
    <div className={styles.rules}>
      {(oracleText || faces?.some(f => f.oracle_text)) && <h3 className="sr-only">Oracle text</h3>}
      {faces && !hasFaces ? (
        faces.map((singleFace, i) => (
          <div key={i} className={styles.faceBlock}>
            {faces.length > 1 && <div className={styles.faceTitle}>{singleFace.name}</div>}
            {singleFace.type_line && <div className={styles.faceType}>{singleFace.type_line}</div>}
            {singleFace.oracle_text && <OracleText text={singleFace.oracle_text} />}
            {singleFace.flavor_text && <p className={styles.flavorText}>{singleFace.flavor_text}</p>}
          </div>
        ))
      ) : (
        <>
          {oracleText && <OracleText text={oracleText} />}
          {flavorText && <p className={styles.flavorText}>{flavorText}</p>}
        </>
      )}
      {!oracleText && !faces && loadingFull && <div className={styles.oracleEmpty}>Loading card text…</div>}

      {statItems.length > 0 && (
        <div className={styles.statLine}>
          {statItems.map((s, i) => (
            <span key={i} className={styles.statChip}>
              <span className={styles.statChipLabel}>{s.label}</span>
              <span className={styles.statChipVal}>{s.val}</span>
            </span>
          ))}
        </div>
      )}

      {(fc.scryfall_uri || fc.related_uris || fc.purchase_uris) && (
        <div className={styles.detailLinks}>
          {fc.scryfall_uri && <a href={fc.scryfall_uri} target="_blank" rel="noreferrer" className={styles.detailLink}>Scryfall →</a>}
          {fc.related_uris?.gatherer && <a href={fc.related_uris.gatherer} target="_blank" rel="noreferrer" className={styles.detailLinkMuted}>Gatherer →</a>}
          {fc.purchase_uris?.tcgplayer && <a href={fc.purchase_uris.tcgplayer} target="_blank" rel="noreferrer" className={styles.detailLinkTcg}>TCGPlayer →</a>}
          {fc.purchase_uris?.cardmarket && <a href={fc.purchase_uris.cardmarket} target="_blank" rel="noreferrer" className={styles.detailLinkMarket}>Cardmarket →</a>}
        </div>
      )}
    </div>
  )
  const tabs = [
    ...(!readOnly ? [{ id: 'collection', label: 'Edit' }, { id: 'rules', label: 'Rules' }] : []),
    { id: 'prices', label: 'Prices' },
    { id: 'rulings', label: 'Rulings' },
    { id: 'legality', label: 'Legality' },
  ]

  return (
    <CardDetailFrame
      name={displayName}
      label={readOnly ? 'Card details' : 'Collection'}
      artwork={displayFace.image_uris?.art_crop || fc.image_uris?.art_crop || sfCard?.image_uris?.art_crop}
      image={img}
      onClose={onClose}
      scrollRef={scrollRef}
      sideRails={showNav ? {
        before: <CardDetailNavAside side="prev" peek={navPrev} disabled={!canPrev} onClick={() => step(-1)} />,
        after:  <CardDetailNavAside side="next" peek={navNext} disabled={!canNext} onClick={() => step(1)} />,
      } : null}
      navigation={showNav && (
        <div className={styles.detailNavRow}>
          <Button
            variant="ghost"
            size="sm"
            icon
            className={styles.detailNavStepBtn}
            onClick={() => step(-1)}
            disabled={!canPrev}
            aria-label="Previous card (←)"
            title="Previous card (←)"
          >
            <ChevronLeftIcon size={14} />
          </Button>
          <span className={styles.detailNavCount}>{navIndex + 1} / {navTotal}</span>
          <Button
            variant="ghost"
            size="sm"
            icon
            className={styles.detailNavStepBtn}
            onClick={() => step(1)}
            disabled={!canNext}
            aria-label="Next card (→)"
            title="Next card (→)"
          >
            <ChevronRightIcon size={14} />
          </Button>
        </div>
      )}
      footer={(
        <>
          {activeTab === 'collection' && (
            <div className={styles.editActionRow}>
              <div className={styles.editSaveRow}>
                <button className={fantasy.primary} onClick={handleSave} disabled={saving || saved}>
                  <CheckIcon size={15} />
                  {saved ? 'Saved' : saving ? 'Saving…' : 'Save Changes'}
                </button>
                {saveError && <span role="alert" className={styles.detailError}>{saveError}</span>}
              </div>
              {onDelete && (
                <button className={`${fantasy.action} ${styles.detailDelete}`} onClick={onDelete}>
                  <DeleteIcon size={15} />
                  Delete {deleteCount} Card{deleteCount === 1 ? '' : 's'}
                </button>
              )}
            </div>
          )}
          {actions && <div className={styles.detailContextActions}>{actions}</div>}
          {zoomed && img && <CardLightbox image={img} name={displayName} onClose={() => setZoomed(false)} />}
        </>
      )}
    >
      {/* Keyed on the card so a step remounts the hero and replays the
          slide-in; `both` fill keeps the finished state until the class goes. */}
      <div
        key={cardIdentity}
        className={`${styles.detailHero}${!revealed ? ' ' + styles.detailHeroPending : stepDir === 1 ? ' ' + styles.detailHeroStepNext : stepDir === -1 ? ' ' + styles.detailHeroStepPrev : ''}`}
        onAnimationEnd={e => { if (e.target === e.currentTarget) setStepDir(0) }}
      >
        <div className={styles.detailArtCol}>
          <button type="button" className={styles.detailArtWrap} disabled={!img}
            aria-label={`Enlarge ${displayName}`} onClick={() => setZoomed(true)}>
            {img
              ? <img
                  className={`${styles.detailCardImg} ${flipPhase === 'out' ? styles.cardFlipOut : flipPhase === 'in' ? styles.cardFlipIn : ''}`}
                  src={img}
                  alt={displayName}
                />
              : <div className={styles.imgPlaceholder}>{card.name}</div>}
            {img && <span className={styles.zoomHint} aria-hidden="true"><SearchIcon size={15} /></span>}
          </button>
          {hasFaces && (
            <button
              className={fantasy.action}
              title={`Show ${faces[(face + 1) % faces.length].name}`}
              onClick={handleFlip}
              disabled={flipPhase !== 'idle'}
            >
              Flip Face
            </button>
          )}
        </div>

        <div className={styles.detailSummary}>
          <div className={styles.detailHeader}>
            <h2 className={styles.detailName}>{displayName}</h2>
            {manaCost && <ManaSymbols cost={manaCost} />}
          </div>
          <div className={styles.detailType}>{typeLine}</div>

          {/* Separators are drawn by CSS on every span after the first, so a
              missing field can't leave a dangling bullet. */}
          <div className={styles.detailMetaLine}>
            <span>
              {setCode
                // Every set Scryfall knows has a page at /sets/<code>, released
                // or not, so the name always leads to the whole set.
                ? <Link to={`/sets/${setCode.toLowerCase()}`} className={styles.detailSetLink} title={`See every card in ${setName || setCode}`}>{setName || setCode}</Link>
                : setName}
            </span>
            {setName && setCode && <span>{setCode}</span>}
            {(card.collector_number || fc.collector_number) && <span>#{card.collector_number || fc.collector_number}</span>}
            {(displayFace.artist || fc.artist) && <span>{displayFace.artist || fc.artist}</span>}
            {card.added_at && <span>Added {new Date(card.added_at).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' })}</span>}
          </div>

          <div className={styles.detailPriceRow}>
            {fc.rarity && <span className={styles.detailStatBadge}>{fc.rarity}</span>}
            <div className={styles.detailPriceMain}>
              {price != null ? fmtOwned(price) : '-'}
              {displayQty > 1 && price != null && (
                <span className={styles.detailPriceMeta}>x {displayQty} = {fmtOwned(totalPrice)}</span>
              )}
            </div>
            {priceIsBuyFallback
              ? <span className={styles.detailStatusPill}>Buy price</span>
              : pricesAreLive
                ? <span className={`${styles.detailStatusPill} ${styles.detailStatusLive}`}>Live price</span>
                : loadingFull
                  ? <span className={styles.detailLoadingNote}>Fetching live price...</span>
                  : null}
          </div>
        </div>

        <div className={styles.detailBody}>
          {readOnly && rules}
          {/* The sliding underline is a ::after on the bar; it needs to know how
              many tabs there are and which one is live. */}
          <div
            className={styles.detailTabs}
            style={{ '--tab-count': tabs.length, '--tab-index': Math.max(0, tabs.findIndex(t => t.id === activeTab)) }}
          >
            {tabs.map(t => (
              <button
                key={t.id}
                aria-pressed={activeTab === t.id}
                className={`${styles.detailTab}${activeTab === t.id ? ' ' + styles.detailTabActive : ''}`}
                onClick={() => setActiveTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          {loadingFull && activeTab !== 'collection' && <div className={styles.detailLoadingNote}>Loading card data…</div>}
          {activeTab === 'rules' && rules}

          {activeTab === 'legality' && (
            <div className={`${styles.detailSection} ${styles.tabContentBox}`}>
              <div className={styles.legalityGrid}>
                {LEGALITY_FORMATS_ORDERED.map(([fmtKey, label]) => {
                  const status = fc.legalities?.[fmtKey]
                  if (!status) return null
                  const legal = status === 'legal'
                  const restricted = status === 'restricted'
                  const banned = status === 'banned'
                  const color = legal ? 'var(--green)' : restricted ? 'var(--gilt)' : banned ? 'var(--red)' : 'var(--text-dim)'
                  return (
                    <div key={fmtKey} className={styles.legalityRow} style={{ '--status-color': color }}>
                      <span className={styles.legalityFormat}>{label}</span>
                      <span className={styles.legalityStatus}>
                        {legal ? 'Legal' : restricted ? 'Restricted' : banned ? 'Banned' : 'Not legal'}
                      </span>
                    </div>
                  )
                }).filter(Boolean)}
              </div>
            </div>
          )}

          {activeTab === 'prices' && (
            <div className={`${styles.detailSection} ${styles.tabContentBox}`}>
              <div className={styles.priceSectionHead}>
                <span className={styles.priceSectionLabel}>Today across marketplaces</span>
                {pricesAreLive && <span className={`${styles.detailStatusPill} ${styles.detailStatusLive}`}>Fetched live from Scryfall</span>}
              </div>
              <div className={styles.pricesGrid}>
                {[
                  ['€', livePrices?.eur,             'Cardmarket',              fc.purchase_uris?.cardmarket],
                  ['€', livePrices?.eur_foil,        'Cardmarket foil',         fc.purchase_uris?.cardmarket],
                  ['$', livePrices?.usd,             'TCGPlayer',               fc.purchase_uris?.tcgplayer],
                  ['$', livePrices?.usd_foil,        'TCGPlayer foil',          fc.purchase_uris?.tcgplayer],
                  ['$', livePrices?.usd_etched,      'TCGPlayer etched foil',   fc.purchase_uris?.tcgplayer],
                  ['$', livePrices?.usd_ck,          'Card Kingdom',            null],
                  ['$', livePrices?.usd_ck_foil,     'Card Kingdom foil',       null],
                  ['$', livePrices?.usd_cs,          'Cardsphere',              null],
                  ['$', livePrices?.usd_cs_foil,     'Cardsphere foil',         null],
                  ['$', livePrices?.usd_ck_buy,      'Card Kingdom buys at',    null],
                  ['$', livePrices?.usd_ck_buy_foil, 'Card Kingdom buys foil',  null],
                  ['',  livePrices?.tix,             'Cardhoarder (MTGO)',      fc.purchase_uris?.cardhoarder],
                ].map(([symbol, val, label, href]) => {
                  if (!val) return null
                  const each = parseFloat(val)
                  const money = v => (symbol ? `${symbol}${v.toFixed(2)}` : `${v.toFixed(2)} tix`)
                  const body = (
                    <>
                      <div className={styles.priceDetailLabel}>{label}</div>
                      <div className={styles.priceDetailVal} style={{ color: 'var(--green)' }}>
                        {money(each)}
                      </div>
                      {displayQty > 1 && (
                        <div className={styles.priceDetailSub}>
                          {money(each * displayQty)} for {displayQty}
                        </div>
                      )}
                    </>
                  )
                  return href
                    ? <a key={label} href={href} target="_blank" rel="noreferrer" className={styles.priceDetailBlock}>{body}</a>
                    : <div key={label} className={styles.priceDetailBlock}>{body}</div>
                })}
              </div>
              <p className={styles.priceNote}>
                {displayQty > 1
                  ? 'Price for one copy, with the total for all your copies underneath.'
                  : 'Price for one copy.'}
                {(livePrices?.usd_ck || livePrices?.usd_cs || livePrices?.usd_ck_buy) &&
                  ' Card Kingdom prices come from MTGJSON and run a day behind.'}
              </p>

              {card.purchase_price > 0 && (
                <div className={styles.detailSubsection}>
                  <div className={styles.priceSectionHead}>
                    <span className={styles.priceSectionLabel}>
                      {displayQty > 1 ? `Your ${displayQty} copies` : 'Your copy'}
                    </span>
                  </div>
                  <div className={styles.detailInfoRow}>
                    <span className={styles.detailInfoLabel}>You paid</span>
                    <span className={styles.detailInfoVal}>
                      €{(parseFloat(card.purchase_price) * displayQty).toFixed(2)}
                      {displayQty > 1 && (
                        <span className={styles.inlineMuted}>
                          €{parseFloat(card.purchase_price).toFixed(2)} each
                        </span>
                      )}
                    </span>
                  </div>
                  {eurPrice != null && (
                    <div className={styles.detailInfoRow}>
                      <span className={styles.detailInfoLabel}>Worth now</span>
                      <span className={styles.detailInfoVal}>
                        €{(eurPrice * displayQty).toFixed(2)}
                        {displayQty > 1 && (
                          <span className={styles.inlineMuted}>€{eurPrice.toFixed(2)} each</span>
                        )}
                      </span>
                    </div>
                  )}
                  {pl != null && (
                    <div className={styles.detailInfoRow}>
                      {/* "P&L" meant nothing to anyone who had not met the term.
                          The row now says which direction it went, and the note
                          below says what it is measured against. */}
                      <span className={styles.detailInfoLabel}>{pl >= 0 ? 'Gain' : 'Loss'}</span>
                      <span
                        className={styles.detailInfoVal}
                        style={{ color: pl >= 0 ? 'var(--green)' : 'var(--red-bright)', fontWeight: 600 }}
                      >
                        {pl >= 0 ? '+' : '−'}€{Math.abs(pl).toFixed(2)}
                        {plPct != null && (
                          <span className={styles.inlineMuted}>
                            {plPct >= 0 ? '+' : '−'}{Math.abs(plPct).toFixed(1)}%
                          </span>
                        )}
                      </span>
                    </div>
                  )}
                  {/* Always EUR/Cardmarket, even for someone whose price source
                      is TCGplayer — every P&L surface in the app is hardcoded to
                      it. Saying so beats letting the number quietly disagree
                      with the price shown above. */}
                  <p className={styles.priceNote}>
                    Compared with the current Cardmarket price in EUR, which DeckLoom uses
                    for profit and loss everywhere.
                  </p>
                </div>
              )}

              {buyLinksForCard(fc).length > 0 && (
                <div className={styles.detailSubsection}>
                  <div className={styles.priceSectionLabel}>Buy from</div>
                  <div className={styles.purchaseLinks}>
                    {buyLinksForCard(fc).map(link => (
                      <a key={link.id} href={link.url} target="_blank" rel="noreferrer" className={styles.purchaseLink}>
                        {link.label}
                      </a>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === 'rulings' && (
            <div className={`${styles.detailSection} ${styles.tabContentBox}`}>
              {rulings === null ? (
                <div className={styles.oracleEmpty}>Loading rulings...</div>
              ) : rulings.length === 0 ? (
                <div className={styles.oracleEmpty}>No rulings for this card.</div>
              ) : (
                <div className={styles.rulingsList}>
                  {rulings.map((r, i) => (
                    <div key={i} className={styles.ruling}>
                      <div className={styles.rulingDate}>{new Date(r.published_at).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' })}</div>
                      <div className={styles.rulingText}>{r.comment}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'collection' && (
            <div className={`${styles.detailSection} ${styles.tabContentBox}`}>
              {currentFolders.length > 0 && (
                <div className={styles.detailSubsection}>
                  <div>
                    <div className={styles.locationSubLabel}>Current location</div>
                    <div className={styles.folderPills}>
                      {currentFolders.map((f, i) => {
                        const path = f.type === 'deck' ? '/decks' : f.type === 'binder' ? '/binders' : '/lists'
                        const dest = f.id ? `${path}?folder=${f.id}` : path
                        return (
                          <button key={i} onClick={() => { onClose?.(); navigate(dest) }} className={`${uiStyles.btn} ${uiStyles.sm} ${styles.folderChip}`}>
                            <FolderTypeIcon type={f.type} size={11} />{f.name} →
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>
              )}
              <div className={styles.editControlsGrid}>
                <div className={styles.editGroupCard}>
                  <div className={styles.editControlRow}>
                    <div className={styles.editField}>
                      <span className={styles.editLabel}>Quantity</span>
                      <div className={styles.qtyEditor}>
                        <button className={styles.qtyBtn} aria-label="Decrease quantity" onClick={() => setEditQty(q => Math.max(1, q - 1))}>−</button>
                        <input className={styles.qtyInput} type="number" min="1" aria-label="Quantity" name="card-detail-quantity" value={editQty} onChange={e => setEditQty(Math.max(1, parseInt(e.target.value) || 1))} />
                        <button className={styles.qtyBtn} aria-label="Increase quantity" onClick={() => setEditQty(q => q + 1)}>+</button>
                      </div>
                    </div>
                    <div className={styles.editField}>
                      <span className={styles.editLabel}>Condition</span>
                      {/* portal: the modal clips overflow, so an inline panel gets cut off */}
                      <Select className={styles.editControl} portal value={editCondition} onChange={e => setEditCondition(e.target.value)}>
                        {Object.entries(CONDITION_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                      </Select>
                    </div>
                    {hasFoilVersion && (
                      <div className={styles.editField}>
                        <span className={styles.editLabel}>Foil</span>
                        <button className={`${styles.foilSwitch}${editFoil ? ' ' + styles.foilSwitchOn : ''}`} role="switch" aria-label="Foil" aria-checked={!!editFoil} onClick={() => setEditFoil(v => !v)}>
                          <span className={styles.foilSwitchKnob} />
                        </button>
                      </div>
                    )}
                    <div className={styles.editField}>
                      <span className={styles.editLabel}>Language</span>
                      <Select className={styles.editControl} portal value={editLanguage} onChange={e => setEditLanguage(e.target.value)}>
                        {languageOptions.map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                      </Select>
                    </div>

                    <div className={styles.editField}>
                      <span className={styles.editLabel}>Buy Price (EUR)</span>
                      <input type="number" min="0" step="0.01" aria-label="Buy price (EUR)" name="card-detail-buy-price" value={buyPriceInput}
                        className={`${styles.buyPriceInput} ${styles.editControl}`}
                        onChange={e => setBuyPriceInput(e.target.value)}
                        onBlur={saveBuyPrice}
                        onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
                        placeholder="0.00" />
                    </div>

                    {fc.prints_search_uri && (
                      <div className={styles.editField}>
                        <span className={styles.editLabel}>Printing</span>
                        <DropdownMenu
                          title="Select Printing"
                          align="left"
                          panelClassName={styles.printingsMenuPanel}
                          onOpenChange={open => { if (open) loadPrintings() }}
                          portal
                          trigger={({ open, toggle }) => (
                            // Borrows the Select shell: it opens a picker, so it should
                            // read as the same kind of control as Condition/Language.
                            <button
                              className={`${uiStyles.select} ${open ? uiStyles.selectOpen : ''} ${styles.editControl}`}
                              onClick={toggle}
                              aria-haspopup="menu"
                              aria-expanded={open}
                            >
                              <span className={uiStyles.selectLabel}>Change Printing</span>
                              <span className={uiStyles.selectChevron}><FilterChevron open={open} /></span>
                            </button>
                          )}
                        >
                          {({ close }) => (
                            <div className={styles.printingImgGrid}>
                              {loadingPrintings ? (
                                <div className={styles.printingImgLoading}>Loading printings…</div>
                              ) : printings?.map((p, i) => (
                                <button
                                  key={i}
                                  className={`${styles.printingCard}${p.id === card.scryfall_id ? ' ' + styles.printingCardActive : ''}`}
                                  onClick={() => { handleChangePrinting(p); close() }}
                                >
                                  <div className={styles.printingCardImgWrap}>
                                    {p.image_uris?.normal || p.image_uris?.small ? (
                                      <CardImg className={styles.printingCardImg} url={p.image_uris.normal || p.image_uris.small} width={PRINTING_TILE_W} alt={p.name} loading="lazy" />
                                    ) : (
                                      <div className={styles.printingCardImgPlaceholder}>?</div>
                                    )}
                                  </div>
                                  <div className={styles.printingCardLabel}>
                                    <span className={styles.printingCardSet}>{p.set_name}</span>
                                    <span className={styles.printingCardMeta}>{(p.set || '').toUpperCase()} #{p.collector_number}{formatAttractionLights(p) ? ` · Lights ${formatAttractionLights(p)}` : ''}{p.lang && p.lang !== 'en' ? ` · ${p.lang.toUpperCase()}` : ''}</span>
                                  </div>
                                </button>
                              ))}
                            </div>
                          )}
                        </DropdownMenu>
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <p className={styles.editNote}>
                Buy price saves when you leave the field.{fc.prints_search_uri && ' Choosing a printing saves it immediately.'}
              </p>
            </div>
          )}
        </div>
      </div>
    </CardDetailFrame>
  )
}



// ── FilterBar + applyFilterSort ───────────────────────────────────────────────

const COLORS = [
  { id: 'W', symbol: 'W', title: 'White',      bg: '#f5f0d8', fg: '#5a4a00' },
  { id: 'U', symbol: 'U', title: 'Blue',       bg: '#1a4a8a', fg: '#c0d8f8' },
  { id: 'B', symbol: 'B', title: 'Black',      bg: '#1a1a2a', fg: '#c0b8d8' },
  { id: 'R', symbol: 'R', title: 'Red',        bg: '#8a2010', fg: '#f8c0a0' },
  { id: 'G', symbol: 'G', title: 'Green',      bg: '#1a5a2a', fg: '#a0d8a0' },
  { id: 'C', symbol: '◇', title: 'Colorless',  bg: '#3a3838', fg: '#c8c0a8' },
  { id: 'M', symbol: '★', title: 'Multicolor', bg: '#6a5010', fg: '#f8d878' },
]

const COLOR_SYMBOL_IDS = new Set(['W', 'U', 'B', 'R', 'G', 'C'])

const RARITIES = RARITY_META

const CONDITIONS = [
  { id: 'near_mint',         label: 'NM',  title: 'Near Mint' },
  { id: 'lightly_played',    label: 'LP',  title: 'Lightly Played' },
  { id: 'moderately_played', label: 'MP',  title: 'Moderately Played' },
  { id: 'heavily_played',    label: 'HP',  title: 'Heavily Played' },
  { id: 'damaged',           label: 'DMG', title: 'Damaged' },
]

const LANG_NAMES = {
  en: 'English', de: 'German', fr: 'French', it: 'Italian',
  es: 'Spanish', pt: 'Portuguese', ja: 'Japanese', ko: 'Korean',
  ru: 'Russian', zhs: 'Simp. Chinese', zht: 'Trad. Chinese',
  he: 'Hebrew', la: 'Latin', grc: 'Ancient Greek', ar: 'Arabic', sa: 'Sanskrit', ph: 'Phyrexian',
}

const LEGALITY_FORMATS = [
  ['standard','Standard'], ['pioneer','Pioneer'], ['modern','Modern'],
  ['legacy','Legacy'],     ['vintage','Vintage'], ['commander','Commander'],
  ['pauper','Pauper'],     ['explorer','Explorer'], ['historic','Historic'],
  ['brawl','Brawl'],
]

const SPECIAL_OPTS = [
  { id: 'altered',  label: 'Altered' },
  { id: 'misprint', label: 'Misprint' },
  { id: 'for_trade', label: 'For trade' },
]

export const EMPTY_FILTERS = {
  foil:       'all',
  colors:     [], colorMode: 'identity',
  rarity:     [],
  typeLine:   [],       // type/subtype tags (autocomplete from Scryfall catalog)
  oracleText: '',       // free text
  artist:     '',       // free text
  folderName: '',
  conditions: [],
  languages:  [],
  sets:       [],
  formats:    [],
  // Mana value range with operator
  cmcOp:   'any', cmcMin: '', cmcMax: '',
  // Power/Toughness
  powerOp: 'any', powerVal: '',
  toughOp: 'any', toughVal: '',
  // Price range
  priceMin: '', priceMax: '',
  // Number of colors
  colorCountMin: 0, colorCountMax: 5,
  quantity: 'any',
  specials: [],
  location: 'all',
}

const LOOKUP_HIDDEN_FILTERS = new Set(['conditions', 'languages', 'quantity', 'location', 'folderName', 'specials', 'price'])
// Binder/deck browsers are already scoped to a single folder, so the Location
// filter (and its folder-name text input) is meaningless there — hide it.
const FOLDER_HIDDEN_FILTERS = new Set(['location', 'folderName'])
const WISHLIST_HIDDEN_FILTERS = new Set(['conditions', 'languages', 'location', 'folderName', 'specials'])
const MODE_HIDDEN_FILTERS = { lookup: LOOKUP_HIDDEN_FILTERS, folder: FOLDER_HIDDEN_FILTERS, wishlist: WISHLIST_HIDDEN_FILTERS }

export function countActive(f, hiddenFilters = new Set()) {
  return [
    !hiddenFilters.has('foil') && f.foil !== 'all' ? 1 : 0,
    f.colors.length,
    f.rarity.length,
    (Array.isArray(f.typeLine) ? f.typeLine.length : (f.typeLine ? 1 : 0)),
    f.oracleText ? 1 : 0,
    f.artist     ? 1 : 0,
    !hiddenFilters.has('folderName') && f.folderName ? 1 : 0,
    !hiddenFilters.has('conditions') ? f.conditions.length : 0,
    !hiddenFilters.has('languages') ? f.languages.length : 0,
    f.sets.length,
    f.formats.length,
    f.cmcOp !== 'any' ? 1 : 0,
    f.powerOp !== 'any' ? 1 : 0,
    f.toughOp !== 'any' ? 1 : 0,
    !hiddenFilters.has('price') && (f.priceMin || f.priceMax) ? 1 : 0,
    (f.colorCountMin > 0 || f.colorCountMax < 5) ? 1 : 0,
    !hiddenFilters.has('quantity') && f.quantity !== 'any' ? 1 : 0,
    !hiddenFilters.has('specials') ? f.specials.length : 0,
    !hiddenFilters.has('location') && f.location !== 'all' ? 1 : 0,
  ].reduce((a, b) => a + b, 0)
}

function toggle(arr, val) {
  return arr.includes(val) ? arr.filter(x => x !== val) : [...arr, val]
}

// ── Sub-components ────────────────────────────────────────────────────────────

function Chip({ active, onClick, children, style }) {
  return (
    <button onClick={onClick}
      className={`${styles.chip}${active ? ' ' + styles.chipActive : ''}`}
      style={style}
    >{children}</button>
  )
}

function FilterSection({ label, children, fullWidth, hidden = false }) {
  if (hidden) return null
  return (
    <div className={styles.fsection} style={fullWidth ? { gridColumn: '1 / -1' } : {}}>
      <div className={styles.fsectionLabel}>{label}</div>
      <div className={styles.fsectionBody}>{children}</div>
    </div>
  )
}

function TextFilter({ value, onChange, placeholder, name = 'text-filter' }) {
  return (
    <input
      name={name}
      className={styles.textFilter}
      value={value}
      onChange={e => onChange(e.target.value)}
      placeholder={placeholder}
    />
  )
}

// Operator + value(s) control
// ops: 'any' | '=' | '<' | '<=' | '>' | '>=' | 'between' | 'in'
export const OPS = [
  { id: 'any',     label: 'Any' },
  { id: '=',       label: '=' },
  { id: '<',       label: '<' },
  { id: '<=',      label: '≤' },
  { id: '>',       label: '>' },
  { id: '>=',      label: '≥' },
  { id: 'between', label: 'Range' },
  { id: 'in',      label: 'In list' },
]

export function NumericFilter({ opKey, valKey, val2Key, filters, set }) {
  const op = filters[opKey] || 'any'
  return (
    <div className={styles.numericFilter}>
      <div className={styles.chips} style={{ marginBottom: 6 }}>
        {OPS.map(o => (
          <Chip key={o.id} active={op === o.id} onClick={() => set(opKey, o.id)}
            style={{ padding: '3px 8px', fontSize: '0.78rem' }}>
            {o.label}
          </Chip>
        ))}
      </div>
      {op !== 'any' && (
        <div className={styles.rangeRow}>
          {op === 'in' ? (
            <input className={styles.rangeInput} type="text"
              name={valKey}
              placeholder="e.g. 1, 2, 3"
              style={{ width: '100%' }}
              value={filters[valKey] || ''}
              onChange={e => set(valKey, e.target.value)} />
          ) : (
            <>
              <input className={styles.rangeInput} type="number" min="0" step="1"
                name={valKey}
                placeholder={op === 'between' ? 'Min' : 'Value'}
                value={filters[valKey] || ''}
                onChange={e => set(valKey, e.target.value)} />
              {op === 'between' && <>
                <span className={styles.rangeSep}>—</span>
                <input className={styles.rangeInput} type="number" min="0" step="1"
                  name={val2Key}
                  placeholder="Max"
                  value={filters[val2Key] || ''}
                  onChange={e => set(val2Key, e.target.value)} />
              </>}
            </>
          )}
        </div>
      )}
    </div>
  )
}

// ── Scryfall type catalog (fetched once, cached) ─────────────────────────────
let _typeCatalog = null
async function loadTypeCatalog() {
  if (_typeCatalog) return _typeCatalog
  const endpoints = [
    { url: 'https://api.scryfall.com/catalog/supertypes',         category: 'Supertype'    },
    { url: 'https://api.scryfall.com/catalog/card-types',         category: 'Type'         },
    { url: 'https://api.scryfall.com/catalog/artifact-types',     category: 'Artifact'     },
    { url: 'https://api.scryfall.com/catalog/creature-types',     category: 'Creature'     },
    { url: 'https://api.scryfall.com/catalog/enchantment-types',  category: 'Enchantment'  },
    { url: 'https://api.scryfall.com/catalog/land-types',         category: 'Land'         },
    { url: 'https://api.scryfall.com/catalog/planeswalker-types', category: 'Planeswalker' },
    { url: 'https://api.scryfall.com/catalog/spell-types',        category: 'Spell'        },
  ]
  const results = await Promise.allSettled(
    endpoints.map(e => fetch(e.url).then(r => r.json()).then(d => ({ types: d.data || [], category: e.category })))
  )
  const combined = []
  const seen = new Set()
  for (const r of results) {
    if (r.status !== 'fulfilled') continue
    for (const t of r.value.types) {
      if (!seen.has(t)) {
        seen.add(t)
        combined.push({ name: t, category: r.value.category })
      }
    }
  }
  combined.sort((a, b) => a.name.localeCompare(b.name))
  _typeCatalog = combined
  return combined
}

// ── Type line tag filter ──────────────────────────────────────────────────────
export function TypeLineFilter({ selected, onChange, name = 'type-line-filter' }) {
  const [query,   setQuery]   = useState('')
  const [open,    setOpen]    = useState(false)
  const [catalog, setCatalog] = useState([])
  const ref = useRef(null)

  useEffect(() => { loadTypeCatalog().then(setCatalog).catch(() => {}) }, [])

  useEffect(() => {
    const handler = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  const visible = query.trim()
    ? catalog.filter(t => t.name.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 25)
    : []

  const addType = name => {
    if (!selected.includes(name)) onChange([...selected, name])
    setQuery(''); setOpen(false)
  }

  return (
    <div className={styles.setDropWrap} ref={ref}>
      {selected.length > 0 && (
        <div className={styles.setTags}>
          {selected.map(t => (
            <span key={t} className={styles.setTag}>
              {t}
              <button className={styles.setTagRemove}
                onClick={() => onChange(selected.filter(x => x !== t))}><CloseIcon size={13} /></button>
            </span>
          ))}
          <button className={styles.setTagClearAll} onClick={() => onChange([])}>Clear</button>
        </div>
      )}
      <input
        name={name}
        className={styles.setSearchInput}
        placeholder={selected.length ? 'Add another type…' : 'e.g. Creature, Human, Legendary…'}
        value={query}
        onChange={e => { setQuery(e.target.value); setOpen(true) }}
        onFocus={() => { if (query.trim()) setOpen(true) }}
      />
      {open && visible.length > 0 && (
        <DropdownPanel className={styles.setDropList}>
          {visible.map(t => {
            const active = selected.includes(t.name)
            return (
              <div key={t.name}
                className={`${styles.setDropItem}${active ? ' ' + styles.setDropItemActive : ''}`}
                onMouseDown={e => { e.preventDefault(); addType(t.name) }}
              >
                <span className={styles.setDropName}>{t.name}</span>
                <span className={styles.setDropCode} style={{ marginLeft: 'auto', fontSize: '0.7rem' }}>{t.category}</span>
                {active && <span className={styles.setDropCheck}><CheckIcon size={12} /></span>}
              </div>
            )
          })}
        </DropdownPanel>
      )}
    </div>
  )
}

// ── Set dropdown ──────────────────────────────────────────────────────────────
function SetDropdown({ sets, selected, onChange }) {
  const [query, setQuery] = useState('')
  const [open, setOpen]   = useState(false)
  const ref               = useRef(null)

  useEffect(() => {
    const handler = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  const visible = query
    ? sets.filter(s =>
        s.name.toLowerCase().includes(query.toLowerCase()) ||
        s.code.toLowerCase().includes(query.toLowerCase())
      )
    : sets

  const toggleSet = (code) => onChange(selected.includes(code) ? selected.filter(x => x !== code) : [...selected, code])
  const selectedSets = sets.filter(s => selected.includes(s.code))

  return (
    <div className={styles.setDropWrap} ref={ref}>
      {selectedSets.length > 0 && (
        <div className={styles.setTags}>
          {selectedSets.map(s => (
            <span key={s.code} className={styles.setTag}>
              <span style={{ opacity: 0.6, fontSize: '0.68rem', marginRight: 3, fontFamily: 'monospace' }}>{s.code.toUpperCase()}</span>
              {s.name}
              <button className={styles.setTagRemove} onClick={() => toggleSet(s.code)}><CloseIcon size={13} /></button>
            </span>
          ))}
          <button className={styles.setTagClearAll} onClick={() => onChange([])}>Clear</button>
        </div>
      )}
      <input
        name="set-filter-search"
        className={styles.setSearchInput}
        placeholder={selected.length ? 'Add more sets…' : 'Type set name or code…'}
        value={query}
        onChange={e => { setQuery(e.target.value); setOpen(true) }}
        onFocus={() => setOpen(true)}
      />
      {open && (
        <DropdownPanel className={styles.setDropList}>
          {visible.length === 0
            ? <div className={styles.setDropEmpty}>No sets match "{query}"</div>
            : visible.map(s => {
                const active = selected.includes(s.code)
                return (
                  <div key={s.code}
                    className={`${styles.setDropItem}${active ? ' ' + styles.setDropItemActive : ''}`}
                    onMouseDown={e => { e.preventDefault(); toggleSet(s.code) }}
                  >
                    <span className={styles.setDropCode}>{s.code.toUpperCase()}</span>
                    <span className={styles.setDropName}>{s.name}</span>
                    {active && <span className={styles.setDropCheck}><CheckIcon size={12} /></span>}
                  </div>
                )
              })
          }
        </DropdownPanel>
      )}
    </div>
  )
}

// ── FilterBar ─────────────────────────────────────────────────────────────────
function FilterChevron({ open = false }) {
  return (
    <svg
      className={`${styles.filterChevron}${open ? ` ${styles.filterChevronOpen}` : ''}`}
      width="10"
      height="10"
      viewBox="0 0 10 10"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="2,3 5,6.5 8,3" />
    </svg>
  )
}

export function FilterBar({
  search, setSearch, sort, setSort,
  filters, setFilters,
  extra, selectMode, onToggleSelectMode,
  sets = [], languages = [],
  mode = 'collection',
  onSearchSubmit,
  onSearchKeyDown,
  // Called with an example query picked from the syntax help; defaults to
  // just filling the search box.
  onSyntaxPick,
  hideActionsMobile = false,
  hideSortFilterMobile = false,
  filterOpen: controlledOpen,
  onFilterOpenChange,
}) {
  const [internalOpen, setInternalOpen] = useState(false)
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen
  const setOpen = onFilterOpenChange ?? setInternalOpen
  const hiddenFilters = MODE_HIDDEN_FILTERS[mode] ?? new Set()
  const activeCount = countActive(filters, hiddenFilters)
  const set = (key, val) => setFilters(f => ({ ...f, [key]: val }))
  const clear = () => setFilters({ ...EMPTY_FILTERS })
  // Order convention: Name first (the universal entry point), then numeric
  // sorts paired asc/desc with the most-useful direction first (Price ↓ to
  // see expensive cards, Mana Value ↑ to walk the curve), then categorical,
  // then quantity, then date last.
  const sortOptions = [
    ['name', 'Name A→Z'],
    ['name_desc', 'Name Z→A'],
    ['price_desc', 'Price ↓'],
    ['price_asc', 'Price ↑'],
    ['pl_desc', 'P&L ↓'],
    ['pl_asc', 'P&L ↑'],
    ['cmc_asc', 'Mana Value ↑'],
    ['cmc_desc', 'Mana Value ↓'],
    ['rarity', 'Rarity'],
    ['set', 'Set'],
    ['qty', 'Quantity'],
    ['added', 'Recently Added'],
  ]
  const hiddenSorts = mode === 'lookup'
    ? new Set(['pl_desc', 'pl_asc', 'qty', 'added'])
    : mode === 'wishlist'
      ? new Set(['pl_desc', 'pl_asc'])
      : new Set()
  const visibleSortOptions = sortOptions.filter(([value]) => !hiddenSorts.has(value))
  // Owned-card filters evaluate syntax locally and can't answer every Scryfall
  // keyword — say which terms were dropped rather than silently widening the
  // result. (Lookup mode sends the query to Scryfall, which reports its own.)
  const syntaxNotice = useMemo(() => {
    if (mode === 'lookup' || !hasSearchSyntax(search)) return null
    const { ignored, errors } = parseSearchQuery(search)
    const parts = []
    if (errors.length) parts.push(`Couldn't read ${errors.join(', ')}`)
    if (ignored.length) parts.push(`Not available for your cards, ignored: ${ignored.join(', ')}`)
    return parts.length ? parts.join('. ') : null
  }, [mode, search])
  return (
    <div className={styles.filterWrap}>
      <div className={styles.filterBar}>
        <div className={styles.searchRow}>
          <SearchInput className={styles.searchInput} wrapClassName={styles.searchInputWrap}
            aria-label={mode === 'lookup' ? 'Look up cards by name or search syntax' : 'Search cards or sets'}
            placeholder={mode === 'lookup' ? 'Name or t:creature…' : 'Search cards or sets…'}
            leadingIcon={<SearchIcon size={14} />}
            name="card-search"
            value={search} onChange={e => setSearch(e.target.value)}
            onClear={() => setSearch('')}
            onKeyDown={e => {
              onSearchKeyDown?.(e)
              if (e.defaultPrevented) return
              if (e.key === 'Enter') {
                e.preventDefault()
                onSearchSubmit?.()
              }
            }} />
          <SearchSyntaxHelp
            context={mode === 'lookup' ? 'scryfall' : 'collection'}
            className={styles.syntaxHelpBtn}
            onPick={onSyntaxPick || setSearch}
          />
        </div>
        <div className={`${styles.filterSortGroup}${hideSortFilterMobile ? ' ' + styles.filterSortGroupHideMobile : ''}`}>
          <select className={styles.filterSelect} name="card-sort" value={sort} onChange={e => setSort(e.target.value)}>
            {visibleSortOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <DropdownMenu
            title="Sort Cards"
            options={visibleSortOptions} value={sort} onChange={setSort}
            align="left"
            wrapClassName={styles.filterSortMobile}
            trigger={({ open, toggle }) => (
              <DropdownTrigger className={styles.filterSortBtn} open={open} toggle={toggle} icon={SortIcon} label="Sort" aria-label="Sort cards" />
            )}
          />
          <button
            type="button"
            className={`${styles.filterToggle}${open ? ' ' + styles.filterToggleOpen : ''}${activeCount ? ' ' + styles.filterToggleActive : ''}`}
            onClick={() => setOpen(!open)}
            aria-expanded={open}
          >
            <FilterIcon size={13} />
            <span>{activeCount > 0 ? `Filters (${activeCount})` : 'Filters'}</span>
            <FilterChevron open={open} />
          </button>
        </div>
        <div className={`${styles.filterBarActions}${hideActionsMobile ? ' ' + styles.filterBarActionsHideMobile : ''}`}>
          {extra}
          {onToggleSelectMode && (
            <button type="button" className={`${styles.selectModeBtn}${selectMode ? ' ' + styles.selectModeActive : ''}`}
              onClick={onToggleSelectMode} aria-pressed={selectMode}><CheckIcon size={12} /> {selectMode ? 'Selecting' : 'Select'}</button>
          )}
        </div>
      </div>

      {syntaxNotice && (
        <div className={styles.syntaxNotice} role="status">{syntaxNotice}</div>
      )}

      {open && (
        <div className={styles.filterBackdrop} onClick={() => setOpen(false)} />
      )}
      {open && (
        <div className={styles.filterPanel}>
          <div className={styles.filterSheetHeader}>
            <span className={styles.filterSheetTitle}>Filters{activeCount > 0 ? ` (${activeCount})` : ''}</span>
            <div className={styles.filterSheetHeaderActions}>
              {activeCount > 0 && (
                <button className={styles.filterSheetClear} onClick={clear}>Clear all</button>
              )}
              <button className={styles.filterSheetClose} onClick={() => setOpen(false)}>
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <line x1="3" y1="3" x2="11" y2="11" /><line x1="11" y1="3" x2="3" y2="11" />
                </svg>
              </button>
            </div>
          </div>
          <div className={styles.filterSheetBody}>
          <div className={styles.filterGrid}>

            {/* Printing / Foil */}
            <FilterSection label="Printing">
              <div className={styles.chips}>
                {[['all','All'],['foil','Foil'],['nonfoil','Non-foil'],['etched','Etched']].map(([v,l]) => (
                  <Chip key={v} active={filters.foil === v} onClick={() => set('foil', v)}>{l}</Chip>
                ))}
              </div>
            </FilterSection>

            {/* Condition */}
            <FilterSection label="Condition" hidden={hiddenFilters.has('conditions')}>
              <div className={styles.chips}>
                {CONDITIONS.map(c => (
                  <Chip key={c.id} active={filters.conditions.includes(c.id)}
                    onClick={() => set('conditions', toggle(filters.conditions, c.id))}>
                    <span title={c.title}>{c.label}</span>
                  </Chip>
                ))}
              </div>
            </FilterSection>

            {/* Color */}
            <FilterSection label="Colors" fullWidth>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 16px', alignItems: 'flex-start' }}>
                <div>
                  <div className={styles.fsectionSubLabel}>Color identity</div>
                  <div className={styles.chips}>
                    {COLORS.map(c => (
                      <Chip key={c.id}
                        active={filters.colors.includes(c.id)}
                        onClick={() => set('colors', toggle(filters.colors, c.id))}
                        style={filters.colors.includes(c.id) ? { background: c.bg, borderColor: c.fg, color: c.fg, minWidth: 28, textAlign: 'center' } : { minWidth: 28, textAlign: 'center' }}
                      >
                        <span title={c.title}>
                          {COLOR_SYMBOL_IDS.has(c.id) ? (
                            <img
                              src={symbolUrl(c.id)}
                              alt={c.title}
                              style={{ width: 18, height: 18, pointerEvents: 'none', verticalAlign: 'middle' }}
                            />
                          ) : c.symbol}
                        </span>
                      </Chip>
                    ))}
                  </div>
                </div>
                {filters.colors.some(x => ['W','U','B','R','G'].includes(x)) && (
                  <div>
                    <div className={styles.fsectionSubLabel}>Match mode</div>
                    <div className={styles.chips}>
                      {[['identity','Color identity'],['including','Including'],['exact','Exactly these']].map(([v,l]) => (
                        <Chip key={v} active={filters.colorMode === v} onClick={() => set('colorMode', v)}
                          style={{ fontSize: '0.75rem' }}>{l}</Chip>
                      ))}
                    </div>
                  </div>
                )}
                <div>
                  <div className={styles.fsectionSubLabel}>Number of colors</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className={styles.rangeLabel}>Min</span>
                    <Select className={styles.miniSelect} value={filters.colorCountMin}
                      onChange={e => set('colorCountMin', parseInt(e.target.value))} title="Select minimum colors">
                      {[0,1,2,3,4,5].map(n => <option key={n} value={n}>{n}</option>)}
                    </Select>
                    <span className={styles.rangeLabel}>Max</span>
                    <Select className={styles.miniSelect} value={filters.colorCountMax}
                      onChange={e => set('colorCountMax', parseInt(e.target.value))} title="Select maximum colors">
                      {[0,1,2,3,4,5].map(n => <option key={n} value={n}>{n}</option>)}
                    </Select>
                  </div>
                </div>
              </div>
            </FilterSection>

            {/* Rarity */}
            <FilterSection label="Rarity">
              <div className={styles.chips}>
                {RARITIES.map(r => (
                  <Chip key={r.id} active={filters.rarity.includes(r.id)}
                    onClick={() => set('rarity', toggle(filters.rarity, r.id))}
                    style={filters.rarity.includes(r.id) ? { borderColor: r.color, color: r.color } : {}}>
                    {r.label}
                  </Chip>
                ))}
              </div>
            </FilterSection>

            {/* Type line — autocomplete tags */}
            <FilterSection label="Type Line" fullWidth>
              <TypeLineFilter
                selected={Array.isArray(filters.typeLine) ? filters.typeLine : []}
                onChange={v => set('typeLine', v)}
                name="type-line-filter"
              />
            </FilterSection>

            {/* Oracle text */}
            <FilterSection label="Oracle Text">
              <TextFilter value={filters.oracleText} onChange={v => set('oracleText', v)}
                name="oracle-text-filter"
                placeholder="e.g. flying, draw a card" />
            </FilterSection>

            {/* Mana value */}
            <FilterSection label="Mana Value">
              <NumericFilter opKey="cmcOp" valKey="cmcMin" val2Key="cmcMax" filters={filters} set={set} />
            </FilterSection>

            {/* Power */}
            <FilterSection label="Power">
              <NumericFilter opKey="powerOp" valKey="powerVal" val2Key="powerVal2" filters={filters} set={set} />
            </FilterSection>

            {/* Toughness */}
            <FilterSection label="Toughness">
              <NumericFilter opKey="toughOp" valKey="toughVal" val2Key="toughVal2" filters={filters} set={set} />
            </FilterSection>

            {/* Price */}
            <FilterSection label="Price" hidden={hiddenFilters.has('price')}>
              <div className={styles.rangeRow}>
                <span className={styles.rangeLabel}>Min</span>
                <input className={styles.rangeInput} type="number" min="0" step="0.01"
                  name="price-min"
                  placeholder="0.00" value={filters.priceMin}
                  onChange={e => set('priceMin', e.target.value)} />
                <span className={styles.rangeSep}>—</span>
                <span className={styles.rangeLabel}>Max</span>
                <input className={styles.rangeInput} type="number" min="0" step="0.01"
                  name="price-max"
                  placeholder="∞" value={filters.priceMax}
                  onChange={e => set('priceMax', e.target.value)} />
              </div>
            </FilterSection>

            {/* Artist */}
            <FilterSection label="Artist">
              <TextFilter value={filters.artist} onChange={v => set('artist', v)}
                name="artist-filter"
                placeholder="Artist name…" />
            </FilterSection>

            {/* Format legality */}
            <FilterSection label="Format Legal" fullWidth>
              <div className={styles.chips}>
                {LEGALITY_FORMATS.map(([id, label]) => (
                  <Chip key={id} active={filters.formats.includes(id)}
                    onClick={() => set('formats', toggle(filters.formats, id))}>
                    {label}
                  </Chip>
                ))}
              </div>
            </FilterSection>

            {/* Language */}
            {!hiddenFilters.has('languages') && languages.length > 1 && (
              <FilterSection label="Language">
                <div className={styles.chips}>
                  {languages.map(l => (
                    <Chip key={l} active={filters.languages.includes(l)}
                      onClick={() => set('languages', toggle(filters.languages, l))}>
                      {LANG_NAMES[l] || l.toUpperCase()}
                    </Chip>
                  ))}
                </div>
              </FilterSection>
            )}

            {/* Quantity */}
            <FilterSection label="Quantity" hidden={hiddenFilters.has('quantity')}>
              <div className={styles.chips}>
                {[['any','Any'],['dupes','Duplicates (qty > 1)'],['single','Singles (qty = 1)']].map(([v,l]) => (
                  <Chip key={v} active={filters.quantity === v} onClick={() => set('quantity', v)}>{l}</Chip>
                ))}
              </div>
            </FilterSection>

            {/* Location */}
            <FilterSection label="Location" hidden={hiddenFilters.has('location')}>
              <div className={styles.chips}>
                {[['all','Any'],['binder','In a binder'],['deck','In a deck']].map(([v,l]) => (
                  <Chip key={v} active={filters.location === v} onClick={() => set('location', v)}>{l}</Chip>
                ))}
              </div>
              <div style={{ marginTop: 10 }}>
                <TextFilter value={filters.folderName} onChange={v => set('folderName', v)}
                  name="folder-name-filter"
                  placeholder="Binder or deck name…" />
              </div>
            </FilterSection>

            {/* Special */}
            <FilterSection label="Special" hidden={hiddenFilters.has('specials')}>
              <div className={styles.chips}>
                {SPECIAL_OPTS.map(s => (
                  <Chip key={s.id} active={filters.specials.includes(s.id)}
                    onClick={() => set('specials', toggle(filters.specials, s.id))}>
                    {s.label}
                  </Chip>
                ))}
              </div>
            </FilterSection>

            {/* Set — full width */}
            {sets.length > 0 && (
              <FilterSection label="Set" fullWidth>
                <SetDropdown sets={sets} selected={filters.sets}
                  onChange={v => set('sets', v)} />
              </FilterSection>
            )}

          </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ── applyFilterSort ───────────────────────────────────────────────────────────
export function applyFilterSort(cards, sfMap, search, sort, filters = {}, cardFolderMap = {}) {
  return applyFilterSortCore(cards, sfMap, {
    search, sort, filters, cardFolderMap,
    strictPrice: false,
    useFolderQty: true,
  })
}
