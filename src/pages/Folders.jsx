import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { sb } from '../lib/supabase'
import { getScryfallKey, getPrice, formatPrice } from '../lib/scryfall'
import { loadCardMapWithSharedPrices } from '../lib/sharedCardPrices'
import { useAuth } from '../components/Auth'
import { useSettings } from '../components/SettingsContext'
import { withNewDeckVisibility } from '../lib/newDeckVisibility'
import { useToast } from '../components/ToastContext'
import { CardDetail, FilterBar, BulkActionBar, EMPTY_FILTERS } from '../components/CardComponents'
import { EmptyState, LibraryEmptyState, SectionHeader, Button, Input, Modal, ResponsiveHeaderActions, DropdownMenu, DropdownTrigger, Select, SearchInput } from '../components/UI'
import { BrowserSkeleton, TileGridSkeleton, ValueSkeleton } from '../components/Skeletons'
import { canMarkFolderForTrade, isFolderForTrade, placementTradeQty, setFolderForTrade as saveFolderForTrade, setTradeMarks, tradeOverrideFor } from '../lib/tradeMarks'
import { getTradeSettings } from '../lib/tradePost'
import { parseFolderBgUrl, withFolderBgUrl } from '../lib/folderBackground'
import { getPublicAppUrl } from '../lib/publicUrl'
import AddCardModal from '../components/AddCardModal'
import ImportModal from '../components/ImportModal'
import ExportModal from '../components/ExportModal'
import CardArtPicker from '../components/CardArtPicker'
import { CardBrowserViewControls, CardBrowserContent } from '../components/CardBrowserViews'
import CardImg from '../components/CardImg'
import DeckBrowser from './DeckBrowser'
import styles from './Folders.module.css'
import { CloseIcon, CheckIcon, AddIcon, ChevronLeftIcon, SettingsIcon, DeleteIcon, EditIcon, BinderIcon, DeckIcon, ImageIcon, ImportIcon, ExportIcon, RemoveIcon, SearchIcon, ShareIcon, SortIcon, StacksViewIcon, TradingIcon } from '../icons'
import uiStyles from '../components/UI.module.css'
import { useLongPress } from '../hooks/useLongPress'
import { useFilterWorker } from '../hooks/useFilterWorker'
import { useAllFolders } from '../hooks/useAllFolders'
import { useVisibleOrder, useCardDetailNav, cardPeek } from '../hooks/useCardDetailNav'
import { getPlacedQtyByCardIds, pruneUnplacedCards, removeFolderCardPlacements } from '../lib/collectionOwnership'
import { getLocalFolderCards, getAllLocalFolderCards, getAllDeckAllocationsForFolders, getCardsByIds, putCards, putFolderCards, putDeckAllocations, replaceLocalFolderCards, replaceDeckAllocations, getFolderMetaCache, setFolderMetaCache } from '../lib/db'
import { loadOwnedCardsByIds } from '../lib/collectionFetchers'
import { queryClient } from '../lib/queryClient'
import { commitFolderRename } from '../lib/folderRename'
import { invalidateOwnedCollectionQueries } from '../lib/queryInvalidation'
import { parseDeckMeta } from '../lib/deckBuilderApi'
import { getLinkedDeckIds, getSyncState, renameFolder, unlinkPairedDeck } from '../lib/deckSync'
import { trackActivity } from '../lib/activity'
import { useLibraryBrowserPreferences } from '../hooks/useLibraryBrowserPreferences'


// ── Sort dropdown (custom, dark-themed — native <option> can't be styled) ─────
function SortDropdown({ value, onChange, options, compact = false }) {
  const current = options.find(([v]) => v === value)

  return (
    <DropdownMenu
      title="Sort Folders"
      options={options} value={value} onChange={onChange}
      align="left"
      wrapClassName={styles.sortDropdown}
      portal
      trigger={({ open, toggle }) => (
        <DropdownTrigger className={styles.sortDropdownBtn} open={open} toggle={toggle}
          icon={SortIcon} label="Sort" value={compact ? null : current?.[1] || value} />
      )}
    />
  )
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Keep in sync with `.floatingImg` in Folders.module.css — CardImg picks the
// image tier from the width the preview actually paints at.
const FLOATING_PREVIEW_W = 220

const SORT_OPTIONS = [
  ['name',       'Name A→Z'],
  ['name_desc',  'Name Z→A'],
  ['value_desc', 'Value ↓'],
  ['value_asc',  'Value ↑'],
  ['count_desc', 'Cards ↓'],
  ['count_asc',  'Cards ↑'],
]

function sortFolders(folders, meta, sort) {
  return [...folders].sort((a, b) => {
    const ma = meta[a.id] || {}, mb = meta[b.id] || {}
    if (sort === 'value_desc') return (mb.value || 0) - (ma.value || 0)
    if (sort === 'value_asc')  return (ma.value || 0) - (mb.value || 0)
    if (sort === 'count_desc') return (mb.totalQty || 0) - (ma.totalQty || 0)
    if (sort === 'count_asc')  return (ma.totalQty || 0) - (mb.totalQty || 0)
    if (sort === 'name_desc')  return b.name.localeCompare(a.name)
    return a.name.localeCompare(b.name)
  })
}

function parseFolderDesc(description) {
  try { return JSON.parse(description || '{}') } catch { return {} }
}

function setFolderDescKey(description, key, value) {
  let desc = {}
  try { desc = JSON.parse(description || '{}') } catch {}
  if (value == null) delete desc[key]
  else desc[key] = value
  return Object.keys(desc).length > 0 ? JSON.stringify(desc) : null
}

function isGroupFolder(f) {
  return parseFolderDesc(f.description).isGroup === true
}

async function fetchFolderPlacementRows(folder) {
  if (!folder) return []
  if (folder.type === 'deck') {
    const { data, error } = await sb.from('deck_allocations').select('id, card_id, qty, trade_qty').eq('deck_id', folder.id)
    if (error) throw error
    return (data || []).map(row => ({ ...row, table: 'deck_allocations' }))
  }
  const { data, error } = await sb.from('folder_cards').select('id, card_id, qty, trade_qty').eq('folder_id', folder.id)
  if (error) throw error
  return (data || []).map(row => ({ ...row, table: 'folder_cards' }))
}

async function fetchPlacementRowsForFolders(type, folderIds) {
  const ids = [...new Set((folderIds || []).filter(Boolean))]
  if (!ids.length) return []

  const rows = []
  let from = 0
  while (true) {
    const query = type === 'deck'
      ? sb.from('deck_allocations')
        .select('id, deck_id, user_id, card_id, qty, trade_qty, updated_at')
        .in('deck_id', ids)
      : sb.from('folder_cards')
        .select('id, folder_id, card_id, qty, trade_qty, updated_at')
        .in('folder_id', ids)
    const { data, error } = await query.range(from, from + 999)
    if (error) throw error
    if (data?.length) rows.push(...data)
    if (!data || data.length < 1000) break
    from += 1000
  }
  return rows
}

async function upsertPlacementRows(targetFolder, rows) {
  if (!targetFolder) throw new Error('Transfer target was not found.')
  if (!rows?.length) return []
  const cardIds = [...new Set(rows.map(row => row.card_id).filter(Boolean))]
  if (!cardIds.length) return []
  const savedRows = []

  if (targetFolder.type === 'deck') {
    const { data: existingRows, error } = await sb.from('deck_allocations')
      .select('id, card_id, qty')
      .eq('deck_id', targetFolder.id)
      .in('card_id', cardIds)
    if (error) throw error

    const existingMap = new Map((existingRows || []).map(row => [row.card_id, row]))
    const inserts = []
    for (const row of rows) {
      const existing = existingMap.get(row.card_id)
      if (existing) {
        const { data: updated, error: updateErr } = await sb.from('deck_allocations')
          .update({ qty: (existing.qty || 0) + (row.qty || 0) })
          .eq('id', existing.id)
          .select('id,deck_id,user_id,card_id,qty')
          .single()
        if (updateErr) throw updateErr
        if (updated) savedRows.push(updated)
      } else {
        inserts.push({ id: crypto.randomUUID(), deck_id: targetFolder.id, user_id: targetFolder.user_id, card_id: row.card_id, qty: row.qty || 0 })
      }
    }
    if (inserts.length) {
      const { data: inserted, error: insertErr } = await sb.from('deck_allocations').insert(inserts).select('id,deck_id,user_id,card_id,qty')
      if (insertErr) throw insertErr
      savedRows.push(...(inserted || []))
    }
    if (savedRows.length === 0 && rows.length > 0) throw new Error('No deck placements were transferred.')
    return savedRows
  }

  const { data: existingRows, error } = await sb.from('folder_cards')
    .select('id, card_id, qty')
    .eq('folder_id', targetFolder.id)
    .in('card_id', cardIds)
  if (error) throw error

  const existingMap = new Map((existingRows || []).map(row => [row.card_id, row]))
  const inserts = []
  for (const row of rows) {
    const existing = existingMap.get(row.card_id)
    if (existing) {
      const { data: updated, error: updateErr } = await sb.from('folder_cards')
        .update({ qty: (existing.qty || 0) + (row.qty || 0) })
        .eq('id', existing.id)
        .select('id,folder_id,card_id,qty,trade_qty,updated_at')
        .single()
      if (updateErr) throw updateErr
      if (updated) savedRows.push(updated)
    } else {
      inserts.push({ folder_id: targetFolder.id, card_id: row.card_id, qty: row.qty || 0 })
    }
  }
  if (inserts.length) {
    const { data: inserted, error: insertErr } = await sb.from('folder_cards').insert(inserts).select('id,folder_id,card_id,qty,trade_qty,updated_at')
    if (insertErr) throw insertErr
    savedRows.push(...(inserted || []))
  }
  if (savedRows.length === 0 && rows.length > 0) throw new Error('No binder placements were transferred.')
  return savedRows
}

// ── GroupSection ──────────────────────────────────────────────────────────────
function GroupSection({ group, folders, folderMeta, priceSource, pricesPending, selectMode, selectedIds,
  onToggleSelect, onEnterSelectMode, onOpenFolder, onDeleteGroup, onRenameGroup,
  onDeleteFolder, onEditBg, onClearBg, onMoveToGroup, onToggleTrade, onMoveUp, onMoveDown, isFirst, isLast }) {
  const [collapsed, setCollapsed] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [renameVal, setRenameVal] = useState('')
  const renameRef = useRef(null)

  useEffect(() => { if (renaming) renameRef.current?.focus() }, [renaming])

  return (
    <div className={styles.groupSection}>
      <div className={styles.groupHeader}>
        <button className={styles.groupCollapseBtn} onClick={() => setCollapsed(v => !v)} aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${group.name}`} aria-expanded={!collapsed}>
          {collapsed ? '▸' : '▾'}
        </button>
        {renaming ? (
          <input
            ref={renameRef}
            className={styles.groupRenameInput}
            value={renameVal}
            onChange={e => setRenameVal(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') { onRenameGroup(group, renameVal.trim()); setRenaming(false) }
              if (e.key === 'Escape') setRenaming(false)
            }}
            onClick={e => e.stopPropagation()}
            maxLength={50}
          />
        ) : (
          <span className={styles.groupName}>{group.name}</span>
        )}
        <span className={styles.groupCount}>{folders.length}</span>
        <DropdownMenu
          title="Group Actions"
          wrapClassName={styles.groupCogWrap}
          trigger={({ toggle }) => <button className={styles.groupCogBtn} onClick={e => { e.stopPropagation(); toggle() }} aria-label={`Options for ${group.name}`}><SettingsIcon size={13} /></button>}
        >
          {({ close }) => (
            <div className={uiStyles.responsiveMenuList}>
              {!isFirst && (
                <button className={uiStyles.responsiveMenuAction} onClick={() => { onMoveUp(); close() }}>
                  ↑ Move Up
                </button>
              )}
              {!isLast && (
                <button className={uiStyles.responsiveMenuAction} onClick={() => { onMoveDown(); close() }}>
                  ↓ Move Down
                </button>
              )}
              <button className={uiStyles.responsiveMenuAction} onClick={() => { setRenameVal(group.name); setRenaming(true); close() }}>
                Rename
              </button>
              <button className={`${uiStyles.responsiveMenuAction} ${uiStyles.responsiveMenuActionDanger}`} onClick={() => { onDeleteGroup(group); close() }}>
                Delete Group
              </button>
            </div>
          )}
        </DropdownMenu>
      </div>
      {!collapsed && (
        <div className={styles.groupGrid}>
          {folders.map(folder => (
            <FolderCard
              key={folder.id}
              folder={folder}
              meta={folderMeta[folder.id]}
              priceSource={priceSource}
              pricesPending={pricesPending}
              onClick={() => onOpenFolder(folder)}
              onDelete={() => onDeleteFolder(folder)}
              onEditBg={() => onEditBg(folder)}
              onClearBg={() => onClearBg(folder)}
              onRename={(name) => onRenameGroup(folder, name)}
              selectMode={selectMode}
              selected={selectedIds.has(folder.id)}
              onToggleSelect={() => onToggleSelect(folder.id)}
              onEnterSelectMode={onEnterSelectMode}
              onMoveToGroup={() => onMoveToGroup(folder)}
              onToggleTrade={onToggleTrade ? () => onToggleTrade(folder) : undefined}
            />
          ))}
        </div>
      )}
    </div>
  )
}

// ── FolderCard ────────────────────────────────────────────────────────────────
function FolderCard({ folder, meta, priceSource, pricesPending, onClick, onDelete, onEditBg, onClearBg,
  onRename, selectMode, selected, onToggleSelect, onEnterSelectMode, onMoveToGroup, onToggleTrade }) {
  const value  = meta?.value
  const qty    = meta?.totalQty ?? meta?.count ?? 0
  const bgUrl  = useMemo(() => parseFolderBgUrl(folder.description), [folder.description])
  const forTrade = isFolderForTrade(folder)
  const canTrade = !!onToggleTrade && canMarkFolderForTrade(folder)
  const syncState = folder.type === 'deck' ? getSyncState(folder) : null
  // Gate on an actual link, matching Builder.jsx's tile: with no counterpart there is
  // nothing to sync, so a leftover flag would show a badge that can never clear.
  const isLinked = !!getLinkedDeckIds(folder).linkedBuilderId
  const unsynced = isLinked && !!(syncState?.unsynced_builder || syncState?.unsynced_collection)
  const [menuOpen, setMenuOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [renameVal, setRenameVal] = useState('')
  const renameRef = useRef(null)

  const longPress = useLongPress(() => {
    if (selectMode) return
    onEnterSelectMode?.()
    onToggleSelect?.()
  }, { delay: 500 })
  const { consumeFired, ...longPressHandlers } = longPress

  useEffect(() => { if (renaming) renameRef.current?.focus() }, [renaming])

  const startRename = () => { setRenameVal(folder.name); setRenaming(true) }

  const confirmRename = () => {
    const trimmed = renameVal.trim()
    if (trimmed && trimmed !== folder.name) onRename?.(trimmed)
    setRenaming(false)
  }

  const handleRenameKey = (e) => {
    if (e.key === 'Enter') confirmRename()
    if (e.key === 'Escape') setRenaming(false)
  }

  const handleCardClick = () => {
    if (renaming) return
    if (consumeFired()) return
    if (selectMode) { onToggleSelect(); return }
    onClick()
  }

  const longPressProps = renaming ? {} : longPressHandlers

  return (
    <div
      className={`${styles.folderCard}${bgUrl ? ` ${styles.folderCardHasBg}` : ''}${menuOpen ? ` ${styles.folderCardMenuOpen}` : ''}${selectMode ? ` ${styles.folderCardSelectMode}` : ''}${selectMode && selected ? ` ${styles.folderCardSelected}` : ''}`}
      onClick={handleCardClick}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          handleCardClick()
        }
      }}
      role="button"
      tabIndex={0}
      aria-label={`${folder.name}, ${qty} ${qty === 1 ? 'card' : 'cards'}`}
      aria-pressed={selectMode ? selected : undefined}
      {...longPressProps}>

      {bgUrl && (
        <div className={styles.folderCardArt} style={{ backgroundImage: `url(${bgUrl})` }} aria-hidden="true" />
      )}

      {selectMode ? null : (
        <DropdownMenu
          title="Options"
          wrapClassName={styles.cogMenuWrap}
          onOpenChange={setMenuOpen}
          portal
          trigger={({ toggle }) => (
            <button className={styles.cogBtn} onClick={e => { e.stopPropagation(); toggle() }} title="Options" aria-label={`Options for ${folder.name}`}>
            <SettingsIcon size={14} />
          </button>
          )}
        >
          {({ close }) => (
            <div className={uiStyles.responsiveMenuList}>
              <button className={uiStyles.responsiveMenuAction}
                onClick={e => { e.stopPropagation(); startRename(); close() }}>
                <span className={styles.cogMenuItemIcon}><EditIcon size={12} /> Rename</span>
              </button>
              {canTrade && (
                <button className={uiStyles.responsiveMenuAction}
                  onClick={e => { e.stopPropagation(); onToggleTrade(); close() }}>
                  <span className={styles.cogMenuItemIcon}><TradingIcon size={12} /> {forTrade ? 'Stop offering for trade' : 'Mark all for trade'}</span>
                </button>
              )}
              <button className={uiStyles.responsiveMenuAction}
                onClick={e => { e.stopPropagation(); onEditBg(); close() }}>
                <span className={styles.cogMenuItemIcon}><ImageIcon size={12} /> Set background art</span>
              </button>
              {bgUrl && (
                <button className={uiStyles.responsiveMenuAction}
                  onClick={e => { e.stopPropagation(); onClearBg(); close() }}>
                  <span className={styles.cogMenuItemIcon}><RemoveIcon size={12} /> Clear background</span>
                </button>
              )}
              <button className={uiStyles.responsiveMenuAction}
                onClick={e => { e.stopPropagation(); onMoveToGroup?.(); close() }}>
                <span className={styles.cogMenuItemIcon}><BinderIcon size={12} /> Move to Group</span>
              </button>
              <button className={`${uiStyles.responsiveMenuAction} ${uiStyles.responsiveMenuActionDanger}`}
                onClick={e => { e.stopPropagation(); onDelete(); close() }}>
                <span className={styles.cogMenuItemIcon}><DeleteIcon size={12} /> Delete</span>
              </button>
            </div>
          )}
        </DropdownMenu>
      )}

      {renaming ? (
        <div className={styles.renameWrap} onClick={e => e.stopPropagation()}>
          <input
            ref={renameRef}
            className={styles.renameInput}
            value={renameVal}
            onChange={e => setRenameVal(e.target.value)}
            onKeyDown={handleRenameKey}
            maxLength={100}
          />
          <div className={styles.renameBtns}>
            <button className={styles.renameConfirm} onClick={e => { e.stopPropagation(); confirmRename() }}><CheckIcon size={13} /></button>
            <button className={styles.renameCancel} onClick={e => { e.stopPropagation(); setRenaming(false) }}><CloseIcon size={13} /></button>
          </div>
        </div>
      ) : (
        <div className={styles.folderName}>
          {folder.name}
          {forTrade && <span className={styles.tradeTag}><TradingIcon size={10} /> For trade</span>}
          {unsynced && <span className={styles.unsyncedTag}>Unsynced</span>}
        </div>
      )}
      <div className={styles.folderMeta}>
        <span>{qty} card{qty !== 1 ? 's' : ''}</span>
        <span style={{ color: value != null ? 'var(--green)' : 'var(--text-faint)' }}>
          {value != null
            ? formatPrice(value, priceSource)
            : pricesPending ? <ValueSkeleton /> : '—'}
        </span>
      </div>
    </div>
  )
}

// ── Binder list view ─────────────────────────────────────────────────────────
function _BinderListView({ cards, sfMap, priceSource }) {
  return (
    <div className={styles.listTable}>
      <div className={styles.listHeader}>
        <span>Card</span>
        <span>Set</span>
        <span className={styles.lhCenter}>Qty</span>
        <span className={styles.lhRight}>Price</span>
        <span className={styles.lhRight}>Total</span>
      </div>
      {cards.map(card => {
        const sf    = sfMap[getScryfallKey(card)]
        const qty   = card._folder_qty || card.qty || 1
        const price = getPrice(sf, card.foil, { price_source: priceSource })
        const img   = sf?.image_uris?.small || sf?.card_faces?.[0]?.image_uris?.small
        return (
          <div key={card.id} className={styles.listRow}>
            <div className={styles.lrCard}>
              {img
                ? <img src={img} className={styles.lrThumb} alt="" loading="lazy" />
                : <div className={styles.lrThumbEmpty} />
              }
              <div className={styles.lrNameWrap}>
                <span className={styles.lrName}>
                  {sf?.name || `${card.set_code?.toUpperCase()}-${card.collector_number}`}
                </span>
                {card.foil && <span className={styles.lrFoil}>FOIL</span>}
              </div>
            </div>
            <span className={styles.lrSet}>{sf?.set_name || (card.set_code || '').toUpperCase()}</span>
            <span className={styles.lrQty}>×{qty}</span>
            <span className={styles.lrPrice} style={{ color: price != null ? 'var(--green, #5dba70)' : 'var(--text-faint)' }}>
              {price != null ? formatPrice(price, priceSource) : '—'}
            </span>
            <span className={styles.lrTotal}>
              {price != null ? formatPrice(price * qty, priceSource) : '—'}
            </span>
            {card._folderName && <span className={styles.lrFolder}>{card._folderName}</span>}
          </div>
        )
      })}
    </div>
  )
}

// ── FolderBrowser ─────────────────────────────────────────────────────────────
function FolderBrowser({ folder = null, folders = [], title = '', noun = 'Binder', onBack, onCardAdded, onDelete, onSetBackground }) {
  const { price_source, default_sort, grid_density, nickname, new_decks_public, save: saveSettings } = useSettings()
  const { user } = useAuth()
  const toast = useToast()
  // The binder's own trade mark, mirrored locally so the header and menu follow
  // a toggle at once; the index reloads its folders on Back.
  const [folderForTrade, setFolderForTradeState] = useState(() => isFolderForTrade(folder))
  useEffect(() => { setFolderForTradeState(isFolderForTrade(folder)) }, [folder])
  const tradeSettingsQuery = useQuery({
    queryKey: ['tradeSettings', user?.id],
    queryFn: () => getTradeSettings(user.id),
    staleTime: 5 * 60 * 1000,
    enabled: !!user?.id,
  })
  const tradeAll = !!tradeSettingsQuery.data?.trade_all
  const [nicknamePrompt, setNicknamePrompt] = useState(false)
  const [nicknameDraft, setNicknameDraft]   = useState('')
  const [savingNickname, setSavingNickname]  = useState(false)
  const [cards, setCards]             = useState([])
  const [sfMap, setSfMap]             = useState({})
  const [allFolders]                  = useAllFolders(user?.id)
  const [loading, setLoading]         = useState(true)
  const [selected, setSelected]       = useState(null)
  const [search, setSearch]           = useState('')
  const [sort, setSort]               = useState(default_sort || 'name')
  const [filters, setFilters]         = useState({ ...EMPTY_FILTERS })
  const [selectMode, setSelectMode]   = useState(false)
  const [selectedCards, setSelectedCards] = useState(new Set())
  const [splitState, setSplitState]   = useState(new Map())
  const [showAddCard, setShowAddCard] = useState(false)
  const [showImport, setShowImport]   = useState(false)
  const [importText, setImportText]   = useState('')
  const [showExport, setShowExport]   = useState(false)
  const { viewMode, setViewMode, groupBy, setGroupBy } = useLibraryBrowserPreferences('binder')
  const [filterOpen, setFilterOpen]   = useState(false)
  const [hoverImg, setHoverImg]       = useState(null)
  const [hoverPos, setHoverPos]       = useState({ x: 0, y: 0 })
  const [reloadKey, setReloadKey]     = useState(0)
  const [showArtPicker, setShowArtPicker] = useState(false)
  const isAllView = !folder
  const folderBgUrl = parseFolderBgUrl(folder?.description)
  const browserTitle = title || folder?.name || `All ${noun} Cards`
  const openImport = () => { setImportText(''); setShowImport(true) }

  // Trade Post share link — the For Trade binder is the "haves" side of a user's
  // public /trade/:username post. The slug is their nickname, so prompt for one
  // when it's missing rather than dead-ending on "set a nickname in Settings".
  const copyTradeLink = async (name) => {
    try {
      await navigator.clipboard.writeText(getPublicAppUrl(`/trade/${encodeURIComponent(name)}`))
      toast.success('Trade link copied.')
    } catch {
      toast.error('Could not copy the trade link.')
    }
  }
  const handleTradeLink = () => {
    if (nickname) { copyTradeLink(nickname); return }
    setNicknameDraft('')
    setNicknamePrompt(true)
  }
  const confirmNickname = async () => {
    const name = nicknameDraft.trim()
    if (!name || savingNickname) return
    setSavingNickname(true)
    try {
      await saveSettings({ nickname: name })
      setNicknamePrompt(false)
      await copyTradeLink(name)
    } catch {
      toast.error('Could not save your nickname.')
    } finally {
      setSavingNickname(false)
    }
  }

  // Inline rename: click the title (same treatment as the deck browser)
  const [folderName, setFolderName] = useState(folder?.name || '')
  const [renamingFolder, setRenamingFolder] = useState(false)
  const [renameVal, setRenameVal] = useState(folder?.name || '')
  const renameInputRef = useRef(null)
  useEffect(() => { setFolderName(folder?.name || ''); setRenameVal(folder?.name || '') }, [folder?.name])
  useEffect(() => { if (renamingFolder) renameInputRef.current?.select() }, [renamingFolder])
  const startRenameFolder = () => { if (!folder) return; setRenameVal(folderName); setRenamingFolder(true) }
  const commitRenameFolder = async () => {
    setRenamingFolder(false)
    await commitFolderRename({
      folderId: folder?.id,
      nextName: renameVal,
      currentName: folderName,
      // Renames both halves of a linked deck pair; a no-op extra for binders.
      rename: renameFolder,
      setName: setFolderName,
      invalidate: () => invalidatePlacementCaches({ includeFolders: true }),
      notifySuccess: () => toast.success(`${noun} renamed.`),
      notifyError: msg => toast.error(msg),
    })
  }

  // Viewport scrollbar width exposed as --sbw so CSS can park the scrollbar
  // in the page gutter (0 on overlay-scrollbar platforms) — deck-browser parity.
  const viewportRef = useRef(null)
  const [viewportSbw, setViewportSbw] = useState(0)
  const viewportRefCb = useCallback(el => {
    viewportRef.current = el
    if (!el) return
    const measure = () => setViewportSbw(el.offsetWidth - el.clientWidth)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
  }, [])
  const folderIds = useMemo(() => folders.map(f => f.id), [folders])
  const moveFolders = useMemo(() => allFolders.filter(f => !isGroupFolder(f) && f.id !== folder?.id), [allFolders, folder?.id])
  const getCardKey = useCallback((card) => card?._displayKey || card?.id, [])
  const cardByKey = useMemo(() => {
    const m = new Map()
    for (const c of cards) {
      m.set(c?._displayKey || c?.id, c)
      if (c?.id != null && !m.has(c.id)) m.set(c.id, c)
    }
    return m
  }, [cards])
  const handleHover = useCallback((img) => setHoverImg(img), [])
  const handleHoverEnd = useCallback(() => setHoverImg(null), [])
  const handleMouseMove = useCallback((e) => setHoverPos({ x: e.clientX, y: e.clientY }), [])

  // Phase A: load cards from IDB immediately (fast path).
  //
  // Split per view so an open folder never reloads because the folder *list*
  // changed. The index owns `folders`, and it replaces that array whenever any
  // folder row is edited — setting a background, for one. Depending on it here
  // meant an unrelated edit tore the open binder back down to its loading state
  // and re-read IDB for no reason.
  const isSingleFolderView = !isAllView && !!folder?.id
  useEffect(() => {
    if (!isSingleFolderView) return
    let cancelled = false
    const load = async () => {
      setLoading(true)
      const fcRows = await getLocalFolderCards(folder.id)
      const cardIds = fcRows.map(r => r.card_id).filter(Boolean)
      const localCards = await getCardsByIds(cardIds)
      if (cancelled) return
      const cardById = Object.fromEntries(localCards.map(c => [c.id, c]))
      setCards(fcRows
        .filter(r => cardById[r.card_id])
        .map(r => ({ ...cardById[r.card_id], _folder_qty: r.qty, _trade_mark: r.trade_qty ?? null })))
      setLoading(false)
    }
    load()
    return () => { cancelled = true }
  }, [folder?.id, isSingleFolderView, reloadKey])

  useEffect(() => {
    if (!isAllView) return
    let cancelled = false
    const load = async () => {
      setLoading(true)
      const folderNameById = Object.fromEntries(folders.map(f => [f.id, f.name]))
      const allFcRows = await getAllLocalFolderCards(folderIds)
      const uniqueIds = [...new Set(allFcRows.map(r => r.card_id).filter(Boolean))]
      const localCards = await getCardsByIds(uniqueIds)
      if (cancelled) return
      const cardById = Object.fromEntries(localCards.map(c => [c.id, c]))
      setCards(allFcRows
        .filter(r => cardById[r.card_id])
        .map(r => ({
          ...cardById[r.card_id],
          _folder_qty: r.qty,
          _trade_mark: r.trade_qty ?? null,
          _folderName: folderNameById[r.folder_id] || '',
          _sourceFolderId: r.folder_id,
          _displayKey: `${r.folder_id}:${r.card_id}`,
        })))
      setLoading(false)
    }
    load()
    return () => { cancelled = true }
  }, [folderIds, folders, isAllView, reloadKey])

  // Reconcile the open binder with Supabase after the fast IDB paint. This keeps
  // cross-page moves, such as DeckBuilder sync, visible without visiting Collection.
  useEffect(() => {
    if (isAllView || !folder?.id) return
    let cancelled = false
    const reconcile = async () => {
      try {
        const rows = await fetchPlacementRowsForFolders('binder', [folder.id])
        if (cancelled) return
        await replaceLocalFolderCards([folder.id], rows).catch(() => {})
        const cardIds = rows.map(row => row.card_id).filter(Boolean)
        // Resolve against Supabase for anything IDB has not seen — these
        // placements are fresh off the network and may name cards added from
        // another device or another surface. An IDB-only join drops them and
        // the binder renders empty despite a successful reconcile.
        const localCards = await loadOwnedCardsByIds(user?.id, cardIds)
        if (cancelled) return
        const cardById = Object.fromEntries(localCards.map(c => [c.id, c]))
        setCards(rows
          .filter(row => cardById[row.card_id])
          .map(row => ({ ...cardById[row.card_id], _folder_qty: row.qty, _trade_mark: row.trade_qty ?? null }))
        )
      } catch (err) {
        console.warn('[Folders] placement reconcile unavailable:', err?.message || err)
      }
    }
    reconcile()
    return () => { cancelled = true }
  }, [folder?.id, isAllView, user?.id])

  // Phase B: load prices in background after cards are visible. Don't clear
  // the existing sfMap while loading — keeping the previous entries means
  // totalValue / per-card prices don't flicker to 0 between the IDB paint
  // and the Supabase reconcile.
  useEffect(() => {
    if (!cards.length) return
    let cancelled = false
    loadCardMapWithSharedPrices(cards, {
      priceLookup: 'set',
      // Paint card art without waiting for prices. Art comes from the metadata
      // pass and does not depend on the price overlay that follows it, so
      // publishing only at the end left a binder imageless for the whole load —
      // and the largest here holds 1,288 cards.
      //
      // This doubles as the warm-cache path: when nothing needs enriching, it
      // fires straight after the IndexedDB read, before any network call at all.
      onMetadataReady: map => {
        if (cancelled || !map) return
        setSfMap(prev => ({ ...prev, ...map }))
      },
    }).then(map => {
      if (cancelled || !map) return
      setSfMap(prev => ({ ...prev, ...map }))
    })
    return () => { cancelled = true }
  }, [cards])

  // Copies on offer per tile: the binder's own mark (or, in the all-binders view,
  // each row's binder), else that placement's count, else the whole collection.
  const tradeFolderIds = useMemo(() => new Set(folders.filter(isFolderForTrade).map(f => f.id)), [folders])
  const tradeCards = useMemo(() => cards.map(c => {
    const inTradeFolder = isAllView ? tradeFolderIds.has(c._sourceFolderId) : folderForTrade
    const tradeQty = placementTradeQty({
      qty: c._folder_qty ?? c.qty,
      tradeQty: c._trade_mark,
      folderForTrade: inTradeFolder,
      tradeAll,
    })
    return c._trade_qty === tradeQty ? c : { ...c, _trade_qty: tradeQty }
  }), [cards, folderForTrade, isAllView, tradeAll, tradeFolderIds])

  const filtered = useFilterWorker({ cards: tradeCards, sfMap, search, sort, filters, priceSource: price_source })

  const availableSets = useMemo(() => {
    const seen = {}
    for (const c of cards) {
      if (!c.set_code) continue
      if (!seen[c.set_code]) {
        const sf = sfMap[getScryfallKey(c)]
        seen[c.set_code] = sf?.set_name || c.set_code.toUpperCase()
      }
    }
    return Object.entries(seen)
      .map(([code, name]) => ({ code, name: name || code }))
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
  }, [cards, sfMap])

  const { totalValue, totalQty } = useMemo(() => {
    let v = 0, q = 0
    for (const c of cards) {
      const sf  = sfMap[getScryfallKey(c)]
      const p   = getPrice(sf, c.foil, { price_source }) ?? (parseFloat(c.purchase_price) || null)
      const qty = c._folder_qty || c.qty
      if (p != null) v += p * qty
      q += qty
    }
    return { totalValue: v, totalQty: q }
  }, [cards, sfMap, price_source])

  const selectedCard = !isAllView && selected ? (cardByKey.get(selected) ?? null) : null
  const selectedSf   = selectedCard ? sfMap[getScryfallKey(selectedCard)] : null
  // Prev/Next in the detail modal walks the browser's on-screen order, which
  // CardBrowserContent reports (grouping and the table's own column sort both
  // reorder the cards away from `filtered`).
  const [browseOrder, reportBrowseOrder] = useVisibleOrder()
  const getDetailPeek = useCallback(key => {
    const c = key == null ? null : cardByKey.get(key)
    return cardPeek(c, c ? sfMap[getScryfallKey(c)] : null)
  }, [cardByKey, sfMap])
  const detailNav = useCardDetailNav(browseOrder, selected, setSelected, getDetailPeek)
  const invalidatePlacementCaches = useCallback((options = {}) => (
    invalidateOwnedCollectionQueries(queryClient, user?.id, options).catch(() => {})
  ), [user?.id])

  const handleCardSave = useCallback((updatedCard) => {
    setCards(prev => prev.map(c => c.id === updatedCard.id ? { ...c, ...updatedCard } : c))
    void invalidatePlacementCaches({ includeCards: true })
  }, [invalidatePlacementCaches])

  const handleDetailDelete = useCallback(async () => {
    if (!selectedCard || !folder) return
    try {
      const { error } = await sb
        .from('folder_cards')
        .delete()
        .eq('folder_id', folder.id)
        .eq('card_id', selectedCard.id)
      if (error) throw error

      const prunedIds = await pruneUnplacedCards([selectedCard.id])
      const pruned = prunedIds.includes(selectedCard.id)
      let nextQty = selectedCard.qty || 1
      if (!pruned) {
        const placedQtyByCardId = await getPlacedQtyByCardIds([selectedCard.id])
        nextQty = placedQtyByCardId.get(selectedCard.id) || 0
        if (nextQty > 0) {
          const { error: cardErr } = await sb.from('cards').update({ qty: nextQty }).eq('id', selectedCard.id)
          if (cardErr) throw cardErr
          await putCards([{ ...selectedCard, qty: nextQty }]).catch(() => {})
        }
      }

      const { data: freshFc } = await sb.from('folder_cards')
        .select('id, folder_id, card_id, qty, trade_qty, updated_at')
        .eq('folder_id', folder.id)
      await replaceLocalFolderCards([folder.id], freshFc || []).catch(() => {})
      await invalidatePlacementCaches({ includeCards: true })
      setCards(prev => prev.filter(c => c.id !== selectedCard.id))
      setSelected(null)
      toast.success(`Deleted ${selectedCard._folder_qty || selectedCard.qty || 1} ${(selectedCard._folder_qty || selectedCard.qty || 1) === 1 ? 'card' : 'cards'}.`)
    } catch (e) {
      console.error('[Folders] detail delete failed:', e)
      setReloadKey(key => key + 1)
    }
  }, [selectedCard, folder, toast, invalidatePlacementCaches])

  const clearSelect = () => { setSelectedCards(new Set()); setSplitState(new Map()); setSelectMode(false) }
  const toggleSelectMode = () => { setSelectMode(v => { if (v) clearSelect(); return !v }) }

  const onToggleSelect = useCallback((id, totalQty) => {
    setSelectedCards(prev => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
        setSplitState(s => { const n = new Map(s); n.delete(id); return n })
      } else if (totalQty > 1) {
        next.add(id)
        setSplitState(s => new Map(s).set(id, 1))
      } else {
        next.add(id)
      }
      return next
    })
  }, [])

  const onAdjustQty = useCallback((id, delta, totalQty) => {
    setSplitState(prev => {
      const current = prev.get(id) ?? 1
      const next = Math.min(totalQty, current + delta)
      if (next <= 0) {
        setSelectedCards(sel => {
          const updated = new Set(sel)
          updated.delete(id)
          return updated
        })
        const updated = new Map(prev)
        updated.delete(id)
        return updated
      }
      return new Map(prev).set(id, next)
    })
  }, [])

  const selectedQty = useMemo(() =>
    [...selectedCards].reduce((sum, id) => {
      return sum + (splitState.get(id) ?? 1)
    }, 0)
  , [selectedCards, splitState])

  const handleBulkDelete = () => trackActivity(async () => {
    const toDelete = [], toUpdate = []
    const selectedQtyByCardId = new Map()
    for (const id of selectedCards) {
      const card = cardByKey.get(id)
      if (!card) continue
      const totalQty = card?._folder_qty || card?.qty || 1
      const selQty = splitState.get(id) ?? 1
      const remaining = totalQty - selQty
      selectedQtyByCardId.set(card.id, (selectedQtyByCardId.get(card.id) || 0) + selQty)
      remaining > 0
        ? toUpdate.push({ id: card.id, folderId: card._sourceFolderId || folder.id, remaining })
        : toDelete.push({ id: card.id, folderId: card._sourceFolderId || folder.id })
    }
    await removeFolderCardPlacements(toDelete)
    for (const { id, folderId, remaining } of toUpdate) {
      await sb.from('folder_cards').update({ qty: remaining }).eq('folder_id', folderId).eq('card_id', id)
    }
    const prunedIds = toDelete.length ? await pruneUnplacedCards([...new Set(toDelete.map(row => row.id))]) : []
    const prunedSet = new Set(prunedIds)
    const affectedCardIds = [...selectedQtyByCardId.keys()]
    const placedQtyByCardId = await getPlacedQtyByCardIds(affectedCardIds.filter(id => !prunedSet.has(id)))
    for (const cardId of affectedCardIds) {
      if (prunedSet.has(cardId)) continue
      const card = cardByKey.get(cardId)
      if (!card) continue
      const nextQty = placedQtyByCardId.get(cardId) || 0
      if (nextQty <= 0) continue
      const { error: cardErr } = await sb.from('cards').update({ qty: nextQty }).eq('id', cardId)
      if (cardErr) throw cardErr
      await putCards([{ ...card, qty: nextQty }]).catch(() => {})
    }
    const sourceFolderIds = [...new Set(
      [...toDelete, ...toUpdate].map(row => row.folderId).filter(Boolean)
    )]
    if (sourceFolderIds.length) {
      const { data: freshFc } = await sb.from('folder_cards')
        .select('id, folder_id, card_id, qty, trade_qty, updated_at')
        .in('folder_id', sourceFolderIds)
      await replaceLocalFolderCards(sourceFolderIds, freshFc || []).catch(() => {})
    }
    await invalidatePlacementCaches({ includeCards: true })
    setCards(prev => prev.map(c => {
      if (!selectedCards.has(getCardKey(c))) return c
      const totalQty = c._folder_qty || c.qty || 1
      const selQty = splitState.get(getCardKey(c)) ?? 1
      const remaining = totalQty - selQty
      return remaining > 0 ? { ...c, qty: placedQtyByCardId.get(c.id) || c.qty || 1, _folder_qty: remaining } : null
    }).filter(Boolean))
    clearSelect()
    toast.success(`Deleted ${selectedQty} ${selectedQty === 1 ? 'card' : 'cards'}.`)
  })

  const handleMarkForTrade = async (forTrade) => {
    const entries = []
    for (const key of selectedCards) {
      const card = cardByKey.get(key)
      const folderId = isAllView ? card?._sourceFolderId : folder?.id
      if (!card || !folderId) continue
      const inTradeFolder = isAllView ? tradeFolderIds.has(folderId) : folderForTrade
      const selectedQty = splitState.get(key) ?? 1
      entries.push({
        folderId, cardId: card.id, key, selected: selectedQty,
        qty: tradeOverrideFor({
          forTrade, selectedQty, placementQty: card._folder_qty ?? card.qty, scopeActive: tradeAll || inTradeFolder,
        }),
      })
    }
    if (!entries.length) return
    try {
      await setTradeMarks(entries)
      const byKey = new Map(entries.map(e => [e.key, e]))
      setCards(prev => prev.map(c => {
        const hit = byKey.get(getCardKey(c))
        if (!hit) return c
        return { ...c, _trade_mark: hit.qty == null ? null : Math.min(hit.qty, c._folder_qty ?? c.qty ?? 1) }
      }))
      const copies = entries.reduce((sum, e) => sum + e.selected, 0)
      toast.success(forTrade
        ? `Marked ${copies} ${copies === 1 ? 'copy' : 'copies'} for trade.`
        : `Stopped offering ${entries.length} ${entries.length === 1 ? 'card' : 'cards'}.`)
      clearSelect()
      void invalidatePlacementCaches()
    } catch (e) {
      toast.error(e?.message || 'Could not update trade marks.')
    }
  }

  const toggleFolderForTrade = async () => {
    if (!folder?.id) return
    const next = !folderForTrade
    try {
      await saveFolderForTrade(folder.id, next)
      setFolderForTradeState(next)
      // The server drops positive copy counts the new mark covers; exclusions stay.
      if (next) setCards(prev => prev.map(c => (c._trade_mark > 0 ? { ...c, _trade_mark: null } : c)))
      toast.success(next
        ? `Everything in ${folderName} is now offered on your trade post.`
        : `${folderName} is no longer offered for trade.`)
      void invalidatePlacementCaches()
    } catch (e) {
      toast.error(e?.message || 'Could not update the trade mark.')
    }
  }

  const handleMoveToFolder = (targetFolder) => trackActivity(async () => {
    const toDelete = [], toUpdate = []
    const placementRows = []
    const targetIsDeck = targetFolder.type === 'deck'

    for (const id of selectedCards) {
      const card = cardByKey.get(id)
      if (!card) continue
      const sourceFolderId = card._sourceFolderId || folder.id
      if (sourceFolderId === targetFolder.id) continue
      const totalQty = card?._folder_qty || card?.qty || 1
      const selQty = splitState.get(id) ?? 1
      const remaining = totalQty - selQty
      placementRows.push({ card_id: card.id, qty: selQty })
      remaining > 0
        ? toUpdate.push({ id: card.id, folderId: sourceFolderId, remaining })
        : toDelete.push({ id: card.id, folderId: sourceFolderId })
    }

    if (placementRows.length) await upsertPlacementRows(
      { ...targetFolder, user_id: targetFolder.user_id || user.id },
      placementRows
    )

    await removeFolderCardPlacements(toDelete)
    for (const { id, folderId, remaining } of toUpdate) {
      await sb.from('folder_cards').update({ qty: remaining }).eq('folder_id', folderId).eq('card_id', id)
    }

    // Sync IDB for every source binder represented in the move.
    const sourceFolderIds = [...new Set(
      [...toDelete, ...toUpdate].map(row => row.folderId).filter(Boolean)
    )]
    if (sourceFolderIds.length) {
      const { data: freshFc } = await sb.from('folder_cards')
        .select('id, folder_id, card_id, qty, trade_qty, updated_at').in('folder_id', sourceFolderIds)
      await replaceLocalFolderCards(sourceFolderIds, freshFc || []).catch(() => {})
    }
    // Sync IDB for target (binder or deck)
    if (targetIsDeck) {
      const { data: freshDa } = await sb.from('deck_allocations')
        .select('id, deck_id, user_id, card_id, qty, trade_qty, updated_at').eq('deck_id', targetFolder.id)
      await replaceDeckAllocations([targetFolder.id], freshDa || []).catch(() => {})
    } else {
      const { data: freshFc } = await sb.from('folder_cards')
        .select('id, folder_id, card_id, qty, trade_qty, updated_at').eq('folder_id', targetFolder.id)
      await replaceLocalFolderCards([targetFolder.id], freshFc || []).catch(() => {})
    }
    await invalidatePlacementCaches()

    setCards(prev => prev.map(c => {
      if (!selectedCards.has(getCardKey(c))) return c
      const totalQty = c._folder_qty || c.qty || 1
      const selQty = splitState.get(getCardKey(c)) ?? 1
      const remaining = totalQty - selQty
      return remaining > 0 ? { ...c, _folder_qty: remaining } : null
    }).filter(Boolean))
    clearSelect()
    const movedQty = placementRows.reduce((sum, row) => sum + row.qty, 0)
    if (movedQty > 0) toast.success(`Moved ${movedQty} ${movedQty === 1 ? 'card' : 'cards'} to ${targetFolder.name}.`)
  })

  if (loading) return <BrowserSkeleton viewMode={viewMode} density={grid_density} label={`Loading ${noun.toLowerCase()}`} />

  return (
    <div className={styles.browserPage} onMouseMove={handleMouseMove} onMouseLeave={handleHoverEnd}>
      {/* ── Header + search: one dock (deck-browser parity) ── */}
      <div className={styles.browserDock}>
      <div className={styles.binderHeader}>
        {folderBgUrl && (
          <div className={styles.binderHeaderBg} style={{ backgroundImage: `url(${folderBgUrl})` }} aria-hidden="true" />
        )}
        <div className={styles.binderTitleRow}>
          <div className={styles.binderTitleBlock}>
          {renamingFolder ? (
            <input
              ref={renameInputRef}
              className={styles.binderTitleInput}
              value={renameVal}
              maxLength={100}
              onChange={e => setRenameVal(e.target.value)}
              onBlur={commitRenameFolder}
              onKeyDown={e => {
                if (e.key === 'Enter') commitRenameFolder()
                if (e.key === 'Escape') { setRenameVal(folderName); setRenamingFolder(false) }
              }}
              aria-label={`${noun} name`}
            />
          ) : (
            <h2 className={styles.binderTitle}>
              {folder ? (
                <button className={styles.binderTitleBtn} onClick={startRenameFolder} title={`Rename ${noun.toLowerCase()}`}>
                  {folderName}
                </button>
              ) : browserTitle}
            </h2>
          )}
          <div className={styles.binderMeta}>
            {folderForTrade && (
              <>
                <span className={styles.tradeTag}><TradingIcon size={10} /> For trade</span>
                <span className={styles.metaSep} aria-hidden="true">·</span>
              </>
            )}
            <span>{totalQty} cards</span>
            <span className={styles.metaSep} aria-hidden="true">·</span>
            <span className={styles.binderValue}>{formatPrice(totalValue, price_source)}</span>
          </div>
          </div>
          <div className={styles.browserHeaderActionsDesktop}>
            <Button size="sm" onClick={() => setShowAddCard(true)}><AddIcon size={12} /> Add Cards</Button>
            {isAllView ? (
              <Button variant="secondary" size="sm" onClick={() => setShowExport(true)}><ExportIcon size={12} /> Export</Button>
            ) : (
              <DropdownMenu
                title={`${noun} actions`}
                portal
                trigger={({ open, toggle }) => (
                  <DropdownTrigger open={open} toggle={toggle} icon={SettingsIcon} label="More" aria-label={`More ${noun.toLowerCase()} actions`} />
                )}
              >
                {({ close }) => (
                  <div className={uiStyles.responsiveMenuList}>
                    <button className={uiStyles.responsiveMenuAction} onClick={() => { toggleFolderForTrade(); close() }}><span><TradingIcon size={13} /> {folderForTrade ? 'Stop offering for trade' : 'Mark all for trade'}</span></button>
                    {folderForTrade && (
                      <button className={uiStyles.responsiveMenuAction} onClick={() => { handleTradeLink(); close() }}><span><ShareIcon size={13} /> Copy trade link</span></button>
                    )}
                    <button className={uiStyles.responsiveMenuAction} onClick={() => { startRenameFolder(); close() }}><span><EditIcon size={13} /> Rename</span></button>
                    {onSetBackground && (
                      <button className={uiStyles.responsiveMenuAction} onClick={() => { setShowArtPicker(true); close() }}><span><ImageIcon size={13} /> Set background art</span></button>
                    )}
                    {onSetBackground && folderBgUrl && (
                      <button className={uiStyles.responsiveMenuAction} onClick={() => { onSetBackground(null); close() }}><span><RemoveIcon size={13} /> Clear background</span></button>
                    )}
                    <button className={uiStyles.responsiveMenuAction} onClick={() => { openImport(); close() }}><span><ImportIcon size={13} /> Import</span></button>
                    <button className={uiStyles.responsiveMenuAction} onClick={() => { setShowExport(true); close() }}><span><ExportIcon size={13} /> Export</span></button>
                    {onDelete && (
                      <button className={`${uiStyles.responsiveMenuAction} ${uiStyles.responsiveMenuActionDanger}`} onClick={() => { onDelete(totalQty === 0); close() }}><span><DeleteIcon size={13} /> Delete {noun.toLowerCase()}</span></button>
                    )}
                  </div>
                )}
              </DropdownMenu>
            )}
          </div>
        </div>
        <div className={styles.browserBackRow}>
          <Button variant="secondary" size="sm" className={styles.browserBackBtn} onClick={onBack}>
            <ChevronLeftIcon size={13} /> Back to {noun}s
          </Button>
        </div>
      </div>

      {cards.length > 0 && <FilterBar
        search={search} setSearch={setSearch}
        sort={sort} setSort={setSort}
        filters={filters} setFilters={setFilters}
        mode="folder"
        sets={availableSets}
        selectMode={selectMode}
        onToggleSelectMode={toggleSelectMode}
        filterOpen={filterOpen}
        onFilterOpenChange={setFilterOpen}
        hideActionsMobile
        hideSortFilterMobile
      />}
      </div>

      {/* ── Control bar ── */}
      {cards.length > 0 && <div className={styles.binderControlBar}>
        <span className={styles.binderCount}>
          {filtered.length} of {cards.length} unique · {totalQty} total cards
        </span>
        <CardBrowserViewControls
          viewMode={viewMode}
          setViewMode={setViewMode}
          groupBy={groupBy}
          setGroupBy={setGroupBy}
          selectMode={selectMode}
          sort={sort}
          setSort={setSort}
          filters={filters}
          filterOpen={filterOpen}
          onToggleFilters={() => setFilterOpen(v => !v)}
          onAddCards={() => setShowAddCard(true)}
          onToggleSelectMode={toggleSelectMode}
          onImport={!isAllView ? openImport : undefined}
          onExport={() => setShowExport(true)}
          onDelete={!isAllView && onDelete ? () => onDelete(totalQty === 0) : undefined}
          deleteLabel={`Delete ${noun.toLowerCase()}`}
          tradeAction={!isAllView && folder ? {
            label: folderForTrade ? 'Stop offering for trade' : 'Mark all for trade',
            onClick: toggleFolderForTrade,
          } : null}
        />
      </div>}

      {selectMode && selectedCards.size > 0 && (
        <BulkActionBar
          selected={selectedCards}
          selectedQty={selectedQty}
          total={filtered.reduce((s, c) => s + (c._folder_qty || c.qty || 1), 0)}
          onSelectAll={() => {
            setSelectedCards(new Set(filtered.map(c => getCardKey(c))))
            setSplitState(new Map(
              filtered
                .filter(c => (c._folder_qty || c.qty || 1) > 1)
                .map(c => [getCardKey(c), c._folder_qty || c.qty || 1])
            ))
          }}
          onDeselectAll={clearSelect}
          onDelete={handleBulkDelete}
          onMoveToFolder={handleMoveToFolder}
          onMarkForTrade={handleMarkForTrade}
          folders={moveFolders}
          floatingMobile
          onCreateFolder={async (type, name) => {
            const { data: newFolder } = await sb.from('folders')
              .insert(withNewDeckVisibility({ name, type, user_id: user.id }, new_decks_public)).select().single()
            if (newFolder) await handleMoveToFolder(newFolder)
          }}
        />
      )}

      {cards.length === 0 && !isAllView && (
        <LibraryEmptyState
          compact
          icon={<BinderIcon size={32} />}
          title={`Add cards to ${folder.name}`}
          description="Import a collection file or add cards manually. Filters and views will appear once this binder contains cards."
          importAction={{
            label: 'Import cards',
            description: 'Drop a .csv or .txt file here, or click to paste or upload.',
            onClick: openImport,
            onFile: async file => { setImportText(await file.text()); setShowImport(true) },
          }}
          manualAction={{
            label: 'Add cards manually',
            icon: <AddIcon size={14} />,
            onClick: () => setShowAddCard(true),
          }}
        />
      )}
      {cards.length === 0 && isAllView && <EmptyState>No cards have been added to these {noun.toLowerCase()}s yet.</EmptyState>}
      {cards.length > 0 && filtered.length === 0 && <EmptyState>No cards match your search or filters.</EmptyState>}

      {filtered.length > 0 && (
        <div className={styles.browserViewport} ref={viewportRefCb} style={{ '--sbw': `${viewportSbw}px` }}>
          <CardBrowserContent
            cards={filtered}
            sfMap={sfMap}
            priceSource={price_source}
            viewMode={viewMode}
            groupBy={groupBy}
            density={grid_density}
            onSelect={isAllView ? () => {} : c => setSelected(c.id)}
            selectMode={selectMode}
            selectedCards={selectedCards}
            onToggleSelect={onToggleSelect}
            onAdjustQty={onAdjustQty}
            splitState={splitState}
            onEnterSelectMode={() => setSelectMode(true)}
            onHover={handleHover}
            onHoverEnd={handleHoverEnd}
            onVisibleOrder={reportBrowseOrder}
          />
        </div>
      )}
      {selectedCard && (
        <CardDetail
          {...detailNav}
          card={selectedCard}
          sfCard={selectedSf}
          folders={folder ? [folder] : []}
          allFolders={allFolders}
          priceSource={price_source}
          currentFolderId={folder.id}
          currentFolderType={folder.type}
          onSave={handleCardSave}
          onDelete={handleDetailDelete}
          onClose={() => setSelected(null)}
        />
      )}
      {hoverImg && (
        <div className={styles.floatingPreview}
          style={{ left: hoverPos.x + 18, top: Math.max(8, hoverPos.y - 160), pointerEvents: 'none' }}>
          <CardImg className={styles.floatingImg} url={hoverImg} width={FLOATING_PREVIEW_W} />
        </div>
      )}
      {showAddCard && user && (
        <AddCardModal
          userId={user.id}
          folderMode
          defaultFolderType={folder?.type || folders[0]?.type || 'binder'}
          defaultFolderId={folder?.id || null}
          onClose={() => setShowAddCard(false)}
          onSaved={async (result) => {
            if (result?.cards?.length) await putCards(result.cards)
            if (result?.placements?.length) {
              const targetType = result.folder?.type || folder?.type
              if (targetType === 'deck') await putDeckAllocations(result.placements)
              else await putFolderCards(result.placements)
            }
            setShowAddCard(false)
            await invalidatePlacementCaches({ includeCards: !!result?.cards?.length, includeFolders: !!result?.folder })
            setReloadKey(v => v + 1)
            onCardAdded?.()
          }}
        />
      )}
      {showImport && user && !isAllView && (
        <ImportModal
          userId={user.id}
          folderType={folder.type}
          folders={[folder]}
          defaultFolderId={folder.id}
          initialText={importText || undefined}
          onClose={() => setShowImport(false)}
          onSaved={() => {
            setShowImport(false)
            void invalidatePlacementCaches({ includeCards: true })
            setReloadKey(v => v + 1)
            onCardAdded?.()
          }}
        />
      )}
      {showExport && (
        <ExportModal
          cards={cards}
          sfMap={sfMap}
          title={browserTitle}
          folderType={folder?.type || folders[0]?.type || 'binder'}
          onClose={() => setShowExport(false)}
        />
      )}
      {nicknamePrompt && (
        <Modal onClose={() => setNicknamePrompt(false)}>
          <h2 style={{ fontFamily: 'var(--font-display)', color: 'var(--gold)', marginBottom: 10, fontSize: '1rem' }}>
            Set a nickname to share
          </h2>
          <p className={styles.nicknameHint}>
            Your trade link is <strong>deckloom.app/trade/&lt;nickname&gt;</strong>. Pick a nickname
            and we'll copy your link.
          </p>
          <Input
            value={nicknameDraft}
            onChange={e => setNicknameDraft(e.target.value)}
            placeholder="Your nickname"
            maxLength={40}
            onKeyDown={e => { if (e.key === 'Enter') confirmNickname(); if (e.key === 'Escape') setNicknamePrompt(false) }}
            autoFocus
          />
          <div className={styles.nicknameActions}>
            <Button variant="secondary" onClick={() => setNicknamePrompt(false)}>Cancel</Button>
            <Button onClick={confirmNickname} disabled={!nicknameDraft.trim() || savingNickname}>
              {savingNickname ? 'Saving…' : 'Save & copy link'}
            </Button>
          </div>
        </Modal>
      )}
      {showArtPicker && (
        <CardArtPicker
          onSelect={url => { onSetBackground?.(url); setShowArtPicker(false) }}
          onClose={() => setShowArtPicker(false)}
        />
      )}
    </div>
  )
}

// ── DeleteFolderModal — single folder (with cards) ────────────────────────────
function DeleteFolderModal({ folder, userId, onDone, onCancel }) {
  const { new_decks_public } = useSettings()
  const [mode, setMode]         = useState(null)   // 'binder' | 'deck' | 'delete'
  const [targetId, setTargetId] = useState('')
  const [allFolders, setAllFolders] = useState([])
  const [createName, setCreateName] = useState('')
  const [busy, setBusy]         = useState(false)
  const [loaded, setLoaded]     = useState(false)
  const [error, setError]       = useState('')

  useEffect(() => {
    sb.from('folders').select('id, name, type, user_id').eq('user_id', userId).in('type', ['binder', 'deck']).order('name')
      .then(({ data }) => {
        setAllFolders((data || []).filter(f => f.id !== folder.id))
        setLoaded(true)
      })
  }, [folder.id, userId])

  const targets = mode === 'binder'
    ? allFolders.filter(f => f.type === 'binder')
    : mode === 'deck'
      ? allFolders.filter(f => f.type === 'deck')
      : []

  const canConfirm = mode === 'delete' || ((mode === 'binder' || mode === 'deck') && targetId)

  const handleCreateTarget = async () => {
    if (!(mode === 'binder' || mode === 'deck')) return
    const name = createName.trim()
    if (!name || busy) return
    setBusy(true)
    const { data, error } = await sb.from('folders')
      .insert(withNewDeckVisibility({ user_id: folder.user_id, name, type: mode }, new_decks_public))
      .select('id, name, type, user_id')
      .single()
    setBusy(false)
    if (error || !data) return
    setAllFolders(prev => [...prev, data].sort((a, b) => a.name.localeCompare(b.name)))
    setTargetId(data.id)
    setCreateName('')
  }

  const handleConfirm = async () => {
    setError('')
    setBusy(true)
    try {
      const folderMeta = parseDeckMeta(folder.description || '{}')
      const linkedBuilderId = folder.type === 'deck' ? folderMeta.linked_builder_id : null
      const unlinkCounterpart = async () => {
        if (!linkedBuilderId) return
        const { data: counterpart } = await sb.from('folders').select('*').eq('id', linkedBuilderId).maybeSingle()
        if (counterpart) await unlinkPairedDeck({ counterpart })
      }
      if (mode === 'binder' || mode === 'deck') {
        const targetFolder = allFolders.find(f => f.id === targetId)
        const rows = await fetchFolderPlacementRows(folder)
        const savedRows = await upsertPlacementRows({ ...targetFolder, user_id: targetFolder?.user_id || userId }, rows)
        if (targetFolder?.type === 'deck') await putDeckAllocations(savedRows)
        else await putFolderCards(savedRows)
      } else if (mode === 'delete') {
        const rows = await fetchFolderPlacementRows(folder)
        const ids = rows.map(r => r.card_id)
        await unlinkCounterpart()
        await sb.from('folders').delete().eq('id', folder.id)
        if (folder.type === 'deck') await replaceDeckAllocations([folder.id], []).catch(() => {})
        else await replaceLocalFolderCards([folder.id], []).catch(() => {})
        if (ids.length) await pruneUnplacedCards(ids)
        onDone()
        return
      }
      await unlinkCounterpart()
      await sb.from('folders').delete().eq('id', folder.id)
      if (folder.type === 'deck') await replaceDeckAllocations([folder.id], []).catch(() => {})
      else await replaceLocalFolderCards([folder.id], []).catch(() => {})
      onDone()
    } catch (err) {
      setError(err.message || 'Could not delete this folder.')
      setBusy(false)
    }
  }

  const opts = [
    { key: 'binder', icon: '📁', label: 'Transfer to a binder',      desc: 'Move all cards into an existing binder' },
    { key: 'deck',   icon: '🃏', label: 'Transfer to another deck',   desc: 'Move all cards into another deck' },
    { key: 'delete', icon: null, label: 'Delete the cards',           desc: 'Remove these cards from your collection permanently' },
  ]

  return (
    <Modal onClose={onCancel}>
      <h2 style={{ fontFamily: 'var(--font-display)', color: 'var(--gold)', marginBottom: 4 }}>
        Delete "{folder.name}"
      </h2>
      <p style={{ color: 'var(--text-dim)', fontSize: '0.85rem', marginBottom: 16 }}>
        Cards must stay in a binder or deck. Choose what to do with them:
      </p>
      {!loaded ? (
        <p style={{ color: 'var(--text-faint)', fontSize: '0.85rem' }}>Loading…</p>
      ) : (
        <>
          <div className={styles.deleteModeOpts}>
            {opts.map(o => (
              <button key={o.key}
                className={`${styles.deleteModeBtn} ${mode === o.key ? styles.deleteModeBtnActive : ''}`}
                onClick={() => { setMode(o.key); setTargetId(''); setCreateName('') }}>
                <span className={styles.deleteModeIcon}>
                  {o.key === 'delete' ? <DeleteIcon size={16} /> : o.icon}
                </span>
                <span>
                  <div style={{ fontWeight: 600, marginBottom: 2 }}>{o.label}</div>
                  <div style={{ fontSize: '0.75rem', opacity: 0.7 }}>{o.desc}</div>
                </span>
              </button>
            ))}
          </div>

          {(mode === 'binder' || mode === 'deck') && (
            <>
              <Select className={styles.deleteTargetSelect}
                value={targetId} onChange={e => setTargetId(e.target.value)} title={`Select ${mode}`}>
                <option value="">— Select {mode} —</option>
                {targets.length === 0
                  ? <option disabled>No {mode}s available</option>
                  : targets.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
              </Select>
              <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                <input
                  className={styles.newGroupInput}
                  value={createName}
                  onChange={e => setCreateName(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') handleCreateTarget()
                  }}
                  placeholder={`Create new ${mode}…`}
                  maxLength={100}
                />
                <Button
                  size="sm"
                  disabled={busy || !createName.trim()}
                  onClick={handleCreateTarget}>
                  Create
                </Button>
              </div>
            </>
          )}

          {error && <p style={{ color: '#e07070', fontSize: '0.82rem', margin: '10px 0 0' }}>{error}</p>}

          <Button variant="danger" block style={{ marginTop: 16 }}
            disabled={!canConfirm || busy}
            onClick={handleConfirm}>
            {busy ? 'Working…' : 'Confirm Delete'}
          </Button>
        </>
      )}
    </Modal>
  )
}

// ── BulkDeleteModal — multiple folders ────────────────────────────────────────
function BulkDeleteModal({ nonEmpty, empty, userId, onDone, onCancel }) {
  const { new_decks_public } = useSettings()
  const [mode, setMode]         = useState(null)
  const [targetId, setTargetId] = useState('')
  const [allFolders, setAllFolders] = useState([])
  const [createName, setCreateName] = useState('')
  const [busy, setBusy]         = useState(false)
  const [loaded, setLoaded]     = useState(false)
  const [error, setError]       = useState('')

  const allSelectedIds = useMemo(() => new Set([...nonEmpty, ...empty].map(f => f.id)), [nonEmpty, empty])

  useEffect(() => {
    sb.from('folders').select('id, name, type, user_id').eq('user_id', userId).in('type', ['binder', 'deck']).order('name')
      .then(({ data }) => {
        setAllFolders((data || []).filter(f => !allSelectedIds.has(f.id)))
        setLoaded(true)
      })
  }, [userId])

  const targets = mode === 'binder'
    ? allFolders.filter(f => f.type === 'binder')
    : mode === 'deck'
      ? allFolders.filter(f => f.type === 'deck')
      : []

  const canConfirm = mode === 'delete' || ((mode === 'binder' || mode === 'deck') && targetId)

  const handleCreateTarget = async () => {
    if (!(mode === 'binder' || mode === 'deck')) return
    const ownerId = nonEmpty[0]?.user_id || empty[0]?.user_id
    const name = createName.trim()
    if (!ownerId || !name || busy) return
    setBusy(true)
    const { data, error } = await sb.from('folders')
      .insert(withNewDeckVisibility({ user_id: ownerId, name, type: mode }, new_decks_public))
      .select('id, name, type, user_id')
      .single()
    setBusy(false)
    if (error || !data) return
    setAllFolders(prev => [...prev, data].sort((a, b) => a.name.localeCompare(b.name)))
    setTargetId(data.id)
    setCreateName('')
  }

  const handleConfirm = async () => {
    setError('')
    setBusy(true)
    try {
      const linkedBuilderIds = new Set()
      const deleteCardIds = []
      for (const folder of nonEmpty) {
        const folderMeta = parseDeckMeta(folder.description || '{}')
        if (folder.type === 'deck' && folderMeta.linked_builder_id) linkedBuilderIds.add(folderMeta.linked_builder_id)
        if (mode === 'binder' || mode === 'deck') {
          const targetFolder = allFolders.find(f => f.id === targetId)
          const rows = await fetchFolderPlacementRows(folder)
          const savedRows = await upsertPlacementRows({ ...targetFolder, user_id: targetFolder?.user_id || userId }, rows)
          if (targetFolder?.type === 'deck') await putDeckAllocations(savedRows)
          else await putFolderCards(savedRows)
        } else if (mode === 'delete') {
          const rows = await fetchFolderPlacementRows(folder)
          deleteCardIds.push(...rows.map(row => row.card_id))
        }
      }
      for (const linkedBuilderId of linkedBuilderIds) {
        const { data: counterpart } = await sb.from('folders').select('*').eq('id', linkedBuilderId).maybeSingle()
        if (counterpart) await unlinkPairedDeck({ counterpart })
      }
      for (const folder of [...nonEmpty, ...empty]) {
        await sb.from('folders').delete().eq('id', folder.id)
        if (folder.type === 'deck') await replaceDeckAllocations([folder.id], []).catch(() => {})
        else await replaceLocalFolderCards([folder.id], []).catch(() => {})
      }
      if (mode === 'delete') {
        if (deleteCardIds.length) await pruneUnplacedCards(deleteCardIds)
      }
      onDone([...allSelectedIds])
    } catch (err) {
      setError(err.message || 'Could not delete these folders.')
      setBusy(false)
    }
  }

  const opts = [
    { key: 'binder', icon: '📁', label: 'Transfer to a binder',    desc: 'Move all cards into an existing binder' },
    { key: 'deck',   icon: '🃏', label: 'Transfer to another deck', desc: 'Move all cards into another deck' },
    { key: 'delete', icon: null, label: 'Delete the cards',         desc: 'Remove these cards from your collection permanently' },
  ]

  return (
    <Modal onClose={onCancel}>
      <h2 style={{ fontFamily: 'var(--font-display)', color: 'var(--gold)', marginBottom: 4 }}>
        Delete {nonEmpty.length + empty.length} folders
      </h2>
      {empty.length > 0 && (
        <p style={{ color: 'var(--text-dim)', fontSize: '0.82rem', marginBottom: 6 }}>
          {empty.length} empty folder{empty.length !== 1 ? 's' : ''} will be deleted automatically.
        </p>
      )}
      <p style={{ color: 'var(--text-dim)', fontSize: '0.85rem', marginBottom: 16 }}>
        {nonEmpty.length} folder{nonEmpty.length !== 1 ? 's' : ''} contain{nonEmpty.length === 1 ? 's' : ''} cards.
        Choose what to do with them:
      </p>
      {!loaded ? (
        <p style={{ color: 'var(--text-faint)', fontSize: '0.85rem' }}>Loading…</p>
      ) : (
        <>
          <div className={styles.deleteModeOpts}>
            {opts.map(o => (
              <button key={o.key}
                className={`${styles.deleteModeBtn} ${mode === o.key ? styles.deleteModeBtnActive : ''}`}
                onClick={() => { setMode(o.key); setTargetId(''); setCreateName('') }}>
                <span className={styles.deleteModeIcon}>
                  {o.key === 'delete' ? <DeleteIcon size={16} /> : o.icon}
                </span>
                <span>
                  <div style={{ fontWeight: 600, marginBottom: 2 }}>{o.label}</div>
                  <div style={{ fontSize: '0.75rem', opacity: 0.7 }}>{o.desc}</div>
                </span>
              </button>
            ))}
          </div>

          {(mode === 'binder' || mode === 'deck') && (
            <>
              <Select className={styles.deleteTargetSelect}
                value={targetId} onChange={e => setTargetId(e.target.value)} title={`Select ${mode}`}>
                <option value="">— Select {mode} —</option>
                {targets.length === 0
                  ? <option disabled>No {mode}s available</option>
                  : targets.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
              </Select>
              <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                <input
                  className={styles.newGroupInput}
                  value={createName}
                  onChange={e => setCreateName(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') handleCreateTarget()
                  }}
                  placeholder={`Create new ${mode}…`}
                  maxLength={100}
                />
                <Button
                  size="sm"
                  disabled={busy || !createName.trim()}
                  onClick={handleCreateTarget}>
                  Create
                </Button>
              </div>
            </>
          )}

          {error && <p style={{ color: '#e07070', fontSize: '0.82rem', margin: '10px 0 0' }}>{error}</p>}

          <Button variant="danger" block style={{ marginTop: 16 }}
            disabled={!canConfirm || busy}
            onClick={handleConfirm}>
            {busy ? 'Working…' : `Delete ${nonEmpty.length + empty.length} folders`}
          </Button>
        </>
      )}
    </Modal>
  )
}

// ── Main page ─────────────────────────────────────────────────────────────────
export default function FoldersPage({ type }) {
  const { user }                        = useAuth()
  const toast                           = useToast()
  const { price_source, default_sort,
          binder_sort, deck_sort, list_sort, new_decks_public, save: saveSettings } = useSettings()
  const sortSettingKey = type === 'deck' ? 'deck_sort' : type === 'list' ? 'list_sort' : 'binder_sort'
  const savedSort = type === 'deck' ? deck_sort : type === 'list' ? list_sort : binder_sort
  const [searchParams, setSearchParams] = useSearchParams()
  const [folders, setFolders]           = useState([])
  const [folderMeta, setFolderMeta]     = useState({})
  const [sort, setSort]                 = useState(savedSort || default_sort || 'name')
  const [folderSearch, setFolderSearch] = useState('')
  const [loading, setLoading]           = useState(true)
  // Counts land in Phase A; values only after Phase B's price load. This tracks
  // that gap so a tile can shimmer its value slot instead of showing "—", and
  // is cleared on every path Phase B can end on — including the ones where it
  // ends without prices — so nothing shimmers indefinitely.
  const [pricesPending, setPricesPending] = useState(true)
  const [activeFolder, setActiveFolder] = useState(null)
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [bulkDeleteData, setBulkDeleteData] = useState(null) // { nonEmpty, empty }
  const [bgTarget, setBgTarget]         = useState(null)
  const [selectMode, setSelectMode]     = useState(false)
  const [selectedIds, setSelectedIds]   = useState(new Set())
  const [moveToGroupTarget, setMoveToGroupTarget] = useState(null)
  const [showBulkMoveGroup, setShowBulkMoveGroup] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')
  const [showNewGroup, setShowNewGroup] = useState(false)
  const [showNewFolder, setShowNewFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [showImport, setShowImport] = useState(false)
  const [importModalText, setImportModalText] = useState('')
  const [showExportAll, setShowExportAll]     = useState(false)
  const [exportAllCards, setExportAllCards]   = useState([])
  const [exportAllSfMap, setExportAllSfMap]   = useState({})
  const [exportAllLoading, setExportAllLoading] = useState(false)

  const noun = type === 'deck' ? 'Deck' : type === 'list' ? 'List' : 'Binder'

  const openImport = () => {
    setImportModalText('')
    setShowImport(true)
  }

  const handleEmptyImportFile = async (file) => {
    setImportModalText(await file.text())
    setShowImport(true)
  }

  const handleSortChange = (val) => {
    setSort(val)
    saveSettings({ [sortSettingKey]: val })
  }

  // ── Export all folders of this type ──────────────────────────────────────────
  const handleExportAll = useCallback(async () => {
    setExportAllLoading(true)
    setShowExportAll(true)
    try {
      const folderIds = folders.map(f => f.id)
      if (!folderIds.length) { setExportAllLoading(false); return }

      // Flat placement rows — no nested selects
      let allRows = [], from = 0
      while (true) {
        const query = type === 'deck'
          ? sb.from('deck_allocations').select('deck_id, card_id, qty').in('deck_id', folderIds)
          : sb.from('folder_cards').select('folder_id, card_id, qty').in('folder_id', folderIds)
        const { data: page } = await query.range(from, from + 999)
        if (page?.length) allRows = [...allRows, ...page]
        if (!page || page.length < 1000) break
        from += 1000
      }

      // Join card data from IDB
      const uniqueCardIds = [...new Set(allRows.map(r => r.card_id).filter(Boolean))]
      const localCards = await getCardsByIds(uniqueCardIds)
      const cardById = new Map(localCards.map(c => [c.id, c]))
      const folderById = new Map(folders.map(f => [f.id, f]))

      const cards = allRows.map(row => {
        const folderId = row.deck_id || row.folder_id
        const folder = folderById.get(folderId)
        const card = cardById.get(row.card_id)
        if (!card) return null
        return { ...card, _folder_qty: row.qty, _folderName: folder?.name || '', _folderType: folder?.type || type }
      }).filter(Boolean)

      const sfMap = cards.length ? await loadCardMapWithSharedPrices(cards, { priceLookup: 'set' }) : {}
      setExportAllCards(cards)
      setExportAllSfMap(sfMap)
    } finally {
      setExportAllLoading(false)
    }
  }, [folders, type])

  // ── Supabase bg helper (merges bg_url into existing description JSON) ────────
  const invalidateFolderIndexCaches = useCallback((options = {}) => (
    invalidateOwnedCollectionQueries(queryClient, user?.id, { includeFolders: true, ...options }).catch(() => {})
  ), [user?.id])

  // Returns the new description string so an opened browser holding its own copy
  // (DeckBrowser) can resync. The description blob is shared with deck-link meta,
  // so the merge base is re-read rather than taken from the folder in hand: a
  // deck opened long enough to be paired with a builder deck has a description
  // newer than this page's copy, and merging onto the stale one would drop the
  // link.
  // A folder's trade mark offers everything in it on the Trade Post, cards added
  // later included, without moving a card.
  const toggleFolderTrade = useCallback(async (folder) => {
    const next = !isFolderForTrade(folder)
    try {
      await saveFolderForTrade(folder.id, next)
      setFolders(prev => prev.map(f => f.id === folder.id ? { ...f, for_trade: next } : f))
      setActiveFolder(prev => prev?.id === folder.id ? { ...prev, for_trade: next } : prev)
      toast.success(next
        ? `Everything in ${folder.name} is now offered on your trade post.`
        : `${folder.name} is no longer offered for trade.`)
      await invalidateFolderIndexCaches({ includePlacements: false })
    } catch (e) {
      toast.error(e?.message || 'Could not update the trade mark.')
    }
  }, [invalidateFolderIndexCaches, toast])

  const saveFolderBg = useCallback(async (folder, url) => {
    const { data: current } = await sb.from('folders').select('description').eq('id', folder.id).maybeSingle()
    const descStr = withFolderBgUrl(current?.description ?? folder.description, url)
    await sb.from('folders').update({ description: descStr }).eq('id', folder.id)
    setFolders(prev => prev.map(f => f.id === folder.id ? { ...f, description: descStr } : f))
    // The browser reads its header background off activeFolder, so it has to
    // move too when the background is set from inside an opened folder.
    setActiveFolder(prev => prev?.id === folder.id ? { ...prev, description: descStr } : prev)
    await invalidateFolderIndexCaches({ includePlacements: false })
    return descStr
  }, [invalidateFolderIndexCaches])

  // Holds the IDB-joined rows + card map so the price-only effect can recompute values
  // when price_source changes without re-walking IDB.
  const folderJoinRef = useRef({ allRows: [], cardById: {}, foldersData: [] })

  // Bumped after sfMap arrives, so the price-only effect recomputes values.
  const [sfMapVersion, setSfMapVersion] = useState(0)

  // Returns a meta object that merges new counts/qty over the previous one,
  // preserving any `value` already loaded. Without this, the second and
  // third setFolderMeta calls during loadFolders would null out the cached
  // values and the UI would flash "—" until prices reload.
  const computeMetaCounts = useCallback((foldersData, allRows, prevMeta) => {
    const meta = {}
    for (const f of foldersData) {
      const prev = prevMeta?.[f.id]
      meta[f.id] = { count: 0, totalQty: 0, value: prev?.value ?? null }
    }
    for (const row of allRows) {
      const folderId = row.deck_id || row.folder_id
      const m = meta[folderId]
      if (!m) continue
      m.count++
      m.totalQty += row.qty || 1
    }
    return meta
  }, [])

  const loadFolders = useCallback(async () => {
    setPricesPending(true)
    // Phase 0 — instant paint from React Query cache (already hydrated by idbQueryBridge)
    // and the persisted folder meta cache (last-known counts + values).
    let seeded = false
    const cachedFolders = queryClient.getQueryData(['folders', user.id])
    if (cachedFolders?.length) {
      const cachedTyped = cachedFolders
        .filter(f => f.type === type)
        .slice()
        .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
      if (cachedTyped.length) {
        setFolders(cachedTyped)
        const cachedPlacements = queryClient.getQueryData(['folderPlacements', user.id])
        const idSet = new Set(cachedTyped.map(f => f.id))
        const cachedRows = cachedPlacements
          ? (type === 'deck'
              ? (cachedPlacements.deckAllocations || []).filter(r => idSet.has(r.deck_id))
              : (cachedPlacements.folderCards || []).filter(r => idSet.has(r.folder_id)))
          : []
        const seedMeta = computeMetaCounts(cachedTyped, cachedRows)
        // Overlay last-known values from the persisted meta cache so the user
        // sees real $ values on the index, not "—". Only trust the cached values
        // if they were computed with the same price_source the user has set now.
        try {
          const persisted = await getFolderMetaCache(user.id, type)
          if (persisted?.meta && persisted.priceSource === price_source) {
            for (const folderId of Object.keys(seedMeta)) {
              const cachedVal = persisted.meta[folderId]?.value
              if (cachedVal != null) seedMeta[folderId].value = cachedVal
            }
          }
        } catch {}
        setFolderMeta(seedMeta)
        if (cachedPlacements) {
          setLoading(false)
          seeded = true
        }
      }
    }

    if (!seeded) setLoading(true)

    const { data: foldersData, error: foldersError } = await sb
      .from('folders').select('*')
      .eq('user_id', user.id).eq('type', type).order('name')

    // Network/RLS error: keep cached folders on screen rather than wiping them.
    if (foldersError) { if (!seeded) setLoading(false); setPricesPending(false); return }
    if (!foldersData?.length) {
      folderJoinRef.current = { allRows: [], cardById: {}, foldersData: [] }
      setFolders([]); setFolderMeta({}); setLoading(false); setPricesPending(false); return
    }
    setFolders(foldersData)

    const ids = foldersData.map(f => f.id)

    // Phase A: read counts from IDB — fast, no network. Single bulk transaction either way.
    let allRows = type === 'deck'
      ? await getAllDeckAllocationsForFolders(ids)
      : await getAllLocalFolderCards(ids)

    let uniqueCardIds = [...new Set(allRows.map(r => r.card_id).filter(Boolean))]
    let localCards = await getCardsByIds(uniqueCardIds)
    let cardById = Object.fromEntries(localCards.map(c => [c.id, c]))

    folderJoinRef.current = { allRows, cardById, foldersData }
    // An empty IDB read is not evidence that every folder is empty — it also
    // happens when the local cache has not been populated (or was replaced)
    // yet. Zeroing known counts here makes every tile read "0 cards" until the
    // Supabase reconcile below lands. Keep what we had and let A2 be the truth.
    if (allRows.length) {
      setFolderMeta(prev => computeMetaCounts(foldersData, allRows, prev))
    }
    setLoading(false)

    // Phase A2: reconcile placement counts from Supabase. The index is otherwise
    // dependent on whatever workflow last refreshed IndexedDB.
    try {
      const remoteRows = await fetchPlacementRowsForFolders(type, ids)
      if (type === 'deck') await replaceDeckAllocations(ids, remoteRows).catch(() => {})
      else await replaceLocalFolderCards(ids, remoteRows).catch(() => {})
      allRows = remoteRows
      uniqueCardIds = [...new Set(allRows.map(r => r.card_id).filter(Boolean))]
      // Same as the single-binder reconcile: an IDB-only join here left the
      // index showing a correct card count with no value, because the cards
      // behind the fresh placements were not in the local cache yet.
      localCards = await loadOwnedCardsByIds(user.id, uniqueCardIds)
      cardById = Object.fromEntries(localCards.map(c => [c.id, c]))
      folderJoinRef.current = { allRows, cardById, foldersData }
      setFolderMeta(prev => computeMetaCounts(foldersData, allRows, prev))
    } catch (err) {
      console.warn('[Folders] folder placement reconcile unavailable:', err?.message || err)
    }

    // Phase B: load prices in background and fill in values (consumed by the price-only effect below)
    if (!uniqueCardIds.length) { setPricesPending(false); return }
    const priceCards = uniqueCardIds.map(id => cardById[id]).filter(Boolean)
    if (!priceCards.length) { setPricesPending(false); return }
    let sfMap
    try {
      sfMap = await loadCardMapWithSharedPrices(priceCards, { priceLookup: 'set' })
    } catch (err) {
      console.warn('[Folders] price load failed:', err?.message || err)
    }
    if (!sfMap) { setPricesPending(false); return }
    folderJoinRef.current = { ...folderJoinRef.current, sfMap }
    setSfMapVersion(v => v + 1)
    // `price_source` is deliberately not a dependency: adding it would re-walk
    // IDB on every currency switch. The price-only effect just below recomputes
    // values from the cached join instead, which is the whole point of Phase B.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [user.id, type, computeMetaCounts])

  useEffect(() => { loadFolders() }, [loadFolders])

  // Price phase — recomputes folder values when price_source changes without re-walking IDB.
  useEffect(() => {
    const { allRows, cardById, foldersData, sfMap } = folderJoinRef.current
    if (!sfMap || !foldersData?.length) return
    const next = {}
    for (const f of foldersData) next[f.id] = { count: 0, totalQty: 0, value: 0 }
    for (const row of allRows) {
      const folderId = row.deck_id || row.folder_id
      const m = next[folderId]
      if (!m) continue
      m.count++
      m.totalQty += row.qty || 1
      const card = cardById[row.card_id]
      if (!card) continue
      const sf = sfMap[getScryfallKey(card)]
      const p  = getPrice(sf, card.foil, { price_source }) ?? (parseFloat(card.purchase_price) || null)
      if (p != null) m.value += p * (row.qty || 1)
    }
    setFolderMeta(next)
    // Cleared here rather than next to setSfMapVersion: doing it there would
    // land a render with pending=false and value still null, flashing "—"
    // between the shimmer and the price.
    setPricesPending(false)
    // Persist for instant paint on next visit.
    setFolderMetaCache(user.id, type, next, price_source).catch(() => {})
  }, [sfMapVersion, price_source, user.id, type])

  // Auto-open folder from URL param
  useEffect(() => {
    const folderId = searchParams.get('folder')
    if (!folderId || !folders.length) return
    const target = folders.find(f => f.id === folderId)
    if (target) {
      setActiveFolder(target)
      setSearchParams({}, { replace: true })
    }
  }, [folders, searchParams])

  const deleteFolder = async (id) => {
    await sb.from('folders').delete().eq('id', id)
    if (type === 'deck') await replaceDeckAllocations([id], []).catch(() => {})
    else await replaceLocalFolderCards([id], []).catch(() => {})
    setFolders(prev => prev.filter(f => f.id !== id))
    await invalidateFolderIndexCaches({ includeCards: true })
  }

  const renameFolderRow = useCallback(async (folder, newName) => {
    // Renames both halves of a linked deck pair; a no-op extra for binders.
    await renameFolder(folder.id, newName)
    setFolders(prev => prev.map(f => f.id === folder.id ? { ...f, name: newName } : f))
    await invalidateFolderIndexCaches({ includePlacements: false })
  }, [invalidateFolderIndexCaches])

  // Smart single-folder delete: empty → direct; has cards → show modal
  const handleDeleteClick = (folder) => {
    const isEmpty = (folderMeta[folder.id]?.totalQty || 0) === 0
    if (isEmpty) {
      deleteFolder(folder.id)
    } else {
      setDeleteTarget(folder)
    }
  }

  // Bulk delete handler
  const handleBulkDelete = () => {
    const selected = folders.filter(f => selectedIds.has(f.id))
    const nonEmpty = selected.filter(f => (folderMeta[f.id]?.totalQty || 0) > 0)
    const empty    = selected.filter(f => (folderMeta[f.id]?.totalQty || 0) === 0)
    if (nonEmpty.length > 0) {
      setBulkDeleteData({ nonEmpty, empty })
    } else {
      // All empty — delete directly
      trackActivity(Promise.all(selected.map(f => sb.from('folders').delete().eq('id', f.id))).then(async () => {
        const ids = selected.map(f => f.id)
        if (type === 'deck') await replaceDeckAllocations(ids, []).catch(() => {})
        else await replaceLocalFolderCards(ids, []).catch(() => {})
        await invalidateFolderIndexCaches({ includeCards: true })
        setFolders(prev => prev.filter(f => !selectedIds.has(f.id)))
        setSelectedIds(new Set())
        setSelectMode(false)
      }))
    }
  }

  const toggleSelected = (id) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  const exitSelectMode = () => { setSelectMode(false); setSelectedIds(new Set()) }

  const bulkMoveToGroup = async (groupId) => {
    const selected = folders.filter(f => selectedIds.has(f.id) && !isGroupFolder(f))
    for (const folder of selected) {
      const newDesc = setFolderDescKey(folder.description, 'groupId', groupId || null)
      await sb.from('folders').update({ description: newDesc }).eq('id', folder.id)
      setFolders(prev => prev.map(f => f.id === folder.id ? { ...f, description: newDesc } : f))
    }
    await invalidateFolderIndexCaches({ includePlacements: false })
    setShowBulkMoveGroup(false)
    setSelectedIds(new Set())
    setSelectMode(false)
  }

  // ── Group management ─────────────────────────────────────────────────────────
  const createGroup = async (name) => {
    if (!name.trim()) return
    const desc = JSON.stringify({ isGroup: true, sort_order: groups.length })
    const { data } = await sb.from('folders').insert({
      user_id: user.id, type, name: name.trim(), description: desc,
    }).select().single()
    if (data) setFolders(prev => [...prev, data])
    await invalidateFolderIndexCaches({ includePlacements: false })
  }

  const createFolder = async () => {
    if (!newFolderName.trim()) return
    const { data } = await sb.from('folders').insert(withNewDeckVisibility({
      user_id: user.id, type, name: newFolderName.trim(),
    }, new_decks_public)).select().single()
    if (data) { setFolders(prev => [...prev, data]); setShowNewFolder(false); setNewFolderName('') }
    await invalidateFolderIndexCaches({ includePlacements: false })
  }

  const reorderGroup = async (group, direction) => {
    const idx = groups.findIndex(g => g.id === group.id)
    const swapIdx = direction === 'up' ? idx - 1 : idx + 1
    if (swapIdx < 0 || swapIdx >= groups.length) return
    const other = groups[swapIdx]
    const orderA = parseFolderDesc(group.description).sort_order ?? idx
    const orderB = parseFolderDesc(other.description).sort_order ?? swapIdx
    const newDescA = setFolderDescKey(group.description, 'sort_order', orderB)
    const newDescB = setFolderDescKey(other.description, 'sort_order', orderA)
    await Promise.all([
      sb.from('folders').update({ description: newDescA }).eq('id', group.id),
      sb.from('folders').update({ description: newDescB }).eq('id', other.id),
    ])
    setFolders(prev => prev.map(f => {
      if (f.id === group.id) return { ...f, description: newDescA }
      if (f.id === other.id) return { ...f, description: newDescB }
      return f
    }))
    await invalidateFolderIndexCaches({ includePlacements: false })
  }

  const deleteGroup = async (group) => {
    // Ungroup all binders in this group (remove their groupId)
    const members = folders.filter(f => parseFolderDesc(f.description).groupId === group.id)
    for (const f of members) {
      const newDesc = setFolderDescKey(f.description, 'groupId', null)
      await sb.from('folders').update({ description: newDesc }).eq('id', f.id)
      setFolders(prev => prev.map(x => x.id === f.id ? { ...x, description: newDesc } : x))
    }
    await sb.from('folders').delete().eq('id', group.id)
    setFolders(prev => prev.filter(f => f.id !== group.id))
    await invalidateFolderIndexCaches({ includePlacements: false })
  }

  const moveToGroup = async (folder, groupId) => {
    const newDesc = setFolderDescKey(folder.description, 'groupId', groupId || null)
    await sb.from('folders').update({ description: newDesc }).eq('id', folder.id)
    setFolders(prev => prev.map(f => f.id === folder.id ? { ...f, description: newDesc } : f))
    await invalidateFolderIndexCaches({ includePlacements: false })
    setMoveToGroupTarget(null)
  }

  const sortedFolders = useMemo(
    () => sortFolders(folders, folderMeta, sort),
    [folders, folderMeta, sort]
  )

  const groups = useMemo(() =>
    sortedFolders
      .filter(isGroupFolder)
      .sort((a, b) => {
        const ao = parseFolderDesc(a.description).sort_order ?? 9999
        const bo = parseFolderDesc(b.description).sort_order ?? 9999
        return ao - bo || a.name.localeCompare(b.name)
      }),
    [sortedFolders]
  )
  const regularFolders = useMemo(() => sortedFolders.filter(f => !isGroupFolder(f)), [sortedFolders])
  const foldersByGroup = useMemo(() => {
    const map = {}
    for (const f of regularFolders) {
      const gid = parseFolderDesc(f.description).groupId
      if (gid) {
        if (!map[gid]) map[gid] = []
        map[gid].push(f)
      }
    }
    return map
  }, [regularFolders])
  const normalizedFolderSearch = folderSearch.trim().toLowerCase()
  const filteredRegularFolders = useMemo(() => {
    if (!normalizedFolderSearch) return regularFolders
    return regularFolders.filter(f => f.name.toLowerCase().includes(normalizedFolderSearch))
  }, [regularFolders, normalizedFolderSearch])
  const filteredGroups = useMemo(() => {
    if (!normalizedFolderSearch) return groups
    const memberGroupIds = new Set(filteredRegularFolders.map(f => parseFolderDesc(f.description).groupId).filter(Boolean))
    return groups.filter(group =>
      group.name.toLowerCase().includes(normalizedFolderSearch) || memberGroupIds.has(group.id)
    )
  }, [groups, filteredRegularFolders, normalizedFolderSearch])
  const filteredFoldersByGroup = useMemo(() => {
    if (!normalizedFolderSearch) return foldersByGroup
    const map = {}
    for (const group of filteredGroups) {
      const groupMatches = group.name.toLowerCase().includes(normalizedFolderSearch)
      map[group.id] = groupMatches
        ? (foldersByGroup[group.id] || [])
        : filteredRegularFolders.filter(f => parseFolderDesc(f.description).groupId === group.id)
    }
    return map
  }, [filteredGroups, filteredRegularFolders, foldersByGroup, normalizedFolderSearch])
  const filteredUngroupedFolders = useMemo(
    () => filteredRegularFolders.filter(f => !parseFolderDesc(f.description).groupId),
    [filteredRegularFolders]
  )

  if (activeFolder) {
    if (type === 'deck') return (
      <>
        <DeckBrowser
          folder={activeFolder}
          onBack={() => { setActiveFolder(null); loadFolders() }}
          onSetBackground={url => saveFolderBg(activeFolder, url)}
          onDelete={(isEmpty) => {
            if (isEmpty) {
              deleteFolder(activeFolder.id).then(() => { setActiveFolder(null); loadFolders() })
            } else {
              setDeleteTarget(activeFolder)
            }
          }}
        />
        {deleteTarget && (
          <DeleteFolderModal
            folder={deleteTarget}
            userId={user.id}
            onDone={async () => {
              await invalidateFolderIndexCaches({ includeCards: true })
              setDeleteTarget(null)
              setActiveFolder(null)
              loadFolders()
            }}
            onCancel={() => setDeleteTarget(null)}
          />
        )}
      </>
    )
    return (
      <>
        <FolderBrowser
          folder={activeFolder}
          folders={folders}
          noun={noun}
          onBack={() => { setActiveFolder(null); loadFolders() }}
          onCardAdded={loadFolders}
          onSetBackground={url => saveFolderBg(activeFolder, url)}
          onDelete={(isEmpty) => {
            if (isEmpty) {
              deleteFolder(activeFolder.id).then(() => { setActiveFolder(null); loadFolders() })
            } else {
              setDeleteTarget(activeFolder)
            }
          }}
        />
        {deleteTarget && (
          <DeleteFolderModal
            folder={deleteTarget}
            userId={user.id}
            onDone={async () => {
              await invalidateFolderIndexCaches({ includeCards: true })
              setDeleteTarget(null)
              setActiveFolder(null)
              loadFolders()
            }}
            onCancel={() => setDeleteTarget(null)}
          />
        )}
      </>
    )
  }


  // Only the grid is skeletonized — the header, search and actions render for
  // real from the first frame, so nothing above the grid pops in or shifts.
  // While loading, chrome is shown as if folders exist: the empty state is the
  // first-run case only, and hiding the header until the fetch lands would
  // reflow the page for everyone else.
  const gridLoading = loading && folders.length === 0
  const showChrome  = folders.length > 0 || loading

  return (
    <div className={styles.page}>
      <SectionHeader
        title={`${noun}s`}
        action={showChrome ? (
          <ResponsiveHeaderActions
            primary={!selectMode ? (
              <Button size="sm" onClick={() => setShowNewFolder(true)} title={`New ${noun}`} aria-label={`New ${noun}`}>
                <AddIcon size={14} />
                <span>New<span className={styles.newActionNoun}> {noun}</span></span>
              </Button>
            ) : null}
            menuLabel={`${noun}s actions`}
            mobileToolbar
          >
            <div className={styles.headerActions}>
              {selectMode ? (
                <>
                <Button variant="ghost" size="sm" onClick={exitSelectMode} title="Cancel selection" aria-label="Cancel selection">
                  <RemoveIcon size={14} />
                  <span>Cancel</span>
                </Button>
                {groups.length > 0 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={selectedIds.size === 0}
                    onClick={() => setShowBulkMoveGroup(true)}
                    title="Move to group"
                    aria-label="Move to group">
                    <BinderIcon size={14} />
                    <span>Group ({selectedIds.size})</span>
                  </Button>
                )}
                <Button
                  variant="danger"
                  size="sm"
                  disabled={selectedIds.size === 0}
                  onClick={handleBulkDelete}>
                  <DeleteIcon size={12} />
                  <span>Delete ({selectedIds.size})</span>
                </Button>
                </>
              ) : (
                <>
                <SearchInput
                  className={styles.folderSearch}
                  wrapClassName={styles.desktopOnlySearch}
                  wrapStyle={{ flex: '0 1 auto', minWidth: 200, maxWidth: 280 }}
                  value={folderSearch}
                  onChange={e => setFolderSearch(e.target.value)}
                  onClear={() => setFolderSearch('')}
                  placeholder={`Search ${noun.toLowerCase()}s…`}
                />
                <div className={styles.desktopOnlyAction}>
                  <SortDropdown value={sort} onChange={handleSortChange} options={SORT_OPTIONS} compact />
                </div>
                <Button variant="ghost" size="sm" onClick={() => setSelectMode(true)}>
                  <CheckIcon size={14} /> <span>Select</span>
                </Button>
                <DropdownMenu
                  title={`${noun} Actions`}
                  portal
                  trigger={({ open, toggle }) => (
                    <DropdownTrigger open={open} toggle={toggle} icon={SettingsIcon} label="More" title="More actions" aria-label={`More ${noun.toLowerCase()} actions`} />
                  )}
                >
                  {({ close }) => (
                    <div className={uiStyles.responsiveMenuList}>
                      <button className={uiStyles.responsiveMenuAction} onClick={() => { setShowNewGroup(true); close() }}>
                        <span><StacksViewIcon size={14} /> New Group</span>
                      </button>
                      <button className={uiStyles.responsiveMenuAction} onClick={() => { openImport(); close() }}>
                        <span><ImportIcon size={14} /> Import</span>
                      </button>
                      <button className={uiStyles.responsiveMenuAction} onClick={() => { handleExportAll(); close() }}>
                        <span><ExportIcon size={14} /> Export</span>
                      </button>
                    </div>
                  )}
                </DropdownMenu>
                </>
              )}
            </div>
          </ResponsiveHeaderActions>
        ) : null}
      />
      {!selectMode && showChrome && (
        <div className={styles.overviewStickySearch}>
          <SearchInput
            className={styles.folderSearch}
            leadingIcon={<SearchIcon size={14} />}
            value={folderSearch}
            onChange={e => setFolderSearch(e.target.value)}
            onClear={() => setFolderSearch('')}
            placeholder={`Search ${noun.toLowerCase()}s...`}
          />
        </div>
      )}

      {gridLoading && <TileGridSkeleton label={`Loading ${noun.toLowerCase()}s`} />}

      {folders.length === 0 && !loading && (
        <LibraryEmptyState
          icon={type === 'deck' ? <DeckIcon size={34} /> : <BinderIcon size={34} />}
          title={type === 'deck' ? 'Create your first collection deck' : 'Create your first binder'}
          description={type === 'deck'
            ? 'Collection decks allocate the physical cards you own. Import a decklist or start with an empty deck.'
            : 'Binders organise the physical cards you own. Import a collection file or start with an empty binder.'}
          importAction={{
            label: type === 'deck' ? 'Import a collection deck' : 'Import into a binder',
            description: 'Drop a .csv or .txt decklist here, or click to paste or upload.',
            onClick: openImport,
            onFile: handleEmptyImportFile,
          }}
          manualAction={{
            label: type === 'deck' ? 'Create empty collection deck' : 'Create empty binder',
            icon: <AddIcon size={14} />,
            onClick: () => setShowNewFolder(true),
          }}
          footer={type === 'deck' ? (
            <span>
              Planning without allocating owned cards? <Link to="/builder">Open Deck Builder</Link>.
            </span>
          ) : null}
        />
      )}

      {/* Groups with their binders */}
      {filteredGroups.map((group, idx) => (
        <GroupSection
          key={group.id}
          group={group}
          folders={filteredFoldersByGroup[group.id] || []}
          folderMeta={folderMeta}
          priceSource={price_source}
          pricesPending={pricesPending}
          selectMode={selectMode}
          selectedIds={selectedIds}
          onToggleSelect={toggleSelected}
          onEnterSelectMode={() => setSelectMode(true)}
          onOpenFolder={setActiveFolder}
          onDeleteGroup={deleteGroup}
          onRenameGroup={renameFolderRow}
          onDeleteFolder={handleDeleteClick}
          onEditBg={setBgTarget}
          onClearBg={(f) => saveFolderBg(f, null)}
          onMoveToGroup={setMoveToGroupTarget}
          onToggleTrade={toggleFolderTrade}
          onMoveUp={() => reorderGroup(group, 'up')}
          onMoveDown={() => reorderGroup(group, 'down')}
          isFirst={idx === 0}
          isLast={idx === filteredGroups.length - 1}
        />
      ))}

      {/* Ungrouped binders */}
      {filteredUngroupedFolders.length > 0 && (
        <>
          {filteredGroups.length > 0 && <div className={styles.ungroupedHeader}>Ungrouped</div>}
          <div className={styles.folderGrid}>
            {filteredUngroupedFolders.map(folder => (
              <FolderCard
                key={folder.id}
                folder={folder}
                meta={folderMeta[folder.id]}
                priceSource={price_source}
                pricesPending={pricesPending}
                onClick={() => setActiveFolder(folder)}
                onDelete={() => handleDeleteClick(folder)}
                onEditBg={() => setBgTarget(folder)}
                onClearBg={() => saveFolderBg(folder, null)}
                onRename={(name) => renameFolderRow(folder, name)}
                selectMode={selectMode}
                selected={selectedIds.has(folder.id)}
                onToggleSelect={() => toggleSelected(folder.id)}
                onEnterSelectMode={() => setSelectMode(true)}
                onMoveToGroup={() => setMoveToGroupTarget(folder)}
                onToggleTrade={() => toggleFolderTrade(folder)}
              />
            ))}
          </div>
        </>
      )}

      {folders.length > 0 && filteredGroups.length === 0 && filteredUngroupedFolders.length === 0 && (
        <EmptyState>No {noun.toLowerCase()}s match "{folderSearch.trim()}".</EmptyState>
      )}

      {/* New Group modal */}
      {showNewGroup && (
        <Modal onClose={() => setShowNewGroup(false)}>
          <h2 style={{ fontFamily: 'var(--font-display)', color: 'var(--gold)', marginBottom: 14, fontSize: '1rem' }}>
            New Group
          </h2>
          <div className={styles.modalInlineForm}>
            <input
              autoFocus
              className={styles.newGroupInput}
              value={newGroupName}
              onChange={e => setNewGroupName(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && newGroupName.trim()) {
                  createGroup(newGroupName)
                  setShowNewGroup(false)
                  setNewGroupName('')
                }
                if (e.key === 'Escape') setShowNewGroup(false)
              }}
              placeholder="Group name…"
              maxLength={50}
            />
            <button
              className={styles.newGroupSaveBtn}
              disabled={!newGroupName.trim()}
              onClick={() => { createGroup(newGroupName); setShowNewGroup(false); setNewGroupName('') }}>
              Create
            </button>
          </div>
        </Modal>
      )}

      {/* Move to Group modal */}
      {moveToGroupTarget && (
        <Modal onClose={() => setMoveToGroupTarget(null)}>
          <h2 style={{ fontFamily: 'var(--font-display)', color: 'var(--gold)', marginBottom: 14, fontSize: '1rem' }}>
            Move "{moveToGroupTarget.name}" to Group
          </h2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {groups.map(g => (
              <button key={g.id} className={styles.moveGroupItem} onClick={() => moveToGroup(moveToGroupTarget, g.id)}>
                📁 {g.name}
              </button>
            ))}
            {groups.length === 0 && (
              <p style={{ color: 'var(--text-faint)', fontSize: '0.85rem' }}>No groups yet. Create one first.</p>
            )}
            {parseFolderDesc(moveToGroupTarget.description).groupId && (
              <button className={styles.moveGroupRemove} onClick={() => moveToGroup(moveToGroupTarget, null)}>
                <CloseIcon size={11} /> Remove from group
              </button>
            )}
          </div>
        </Modal>
      )}

      {/* Bulk Move to Group modal */}
      {showBulkMoveGroup && (
        <Modal onClose={() => setShowBulkMoveGroup(false)}>
          <h2 style={{ fontFamily: 'var(--font-display)', color: 'var(--gold)', marginBottom: 14, fontSize: '1rem' }}>
            Move {selectedIds.size} {noun.toLowerCase()}{selectedIds.size !== 1 ? 's' : ''} to Group
          </h2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {groups.map(g => (
              <button key={g.id} className={styles.moveGroupItem} onClick={() => bulkMoveToGroup(g.id)}>
                📁 {g.name}
              </button>
            ))}
            <button className={styles.moveGroupRemove} onClick={() => bulkMoveToGroup(null)}>
              <CloseIcon size={11} /> Remove from group
            </button>
          </div>
        </Modal>
      )}

      {deleteTarget && (
        <DeleteFolderModal
          folder={deleteTarget}
          userId={user.id}
          onDone={async () => {
            await invalidateFolderIndexCaches({ includeCards: true })
            setFolders(prev => prev.filter(f => f.id !== deleteTarget.id))
            setDeleteTarget(null)
          }}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
      {bulkDeleteData && (
        <BulkDeleteModal
          nonEmpty={bulkDeleteData.nonEmpty}
          empty={bulkDeleteData.empty}
          userId={user.id}
          onDone={async (deletedIds) => {
            await invalidateFolderIndexCaches({ includeCards: true })
            setFolders(prev => prev.filter(f => !deletedIds.includes(f.id)))
            setSelectedIds(new Set())
            setSelectMode(false)
            setBulkDeleteData(null)
          }}
          onCancel={() => setBulkDeleteData(null)}
        />
      )}
      {bgTarget && (
        <CardArtPicker
          onSelect={(url) => {
            saveFolderBg(bgTarget, url)
            setBgTarget(null)
          }}
          onClose={() => setBgTarget(null)}
        />
      )}

      {/* New Folder modal */}
      {showNewFolder && (
        <Modal onClose={() => { setShowNewFolder(false); setNewFolderName('') }}>
          <h2 style={{ fontFamily: 'var(--font-display)', color: 'var(--gold)', marginBottom: 14, fontSize: '1rem' }}>
            New {noun}
          </h2>
          <div className={styles.modalInlineForm}>
            <input
              autoFocus
              className={styles.newGroupInput}
              value={newFolderName}
              onChange={e => setNewFolderName(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') createFolder(); if (e.key === 'Escape') setShowNewFolder(false) }}
              placeholder={`${noun} name…`}
              maxLength={100}
            />
            <button className={styles.newGroupSaveBtn} disabled={!newFolderName.trim()} onClick={createFolder}>
              Create
            </button>
          </div>
        </Modal>
      )}

      {/* Import modal */}
      {showImport && user && (
        <ImportModal
          userId={user.id}
          folderType={type}
          folders={regularFolders}
          initialText={importModalText || undefined}
          onClose={() => setShowImport(false)}
          onSaved={() => {
            setShowImport(false)
            loadFolders()
          }}
        />
      )}

      {/* Export all modal */}
      {showExportAll && (
        <ExportModal
          cards={exportAllCards}
          sfMap={exportAllSfMap}
          title={`All ${noun}s`}
          folderType={type}
          loading={exportAllLoading}
          onClose={() => { setShowExportAll(false); setExportAllCards([]) }}
        />
      )}
    </div>
  )
}

