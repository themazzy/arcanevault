import { useState, useEffect, useRef, useCallback } from 'react'
import { useNavigate, Link, useLocation } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { sb } from '../lib/supabase'
import { useAuth } from '../components/Auth'
import { useSettings } from '../components/SettingsContext'
import { withNewDeckVisibility } from '../lib/newDeckVisibility'
import { Button, ConfirmModal, Modal, EmptyState, SectionHeader, ResponsiveMenu, SearchInput } from '../components/UI'
import { parseDeckMeta, serializeDeckMeta, FORMATS } from '../lib/deckBuilderApi'
import DeckBracketPill from '../components/DeckBracketPill'
import { unlinkPairedDeck, patchDeckMeta, setLinkedDeckVisibility, renameFolder, setDeckBracketState } from '../lib/deckSync'
import { useDeckArts, enrichDecksWithCommanderArt } from '../lib/deckArt'
import { fetchTrendingDeckRows } from '../lib/trendingDecks'
import styles from './Builder.module.css'
import uiStyles from '../components/UI.module.css'
import { useLongPress } from '../hooks/useLongPress'
import { useGuidedDeckName } from '../hooks/useGuidedDeckName'
import { useToast } from '../components/ToastContext'
import OfficialBadge from '../components/OfficialBadge'
import { useOfficialAccounts } from '../lib/officialAccounts'
import {
  CheckIcon, CloseIcon, DeleteIcon, ChevronDownIcon, ChevronUpIcon, ChevronLeftIcon, ChevronRightIcon,
  FilterIcon, LightningIcon, ImportIcon, DeckIcon, BuilderDeckIcon, SettingsIcon, EditIcon, CopyIcon,
  GlobeIcon, LockIcon, SyncIcon, HeartIcon, CommentIcon, FlameIcon,
} from '../icons'
import { GuidedCommanderPicker } from '../components/deckBuilder/GuidedCommanderPicker'
import GuidedBuildOverlay from '../components/deckBuilder/GuidedBuildOverlay'
import { analyzeBracket, fetchGameChangerNames, BRACKET_LABELS, BRACKET_RULES_ID } from '../lib/commanderBracket'
import {
  EMPTY_DECK_INDEX_FILTERS, DECK_INDEX_SORTS, COLOR_MODE_LABELS, COLOR_MATCH_MODES,
  TAG_MODE_LABELS, COMPLETION_LABELS,
  filterDeckIndex, sortDeckIndex, describeActiveFilters, clearFilterChip,
  normalizeDeckSort, describeSortDirection, isDeckUnsynced,
  loadViewPrefs, saveViewPrefs,
} from '../lib/deckIndexFilters'
import { duplicateBuilderDeck } from '../lib/deckDuplicate'
import { fetchDeckCards, fetchDeckAllocations } from '../lib/deckData'
import { mainBoardCards } from '../lib/deckBuilderHelpers'
import { normalizeDeckBuilderCards } from '../components/DeckStats'
import { loadCardMapWithSharedPrices } from '../lib/sharedCardPrices'
import { clearNewDeckIntent, getBuilderIndexIntent } from '../lib/builderRoute'
import { invalidateHomeSnapshot, removeDecksFromHomeSnapshot } from '../lib/queryInvalidation'

const MANA_SYMBOL_URL = c => `https://svgs.scryfall.io/card-symbols/${c}.svg`

function fmtRelDate(iso) {
  if (!iso) return null
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 2) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(diff / 3600000)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(diff / 86400000)
  if (days < 7) return `${days}d ago`
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

// Deck descriptions can now hold a full Markdown primer. On a tile we only want
// a short, clean teaser — strip the Markdown syntax and collapse whitespace so
// it reads as plain text and the 2-line clamp stays tight.
function plainPreview(md) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s{0,3}[-*+]\s+/gm, '')
    .replace(/^\s{0,3}\d+\.\s+/gm, '')
    .replace(/^\s*[-*_]{3,}\s*$/gm, ' ')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

// Truncate a tag list to a rough character budget so it fits within
// the fixed-height tile. Appends a '…' chip if any tags were dropped.
const TAG_CHAR_BUDGET = 64

// Decks re-estimated per visit to "My Decks" (see backfillMissingBrackets).
const BRACKET_BACKFILL_PER_VISIT = 25

function clampTags(tags) {
  if (!Array.isArray(tags) || tags.length === 0) return []
  const out = []
  let used = 0
  for (const t of tags) {
    const len = String(t).length + 2 // approximate chip padding cost
    if (out.length > 0 && used + len > TAG_CHAR_BUDGET) {
      return [...out, '…']
    }
    out.push(t)
    used += len
  }
  return out
}

function DeckArtBackground({ meta }) {
  const visibleArts = useDeckArts(meta)
  const sliceCount = visibleArts.length

  if (sliceCount <= 1) {
    return (
      <div
        className={styles.deckArtPanel}
        style={visibleArts[0] ? { backgroundImage: `url(${visibleArts[0]})` } : undefined}
      />
    )
  }

  // Vertical split: render one div per commander art slice
  const isPair = sliceCount === 2
  return (
    <div className={`${styles.deckArtPanel}${isPair ? ' ' + styles.deckArtPanelPair : ''}`}>
      {visibleArts.map((url, i) => (
        <div
          key={i}
          className={styles.deckArtSlice}
          style={{
            top: isPair ? (i === 0 ? '0%' : '42%') : `${(i / sliceCount) * 100}%`,
            height: isPair ? '58%' : `${100 / sliceCount}%`,
            backgroundImage: `url(${url})`,
          }}
        />
      ))}
    </div>
  )
}

// Decorate each deck with a cached parsed meta object so per-render filter/sort/
// render code paths don't re-JSON.parse the description on every pass.
function attachDeckMeta(decks) {
  return (decks || []).map(deck => ({ ...deck, __meta: parseDeckMeta(deck.description) }))
}

// enrichDecksWithCommanderArt now lives in src/lib/deckArt.js

// Target deck size for a format id — the single source is FORMATS, so the
// deck-size filter never re-declares "Commander is 100 cards".
const deckSizeFor = id => FORMATS.find(f => f.id === id)?.deckSize || null

// Loading placeholder shaped like a real tile — same height, same art panel
// width, same content rhythm — so the grid doesn't reflow when decks arrive.
function DeckTileSkeleton() {
  return (
    <div className={styles.skeletonCard}>
      <div className={styles.skeletonArt} />
      <div className={styles.skeletonContent}>
        <div className={styles.skeletonBadges}>
          <span className={`${styles.skeletonLine} ${styles.skeletonBadge}`} />
          <span className={`${styles.skeletonLine} ${styles.skeletonBadge}`} />
        </div>
        <div className={styles.skeletonBottom}>
          <span className={`${styles.skeletonLine} ${styles.skeletonTitle}`} />
          <span className={`${styles.skeletonLine} ${styles.skeletonSub}`} />
          <span className={`${styles.skeletonLine} ${styles.skeletonPips}`} />
          <span className={`${styles.skeletonLine} ${styles.skeletonDesc}`} />
          <div className={styles.skeletonActions}>
            <span className={`${styles.skeletonLine} ${styles.skeletonMeta}`} />
          </div>
        </div>
      </div>
    </div>
  )
}

export function DeckGridSkeleton({ count = 6, label = 'Loading decks' }) {
  return (
    <div className={styles.grid} role="status" aria-label={label} aria-busy="true">
      {Array.from({ length: count }, (_, i) => <DeckTileSkeleton key={i} />)}
    </div>
  )
}

function DeckTile({
  deck, meta, fmt, colors, selectMode, isSelected, onToggleSelect, onEnterSelectMode,
  onDelete, onRename, onDuplicate, onToggleVisibility, busy, navigate,
}) {
  const longPress = useLongPress(() => {
    if (selectMode) return
    onEnterSelectMode?.()
    onToggleSelect?.(deck.id)
  }, { delay: 500 })
  const { consumeFired, ...lpRest } = longPress
  const effectiveId = (deck.type === 'deck' && meta.linked_builder_id) ? meta.linked_builder_id : deck.id
  const isUnsynced = isDeckUnsynced(meta)
  const isCollection = deck.type === 'deck'
  const isPublic = meta.is_public === true || meta.is_public === 'true'
  const description = plainPreview(meta.deckDescription)
  const tags = clampTags(meta.tags)
  const href = `/builder/${effectiveId}`
  // Unsynced pairs open straight into the sync prompt (was the Edit link's job)
  const linkState = isUnsynced ? { openSync: true, source: 'builder' } : undefined

  function open() {
    if (selectMode) { onToggleSelect(deck.id); return }
    navigate(href, linkState ? { state: linkState } : undefined)
  }

  return (
    <div
      className={`${styles.card}${isSelected ? ' ' + styles.cardSelected : ''}`}
      role="button"
      tabIndex={0}
      aria-label={[deck.name, meta.commanderName, deck.card_count != null && `${deck.card_count} cards`]
        .filter(Boolean).join(', ')}
      aria-pressed={selectMode ? isSelected : undefined}
      onClick={() => { if (consumeFired()) return; open() }}
      onKeyDown={e => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open() }
      }}
      {...lpRest}
    >
      <DeckArtBackground meta={meta} deckType={deck.type} />
      <div className={styles.cardContent}>
        <div className={styles.cardTop}>
          <div className={styles.cardBadges}>
            {isCollection
              ? <span className={styles.collectionBadge}>Collection</span>
              : <span className={styles.formatBadge}>{fmt?.label || 'Builder'}</span>
            }
            {isCollection && fmt && (
              <span className={styles.formatBadge}>{fmt.label}</span>
            )}
            <DeckBracketPill meta={meta} className={styles.bracketBadge} />
            {isUnsynced && <span className={styles.unsyncedBadge}>Unsynced</span>}
            {isPublic && <span className={styles.publicBadge}>Public</span>}
          </div>
        </div>

        <div className={styles.cardBottom}>
          {/* A real link so Ctrl/middle-click opens the deck in a new tab — the
              tile itself is a role=button and cannot offer that. */}
          <Link
            to={href}
            state={linkState}
            tabIndex={-1}
            className={styles.cardName}
            onClick={e => {
              e.stopPropagation()
              if (selectMode) { e.preventDefault(); onToggleSelect(deck.id) }
            }}
          >
            {deck.name}
          </Link>
          {meta.commanders?.length > 0 ? (
            <div className={styles.commanderName}>
              {meta.commanders.map((c, i) => (
                <span key={i}>{i > 0 ? ' + ' : ''}{c.name}</span>
              ))}
            </div>
          ) : meta.commanderName && (
            <div className={styles.commanderName}>{meta.commanderName}</div>
          )}
          {colors.length > 0 && (
            <div className={styles.colorPips}>
              {colors.map(c => (
                <img key={c} className={styles.colorPip} src={MANA_SYMBOL_URL(c)} alt={c} title={c} />
              ))}
            </div>
          )}
          {description && (
            <div className={styles.deckDescription}>{description}</div>
          )}
          {tags.length > 0 && (
            <div className={styles.cardTags}>
              {tags.map(t => <span key={t} className={styles.cardTag}>{t}</span>)}
            </div>
          )}
          <div className={styles.cardActions}>
            {deck.card_count != null && (
              <span className={styles.cardCount}>{deck.card_count} cards</span>
            )}
            <div className={styles.editedDate}>{fmtRelDate(deck.deck_modified_at || deck.updated_at)}</div>
            {!selectMode && (
              <DeckTileMenu
                deck={deck}
                isCollection={isCollection}
                isPublic={isPublic}
                busy={busy}
                onDelete={onDelete}
                onRename={onRename}
                onDuplicate={onDuplicate}
                onToggleVisibility={onToggleVisibility}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// Per-tile actions. Delete used to be a bare icon button sitting inside the
// tile's own click target; everything else required opening the deck first.
// `portal` is required — .card sets overflow: hidden (DESIGN.md §6).
function DeckTileMenu({ deck, isCollection, isPublic, busy, onDelete, onRename, onDuplicate, onToggleVisibility }) {
  return (
    <ResponsiveMenu
      title={deck.name}
      portal
      wrapClassName={styles.tileMenuWrap}
      trigger={({ toggle, open }) => (
        <button
          className={styles.tileMenuBtn}
          onClick={e => { e.stopPropagation(); toggle() }}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`Actions for ${deck.name}`}
        >
          <SettingsIcon size={14} />
        </button>
      )}
    >
      {({ close }) => (
        <div className={uiStyles.responsiveMenuList} onClick={e => e.stopPropagation()}>
          <button className={uiStyles.responsiveMenuAction} disabled={busy}
            onClick={() => { close(); onRename(deck) }}>
            <span>Rename</span><EditIcon size={13} />
          </button>
          {!isCollection && (
            <button className={uiStyles.responsiveMenuAction} disabled={busy}
              onClick={() => { close(); onDuplicate(deck) }}>
              <span>Duplicate</span><CopyIcon size={13} />
            </button>
          )}
          <button className={uiStyles.responsiveMenuAction} disabled={busy}
            onClick={() => { close(); onToggleVisibility(deck, !isPublic) }}>
            <span>{isPublic ? 'Make private' : 'Make public'}</span>
            {isPublic ? <LockIcon size={13} /> : <GlobeIcon size={13} />}
          </button>
          <div className={styles.menuDivider} />
          <button className={`${uiStyles.responsiveMenuAction} ${uiStyles.responsiveMenuActionDanger}`} disabled={busy}
            onClick={() => { close(); onDelete(deck.id) }}>
            <span>{isCollection ? 'Hide from builder' : 'Delete deck'}</span><DeleteIcon size={13} />
          </button>
        </div>
      )}
    </ResponsiveMenu>
  )
}

const COMMUNITY_COLOR_ORDER = ['W', 'U', 'B', 'R', 'G', 'C']

export function CommunityDeckTile({ deck, meta, fmt, isOwn, creatorNick, officialLabel = null, navigate }) {
  // Prefer colors aggregated from actual deck cards; fall back to stored commander identity
  const rawColors = deck.deck_color_identity
  const colors = rawColors && rawColors.length > 0
    ? COMMUNITY_COLOR_ORDER.filter(c => rawColors.includes(c))
    : (meta.commanderColorIdentity || [])
  const commanderNames = meta.commanders?.length
    ? meta.commanders.map(c => c.name).join(' + ')
    : (meta.commanderName || null)
  const tags        = clampTags(meta.tags)
  const description = plainPreview(meta.deckDescription)

  const href = `/d/${deck.id}`

  return (
    <div
      className={styles.card}
      role="button"
      tabIndex={0}
      aria-label={[
        deck.name,
        commanderNames,
        deck.card_count != null && `${deck.card_count} cards`,
        creatorNick && !isOwn && `by ${creatorNick}`,
        officialLabel && `official ${officialLabel} deck`,
      ].filter(Boolean).join(', ')}
      onClick={() => navigate(href)}
      onKeyDown={e => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); navigate(href) }
      }}
    >
      <DeckArtBackground meta={meta} />
      <div className={styles.cardContent}>
        <div className={styles.cardTop}>
          <div className={styles.cardBadges}>
            {deck.type === 'deck'
              ? <span className={styles.collectionBadge}>Collection</span>
              : <span className={styles.formatBadge}>{fmt?.label || 'Builder'}</span>
            }
            {deck.type === 'deck' && fmt && <span className={styles.formatBadge}>{fmt.label}</span>}
            <DeckBracketPill meta={meta} className={styles.bracketBadge} />
            {isOwn && <span className={styles.collectionBadge}>Yours</span>}
            <OfficialBadge label={officialLabel} />
          </div>
          {creatorNick && !isOwn && (
            <div className={styles.creatorNick}>
              by <Link to={`/profile/${encodeURIComponent(creatorNick)}`} className={styles.creatorNickLink}
                onClick={e => e.stopPropagation()}>{creatorNick}</Link>
            </div>
          )}
        </div>
        <div className={styles.cardBottom}>
          <Link to={href} tabIndex={-1} className={styles.cardName} onClick={e => e.stopPropagation()}>
            {deck.name}
          </Link>
          {commanderNames && <div className={styles.commanderName}>{commanderNames}</div>}
          {colors.length > 0 && (
            <div className={styles.colorPips}>
              {colors.map(c => (
                <img key={c} className={styles.colorPip} src={MANA_SYMBOL_URL(c)} alt={c} title={c} />
              ))}
            </div>
          )}
          {description && (
            <div className={styles.deckDescription}>{description}</div>
          )}
          {tags.length > 0 && (
            <div className={styles.cardTags}>
              {tags.map(t => <span key={t} className={styles.cardTag}>{t}</span>)}
            </div>
          )}
          <div className={styles.cardActions}>
            {deck.card_count != null && (
              <span className={styles.cardCount}>{deck.card_count} cards</span>
            )}
            {(deck.like_count > 0 || deck.comment_count > 0) && (
              <span className={styles.communityStats}>
                <HeartIcon size={11} /> {deck.like_count || 0}
                <CommentIcon size={11} /> {deck.comment_count || 0}
              </span>
            )}
            <div className={styles.editedDate}>{fmtRelDate(deck.deck_modified_at || deck.updated_at)}</div>
          </div>
        </div>
      </div>
    </div>
  )
}

const TYPE_LABELS = [['all', 'All'], ['builder', 'Builder'], ['collection', 'Collection']]
const VISIBILITY_OPTIONS = [['all', 'All'], ['public', 'Public'], ['private', 'Private']]
const COMPLETION_OPTIONS = Object.entries(COMPLETION_LABELS)

const MYDECKS_VIEW_KEY   = 'deckloom_mydecks_view_v1'
const COMMUNITY_VIEW_KEY = 'deckloom_community_view_v1'

const BRACKET_OPTIONS = [
  ['all', 'Any Bracket'],
  ...Object.entries(BRACKET_LABELS).map(([n, label]) => [n, `B${n} · ${label}`]),
]
const COMMUNITY_SORTS = [
  ['trending', 'Trending'], ['recent', 'Recent'], ['created', 'Newest'],
  ['commented', 'Comments'], ['name', 'A→Z'],
]

// ── Filter-bar building blocks (shared by My Decks + community tab) ──────────

function PillMenu({ label, title, options, value, onChange, active }) {
  const current = options.find(([v]) => v === value)
  const isActive = active != null ? active : value !== options[0]?.[0]
  return (
    <ResponsiveMenu
      title={title || label}
      wrapClassName={styles.sortMenuWrap}
      trigger={({ toggle, open }) => (
        <button className={`${styles.filterPill}${isActive ? ' ' + styles.filterPillActive : ''}`}
          onClick={toggle} aria-haspopup="menu" aria-expanded={open}>
          {label ? `${label}: ` : ''}{current?.[1] ?? value} <ChevronDownIcon size={10} />
        </button>
      )}
    >
      {({ close }) => (
        <div className={uiStyles.responsiveMenuList}>
          {options.map(([v, optLabel]) => (
            <button key={v}
              className={`${uiStyles.responsiveMenuAction} ${value === v ? uiStyles.responsiveMenuActionActive : ''}`}
              onClick={() => { onChange(v); close() }}>
              <span>{optLabel}</span>
              <span className={uiStyles.responsiveMenuCheck} aria-hidden="true">
                {value === v ? <CheckIcon size={11} /> : ''}
              </span>
            </button>
          ))}
        </div>
      )}
    </ResponsiveMenu>
  )
}

// Multi-select tag menu — stays open so several tags can be toggled in a row.
// `tagMode` mirrors the colour filter's match-mode cycle: with more than one tag
// picked, "Any tag" and "All tags" are genuinely different questions.
function TagsMenu({ tags, selected, onToggle, tagMode, onCycleTagMode }) {
  return (
    <div className={styles.filterGroup}>
      <ResponsiveMenu
        title="Tags"
        wrapClassName={styles.sortMenuWrap}
        trigger={({ toggle, open }) => (
          <button className={`${styles.filterPill}${selected.length ? ' ' + styles.filterPillActive : ''}`}
            onClick={toggle} aria-haspopup="menu" aria-expanded={open}>
            Tags{selected.length ? ` (${selected.length})` : ''} <ChevronDownIcon size={10} />
          </button>
        )}
      >
        {() => (
          <div className={uiStyles.responsiveMenuList}>
            {tags.map(t => (
              <button key={t}
                className={`${uiStyles.responsiveMenuAction} ${selected.includes(t) ? uiStyles.responsiveMenuActionActive : ''}`}
                onClick={() => onToggle(t)} aria-pressed={selected.includes(t)}>
                <span>{t}</span>
                <span className={uiStyles.responsiveMenuCheck} aria-hidden="true">
                  {selected.includes(t) ? <CheckIcon size={11} /> : ''}
                </span>
              </button>
            ))}
          </div>
        )}
      </ResponsiveMenu>
      {onCycleTagMode && selected.length > 1 && (
        <button className={styles.modeCycleBtn} onClick={onCycleTagMode}
          title="How the selected tags match a deck">
          {TAG_MODE_LABELS[tagMode] || 'Any tag'}
        </button>
      )}
    </div>
  )
}

const COLOR_NAMES = { W: 'White', U: 'Blue', B: 'Black', R: 'Red', G: 'Green', C: 'Colorless' }

function ColorPipsFilter({ colors, colorMode, onToggleColor, onCycleMode }) {
  return (
    <div className={styles.filterGroup} role="group" aria-label="Color identity">
      {COMMUNITY_COLOR_ORDER.map(c => (
        <button key={c}
          className={`${styles.colorFilterPip}${colors.includes(c) ? ' ' + styles.colorFilterPipActive : ''}`}
          title={COLOR_NAMES[c]}
          aria-label={COLOR_NAMES[c]}
          aria-pressed={colors.includes(c)}
          onClick={() => onToggleColor(c)}>
          <img src={MANA_SYMBOL_URL(c)} alt="" aria-hidden="true" />
        </button>
      ))}
      {colors.length > 0 && (
        <button className={styles.modeCycleBtn} onClick={onCycleMode}
          title="How selected colors match the deck's color identity">
          {COLOR_MODE_LABELS[colorMode] || 'Includes'}
        </button>
      )}
    </div>
  )
}

function cycleColorMode(mode) {
  const i = COLOR_MATCH_MODES.indexOf(mode)
  return COLOR_MATCH_MODES[(i + 1) % COLOR_MATCH_MODES.length]
}

// Sort key + direction. Direction used to be baked into the key, so only name
// could be reversed; now every key can.
function SortControl({ sortBy, sortDir, onChangeSort, onToggleDir }) {
  const dirLabel = describeSortDirection(sortBy, sortDir)
  return (
    <div className={styles.filterGroup}>
      <PillMenu
        title="Sort By"
        label="Sort"
        options={Object.entries(DECK_INDEX_SORTS)}
        value={sortBy}
        onChange={onChangeSort}
        active={false}
      />
      <button className={styles.sortDirBtn} onClick={onToggleDir}
        title={dirLabel} aria-label={`Sort direction: ${dirLabel}`}>
        {sortDir === 'asc' ? <ChevronUpIcon size={12} /> : <ChevronDownIcon size={12} />}
      </button>
    </div>
  )
}

// Phone-only "Filters" pill + bottom sheet. The inline pill groups are hidden
// ≤640px (ResponsiveMenu's sheet breakpoint) and re-rendered inside the sheet.
function FiltersSheet({ count, children }) {
  return (
    <ResponsiveMenu
      title="Filters"
      wrapClassName={styles.filtersTriggerWrap}
      trigger={({ toggle }) => (
        <button className={`${styles.filterPill}${count ? ' ' + styles.filterPillActive : ''}`} onClick={toggle}>
          <FilterIcon size={12} /> Filters
          {count > 0 && <span className={styles.filterCountBadge}>{count}</span>}
        </button>
      )}
    >
      {() => <div className={styles.filtersMenuBody}>{children}</div>}
    </ResponsiveMenu>
  )
}

function SheetSection({ label, children }) {
  return (
    <>
      <div className={styles.filtersMenuLabel}>{label}</div>
      <div className={styles.filtersMenuGroup}>{children}</div>
    </>
  )
}

// Single-select pill row for the sheet — same look as the inline bar pills.
function SheetPills({ options, value, onChange }) {
  return options.map(([v, label]) => (
    <button key={v}
      className={`${styles.filterPill}${value === v ? ' ' + styles.filterPillActive : ''}`}
      aria-pressed={value === v}
      onClick={() => onChange(v)}>
      {label}
    </button>
  ))
}

// The result count lives here but must not disappear with the chips — knowing
// how many decks you're looking at matters most when nothing is filtered.
function FilterChips({ chips, countLabel, onClearChip, onClearAll }) {
  if (!chips.length && !countLabel) return null
  return (
    <div className={styles.chipsRow}>
      {countLabel && <span className={styles.chipsCount}>{countLabel}</span>}
      {chips.map(chip => (
        <button key={chip.key} className={styles.filterChip} onClick={() => onClearChip(chip.key)}
          aria-label={`Remove filter: ${chip.label}`}>
          {chip.label} <CloseIcon size={9} />
        </button>
      ))}
      {chips.length > 0 && (
        <button className={styles.chipsClearAll} onClick={onClearAll}>Clear all</button>
      )}
    </div>
  )
}

function Pagination({ page, totalPages, onChange }) {
  if (totalPages <= 1) return null
  const go = next => {
    onChange(next)
    // window never scrolls here: .app is 100vh/overflow hidden and <main> is
    // the scroller, so the old window.scrollTo was a no-op and paging left you
    // partway down the previous page of results.
    document.getElementById('app-main')?.scrollTo({ top: 0, behavior: 'smooth' })
  }
  return (
    <nav className={styles.pagination} aria-label="Deck browser pages">
      <Button size="sm" variant="secondary" disabled={page === 1}
        onClick={() => go(Math.max(1, page - 1))} aria-label="Previous page">
        <ChevronLeftIcon size={12} />
      </Button>
      <span className={styles.paginationLabel} aria-live="polite">Page {page} of {totalPages}</span>
      <Button size="sm" variant="secondary" disabled={page === totalPages}
        onClick={() => go(Math.min(totalPages, page + 1))} aria-label="Next page">
        <ChevronRightIcon size={12} />
      </Button>
    </nav>
  )
}

export default function BuilderPage() {
  const { user } = useAuth()
  const { new_decks_public } = useSettings()
  const navigate = useNavigate()
  const location = useLocation()
  const queryClient = useQueryClient()
  const { showToast } = useToast()
  const [decks, setDecks]         = useState([])
  const [loading, setLoading]     = useState(true)
  const [showNew, setShowNew]     = useState(() => getBuilderIndexIntent(location.search).openNewDeck)
  const {
    name: newName,
    setName: setNewName,
    syncToCommander: syncNewNameToCommander,
    reset: resetNewName,
  } = useGuidedDeckName()
  const [newFormat, setNewFormat] = useState('commander')
  const [creating, setCreating]   = useState(false)
  const [newMode, setNewMode]     = useState('blank')   // 'blank' | 'guided' | 'import'
  const [guidedCmd, setGuidedCmd] = useState(null)      // selected commander sfCard
  const [guidedPartner, setGuidedPartner] = useState(null) // optional partner/background sfCard
  // Guided-build blocker: shown from the "Start Building" click, through the
  // route change, until DeckBuilder takes over the overlay. Name captured
  // before resetNewDeckForm() clears guidedCmd.
  const [guidedPreparing, setGuidedPreparing] = useState(false)
  const [guidedPrepName, setGuidedPrepName] = useState('')

  const [confirmState, setConfirmState] = useState(null)
  const confirmAsync = (message) => new Promise(resolve => setConfirmState({ message, resolve }))
  const handleConfirm = (result) => { confirmState?.resolve(result); setConfirmState(null) }

  const [pageTab, setPageTab]               = useState(() => getBuilderIndexIntent(location.search).pageTab)
  const [communityDecks, setCommunityDecks] = useState([])
  const [communityNicks, setCommunityNicks] = useState({})
  const officialAccounts = useOfficialAccounts()
  const [communityLoading, setCommunityLoading] = useState(false)
  const [communityLoaded,  setCommunityLoaded]  = useState(false)
  const [communitySearch,  setCommunitySearch]  = useState('')
  const [communityQuery,   setCommunityQuery]   = useState('')  // debounced communitySearch
  const [communityTags, setCommunityTags] = useState([])
  const [communityFilters, setCommunityFilters] = useState(() => {
    const saved = loadViewPrefs(COMMUNITY_VIEW_KEY, {})
    return {
      format:    saved.format || 'all',
      colors:    Array.isArray(saved.colors) ? saved.colors : [],
      colorMode: COLOR_MATCH_MODES.includes(saved.colorMode) ? saved.colorMode : 'includes',
      bracket:   saved.bracket || 'all',
      tags:      Array.isArray(saved.tags) ? saved.tags : [],
    }
  })
  const [communitySort, setCommunitySort] = useState(() => {
    const saved = loadViewPrefs(COMMUNITY_VIEW_KEY, {})
    return COMMUNITY_SORTS.some(([v]) => v === saved.sort) ? saved.sort : 'recent'
  })
  const [communityTotal, setCommunityTotal] = useState(0)
  const [trendingDecks,  setTrendingDecks]  = useState([])
  const [communityPage,  setCommunityPage]  = useState(1)
  const COMMUNITY_PAGE_SIZE = 36

  const [filters, setFilters] = useState(() => {
    const saved = loadViewPrefs(MYDECKS_VIEW_KEY, {})
    return { ...EMPTY_DECK_INDEX_FILTERS, ...(saved.filters || {}), search: '' }
  })
  // normalizeDeckSort also migrates the retired 'name_desc' key that older
  // saved prefs may still hold.
  const [sort, setSort] = useState(() => {
    const saved = loadViewPrefs(MYDECKS_VIEW_KEY, {})
    return normalizeDeckSort(saved.sortBy, saved.sortDir)
  })
  const { sortBy, dir: sortDir } = sort

  // Remember view preferences (search box intentionally not persisted)
  useEffect(() => {
    saveViewPrefs(MYDECKS_VIEW_KEY, { sortBy, sortDir, filters: { ...filters, search: '' } })
  }, [sortBy, sortDir, filters])
  useEffect(() => {
    saveViewPrefs(COMMUNITY_VIEW_KEY, { sort: communitySort, ...communityFilters })
  }, [communitySort, communityFilters])

  // Debounce the community search so typing doesn't spam the RPC
  useEffect(() => {
    const t = setTimeout(() => setCommunityQuery(communitySearch.trim()), 300)
    return () => clearTimeout(t)
  }, [communitySearch])

  const [selectMode, setSelectMode]   = useState(false)
  const [selectedIds, setSelectedIds] = useState(new Set())
  const [renameState, setRenameState] = useState(null)   // { deck, value, busy }
  const [busyDeckId, setBusyDeckId]   = useState(null)
  const backfillRunningRef = useRef(false)

  const COLOR_ORDER = ['W', 'U', 'B', 'R', 'G', 'C']

  useEffect(() => { loadDecks() }, [])

  useEffect(() => {
    const intent = getBuilderIndexIntent(location.search)
    setPageTab(intent.pageTab)
    if (intent.openNewDeck) setShowNew(true)
  }, [location.search])

  async function loadDecks() {
    setLoading(true)
    const { data } = await sb.rpc('get_my_decks')
    // server already filters groups/hidden/paired — keep client guard for safety
    const nonGroupDecks = (Array.isArray(data) ? data : []).filter(f => {
      try {
        const m = JSON.parse(f.description || '{}')
        if (m.isGroup || m.hideFromBuilder) return false
        if (f.type === 'builder_deck' && m.linked_deck_id) return false
        return true
      } catch { return true }
    })
    const withArt = attachDeckMeta(await enrichDecksWithCommanderArt(nonGroupDecks, { persist: true }))
    setDecks(withArt)
    setLoading(false)
    backfillMissingBrackets(withArt)
  }

  // Background bracket estimate for decks with no stored value, or with a
  // value not stamped with the current rules (BRACKET_RULES_ID), so "My
  // Decks" tiles show a December pill without the user opening every deck.
  // A bracket the owner declared under the current rules is never touched; a
  // pre-December manual choice keeps its legacy marker in deck_bracket_state
  // (the RPC never writes `declared` on an estimate). Capped per visit so a
  // 100-deck account spreads the card fetches over a few visits.
  async function backfillMissingBrackets(deckList) {
    if (backfillRunningRef.current) return
    const targets = (deckList || []).filter(d => {
      const fmt = FORMATS.find(f => f.id === (d.__meta.format || 'commander'))
      if (!fmt?.isEDH) return false
      if (d.__meta.bracket == null) return true
      // Anything not stamped with the current rules: an automatic value from
      // older rules, or an unstamped manual pick (a restored backup, or a tab
      // on an older bundle). For the latter the RPC seeds a legacy marker from
      // the description, so the pick is kept for the owner to review.
      return d.__meta.bracketRules !== BRACKET_RULES_ID
    }).slice(0, BRACKET_BACKFILL_PER_VISIT)
    if (!targets.length) return
    backfillRunningRef.current = true
    try {
      const gameChangerNames = await fetchGameChangerNames()
      for (const deck of targets) {
        try {
          // A linked collection deck is estimated from its builder half, the
          // same list DeckBuilder estimates, so the pair agrees.
          // Main board only, as DeckBuilder estimates it: a maybeboard Elspeth
          // Tirel or sideboard Game Changer is not in the deck.
          const linkedBuilderId = deck.type === 'deck' ? deck.__meta.linked_builder_id : null
          const cardList = linkedBuilderId
            ? mainBoardCards(await fetchDeckCards(linkedBuilderId))
            : deck.type === 'deck'
              ? await fetchDeckAllocations(deck.id)
              : mainBoardCards(await fetchDeckCards(deck.id))
          const sfMap = cardList.length ? await loadCardMapWithSharedPrices(cardList, { requireOracle: true }) : {}
          const normalized = normalizeDeckBuilderCards(cardList, sfMap)
          const { bracket } = analyzeBracket({ cards: normalized, gameChangerNames })
          const result = await setDeckBracketState(deck.id, 'estimate', bracket, BRACKET_RULES_ID)
          const persisted = result?.deck_meta
          if (!persisted) continue
          setDecks(prev => prev.map(d => d.id === deck.id ? { ...d, description: serializeDeckMeta(persisted), __meta: persisted } : d))
        } catch (err) {
          console.warn('[Builder] bracket backfill failed for deck', deck.id, err)
        }
      }
    } finally {
      backfillRunningRef.current = false
    }
  }

  // Batch-fetch nicknames for the creators on the current page and merge them
  // into the map (pages share creators — never throw known names away).
  function fetchNicknames(rows) {
    const uniqueIds = [...new Set(rows.map(d => d.user_id).filter(Boolean))]
    if (!uniqueIds.length) return
    sb.rpc('get_user_nicknames', { p_user_ids: uniqueIds })
      .then(({ data, error }) => {
        if (error) { console.warn('[Builder] get_user_nicknames failed:', error); return }
        setCommunityNicks(prev => ({ ...prev, ...Object.fromEntries((data || []).map(row => [row.user_id, row.nickname])) }))
      })
      .catch(() => {})
  }

  // Filters, sorting, and pagination all run server-side in the RPC — the
  // client only ever holds the current page.
  async function loadCommunityPage() {
    setCommunityLoading(true)
    try {
      const bracketFilter = communityFilters.bracket === 'all' ? null : Number(communityFilters.bracket)
      const { data, error } = await sb.rpc('get_community_decks', {
        p_search:     communityQuery || null,
        p_format:     communityFilters.format === 'all' ? null : communityFilters.format,
        p_colors:     communityFilters.colors.length ? communityFilters.colors : null,
        p_color_mode: communityFilters.colorMode,
        p_bracket:    bracketFilter,
        p_tags:       communityFilters.tags.length ? communityFilters.tags : null,
        p_sort:       communitySort,
        p_limit:      COMMUNITY_PAGE_SIZE,
        p_offset:     (communityPage - 1) * COMMUNITY_PAGE_SIZE,
        // Only decks checked under the current rules match a bracket filter
        // (an older B4 meant Optimized). Sent only with a bracket, so the
        // unfiltered browse never depends on the newer RPC signature.
        ...(bracketFilter != null ? { p_bracket_rules: BRACKET_RULES_ID } : {}),
      })
      if (error) throw error
      const rows = Array.isArray(data?.decks) ? data.decks : []
      setCommunityTotal(Number(data?.total) || 0)
      // Tag vocabulary is computed server-side over ALL public decks, so a tag
      // you've selected never vanishes from the menu as the result set narrows.
      if (Array.isArray(data?.tags)) setCommunityTags(data.tags)
      setCommunityDecks(attachDeckMeta(await enrichDecksWithCommanderArt(rows)))
      setCommunityLoaded(true)
      fetchNicknames(rows)
    } catch (err) {
      console.warn('[Builder] community fetch failed:', err)
      setCommunityDecks([])
      setCommunityTotal(0)
    } finally {
      setCommunityLoading(false)
    }
  }

  // "Trending now" headliner: the decks that picked up the most likes in the
  // window, fetched once per visit and shown only on the unfiltered first page.
  // Rows arrive already windowed and ranked — do not filter them here.
  const trendingLoadedRef = useRef(false)
  async function loadTrendingDecks() {
    try {
      const rows = await fetchTrendingDeckRows()
      setTrendingDecks(attachDeckMeta(await enrichDecksWithCommanderArt(rows)))
      fetchNicknames(rows)
    } catch {
      setTrendingDecks([])
    }
  }

  // One fetch per criteria/page change; a criteria change first snaps back to
  // page 1 (the page-state change re-runs the effect and does the fetch).
  const communityCriteriaKey = JSON.stringify({ q: communityQuery, ...communityFilters, sort: communitySort })
  const lastCriteriaRef = useRef(communityCriteriaKey)
  useEffect(() => {
    if (pageTab !== 'community') return
    if (lastCriteriaRef.current !== communityCriteriaKey && communityPage !== 1) {
      lastCriteriaRef.current = communityCriteriaKey
      setCommunityPage(1)
      return
    }
    lastCriteriaRef.current = communityCriteriaKey
    loadCommunityPage()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageTab, communityCriteriaKey, communityPage])

  useEffect(() => {
    if (pageTab !== 'community' || trendingLoadedRef.current) return
    trendingLoadedRef.current = true
    loadTrendingDecks()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageTab])

  function resetNewDeckForm() {
    setShowNew(false)
    resetNewName()
    setNewMode('blank')
    setGuidedCmd(null)
    setGuidedPartner(null)
    const nextSearch = clearNewDeckIntent(location.search)
    if (nextSearch !== location.search) {
      navigate({ pathname: location.pathname, search: nextSearch }, { replace: true })
    }
  }

  // Stable so typing the deck name doesn't hand GuidedCommanderPicker a fresh
  // onSelect each keystroke (which would re-render its whole owned-commander
  // list — the source of the input-lag violations). The name-vs-commander rule
  // itself lives in useGuidedDeckName, where it is unit-tested.
  const handleGuidedSelect = useCallback(sf => {
    setGuidedCmd(sf)
    syncNewNameToCommander(sf.name)
  }, [syncNewNameToCommander])

  async function createDeck() {
    const guided = newMode === 'guided'
    const doImport = newMode === 'import'
    if (guided && !guidedCmd) return
    // Guided decks are Commander and default their name to the commander.
    const format = guided ? 'commander' : newFormat
    const name = (newName.trim() || (guided ? guidedCmd.name : '')).trim()
    if (!name) return

    setCreating(true)
    const description = JSON.stringify({ format })
    // `folders` is unique on (user_id, name, type). Guided decks default their
    // name to the commander, so building a second deck for the same commander
    // collides. Auto-disambiguate with a numeric suffix and retry instead of
    // dead-ending the user on a raw constraint error.
    let data = null, error = null
    for (let attempt = 0; attempt < 25; attempt++) {
      const tryName = attempt === 0 ? name : `${name} ${attempt + 1}`
      const res = await sb.from('folders').insert(withNewDeckVisibility({
        user_id:     user.id,
        type:        'builder_deck',
        name:        tryName,
        description,
      }, new_decks_public)).select().single()
      if (!res.error && res.data) { data = res.data; error = null; break }
      error = res.error
      // 23505 = unique_violation → try the next suffix; anything else is fatal.
      if (res.error?.code !== '23505') break
    }
    setCreating(false)
    if (error || !data) {
      console.error('[Builder] createDeck failed:', error)
      const msg = error?.code === '23505'
        ? 'A deck with this name already exists — try a different name.'
        : `Failed to create deck: ${error?.message || 'unknown error'}`
      showToast(msg, { tone: 'error', duration: 4000 })
      return
    }
    await invalidateHomeSnapshot(queryClient, user.id)
    const commander = guided ? guidedCmd : null
    const partner = guided ? guidedPartner : null
    // Raise the blocker immediately so the user gets instant feedback and never
    // stares at an empty builder while the deck loads + commander resolves.
    // DeckBuilder re-raises the same overlay on mount, so it survives the nav.
    if (commander) { setGuidedPrepName(commander.name); setGuidedPreparing(true) }
    resetNewDeckForm()
    // For guided decks, hand the chosen commander (and optional partner /
    // background) to DeckBuilder via router state — it sets them (full print
    // resolution) and auto-opens the build-from-collection wizard. For import,
    // just flag the import modal to auto-open once the fresh deck lands there.
    const routerState = commander
      ? { guidedCommander: commander, ...(partner ? { guidedPartner: partner } : {}) }
      : (doImport ? { autoOpenImport: true } : null)
    navigate(`/builder/${data.id}`, routerState ? { state: routerState } : undefined)
  }

  async function deleteDeck(id) {
    const deck = decks.find(d => d.id === id)
    const isCollection = deck?.type === 'deck'
    if (isCollection) {
      const ok = await confirmAsync('Hide this deck from the builder list?\n\nThis is a collection deck, so it cannot be deleted here — only hidden. Your deck and cards are kept safe and can be restored any time by opening it in the Deck Builder from the Decks page.')
      if (!ok) return
      setDecks(d => d.filter(x => x.id !== id))
      const baseMeta = parseDeckMeta(deck.description || '{}')
      const meta = { ...baseMeta, hideFromBuilder: true }
      try {
        await patchDeckMeta(id, baseMeta, meta)
      } catch (error) {
        console.error('[Builder] hide deck failed:', error)
        showToast(`Could not hide the deck: ${error.message}`, { tone: 'error', duration: 4000 })
        await loadDecks()
      }
    } else {
      if (!await confirmAsync('Delete this builder deck? This cannot be undone.')) return
      setDecks(d => d.filter(x => x.id !== id))
      try {
        const meta = parseDeckMeta(deck?.description || '{}')
        if (meta.linked_deck_id) {
          const { data: counterpart, error: cpErr } = await sb.from('folders').select('*').eq('id', meta.linked_deck_id).maybeSingle()
          if (cpErr) throw cpErr
          if (counterpart) await unlinkPairedDeck({ counterpart })
        }
        const { error: cardsErr } = await sb.from('deck_cards').delete().eq('deck_id', id)
        if (cardsErr) throw cardsErr
        const { error: folderErr } = await sb.from('folders').delete().eq('id', id).eq('user_id', user.id)
        if (folderErr) throw folderErr
        await removeDecksFromHomeSnapshot(queryClient, user.id, [id])
      } catch (err) {
        console.error('[Builder] deleteDeck failed:', err)
        showToast(`Could not delete the deck: ${err?.message || 'unknown error'}`, { tone: 'error', duration: 4000 })
        // Refetch to resync the UI with whatever actually persisted.
        await loadDecks()
      }
    }
  }

  // ── Per-tile actions ──────────────────────────────────────────────────────
  // These used to require opening the deck first; the tile's only action was a
  // bare Delete button sitting inside its own click target.

  function patchDeckRow(id, patch) {
    setDecks(prev => prev.map(d => (d.id === id ? { ...d, ...patch } : d)))
  }

  async function submitRename() {
    const target = renameState?.deck
    const name = renameState?.value?.trim()
    if (!target || !name || name === target.name) { setRenameState(null); return }
    setRenameState(s => ({ ...s, busy: true }))
    // renameFolder resolves the linked counterpart and renames both rows — a
    // plain folders.update renames one half of a pair (CLAUDE.md, Deck Model).
    try {
      await renameFolder(target.id, name)
      patchDeckRow(target.id, { name })
      await invalidateHomeSnapshot(queryClient, user.id)
      setRenameState(null)
      showToast('Deck renamed.')
    } catch (err) {
      console.error('[Builder] rename failed:', err)
      setRenameState(s => ({ ...s, busy: false }))
      showToast(
        err?.code === '23505' ? 'You already have a deck with that name.' : `Rename failed: ${err?.message || 'unknown error'}`,
        { tone: 'error', duration: 4000 },
      )
    }
  }

  async function handleDuplicate(deck) {
    if (busyDeckId) return
    setBusyDeckId(deck.id)
    try {
      const copy = await duplicateBuilderDeck({ userId: user.id, deck, newDecksPublic: new_decks_public })
      await invalidateHomeSnapshot(queryClient, user.id)
      await loadDecks()
      showToast(`Created "${copy.name}".`)
    } catch (err) {
      console.error('[Builder] duplicate failed:', err)
      showToast(`Could not duplicate deck: ${err?.message || 'unknown error'}`, { tone: 'error', duration: 4000 })
    } finally {
      setBusyDeckId(null)
    }
  }

  async function handleToggleVisibility(deck, nextPublic) {
    if (busyDeckId) return
    setBusyDeckId(deck.id)
    const meta = deck.__meta || parseDeckMeta(deck.description)
    const nextMeta = { ...meta, is_public: nextPublic }
    patchDeckRow(deck.id, { __meta: nextMeta, description: serializeDeckMeta(nextMeta) })
    try {
      await setLinkedDeckVisibility(deck.id, nextPublic)
      showToast(nextPublic ? 'Deck is now public' : 'Deck is now private')
    } catch (err) {
      console.error('[Builder] visibility toggle failed:', err)
      patchDeckRow(deck.id, { __meta: meta, description: serializeDeckMeta(meta) })
      showToast(`Could not change visibility: ${err?.message || 'unknown error'}`, { tone: 'error', duration: 4000 })
    } finally {
      setBusyDeckId(null)
    }
  }

  function toggleSelectMode() {
    setSelectMode(v => !v)
    setSelectedIds(new Set())
  }

  function toggleSelected(id) {
    setSelectedIds(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  async function bulkDelete() {
    if (!selectedIds.size) return
    const ids = [...selectedIds]
    // Capture deck metadata BEFORE the optimistic state filter, otherwise the
    // per-id loop below would lose access to descriptions/types after setDecks.
    const decksById = new Map(decks.map(d => [d.id, d]))
    const collectionIds = ids.filter(id => decksById.get(id)?.type === 'deck')
    const builderIds    = ids.filter(id => decksById.get(id)?.type === 'builder_deck')
    const msg = collectionIds.length
      ? `Delete ${builderIds.length} builder deck(s) and hide ${collectionIds.length} collection deck(s) from the builder?`
      : `Delete ${ids.length} builder deck(s)?`
    if (!await confirmAsync(msg)) return
    setDecks(d => d.filter(x => !ids.includes(x.id)))

    try {
      // Hide collection decks: one upsert per deck since description differs per row.
      await Promise.all(collectionIds.map(async id => {
        const deck = decksById.get(id)
        const baseMeta = parseDeckMeta(deck?.description || '{}')
        return patchDeckMeta(id, baseMeta, { ...baseMeta, hideFromBuilder: true })
      }))

      // Unlink any paired collection counterparts before deleting builder decks.
      const counterpartIds = builderIds
        .map(id => parseDeckMeta(decksById.get(id)?.description || '{}').linked_deck_id)
        .filter(Boolean)
      if (counterpartIds.length) {
        const { data: counterparts, error: cpErr } = await sb.from('folders').select('*').in('id', counterpartIds)
        if (cpErr) throw cpErr
        await Promise.all((counterparts || []).map(counterpart => unlinkPairedDeck({ counterpart })))
      }

      if (builderIds.length) {
        // Batch deletes via .in() — single round-trip each instead of N.
        const { error: cardsErr } = await sb.from('deck_cards').delete().in('deck_id', builderIds)
        if (cardsErr) throw cardsErr
        const { error: folderErr } = await sb.from('folders').delete().in('id', builderIds).eq('user_id', user.id)
        if (folderErr) throw folderErr
        await removeDecksFromHomeSnapshot(queryClient, user.id, builderIds)
      }
    } catch (err) {
      console.error('[Builder] bulkDelete failed:', err)
      showToast(`Could not delete the selected decks: ${err?.message || 'unknown error'}`, { tone: 'error', duration: 4000 })
      await loadDecks()
    }
    toggleSelectMode()
  }

  const currentFormat = FORMATS.find(f => f.id === newFormat) || FORMATS[0]

  const filtered = sortDeckIndex(filterDeckIndex(decks, filters, { deckSizeFor }), sortBy, sortDir)

  // Filter-menu source data for the My Decks bar
  const myFormatOptions = [
    ['all', 'All Formats'],
    ...FORMATS.filter(f => decks.some(d => (d.__meta?.format || 'commander') === f.id)).map(f => [f.id, f.label]),
  ]
  const allDeckTags = [...new Set(decks.flatMap(d => d.__meta?.tags || []).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b))
  // The unsynced pill is only meaningful once a linked pair has actually
  // drifted — otherwise it's a control that can only ever return nothing.
  const hasUnsyncedDecks = decks.some(d => isDeckUnsynced(d.__meta))
  const myChips = describeActiveFilters(filters, {
    formatLabel: FORMATS.find(f => f.id === filters.format)?.label,
  })

  // Community page comes pre-filtered/sorted/paged from the server
  const communityFiltersActive = !!communityQuery || communityFilters.format !== 'all'
    || communityFilters.colors.length > 0 || communityFilters.bracket !== 'all'
    || communityFilters.tags.length > 0
  const showTrending = !communityFiltersActive && communityPage === 1 && trendingDecks.length > 0
  const trendingIds = new Set(trendingDecks.map(d => d.id))
  const communityPageDecks = showTrending ? communityDecks.filter(d => !trendingIds.has(d.id)) : communityDecks
  const communityTotalPages = Math.max(1, Math.ceil(communityTotal / COMMUNITY_PAGE_SIZE))
  // The community RPC matches tags with AND, so describe them that way.
  const communityChips = describeActiveFilters(
    { ...EMPTY_DECK_INDEX_FILTERS, ...communityFilters, tagMode: 'all' },
    { formatLabel: FORMATS.find(f => f.id === communityFilters.format)?.label },
  )
  const clearCommunityFilters = () =>
    setCommunityFilters({ format: 'all', colors: [], colorMode: 'includes', bracket: 'all', tags: [] })
  const toggleCommunityTag = t => setCommunityFilters(f => ({
    ...f,
    tags: f.tags.includes(t) ? f.tags.filter(x => x !== t) : [...f.tags, t],
  }))

  return (
    <div className={styles.page}>
      <SectionHeader
        title={pageTab === 'my' ? 'My Decks' : 'Deck Browser'}
        subtitle={pageTab === 'my' ? 'Build and manage your MTG decks' : 'Browse and copy public decks from the community'}
        action={pageTab === 'my' ? <Button onClick={() => setShowNew(true)}>+ New Deck</Button> : null}
      />

      {/* ── My Decks tab ── */}
      {pageTab === 'my' && <>
        <div className={styles.filterBar}>
          <SearchInput
            className={styles.filterInput}
            wrapStyle={{ flex: '0 0 auto', width: 200 }}
            value={filters.search}
            onChange={e => setFilters(f => ({ ...f, search: e.target.value }))}
            onClear={() => setFilters(f => ({ ...f, search: '' }))}
            placeholder="Search decks, commanders, tags…"
          />
          <div className={styles.inlineFilters}>
            {/* Type stays a segmented group; visibility moved into a labelled
                menu because two adjacent unlabelled "All" pills gave no clue
                which axis either one belonged to. */}
            <div className={styles.filterGroup} role="group" aria-label="Deck type">
              {TYPE_LABELS.map(([v, label]) => (
                <button key={v}
                  className={`${styles.filterPill}${filters.type === v ? ' ' + styles.filterPillActive : ''}`}
                  aria-pressed={filters.type === v}
                  onClick={() => setFilters(f => ({ ...f, type: v }))}>
                  {label}
                </button>
              ))}
            </div>
            <PillMenu
              title="Visibility"
              label="Visibility"
              options={VISIBILITY_OPTIONS}
              value={filters.visibility}
              onChange={v => setFilters(f => ({ ...f, visibility: v }))}
            />
            <PillMenu
              title="Format"
              options={myFormatOptions}
              value={filters.format}
              onChange={v => setFilters(f => ({ ...f, format: v }))}
            />
            <ColorPipsFilter
              colors={filters.colors}
              colorMode={filters.colorMode}
              onToggleColor={c => setFilters(f => ({
                ...f,
                colors: f.colors.includes(c) ? f.colors.filter(x => x !== c) : [...f.colors, c],
              }))}
              onCycleMode={() => setFilters(f => ({ ...f, colorMode: cycleColorMode(f.colorMode) }))}
            />
            <PillMenu
              title="Bracket"
              options={BRACKET_OPTIONS}
              value={String(filters.bracket)}
              onChange={v => setFilters(f => ({ ...f, bracket: v }))}
            />
            <PillMenu
              title="Deck Size"
              options={COMPLETION_OPTIONS}
              value={filters.completion}
              onChange={v => setFilters(f => ({ ...f, completion: v }))}
            />
            {allDeckTags.length > 0 && (
              <TagsMenu
                tags={allDeckTags}
                selected={filters.tags}
                tagMode={filters.tagMode}
                onCycleTagMode={() => setFilters(f => ({ ...f, tagMode: f.tagMode === 'all' ? 'any' : 'all' }))}
                onToggle={t => setFilters(f => ({
                  ...f,
                  tags: f.tags.includes(t) ? f.tags.filter(x => x !== t) : [...f.tags, t],
                }))}
              />
            )}
            {hasUnsyncedDecks && (
              <button
                className={`${styles.filterPill}${filters.unsyncedOnly ? ' ' + styles.filterPillActive : ''}`}
                aria-pressed={filters.unsyncedOnly}
                title="Only decks whose linked pair has drifted"
                onClick={() => setFilters(f => ({ ...f, unsyncedOnly: !f.unsyncedOnly }))}>
                <SyncIcon size={12} /> Unsynced
              </button>
            )}
          </div>
          <FiltersSheet count={myChips.length}>
            <SheetSection label="Type">
              <SheetPills options={TYPE_LABELS} value={filters.type}
                onChange={v => setFilters(f => ({ ...f, type: v }))} />
            </SheetSection>
            <SheetSection label="Visibility">
              <SheetPills options={VISIBILITY_OPTIONS} value={filters.visibility}
                onChange={v => setFilters(f => ({ ...f, visibility: v }))} />
            </SheetSection>
            <SheetSection label="Format">
              <SheetPills options={myFormatOptions} value={filters.format}
                onChange={v => setFilters(f => ({ ...f, format: v }))} />
            </SheetSection>
            <SheetSection label="Colors">
              <ColorPipsFilter
                colors={filters.colors}
                colorMode={filters.colorMode}
                onToggleColor={c => setFilters(f => ({
                  ...f,
                  colors: f.colors.includes(c) ? f.colors.filter(x => x !== c) : [...f.colors, c],
                }))}
                onCycleMode={() => setFilters(f => ({ ...f, colorMode: cycleColorMode(f.colorMode) }))}
              />
            </SheetSection>
            <SheetSection label="Bracket">
              <SheetPills options={BRACKET_OPTIONS} value={String(filters.bracket)}
                onChange={v => setFilters(f => ({ ...f, bracket: v }))} />
            </SheetSection>
            <SheetSection label="Deck size">
              <SheetPills options={COMPLETION_OPTIONS} value={filters.completion}
                onChange={v => setFilters(f => ({ ...f, completion: v }))} />
            </SheetSection>
            {allDeckTags.length > 0 && (
              <SheetSection label={`Tags — ${TAG_MODE_LABELS[filters.tagMode]}`}>
                {allDeckTags.map(t => (
                  <button key={t}
                    className={`${styles.filterPill}${filters.tags.includes(t) ? ' ' + styles.filterPillActive : ''}`}
                    aria-pressed={filters.tags.includes(t)}
                    onClick={() => setFilters(f => ({
                      ...f,
                      tags: f.tags.includes(t) ? f.tags.filter(x => x !== t) : [...f.tags, t],
                    }))}>
                    {t}
                  </button>
                ))}
                {filters.tags.length > 1 && (
                  <button className={styles.modeCycleBtn}
                    onClick={() => setFilters(f => ({ ...f, tagMode: f.tagMode === 'all' ? 'any' : 'all' }))}>
                    {TAG_MODE_LABELS[filters.tagMode]}
                  </button>
                )}
              </SheetSection>
            )}
            {hasUnsyncedDecks && (
              <SheetSection label="Sync">
                <button
                  className={`${styles.filterPill}${filters.unsyncedOnly ? ' ' + styles.filterPillActive : ''}`}
                  aria-pressed={filters.unsyncedOnly}
                  onClick={() => setFilters(f => ({ ...f, unsyncedOnly: !f.unsyncedOnly }))}>
                  <SyncIcon size={12} /> Unsynced only
                </button>
              </SheetSection>
            )}
            {myChips.length > 0 && (
              <button className={styles.filtersClearBtn}
                onClick={() => setFilters(f => ({ ...EMPTY_DECK_INDEX_FILTERS, search: f.search }))}>
                Clear filters
              </button>
            )}
          </FiltersSheet>
          <SortControl
            sortBy={sortBy}
            sortDir={sortDir}
            onChangeSort={next => setSort(normalizeDeckSort(next))}
            onToggleDir={() => setSort(s => ({ ...s, dir: s.dir === 'asc' ? 'desc' : 'asc' }))}
          />
          <button
            className={`${styles.filterPill}${selectMode ? ' ' + styles.filterPillActive : ''}`}
            aria-pressed={selectMode}
            onClick={toggleSelectMode}>
            {selectMode ? 'Cancel' : 'Select'}
          </button>
        </div>

        <FilterChips
          chips={myChips}
          countLabel={loading ? '' : `${filtered.length} of ${decks.length} deck${decks.length === 1 ? '' : 's'}`}
          onClearChip={key => setFilters(f => clearFilterChip(f, key))}
          onClearAll={() => setFilters(f => ({ ...EMPTY_DECK_INDEX_FILTERS, search: f.search }))}
        />

        {/* Shown for the whole of select mode, not just once something is
            picked — "Select all" was previously unreachable from zero. */}
        {selectMode && (
          <div className={styles.bulkBar}>
            <span className={styles.bulkCount}>
              {selectedIds.size ? `${selectedIds.size} selected` : 'Select decks to act on'}
            </span>
            <Button size="sm" variant="secondary"
              onClick={() => setSelectedIds(new Set(filtered.map(d => d.id)))}>
              Select all
            </Button>
            <Button size="sm" variant="secondary" disabled={!selectedIds.size}
              onClick={() => setSelectedIds(new Set())}>
              Deselect
            </Button>
            <Button size="sm" variant="danger" disabled={!selectedIds.size} onClick={bulkDelete}>
              Delete{selectedIds.size ? ` ${selectedIds.size}` : ''}
            </Button>
            <Button size="sm" variant="ghost" onClick={toggleSelectMode}>Cancel</Button>
          </div>
        )}

        {loading && <DeckGridSkeleton label="Loading your decks" />}

        {!loading && filtered.length === 0 && decks.length === 0 && (
          <EmptyState>
            No decks yet.<br />
            Create one to start planning your perfect deck.
          </EmptyState>
        )}

        {!loading && filtered.length === 0 && decks.length > 0 && (
          <EmptyState>No decks match your filter.</EmptyState>
        )}

        {!loading && filtered.length > 0 && (
          <div className={styles.grid}>
            {filtered.map(deck => {
              const meta      = deck.__meta || parseDeckMeta(deck.description)
              const fmt       = FORMATS.find(f => f.id === (meta.format || 'commander'))
              const rawColors = deck.deck_color_identity
              const colors    = rawColors && rawColors.length > 0
                ? COLOR_ORDER.filter(c => rawColors.includes(c))
                : (meta.commanderColorIdentity || [])
              return (
                <DeckTile
                  key={deck.id}
                  deck={deck}
                  meta={meta}
                  fmt={fmt}
                  colors={colors}
                  selectMode={selectMode}
                  isSelected={selectedIds.has(deck.id)}
                  onToggleSelect={toggleSelected}
                  onEnterSelectMode={() => setSelectMode(true)}
                  onDelete={deleteDeck}
                  onRename={d => setRenameState({ deck: d, value: d.name, busy: false })}
                  onDuplicate={handleDuplicate}
                  onToggleVisibility={handleToggleVisibility}
                  busy={busyDeckId === deck.id}
                  navigate={navigate}
                />
              )
            })}
          </div>
        )}
      </>}

      {/* ── Community / Deck Browser ── */}
      {pageTab === 'community' && <>
        <div className={styles.filterBar}>
          <SearchInput
            className={styles.filterInput}
            wrapStyle={{ flex: '0 0 auto', width: 200 }}
            value={communitySearch}
            onChange={e => setCommunitySearch(e.target.value)}
            onClear={() => setCommunitySearch('')}
            placeholder="Search decks, commanders, tags…"
          />
          <div className={styles.inlineFilters}>
            <PillMenu
              title="Format"
              options={[['all', 'All Formats'], ...FORMATS.map(f => [f.id, f.label])]}
              value={communityFilters.format}
              onChange={v => setCommunityFilters(f => ({ ...f, format: v }))}
            />
            <ColorPipsFilter
              colors={communityFilters.colors}
              colorMode={communityFilters.colorMode}
              onToggleColor={c => setCommunityFilters(f => ({
                ...f,
                colors: f.colors.includes(c) ? f.colors.filter(x => x !== c) : [...f.colors, c],
              }))}
              onCycleMode={() => setCommunityFilters(f => ({ ...f, colorMode: cycleColorMode(f.colorMode) }))}
            />
            <PillMenu
              title="Bracket"
              options={BRACKET_OPTIONS}
              value={String(communityFilters.bracket)}
              onChange={v => setCommunityFilters(f => ({ ...f, bracket: v }))}
            />
            {communityTags.length > 0 && (
              <TagsMenu tags={communityTags} selected={communityFilters.tags} onToggle={toggleCommunityTag} />
            )}
            <div className={styles.filterGroup} role="group" aria-label="Sort decks">
              {COMMUNITY_SORTS.map(([v, label]) => (
                <button key={v}
                  className={`${styles.filterPill}${communitySort === v ? ' ' + styles.filterPillActive : ''}`}
                  aria-pressed={communitySort === v}
                  onClick={() => setCommunitySort(v)}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <FiltersSheet count={communityChips.length}>
            <SheetSection label="Format">
              <SheetPills options={[['all', 'All Formats'], ...FORMATS.map(f => [f.id, f.label])]}
                value={communityFilters.format}
                onChange={v => setCommunityFilters(f => ({ ...f, format: v }))} />
            </SheetSection>
            <SheetSection label="Colors">
              <ColorPipsFilter
                colors={communityFilters.colors}
                colorMode={communityFilters.colorMode}
                onToggleColor={c => setCommunityFilters(f => ({
                  ...f,
                  colors: f.colors.includes(c) ? f.colors.filter(x => x !== c) : [...f.colors, c],
                }))}
                onCycleMode={() => setCommunityFilters(f => ({ ...f, colorMode: cycleColorMode(f.colorMode) }))}
              />
            </SheetSection>
            <SheetSection label="Bracket">
              <SheetPills options={BRACKET_OPTIONS} value={String(communityFilters.bracket)}
                onChange={v => setCommunityFilters(f => ({ ...f, bracket: v }))} />
            </SheetSection>
            {communityTags.length > 0 && (
              <SheetSection label="Tags">
                {communityTags.map(t => (
                  <button key={t}
                    className={`${styles.filterPill}${communityFilters.tags.includes(t) ? ' ' + styles.filterPillActive : ''}`}
                    aria-pressed={communityFilters.tags.includes(t)}
                    onClick={() => toggleCommunityTag(t)}>
                    {t}
                  </button>
                ))}
              </SheetSection>
            )}
            <SheetSection label="Sort">
              <SheetPills options={COMMUNITY_SORTS} value={communitySort} onChange={setCommunitySort} />
            </SheetSection>
            {communityChips.length > 0 && (
              <button className={styles.filtersClearBtn} onClick={clearCommunityFilters}>
                Clear filters
              </button>
            )}
          </FiltersSheet>
        </div>

        <FilterChips
          chips={communityChips}
          countLabel={communityLoaded ? `${communityTotal} deck${communityTotal !== 1 ? 's' : ''}` : ''}
          onClearChip={key => setCommunityFilters(f => {
            const cleared = clearFilterChip({ ...EMPTY_DECK_INDEX_FILTERS, ...f }, key)
            return {
              format: cleared.format, colors: cleared.colors, colorMode: cleared.colorMode,
              bracket: cleared.bracket, tags: cleared.tags,
            }
          })}
          onClearAll={clearCommunityFilters}
        />

        {!communityLoading && showTrending && (
          <div className={styles.trendingSection}>
            <div className={styles.trendingLabel}><FlameIcon size={13} /> Trending now</div>
            <div className={styles.trendingGrid}>
              {trendingDecks.map(deck => {
                const meta  = deck.__meta || parseDeckMeta(deck.description)
                const fmt   = FORMATS.find(f => f.id === (meta.format || 'commander'))
                const isOwn = deck.user_id === user?.id
                return (
                  <CommunityDeckTile
                    key={deck.id}
                    deck={deck}
                    meta={meta}
                    fmt={fmt}
                    isOwn={isOwn}
                    creatorNick={communityNicks[deck.user_id] || null}
                    officialLabel={officialAccounts.get(deck.user_id) || null}
                    navigate={navigate}
                  />
                )
              })}
            </div>
          </div>
        )}

        {/* Covers both the first visit (not yet loaded) and every later page /
            filter change, which previously swapped the grid for a text line. */}
        {(communityLoading || !communityLoaded) && <DeckGridSkeleton label="Loading community decks" />}

        {!communityLoading && communityLoaded && communityDecks.length === 0 && (
          <EmptyState>
            No public decks found{communityFiltersActive ? ' matching your filter' : ''}.<br />
            Be the first — open a deck in the builder and enable &quot;Public&quot; in the Stats tab.
          </EmptyState>
        )}

        {!communityLoading && communityPageDecks.length > 0 && (
          <>
            {showTrending && <div className={styles.communityAllLabel}>All Decks</div>}
            <div className={styles.grid}>
              {communityPageDecks.map(deck => {
                const meta  = deck.__meta || parseDeckMeta(deck.description)
                const fmt   = FORMATS.find(f => f.id === (meta.format || 'commander'))
                const isOwn = deck.user_id === user?.id
                return (
                  <CommunityDeckTile
                    key={deck.id}
                    deck={deck}
                    meta={meta}
                    fmt={fmt}
                    isOwn={isOwn}
                    creatorNick={communityNicks[deck.user_id] || null}
                    officialLabel={officialAccounts.get(deck.user_id) || null}
                    navigate={navigate}
                  />
                )
              })}
            </div>
            <Pagination page={communityPage} totalPages={communityTotalPages} onChange={setCommunityPage} />
          </>
        )}
      </>}

      {renameState && (
        <Modal onClose={() => setRenameState(null)}>
          <h2 className={styles.newDeckTitle}>Rename deck</h2>
          <p className={styles.newDeckSubtitle}>
            {renameState.deck.type === 'deck' || renameState.deck.__meta?.linked_deck_id
              ? 'Linked decks are renamed on both sides.'
              : 'Deck names are unique across your decks.'}
          </p>
          <div className={styles.newDeckForm}>
            <input
              autoFocus
              className={styles.newDeckInput}
              value={renameState.value}
              disabled={renameState.busy}
              onChange={e => setRenameState(s => ({ ...s, value: e.target.value }))}
              onKeyDown={e => { if (e.key === 'Enter') submitRename() }}
              aria-label="Deck name"
            />
            <div className={styles.newDeckActions}>
              <Button variant="ghost" onClick={() => setRenameState(null)}>Cancel</Button>
              <Button
                onClick={submitRename}
                disabled={renameState.busy || !renameState.value.trim() || renameState.value.trim() === renameState.deck.name}
              >
                {renameState.busy ? 'Renaming…' : 'Rename'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {confirmState && (
        <ConfirmModal
          title={null}
          message={confirmState.message.split('\n\n').map((p, i) => <p key={i}>{p}</p>)}
          variant="default"
          onConfirm={() => handleConfirm(true)}
          onClose={() => handleConfirm(false)}
        />
      )}

      {showNew && (
        <Modal onClose={resetNewDeckForm} allowOverflow>
          <div className={styles.newDeckHead}>
            <span className={styles.newDeckHeadIcon}><BuilderDeckIcon size={18} /></span>
            <div>
              <h2 className={styles.newDeckTitle}>New Builder Deck</h2>
              <p className={styles.newDeckSubtitle}>Start blank, let Build Assist do the work, or import an existing list.</p>
            </div>
          </div>

          {/* Mode toggle: blank deck vs guided build-from-collection vs import */}
          <div className={styles.newModeToggle}>
            <button
              type="button"
              className={`${styles.newModeBtn} ${newMode === 'blank' ? styles.newModeActive : ''}`}
              onClick={() => setNewMode('blank')}
            >
              <span className={styles.newModeIcon}><DeckIcon size={17} /></span>
              <span className={styles.newModeTitle}>Blank deck</span>
              <span className={styles.newModeDesc}>Start empty in any format</span>
            </button>
            <button
              type="button"
              className={`${styles.newModeBtn} ${styles.newModeBtnFeatured} ${newMode === 'guided' ? styles.newModeActive : ''}`}
              onClick={() => setNewMode('guided')}
            >
              <span className={styles.newModeBadge}>Recommended</span>
              <span className={`${styles.newModeIcon} ${styles.newModeIconGold}`}><LightningIcon size={17} /></span>
              <span className={styles.newModeTitle}>Build Assist</span>
              <span className={styles.newModeDesc}>Auto build a full deck from your binders — or choose every card</span>
            </button>
            <button
              type="button"
              className={`${styles.newModeBtn} ${newMode === 'import' ? styles.newModeActive : ''}`}
              onClick={() => setNewMode('import')}
            >
              <span className={styles.newModeIcon}><ImportIcon size={17} /></span>
              <span className={styles.newModeTitle}>Import deck</span>
              <span className={styles.newModeDesc}>Paste a list, upload a file, or import a URL</span>
            </button>
          </div>

          <div className={styles.newDeckForm}>
            <input
              autoFocus
              value={newName}
              onChange={e => setNewName(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && createDeck()}
              placeholder={newMode === 'guided' ? 'Deck name (optional — defaults to commander)…' : 'Deck name…'}
              className={styles.newDeckInput}
            />

            {newMode !== 'guided' ? (
              <ResponsiveMenu
                title="Select Format"
                align="left"
                wrapClassName={styles.newDeckSelectWrap}
                panelClassName={styles.newDeckMenuPanel}
                trigger={({ open, toggle }) => (
                  <button
                    type="button"
                    className={`${styles.newDeckSelect} ${open ? styles.newDeckSelectOpen : ''}`}
                    onClick={toggle}
                    aria-haspopup="menu"
                    aria-expanded={open}
                  >
                    <span>{currentFormat?.label || 'Select format'}</span>
                    <span className={styles.newDeckSelectChevron} aria-hidden="true">
                      {open ? <ChevronUpIcon size={12} /> : <ChevronDownIcon size={12} />}
                    </span>
                  </button>
                )}
              >
                {({ close }) => (
                  <div className={uiStyles.responsiveMenuList}>
                    {FORMATS.map(f => (
                      <button
                        key={f.id}
                        type="button"
                        className={`${uiStyles.responsiveMenuAction} ${f.id === newFormat ? uiStyles.responsiveMenuActionActive : ''}`}
                        onClick={() => { setNewFormat(f.id); close() }}
                      >
                        <span>{f.label}</span>
                        <span className={uiStyles.responsiveMenuCheck} aria-hidden="true">
                          {f.id === newFormat ? <CheckIcon size={11} /> : ''}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </ResponsiveMenu>
            ) : (
              <GuidedCommanderPicker
                userId={user.id}
                value={guidedCmd}
                onSelect={handleGuidedSelect}
                partnerValue={guidedPartner}
                onSelectPartner={setGuidedPartner}
              />
            )}

            <div className={styles.newDeckActions}>
              <Button onClick={resetNewDeckForm} style={{ background: 'transparent' }}>Cancel</Button>
              <Button
                onClick={createDeck}
                disabled={creating || (newMode === 'guided' ? !guidedCmd : !newName.trim())}
              >
                {creating ? 'Creating…' : (newMode === 'guided' ? 'Start Building' : newMode === 'import' ? 'Create & Import' : 'Create')}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      <GuidedBuildOverlay visible={guidedPreparing} commanderName={guidedPrepName} />
    </div>
  )
}
