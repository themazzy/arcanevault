import { useState, useEffect, useRef, useCallback } from 'react'
import { CheckIcon, CloseIcon } from '../icons'
import { sb } from '../lib/supabase'
import { putCards } from '../lib/db'
import { Modal, Button, ConfirmModal, ErrorBox, ResponsiveMenu, SearchInput } from './UI'
import { useSettings } from './SettingsContext'
import { withNewDeckVisibility } from '../lib/newDeckVisibility'
import { getPrice, formatPrice, getPriceSource } from '../lib/scryfall'
import { ensureCardPrints, getCardPrint, withCardPrint } from '../lib/cardPrints'
import { toOwnedCardRow, toListItemRow, mergeNonNull, buildOwnedCardUpsertRows } from '../lib/deckBuilderWrites'
import { removeAcquiredFromWishlists } from '../lib/wishlistSync'
import { searchCardNames, fetchPrintingsByName, MIN_NAME_SEARCH_LENGTH } from '../lib/cardSearch'
import { getDiscardDialogModel } from '../lib/addCardDiscard'
import { scheduleInitialCardSelection } from '../lib/initialCardSelection'
import { filterPrintings } from '../lib/printingFilter'
import styles from './AddCardModal.module.css'
import uiStyles from './UI.module.css'

function getMarketPrice(printing, isFoil, priceSource = 'cardmarket_trend') {
  const value = getPrice(printing, isFoil, { price_source: priceSource })
  return value != null ? value.toFixed(2) : ''
}

const CONDITIONS = [
  ['near_mint', 'Near Mint'],
  ['lightly_played', 'Lightly Played'],
  ['moderately_played', 'Moderately Played'],
  ['heavily_played', 'Heavily Played'],
  ['damaged', 'Damaged'],
]

const LANGUAGES = [
  ['en', 'English'], ['de', 'German'], ['fr', 'French'], ['it', 'Italian'],
  ['es', 'Spanish'], ['pt', 'Portuguese'], ['ja', 'Japanese'], ['ko', 'Korean'],
  ['ru', 'Russian'], ['zht', 'Trad. Chinese'], ['zhs', 'Simp. Chinese'],
  ['he', 'Hebrew'], ['ar', 'Arabic'], ['la', 'Latin'], ['ph', 'Phyrexian'],
]

function getCardImage(printing, size = 'normal') {
  if (!printing) return null
  if (printing.image_uris?.[size]) return printing.image_uris[size]
  if (printing.card_faces?.[0]?.image_uris?.[size]) return printing.card_faces[0].image_uris[size]
  return null
}

function getOwnedCardKey(card) {
  const printPart = card.card_print_id ? `print:${card.card_print_id}` : `set:${card.set_code}|${card.collector_number}`
  return [
    printPart,
    card.foil ? 1 : 0,
    card.language || 'en',
    card.condition || 'near_mint',
  ].join('|')
}

function getOptionLabel(options, value) {
  return options.find(([optionValue]) => optionValue === value)?.[1] || value
}

function MenuField({ label, title, value, options, onChange }) {
  return (
    <div className={styles.field}>
      <label className={styles.label}>{label}</label>
      <ResponsiveMenu
        title={title}
        align="left"
        wrapClassName={styles.selectMenuWrap}
        panelClassName={styles.selectMenuPanel}
        trigger={({ open, toggle }) => (
          <button
            type="button"
            className={`${styles.selectTrigger} ${open ? styles.selectTriggerOpen : ''}`}
            onClick={toggle}
          >
            <span className={styles.selectTriggerLabel}>{getOptionLabel(options, value)}</span>
            <span className={styles.selectTriggerChevron}>{open ? '▲' : '▼'}</span>
          </button>
        )}
      >
        {({ close }) => (
          <div className={uiStyles.responsiveMenuList}>
            {options.map(([optionValue, optionLabel]) => (
              <button
                key={optionValue}
                type="button"
                className={`${uiStyles.responsiveMenuAction} ${value === optionValue ? uiStyles.responsiveMenuActionActive : ''}`}
                onClick={() => { onChange(optionValue); close() }}
              >
                <span>{optionLabel}</span>
                <span className={uiStyles.responsiveMenuCheck}>{value === optionValue ? <CheckIcon size={12} /> : null}</span>
              </button>
            ))}
          </div>
        )}
      </ResponsiveMenu>
    </div>
  )
}

function FoilSwitch({ value, onChange, disabled = false, note = null }) {
  return (
    <div className={styles.foilToggleWrap}>
      <button
        type="button"
        role="switch"
        aria-checked={value}
        aria-label="Foil"
        className={`${styles.foilToggle} ${value ? styles.foilToggleOn : ''}`}
        onClick={() => { if (!disabled) onChange(!value) }}
        disabled={disabled}
      >
        <span className={styles.foilToggleText}>Foil</span>
        <span className={styles.foilToggleTrack}>
          <span className={styles.foilToggleKnob} />
        </span>
      </button>
      {note}
    </div>
  )
}

// Edit mode (simple form) ────────────────────────────────────────────────────
function EditForm({ card, onClose, onSaved }) {
  const [qty, setQty]                   = useState(card.qty || 1)
  const [condition, setCondition]       = useState(card.condition || 'near_mint')
  const [language, setLanguage]         = useState(card.language || 'en')
  const [purchasePrice, setPurchasePrice] = useState(card.purchase_price ?? 0)
  const [foil, setFoil]                 = useState(card.foil || false)
  const [saving, setSaving]             = useState(false)
  const [error, setError]               = useState('')

  const save = async () => {
    setSaving(true); setError('')
    const updates = { qty: parseInt(qty) || 1, condition, language, foil, purchase_price: parseFloat(purchasePrice) || 0 }
    const { error: err } = await sb.from('cards').update(updates).eq('id', card.id)
    if (err) { setError(err.message) }
    else {
      await putCards([{ ...card, ...updates }]).catch(() => {})
      onSaved()
    }
    setSaving(false)
  }

  return (
    <>
      <h2 className={styles.title}>Edit Card</h2>
      <div className={styles.editName}>{card.name}</div>
      <div className={styles.editMeta}>{card.set_code?.toUpperCase()} · #{card.collector_number}</div>
      <div className={styles.formGrid} style={{ marginTop: 16 }}>
        <div className={styles.field}>
          <label className={styles.label}>Quantity</label>
          <input className={styles.input} type="number" min="1" value={qty} onChange={e => setQty(e.target.value)} />
        </div>
        <MenuField label="Condition" title="Condition" value={condition} options={CONDITIONS} onChange={setCondition} />
        <MenuField label="Language" title="Language" value={language} options={LANGUAGES} onChange={setLanguage} />
        <div className={styles.field}>
          <label className={styles.label}>Purchase Price (€)</label>
          <input className={styles.input} type="number" min="0" step="0.01"
            value={purchasePrice} onChange={e => setPurchasePrice(e.target.value)} />
        </div>
      </div>
      <FoilSwitch value={foil} onChange={setFoil} />
      <ErrorBox>{error}</ErrorBox>
      <div className={styles.actions}>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
      </div>
    </>
  )
}

// ── Main modal ─────────────────────────────────────────────────────────────────
export default function AddCardModal({
  userId, onClose, onSaved, prefillCard = null,
  folderMode = false, defaultFolderType = 'binder', defaultFolderId = null,
  initialCardName = null,
  initialCard = null,
}) {
  // Guards the overlay click / Escape / X-button paths (all three funnel
  // through Modal's single onClose prop) with an always-on confirm — every
  // attempt to close this way prompts, even on a completely untouched modal,
  // so an accidental dismissal can never silently drop in-progress work.
  // Refs receive AddFlow's frequent progress reports without rerendering the
  // modal. A close attempt snapshots them into state for stable dialog copy.
  const [discardSnapshot, setDiscardSnapshot] = useState(null)
  const queueCountRef = useRef(0)
  const hasProgressRef = useRef(false)
  const requestClose = useCallback(() => {
    setDiscardSnapshot({
      queueCount: queueCountRef.current,
      hasProgress: hasProgressRef.current,
    })
  }, [])
  const handleProgressChange = useCallback((queueCount, hasProgress) => {
    queueCountRef.current = queueCount
    hasProgressRef.current = hasProgress
  }, [])
  const discardDialog = discardSnapshot ? getDiscardDialogModel(discardSnapshot) : null
  // Land the caret in the card search on open — the modal exists to be typed
  // into. Null when AddFlow opens straight into the configure view (a prefilled
  // or scanner-supplied card), and Modal falls back to the dialog container.
  const searchInputRef = useRef(null)

  return (
    <>
      <Modal
        onClose={requestClose}
        initialFocusRef={searchInputRef}
        // Search view is short, configure view is tall, and the queue grows as
        // you go — content-measured height meant the dialog jumped on every one
        // of those. A floor rather than a fixed height: unlike the import and
        // art dialogs there is no single region here that can absorb the slack,
        // so tall views still grow (and the overlay still scrolls) — this only
        // stops the dialog collapsing to a sliver between them.
        autoHeight={false}
        className={styles.modalShell}
      >
        {prefillCard?.id
          ? <EditForm card={prefillCard} onClose={onClose} onSaved={onSaved} />
          : <AddFlow userId={userId} onClose={requestClose} onSaved={onSaved}
              folderMode={folderMode} defaultFolderType={defaultFolderType} defaultFolderId={defaultFolderId}
              initialCardName={initialCard?.name || initialCardName}
              initialCard={initialCard}
              searchInputRef={searchInputRef}
              onProgressChange={handleProgressChange} />
        }
      </Modal>
      {/* Sits on top of this component's own <Modal>. Modal keeps a stack so
          Escape only reaches the topmost one — see UI.jsx. */}
      {discardDialog && (
        <ConfirmModal
          title={null}
          message={discardDialog.message}
          cancelLabel={discardDialog.keepLabel}
          confirmLabel={discardDialog.discardLabel}
          variant={discardDialog.discardVariant}
          onConfirm={() => { setDiscardSnapshot(null); onClose() }}
          onClose={() => setDiscardSnapshot(null)}
        />
      )}
    </>
  )
}

// ── Add flow ──────────────────────────────────────────────────────────────────
function AddFlow({ userId, onClose, onSaved, folderMode = false, defaultFolderType = 'binder', defaultFolderId = null, initialCardName = null, initialCard = null, onProgressChange, searchInputRef = null }) {
  const { price_source, new_decks_public } = useSettings()

  // Format a printing's non-foil price using the user's price source
  const fmtPrintingPrice = (printing) => {
    if (!printing) return '—'
    const v = getPrice(printing, false, { price_source })
    return v != null ? formatPrice(v, price_source) : '—'
  }

  // View state: 'search' | 'configure'
  const [view, setView] = useState(initialCardName ? 'configure' : 'search')

  // Search
  const [query, setQuery]               = useState('')
  const [suggestions, setSuggestions]   = useState([])
  const [suggestOpen, setSuggestOpen]   = useState(false)
  const searchDebounce                  = useRef(null)
  const suggestRef                      = useRef(null)

  // Selected card
  const [selectedName, setSelectedName]         = useState(null)
  const [printings, setPrintings]               = useState([])   // filtered (matched sets)
  const [allPrintings, setAllPrintings]         = useState([])   // full list
  const [showAllPrintings, setShowAllPrintings] = useState(false)
  const [loadingPrintings, setLoadingPrintings] = useState(false)
  const [loadingMorePrintings, setLoadingMorePrintings] = useState(false)
  const [selectedPrinting, setSelectedPrinting] = useState(null)
  const [printingFilter, setPrintingFilter]     = useState('')   // set name / code / year / #number
  // Printings arrive in two waves (newest page, then the tail). These track
  // which request is current, and whether the tail is still allowed to move the
  // selection — once the user clicks a printing themselves, it never is.
  const printingsRequestRef  = useRef(0)
  const userPickedPrintingRef = useRef(false)
  const selectedPrintingIdRef = useRef(null)

  // Form
  const [qty, setQty]                   = useState(initialCard?.qty || 1)
  const [foil, setFoil]                 = useState(!!initialCard?.foil)
  const [condition, setCondition]       = useState('near_mint')
  const [language, setLanguage]         = useState('en')
  const [purchasePrice, setPurchasePrice] = useState('')

  // Queue
  const [queue, setQueue] = useState([])
  // Reported up so the modal's close guard fires not just for a non-empty
  // queue, but also for a card mid-configure (picked, not yet queued) or a
  // typed-but-unsubmitted search — anything an accidental close would lose.
  useEffect(() => {
    const hasProgress = queue.length > 0 || !!selectedName || query.trim().length > 0
    onProgressChange?.(queue.length, hasProgress)
  }, [queue.length, selectedName, query, onProgressChange])

  // Destination
  const [destTab, setDestTab]           = useState(folderMode ? (defaultFolderType || 'binder') : 'binder')
  const [folders, setFolders]           = useState([])
  const [selectedFolder, setSelectedFolder] = useState(defaultFolderId || null)

  // Folder mode — searchable dropdown
  const [folderSearch, setFolderSearch]   = useState('')
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderName, setNewFolderName]   = useState('')

  // Save
  const [saving, setSaving]   = useState(false)
  const [error, setError]     = useState('')

  useEffect(() => {
    sb.from('folders').select('id,name,type,description').eq('user_id', userId).then(({ data }) => {
      if (data) setFolders(data)
    })
  }, [userId])

  // Pre-populate folder search label when folders load
  useEffect(() => {
    if (!folderMode || !defaultFolderId || !folders.length) return
    const f = folders.find(fl => fl.id === defaultFolderId)
    if (f) setFolderSearch(f.name)
  }, [folderMode, defaultFolderId, folders])

  // Close suggestions on outside click
  useEffect(() => {
    const handler = e => {
      if (suggestRef.current && !suggestRef.current.contains(e.target)) setSuggestOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  // Autocomplete — uses search API to get full card objects (for images)
  useEffect(() => {
    if (searchDebounce.current) clearTimeout(searchDebounce.current)
    if (query.trim().length < MIN_NAME_SEARCH_LENGTH || selectedName) {
      setSuggestions([]); setSuggestOpen(false); return
    }
    searchDebounce.current = setTimeout(async () => {
      try {
        // Served from our own oracle_cards table (ranked exact → prefix →
        // fuzzy), with a Scryfall fallback inside the helper.
        const cards = await searchCardNames(query, { limit: 8 })
        setSuggestions(cards)
        setSuggestOpen(cards.length > 0)
      } catch {}
    }, 320)
    return () => clearTimeout(searchDebounce.current)
  }, [query, selectedName])

  // ── Callbacks ────────────────────────────────────────────────────────────────

  // The exact printing an incoming card asked for, if it's in `list` yet.
  const findPreferredPrinting = (list) => {
    if (!initialCard) return null
    return list.find(printing =>
      printing.id === initialCard.scryfall_id ||
      (printing.set === initialCard.set_code && String(printing.collector_number) === String(initialCard.collector_number))
    ) || null
  }

  const applyInitialSelection = (list) => {
    if (!list.length) return
    const chosen = findPreferredPrinting(list) || list[0]
    const initialFoil = !!initialCard?.foil
    selectedPrintingIdRef.current = chosen.id
    setSelectedPrinting(chosen)
    setFoil(initialFoil)
    setQty(initialCard?.qty || 1)
    setPurchasePrice(getMarketPrice(chosen, initialFoil, price_source))
  }

  // Called when user types and picks a card name
  const selectCard = async (name) => {
    setSelectedName(name)
    setQuery(name)
    setSuggestions([]); setSuggestOpen(false)
    setLoadingPrintings(true)
    setLoadingMorePrintings(false)
    setSelectedPrinting(null)
    setPrintings([]); setAllPrintings([]); setShowAllPrintings(false)
    setPrintingFilter('')
    setView('configure')
    userPickedPrintingRef.current = false
    selectedPrintingIdRef.current = null
    const requestId = ++printingsRequestRef.current
    const isStale = () => printingsRequestRef.current !== requestId
    try {
      // card_prints first (newest-first, shared prices attached), Scryfall
      // fallback inside the helper. `onPartial` paints the newest page while
      // the rest of a heavily reprinted card's catalogue is still in flight.
      const prints = await fetchPrintingsByName(name, {
        onPartial: partial => {
          if (isStale()) return
          setPrintings(partial); setAllPrintings(partial)
          setLoadingPrintings(false)
          setLoadingMorePrintings(true)
          applyInitialSelection(partial)
        },
      })
      if (isStale()) return
      setPrintings(prints)     // manual: show all (no art filtering)
      setAllPrintings(prints)
      // The requested printing may only show up in the tail. Re-select it then,
      // but never over a printing the user has since picked by hand.
      const preferred = findPreferredPrinting(prints)
      if (!selectedPrintingIdRef.current) applyInitialSelection(prints)
      else if (!userPickedPrintingRef.current && preferred && preferred.id !== selectedPrintingIdRef.current) {
        applyInitialSelection(prints)
      }
    } catch {}
    if (isStale()) return
    setLoadingPrintings(false)
    setLoadingMorePrintings(false)
  }

  // Pre-fill card from the standalone scanner: auto-search on mount
  useEffect(() => {
    return scheduleInitialCardSelection(initialCardName, selectCard)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const choosePrinting = (p) => {
    userPickedPrintingRef.current = true
    selectedPrintingIdRef.current = p.id
    setSelectedPrinting(p)
    setPurchasePrice(getMarketPrice(p, foil, price_source))
  }

  const handleFoilChange = (checked) => {
    setFoil(checked)
    if (selectedPrinting) setPurchasePrice(getMarketPrice(selectedPrinting, checked, price_source))
  }

  const resetSearch = () => {
    // Bump the request id so an in-flight printings load can't repopulate the
    // grid after the user has moved on.
    printingsRequestRef.current++
    userPickedPrintingRef.current = false
    selectedPrintingIdRef.current = null
    setLoadingPrintings(false); setLoadingMorePrintings(false)
    setQuery(''); setSelectedName(null)
    setSelectedPrinting(null); setPrintings([]); setAllPrintings([]); setPrintingFilter('')
    setQty(1); setFoil(false); setCondition('near_mint')
    setLanguage('en'); setPurchasePrice('')
  }

  const addToQueue = () => {
    if (!selectedPrinting) return
    setQueue(q => [...q, {
      id: Date.now(),
      printing: selectedPrinting,
      qty: parseInt(qty) || 1,
      foil, condition, language,
      purchasePrice: parseFloat(purchasePrice) || 0,
    }])
    resetSearch()
    setView('search')
  }

  const removeFromQueue = (id) => setQueue(q => q.filter(item => item.id !== id))
  const updateQueueQty = (id, delta) => setQueue(q => q.map(item =>
    item.id === id ? { ...item, qty: Math.max(1, item.qty + delta) } : item
  ))

  // Folder mode: filtered folders by selected type + search text, excluding groups
  const filteredFoldersByType = (() => {
    const byType = folders.filter(f => {
      if (f.type !== destTab) return false
      try { if (JSON.parse(f.description || '{}').isGroup) return false } catch {}
      return true
    })
    if (!folderSearch.trim()) return byType
    const q = folderSearch.toLowerCase()
    return byType.filter(f => f.name.toLowerCase().includes(q))
  })()

  const createNewFolder = async () => {
    if (!newFolderName.trim() || !userId) return
    setError('')
    const row = { user_id: userId, type: destTab, name: newFolderName.trim() }
    // "Make new decks public" applies only to a deck this creates. Insert first
    // with the flag; a name that already exists (23505) falls through to the
    // plain upsert, which never names `description`, so the existing deck's
    // meta and visibility stay as they are.
    let result = null
    const publicRow = withNewDeckVisibility(row, new_decks_public)
    if (publicRow !== row) {
      result = await sb.from('folders').insert(publicRow).select().single()
      if (result.error?.code === '23505') result = null
    }
    if (!result) {
      result = await sb.from('folders')
        .upsert(row, { onConflict: 'user_id,name,type' })
        .select()
        .single()
    }
    const { data, error: folderErr } = result
    if (folderErr) {
      setError(folderErr.message)
      return
    }
    if (data) {
      setFolders(prev => prev.some(f => f.id === data.id) ? prev : [...prev, data])
      setSelectedFolder(data.id)
      setFolderSearch(data.name)
      setCreatingFolder(false)
      setNewFolderName('')
    }
  }

  const canSave = queue.length > 0 && selectedFolder != null

  const saveAll = async () => {
    if (!queue.length) return
    setSaving(true); setError('')
    try {
      // Wishlist (list_items) save — fires whenever a 'list' folder is the
      // chosen destination, regardless of which entry point opened the modal.
      if (destTab === 'list' && selectedFolder) {
        const printByScryfallId = await ensureCardPrints(queue.map(item => item.printing))
        const itemMap = new Map()
        for (const item of queue) {
          const print = getCardPrint(printByScryfallId, item.printing)
          const key = `${print?.id || item.printing.id || `${item.printing.set}-${item.printing.collector_number}`}-${item.foil ? 'foil' : 'normal'}`
          const existing = itemMap.get(key)
          if (existing) {
            existing.qty += item.qty
          } else {
            itemMap.set(key, {
              folder_id: selectedFolder,
              user_id: userId,
              name: item.printing.name,
              set_code: item.printing.set,
              collector_number: item.printing.collector_number,
              scryfall_id: item.printing.id || null,
              card_print_id: print?.id || null,
              foil: item.foil,
              qty: item.qty,
            })
          }
        }
        const incomingItems = [...itemMap.values()]
        const printIds = [...new Set(incomingItems.map(item => item.card_print_id).filter(Boolean))]
        let existingItems = []
        if (printIds.length) {
          const { data: rows, error: existingErr } = await sb.from('list_items')
            .select('card_print_id,foil,qty')
            .eq('folder_id', selectedFolder)
            .in('card_print_id', printIds)
          if (existingErr) { setError(existingErr.message); setSaving(false); return }
          existingItems = rows || []
        }
        const existingQtyByKey = new Map(existingItems.map(item => [`${item.card_print_id}-${item.foil ? 'foil' : 'normal'}`, item.qty || 0]))
        const items = incomingItems.map(item => ({
          ...item,
          qty: item.qty + (existingQtyByKey.get(`${item.card_print_id}-${item.foil ? 'foil' : 'normal'}`) || 0),
        }))
        // Strip denormalized cols at the upsert boundary; re-attach the
        // metadata each input row carried so onSaved gets the same shape.
        const { data: savedItems, error: err } = await sb.from('list_items')
          .upsert(items.map(toListItemRow), { onConflict: 'folder_id,card_print_id,foil' })
          .select('id,folder_id,user_id,card_print_id,foil,qty,added_at')
        if (err) { setError(err.message); setSaving(false); return }
        const itemByKey = new Map(items.map(item => [`${item.card_print_id}-${item.foil ? 'foil' : 'normal'}`, item]))
        const enrichedSavedItems = (savedItems || []).map(row =>
          mergeNonNull(itemByKey.get(`${row.card_print_id}-${row.foil ? 'foil' : 'normal'}`), row),
        )
        onSaved({ listItems: enrichedSavedItems, folder: folders.find(f => f.id === selectedFolder) || null })
        setSaving(false)
        return
      }

      // Binder / Deck / Collection save
      const printByScryfallId = await ensureCardPrints(queue.map(item => item.printing))
      const aggregated = Array.from(
        queue.reduce((map, item) => {
          const print = getCardPrint(printByScryfallId, item.printing)
          const card = withCardPrint({
            user_id: userId,
            name: item.printing.name,
            set_code: item.printing.set,
            collector_number: item.printing.collector_number,
            scryfall_id: item.printing.id || null,
            foil: item.foil,
            qty: item.qty,
            condition: item.condition,
            language: item.language,
            purchase_price: item.purchasePrice,
            currency: 'EUR',
          }, print)
          const key = getOwnedCardKey(card)
          const prev = map.get(key)
          if (prev) {
            prev.qty += card.qty
            prev.purchase_price = card.purchase_price
            prev.name = card.name
            prev.scryfall_id = card.scryfall_id
          } else {
            map.set(key, { ...card })
          }
          return map
        }, new Map()).values()
      )

      // Look the existing copies up by the exact prints being saved. Matching on
      // set_code instead used to return every owned card in those sets, which
      // PostgREST silently truncates at 1000 rows — a queue spanning a few large
      // sets pushed the real matches past the cap, so already-owned cards looked
      // new and their quantities were overwritten instead of added to.
      const printIds = [...new Set(aggregated.map(c => c.card_print_id).filter(Boolean))]
      let existingCards = []
      if (printIds.length) {
        const { data, error: existingCardsErr } = await sb.from('owned_cards_view')
          .select('id,user_id,name,set_code,collector_number,scryfall_id,foil,qty,condition,language,purchase_price,currency,card_print_id')
          .eq('user_id', userId)
          .in('card_print_id', printIds)
        if (existingCardsErr) { setError(existingCardsErr.message); setSaving(false); return }
        existingCards = data || []
      }

      const existingByKey = new Map(existingCards.map(card => [getOwnedCardKey(card), card]))
      const cards = buildOwnedCardUpsertRows(aggregated, existingByKey, getOwnedCardKey)

      // Strip denorm cols at the upsert boundary; re-attach input metadata
      // so downstream consumers (onSaved → IDB hydration, UI updates) keep
      // the same shape they had pre-5d.
      const { data: upsertedCards, error: err } = await sb.from('cards')
        .upsert(cards.map(toOwnedCardRow), { onConflict: 'user_id,card_print_id,foil,language,condition' })
        .select('id,user_id,foil,qty,condition,language,purchase_price,currency,card_print_id,added_at')
      if (err) { setError(err.message); setSaving(false); return }
      const cardByKey = new Map(cards.map(card => [getOwnedCardKey(card), card]))
      const enrichedUpsertedCards = (upsertedCards || []).map(row => {
        // Returned rows have only ownership cols (denorm fields stripped at
        // the upsert boundary). Pre-finalize they may also be null on the
        // base table, so we need the input row's metadata to win where row's
        // value is null. The fallback `find` covers existing rows whose
        // condition/language aren't echoed in the returned shape.
        const input = cardByKey.get(getOwnedCardKey(row)) ||
          [...cardByKey.values()].find(c => c.card_print_id === row.card_print_id && !!c.foil === !!row.foil)
        return mergeNonNull(input, row)
      })

      // Auto-remove fulfilled wants from wishlists (exact print + foil).
      // Best-effort and non-blocking — the save already succeeded.
      const acquired = aggregated
        .map(c => ({ card_print_id: c.card_print_id, foil: !!c.foil }))
        .filter(a => a.card_print_id)
      if (acquired.length) {
        removeAcquiredFromWishlists(userId, acquired)
          .then(({ removedIds }) => {
            if (removedIds.length) window.dispatchEvent(new CustomEvent('av:wishlist-updated'))
          })
          .catch(err => console.warn('[wishlist] auto-remove failed:', err?.message || err))
      }

      const folderTarget = folderMode ? selectedFolder : (destTab !== 'collection' ? selectedFolder : null)
      if (folderTarget) {
        const folderType = folders.find(f => f.id === folderTarget)?.type || destTab
        let saved = enrichedUpsertedCards
        if (!saved.length) {
          const { data: fetchedSaved, error: savedErr } = await sb.from('owned_cards_view')
            .select('id,user_id,name,set_code,collector_number,scryfall_id,foil,qty,condition,language,purchase_price,currency,card_print_id,added_at')
            .eq('user_id', userId).in('card_print_id', printIds)
          if (savedErr) { setError(savedErr.message); setSaving(false); return }
          saved = fetchedSaved || []
        }
        if (saved?.length) {
          const savedByKey = new Map(saved.map(card => [getOwnedCardKey(card), card]))
          const placementTable = folderType === 'deck' ? 'deck_allocations' : 'folder_cards'
          const placementKey = folderType === 'deck' ? 'deck_id' : 'folder_id'
          const linkSelect = folderType === 'deck' ? 'card_id,qty' : 'card_id,qty'
          const { data: existingLinks, error: linksErr } = await sb.from(placementTable)
            .select(linkSelect)
            .eq(placementKey, folderTarget)
          if (linksErr) { setError(linksErr.message); setSaving(false); return }

          const existingLinkQty = new Map((existingLinks || []).map(link => [link.card_id, link.qty || 1]))
          const links = aggregated
            .map(card => {
              const savedCard = savedByKey.get(getOwnedCardKey(card))
              if (!savedCard) return null
              const base = {
                card_id: savedCard.id,
                qty: (existingLinkQty.get(savedCard.id) || 0) + card.qty,
              }
              return folderType === 'deck'
                ? { ...base, deck_id: folderTarget, user_id: userId }
                : { ...base, folder_id: folderTarget }
            })
            .filter(Boolean)
          if (links.length !== aggregated.length) {
            setError('Card was saved, but its destination placement could not be matched. Please retry the save.')
            setSaving(false)
            return
          }
          let savedLinks = []
          if (links.length) {
            const linkReturnColumns = folderType === 'deck'
              ? 'id,deck_id,user_id,card_id,qty'
              : 'id,folder_id,card_id,qty,updated_at'
            const { data: linkRows, error: linkSaveErr } = await sb.from(placementTable)
              .upsert(links, { onConflict: `${placementKey},card_id` })
              .select(linkReturnColumns)
            if (linkSaveErr) { setError(linkSaveErr.message); setSaving(false); return }
            savedLinks = linkRows || []
          }
          onSaved({ cards: saved, placements: savedLinks, folder: folders.find(f => f.id === folderTarget) || null })
          setSaving(false)
          return
        } else {
          setError('Card was saved, but the saved row could not be loaded for placement.')
          setSaving(false)
          return
        }
      }
      onSaved()
    } catch (e) { setError(e.message) }
    setSaving(false)
  }

  const availablePrintings = showAllPrintings ? allPrintings : printings
  const displayedPrintings = filterPrintings(availablePrintings, printingFilter)
  const imageUri   = getCardImage(selectedPrinting)
  // Card has a foil version if Scryfall says so in finishes[], OR if there's a foil price
  const hasFoil = !!(
    selectedPrinting?.finishes?.includes('foil') ||
    selectedPrinting?.finishes?.includes('etched') ||
    selectedPrinting?.prices?.eur_foil ||
    selectedPrinting?.prices?.usd_foil
  )
  const totalQty   = queue.reduce((s, i) => s + i.qty, 0)

  // ── Render ─────────────────────────────────────────────────────────────────

  return (
    <>
      <div className={styles.modalHeader}>
        <h2 className={styles.title}>Add Cards</h2>
      </div>

      {/* ── Manual search ── */}
      {view === 'search' && (
        <div className={styles.searchWrap} ref={suggestRef}>
          <div className={styles.searchRow}>
            <input
              ref={searchInputRef}
              className={styles.searchInput}
              value={query}
              onChange={e => { setQuery(e.target.value); setSelectedName(null) }}
              placeholder="Search for a card…"
              autoFocus
              onFocus={() => suggestions.length > 0 && setSuggestOpen(true)}
            />
            {query && (
              <button className={styles.clearBtn} onClick={resetSearch}><CloseIcon size={13} /></button>
            )}
          </div>
          {suggestOpen && (
            <div className={styles.suggestions}>
              {suggestions.map(card => {
                const artUri = card.image_uris?.art_crop || card.card_faces?.[0]?.image_uris?.art_crop
                return (
                  <button key={card.id} className={styles.suggestion} onMouseDown={() => selectCard(card.name)}>
                    {artUri && <img src={artUri} alt="" className={styles.suggestionArt} />}
                    <div className={styles.suggestionInfo}>
                      <span className={styles.suggestionName}>{card.name}</span>
                      <span className={styles.suggestionMeta}>{card.type_line}</span>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* ── Configure panel ── */}
      {view === 'configure' && (
        <>
          {/* Back to search */}
          <div className={styles.configTopBar}>
            <button className={styles.backLink} onClick={() => setView('search')}>
              ← Search again
            </button>
            {selectedName && (
              <span className={styles.configCardName}>{selectedName}</span>
            )}
          </div>

          <div className={styles.configPanel}>
            {/* Left: image */}
            <div className={styles.imagePanel}>
              {imageUri
                ? <img src={imageUri} alt={selectedPrinting?.name} className={styles.cardImage} />
                : <div className={styles.imagePlaceholder}>
                    {loadingPrintings ? 'Loading…' : 'No image'}
                  </div>
              }
              {selectedPrinting && (
                <div className={styles.imageCaption}>
                  <span className={styles.captionName}>{selectedPrinting.name}</span>
                  <span className={styles.captionSet}>{selectedPrinting.set_name}</span>
                </div>
              )}
            </div>

            {/* Right: printing + form */}
            <div className={styles.configRight}>
              <div className={styles.fieldGroup}>
                <div className={styles.printingsHeader}>
                  <label className={styles.label}>Printing</label>
                  {/* Show "X matches" and toggle to all */}
                  {!showAllPrintings && allPrintings.length > printings.length && (
                    <button className={styles.showAllBtn}
                      onClick={() => setShowAllPrintings(true)}>
                      {printings.length} set{printings.length !== 1 ? 's' : ''} matched · show all {allPrintings.length}
                    </button>
                  )}
                  {showAllPrintings && allPrintings.length > 0 && (
                    <button className={styles.showAllBtn}
                      onClick={() => setShowAllPrintings(false)}>
                      Show matched only
                    </button>
                  )}
                </div>

                {/* Filter the printing list the way the scanner's picker does —
                    popular cards have 60+ printings and scrolling for the one
                    in hand is hopeless. Hidden for short lists. */}
                {!loadingPrintings && availablePrintings.length > 5 && (
                  <div className={styles.printingFilterRow}>
                    <SearchInput
                      className={styles.printingFilterInput}
                      placeholder="Filter by set, year, or #number…"
                      value={printingFilter}
                      onChange={e => setPrintingFilter(e.target.value)}
                      onClear={() => setPrintingFilter('')}
                      aria-label="Filter printings"
                    />
                    <span className={styles.printingFilterCount}>
                      {printingFilter.trim()
                        ? `${displayedPrintings.length} / ${availablePrintings.length}`
                        : `${availablePrintings.length}`}
                      {loadingMorePrintings && <span className={styles.printingFilterMore}>+ more…</span>}
                    </span>
                  </div>
                )}

                {loadingPrintings
                  ? <div className={styles.loadingText}>Loading printings…</div>
                  : displayedPrintings.length === 0
                  ? <div className={styles.loadingText}>
                      {availablePrintings.length === 0 ? 'No printings found.' : 'No printings match that filter.'}
                    </div>
                  : (
                    <div className={styles.printingsGrid}>
                      {displayedPrintings.map(p => {
                        const thumbUri = p.image_uris?.small || p.card_faces?.[0]?.image_uris?.small
                        return (
                          <button
                            key={p.id}
                            className={`${styles.printingGridItem} ${selectedPrinting?.id === p.id ? styles.printingSelected : ''}`}
                            onClick={() => choosePrinting(p)}
                            title={`${p.set_name} (${p.released_at?.slice(0,4)}) · ${p.rarity} · ${fmtPrintingPrice(p)}`}
                          >
                            {thumbUri
                              ? <img src={thumbUri} alt={p.set_name} className={styles.printingGridImg}
                                  loading="lazy" decoding="async" />
                              : <div className={styles.printingGridImgEmpty} />
                            }
                            <span className={styles.printingGridSet}>{p.set?.toUpperCase()}</span>
                            <span className={styles.printingGridNum}>#{p.collector_number}</span>
                            <span className={styles.printingGridPrice}>{fmtPrintingPrice(p)}</span>
                          </button>
                        )
                      })}
                    </div>
                  )
                }
              </div>

              <div className={styles.formGrid}>
                <div className={styles.field}>
                  <label className={styles.label}>Qty</label>
                  <input className={styles.input} type="number" min="1" value={qty}
                    onChange={e => setQty(e.target.value)} />
                </div>
                <MenuField label="Condition" title="Condition" value={condition} options={CONDITIONS} onChange={setCondition} />
                <MenuField label="Language" title="Language" value={language} options={LANGUAGES} onChange={setLanguage} />
                <div className={styles.field}>
                  <label className={styles.label}>Purchase Price ({getPriceSource(price_source).symbol})</label>
                  <div className={styles.priceInputRow}>
                    <input className={styles.input} type="number" min="0" step="0.01"
                      value={purchasePrice} onChange={e => setPurchasePrice(e.target.value)} />
                    <button className={styles.marketBtn}
                      onClick={() => setPurchasePrice(getMarketPrice(selectedPrinting, foil, price_source))}
                      title="Use current market price">↺</button>
                  </div>
                </div>
              </div>

              <div className={styles.bottomRow}>
                <FoilSwitch
                  value={foil}
                  onChange={handleFoilChange}
                  disabled={!hasFoil}
                  note={selectedPrinting && !hasFoil ? <span className={styles.noFoilNote}>No foil version</span> : null}
                />
                <Button onClick={addToQueue} disabled={!selectedPrinting}>+ Add to Queue</Button>
              </div>
            </div>
          </div>
        </>
      )}

      {/* ── Queue ── */}
      {queue.length > 0 && (
        <div className={styles.queueSection}>
          <div className={styles.queueHeader}>
            Queue
            <span className={styles.queueCount}>{queue.length} card{queue.length !== 1 ? 's' : ''} · {totalQty} total</span>
          </div>
          <div className={styles.queueList}>
            {queue.map(item => (
              <div key={item.id} className={styles.queueItem}>
                <img src={getCardImage(item.printing, 'small')}
                  alt={item.printing.name} className={styles.queueThumb} />
                <div className={styles.queueInfo}>
                  <span className={styles.queueName}>{item.printing.name}</span>
                  <span className={styles.queueMeta}>
                    {item.printing.set?.toUpperCase()} ·{' '}
                    {item.foil ? '✦ Foil' : 'Non-foil'} ·{' '}
                    {CONDITIONS.find(([v]) => v === item.condition)?.[1] || item.condition} ·{' '}
                    {LANGUAGES.find(([v]) => v === item.language)?.[1] || item.language}
                    {item.purchasePrice > 0 && ` · €${item.purchasePrice.toFixed(2)}`}
                  </span>
                </div>
                <div className={styles.queueQtyRow}>
                  <button className={styles.queueQtyBtn} onClick={() => updateQueueQty(item.id, -1)}>−</button>
                  <span className={styles.queueQty}>{item.qty}</span>
                  <button className={styles.queueQtyBtn} onClick={() => updateQueueQty(item.id, +1)}>+</button>
                </div>
                <button className={styles.queueRemove} onClick={() => removeFromQueue(item.id)}><CloseIcon size={13} /></button>
              </div>
            ))}
          </div>

          {/* Destination */}
          <div className={styles.destination}>
            <div className={styles.destLabel}>Save to</div>

            {/* ── Destination: type tabs + searchable dropdown + create new ── */}
            <>
              <div className={styles.destTabs}>
                {[['deck','Deck'],['binder','Binder'],['list','Wishlist']].map(([key,label]) => (
                  <button key={key}
                    className={`${styles.destTab} ${destTab===key ? styles.destTabActive : ''}`}
                    onClick={() => { setDestTab(key); setSelectedFolder(null); setFolderSearch(''); setCreatingFolder(false) }}>
                    {label}
                  </button>
                ))}
              </div>
              <ResponsiveMenu
                title={destTab === 'list' ? 'Select Wishlist' : `Select ${destTab[0].toUpperCase()}${destTab.slice(1)}`}
                align="left"
                wrapClassName={styles.folderSearchWrap}
                panelClassName={styles.folderDropdown}
                trigger={({ open, toggle, setOpen }) => (
                  <div className={styles.folderSearchInner}>
                    <input
                      className={styles.folderSearchInput}
                      value={selectedFolder ? (folders.find(f => f.id === selectedFolder)?.name || folderSearch) : folderSearch}
                      onChange={e => { setFolderSearch(e.target.value); setSelectedFolder(null); setOpen(true) }}
                      onFocus={() => setOpen(true)}
                      placeholder={`Choose ${destTab === 'list' ? 'a wishlist' : `a ${destTab}`}…`}
                    />
                    <button className={styles.folderSearchChevron} tabIndex={-1}
                      onMouseDown={e => {
                        e.preventDefault()
                        toggle()
                      }}>
                      {open ? '▲' : '▼'}
                    </button>
                  </div>
                )}
              >
                {({ close }) => (
                  <div className={styles.folderDropdownInner}>
                    <div className={styles.folderDropdownHeader}>
                      <input
                        className={styles.folderDropdownSearch}
                        value={selectedFolder ? (folders.find(f => f.id === selectedFolder)?.name || folderSearch) : folderSearch}
                        onChange={e => { setFolderSearch(e.target.value); setSelectedFolder(null) }}
                        placeholder={`Search ${destTab === 'list' ? 'wishlists' : `${destTab}s`}…`}
                        onMouseDown={e => e.stopPropagation()}
                      />
                    </div>
                    <div className={styles.folderDropdownList}>
                      <button className={styles.folderDropCreate}
                        onMouseDown={e => { e.preventDefault(); e.stopPropagation() }}
                        onClick={e => { e.preventDefault(); e.stopPropagation(); setCreatingFolder(true); close() }}>
                        + Create new {destTab === 'list' ? 'wishlist' : destTab}
                      </button>
                      <div className={styles.folderDropDivider} />
                      {filteredFoldersByType.length > 0
                        ? filteredFoldersByType.map(f => (
                            <button key={f.id}
                              className={`${styles.folderDropItem} ${selectedFolder === f.id ? styles.folderDropItemActive : ''}`}
                              onMouseDown={e => { e.preventDefault(); e.stopPropagation() }}
                              onClick={e => { e.preventDefault(); e.stopPropagation(); setSelectedFolder(f.id); setFolderSearch(f.name); close() }}>
                              {f.name}
                            </button>
                          ))
                        : <div className={styles.folderDropEmpty}>
                            {folderSearch
                              ? `No ${destTab === 'list' ? 'wishlists' : destTab + 's'} match "${folderSearch}"`
                              : `No ${destTab === 'list' ? 'wishlists' : destTab + 's'} yet`}
                          </div>
                      }
                    </div>
                  </div>
                )}
              </ResponsiveMenu>
              {creatingFolder && (
                <div className={styles.newFolderRow}>
                  <input
                    className={`${styles.input} ${styles.newFolderInput}`}
                    value={newFolderName}
                    onChange={e => setNewFolderName(e.target.value)}
                    placeholder={`New ${destTab === 'list' ? 'wishlist' : destTab} name…`}
                    autoFocus
                    onKeyDown={e => {
                      if (e.key === 'Enter') createNewFolder()
                      if (e.key === 'Escape') { setCreatingFolder(false); setNewFolderName('') }
                    }}
                  />
                  <button className={styles.marketBtn} onClick={createNewFolder} title="Create"><CheckIcon size={13} /></button>
                  <button className={styles.clearBtn} onClick={() => { setCreatingFolder(false); setNewFolderName('') }}><CloseIcon size={13} /></button>
                </div>
              )}
            </>
          </div>
        </div>
      )}

      <ErrorBox>{error}</ErrorBox>

      <div className={styles.actions}>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        {queue.length > 0 && (
          <Button onClick={saveAll} disabled={saving || !canSave}>
            {saving ? 'Saving…' : `Save ${totalQty} Card${totalQty !== 1 ? 's' : ''}`}
          </Button>
        )}
      </div>
    </>
  )
}
