import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Badge, Button, DropdownMenu, DropdownTrigger } from './UI'
import { getPrice, formatPrice, getScryfallKey, getImageUri, scryfallImageAtSize } from '../lib/scryfall'
import CardImg from './CardImg'
import { useLongPress } from '../hooks/useLongPress'
import { lastInputWasTouch } from '../lib/inputType'
import { countActive } from './CardComponents'
import uiStyles from './UI.module.css'
import { useBottomBarClearance, MOBILE_TOOLBAR_HEIGHT, HEADER_TOOLBAR_QUERY } from './bottomBarClearance'
import styles from '../pages/DeckBrowser.module.css'
import { AddIcon, CheckIcon, DeleteIcon, ExportIcon, FilterIcon, GridViewIcon, ImportIcon, SettingsIcon, SortIcon, StacksViewIcon, TextViewIcon, TableViewIcon, TradingIcon } from '../icons'
import { CAT_ORDER, CAT_COLORS, getCardCategoryFromCard } from '../lib/cardCategory'
import { TYPE_GROUPS, classifyCardType } from '../lib/cardTypeGroup'
import {
  CARD_GRID_DENSITY,
  MOBILE_CARD_GRID_BREAKPOINT,
  MOBILE_CARD_GRID_GAP,
  getCardGridDensity,
  getDesktopCardGridMetrics,
  gridColumnsForDensity,
} from '../lib/cardGridDensity'

export { GRID_IMG_BORDER_PX, gridColumnsForDensity } from '../lib/cardGridDensity'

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

const TYPE_ORDER = TYPE_GROUPS

// Browser-friendly labels for the floating mobile sort sheet — kept short for icon-pill layout.
// Keep value list in sync with the FilterBar sortOptions in CardComponents.jsx.
// Label convention (project-wide): "Name A→Z" for alphabetical, "Field ↑/↓"
// for numeric, plain "Field" for categorical, "Recently …" for dates.
const BROWSER_SORT_OPTIONS = [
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

// True on devices where a fine pointer (mouse/trackpad) is available — false on touch-only phones
const CAN_HOVER = typeof window !== 'undefined' && window.matchMedia?.('(hover: hover) and (pointer: fine)').matches

export const CARD_BROWSER_GROUP_OPTIONS = [
  { id: 'type', label: 'By Type' },
  { id: 'category', label: 'By Function' },
  { id: 'none', label: 'Ungrouped' },
]

export const CARD_BROWSER_VIEW_MODES = [
  { id: 'stacks', label: 'Stacks', Icon: StacksViewIcon },
  { id: 'text',   label: 'Text',   Icon: TextViewIcon },
  { id: 'grid',   label: 'Grid',   Icon: GridViewIcon },
  { id: 'table',  label: 'Table',  Icon: TableViewIcon },
]

function getDisplayKey(card) {
  return card?._displayKey || card?.id
}

// Stored `image_uri` values are not consistent about which tier they hold —
// tokens often carry `small`, other rows carry `large`, and some carry an
// art_crop — so a grid that trusts them renders a patchwork of resolutions, and
// any row that isn't the tier we sized the tile for gets resampled by an
// arbitrary ratio and shimmers. `getImageUri`/`scryfallImageAtSize` already
// derive a requested tier from whatever a row happens to store, so lean on them
// to force every tile onto the same tier.
export function getBrowserCardImage(card, sfCard, size = 'normal') {
  return getImageUri(sfCard, size)
    || scryfallImageAtSize(card?.image_uri || null, size)
    || null
}

function getOrderedBrowserViewModes() {
  const order = ['grid', 'stacks', 'table', 'text']
  return order
    .map(id => CARD_BROWSER_VIEW_MODES.find(mode => mode.id === id))
    .filter(Boolean)
}

const getCardType = classifyCardType

// Flattens rendered groups back into the order they appear on screen, so the
// card detail modal's Prev/Next can walk exactly what the user is looking at.
function flattenGroups(groups, groupOrder) {
  const out = []
  for (const group of groupOrder) {
    const cards = groups[group]
    if (cards) out.push(...cards)
  }
  return out.map(getDisplayKey)
}

function buildGroups(cards, sfMap, groupBy, groupResolver, groupOrderOverride) {
  if (groupBy === 'none') return { groups: { All: cards }, groupOrder: ['All'] }
  const groups = {}
  const order = groupOrderOverride?.length ? groupOrderOverride : (groupBy === 'category' ? CAT_ORDER : TYPE_ORDER)
  for (const card of cards) {
    const sf = sfMap[getScryfallKey(card)]
    const key = groupResolver?.(card, sf, groupBy)
      || (card.is_commander && groupBy === 'type' ? 'Commander' : null)
      || (groupBy === 'category'
      ? getCardCategoryFromCard(card, sf)
      : getCardType(sf?.type_line || sf?.card_faces?.[0]?.type_line || card.type_line || ''))
    if (!groups[key]) groups[key] = []
    groups[key].push(card)
  }
  const extras = Object.keys(groups).filter(group => !order.includes(group)).sort((a, b) => a.localeCompare(b))
  return { groups, groupOrder: [...order, ...extras] }
}

function InlineMana({ cost, size = 14 }) {
  if (!cost) return null
  const syms = [...cost.matchAll(/\{([^}]+)\}/g)].map(m => m[1])
  return (
    <span style={{ display: 'inline-flex', gap: 2, alignItems: 'center', flexWrap: 'wrap' }}>
      {syms.map((s, i) => (
        <img
          key={`${s}-${i}`}
          src={`https://svgs.scryfall.io/card-symbols/${s.replace(/\//g, '').toUpperCase()}.svg`}
          alt={`{${s}}`}
          style={{ width: size, height: size, verticalAlign: 'middle', display: 'inline-block', flexShrink: 0 }}
        />
      ))}
    </span>
  )
}

function rowFolderMeta(card) {
  return card._folderName ? (
    <div style={{ fontSize: '0.66rem', color: 'var(--gold-dim)', marginTop: 2, letterSpacing: '0.03em' }}>
      {card._folderName}
    </div>
  ) : null
}

function TextRow({ card, sfCard, onSelect, selectMode, isSelected, onToggleSelect, onEnterSelectMode, onHover, onHoverEnd }) {
  const totalQty = card._folder_qty ?? card.qty ?? 1
  const key = getDisplayKey(card)
  const img = getBrowserCardImage(card, sfCard)
  const longPress = useLongPress(() => {
    if (selectMode) return
    onEnterSelectMode?.()
    onToggleSelect?.(key, totalQty)
  }, { delay: 500 })
  const { onMouseLeave: lpLeave, consumeFired, ...lpRest } = longPress

  const handleClick = () => {
    if (consumeFired()) return
    if (selectMode) onToggleSelect?.(key, totalQty)
    else { onHoverEnd?.(); onSelect?.(card) }
  }

  return (
    <button
      type="button"
      className={`${styles.textRow}${isSelected ? ` ${styles.textRowSelected}` : ''}`}
      aria-pressed={selectMode ? isSelected : undefined}
      onClick={handleClick}
      onMouseEnter={CAN_HOVER && !lastInputWasTouch && !selectMode && img ? () => onHover?.(img) : undefined}
      onMouseLeave={e => { if (CAN_HOVER && !selectMode) onHoverEnd?.(); lpLeave?.(e) }}
      {...lpRest}
    >
      {selectMode && (
        <span className={`${styles.textCheckbox}${isSelected ? ` ${styles.textCheckboxChecked}` : ''}`}>
          {isSelected && <CheckIcon size={12} />}
        </span>
      )}
      <span className={styles.textQty}>{totalQty}x</span>
      <span className={styles.textName}>{card.name}{card._folderName ? ` · ${card._folderName}` : ''}</span>
      {card.foil && <span className={styles.textFoil}>✦</span>}
    </button>
  )
}

function TextView({ groups, groupOrder, sfMap, onSelect, selectMode, selectedCards, onToggleSelect, onEnterSelectMode, hideHeaders, onHover, onHoverEnd, collapsedGroups, onToggleGroup }) {
  return (
    <div className={styles.textView}>
      {groupOrder.filter(group => groups[group]?.length).map(group => {
        const cards = groups[group]
        const total = cards.reduce((sum, card) => sum + (card._folder_qty || card.qty || 1), 0)
        const isCollapsed = collapsedGroups?.has(group)
        return (
          <div key={group} className={styles.textGroup}>
            {!hideHeaders && (
              <button className={`${styles.textGroupHeader} ${styles.groupHeaderToggleBtn}`} onClick={() => onToggleGroup?.(group)}>
                <span className={`${styles.groupArrow}${isCollapsed ? ` ${styles.groupArrowCollapsed}` : ''}`}>▾</span>
                <span className={styles.groupHeaderTitle} style={{ color: CAT_COLORS[group] || 'var(--gold-dim)' }}>{group}</span>
                <span className={styles.textGroupCount}>{total}</span>
              </button>
            )}
            {!isCollapsed && cards.map(card => (
              <TextRow
                key={getDisplayKey(card)}
                card={card}
                sfCard={sfMap[getScryfallKey(card)]}
                onSelect={onSelect}
                selectMode={selectMode}
                isSelected={selectedCards?.has(getDisplayKey(card))}
                onToggleSelect={onToggleSelect}
                onEnterSelectMode={onEnterSelectMode}
                onHover={onHover}
                onHoverEnd={onHoverEnd}
              />
            ))}
          </div>
        )
      })}
    </div>
  )
}
function TableRow({ card, sf, priceSource, isSelected, selectMode, onClick, onEnterSelectMode, onToggleSelect, onAdjustQty, splitState, onHover, onHoverEnd, visibleCols }) {
  const totalQty = card._folder_qty ?? card.qty ?? 1
  const key = getDisplayKey(card)
  const selQty = splitState?.get(key) ?? 1
  const img = getBrowserCardImage(card, sf)
  const longPress = useLongPress(() => {
    if (selectMode) return
    onEnterSelectMode?.()
    onToggleSelect?.(key, totalQty)
  }, { delay: 500 })
  const { onMouseLeave: lpLeave, consumeFired, ...lpRest } = longPress
  const scryfallPrice = getPrice(sf, card.foil, { price_source: priceSource })
  // Market price only. purchase_price used to stand in when this was null,
  // which showed what the user PAID where the card's value belongs — a real
  // number, in the right currency, answering the wrong question. It still
  // drives Stats' P&L and the CSV export. Collection dropped the same
  // stand-in; this keeps the browsers consistent with it.
  const unitPrice = scryfallPrice
  const price = unitPrice != null ? unitPrice * totalQty : null
  const mc = sf?.mana_cost || sf?.card_faces?.[0]?.mana_cost || ''
  const hoverEnter = CAN_HOVER && !lastInputWasTouch && !selectMode && img ? () => onHover?.(img) : undefined
  const hoverLeave = CAN_HOVER && !selectMode ? () => onHoverEnd?.() : undefined
  const typeLine = (sf?.type_line || '-').split('—')[0].trim()
  const setCode = (card.set_code || sf?.set || '-').toUpperCase()
  const collectorNumber = card.collector_number || sf?.collector_number
  const rarity = sf?.rarity || '-'
  const pt = sf?.power != null
    ? `${sf.power}/${sf.toughness ?? '?'}`
    : sf?.card_faces?.[0]?.power != null
      ? `${sf.card_faces[0].power}/${sf.card_faces[0].toughness ?? '?'}`
      : '-'
  const mobileMeta = []
  if (visibleCols.type) mobileMeta.push(typeLine)
  if (visibleCols.set) mobileMeta.push(`${setCode}${collectorNumber ? ` #${collectorNumber}` : ''}`)
  if (visibleCols.price && price != null) mobileMeta.push(formatPrice(price, priceSource))
  if (visibleCols.pt && pt !== '-') mobileMeta.push(pt)
  if (visibleCols.rarity && rarity !== '-') mobileMeta.push(rarity)
  if (visibleCols.cmc && sf?.cmc != null) mobileMeta.push(`CMC ${sf.cmc}`)
  if (visibleCols.color) mobileMeta.push(`Color ${(sf?.color_identity || []).join('') || 'C'}`)
  return (
    <tr
      className={`${styles.tr}${isSelected ? ` ${styles.trSelected}` : ''}`}
      onClick={() => {
        if (consumeFired()) return
        onClick?.()
      }}
      onMouseLeave={e => { lpLeave?.(e) }}
      {...lpRest}
    >
      {selectMode && (
        <td className={styles.td} style={{ textAlign: 'center', paddingRight: 0 }}>
          <div className={`${styles.tableCheckbox}${isSelected ? ` ${styles.tableCheckboxChecked}` : ''}`}>
            {isSelected && <CheckIcon size={12} />}
          </div>
        </td>
      )}
      <td className={styles.td} style={{ textAlign: 'center', color: 'var(--text-faint)' }} onMouseEnter={hoverEnter} onMouseLeave={hoverLeave}>
        {selectMode && isSelected && totalQty > 1 ? (
          <span className={styles.tableQtyAdj}>
            <button className={styles.tableQtyBtn} onClick={e => { e.stopPropagation(); onAdjustQty?.(key, -1, totalQty) }}>−</button>
            <span className={styles.tableQtyVal}>{selQty}/{totalQty}</span>
            <button className={styles.tableQtyBtn} onClick={e => { e.stopPropagation(); onAdjustQty?.(key, +1, totalQty) }}>+</button>
          </span>
        ) : totalQty}
      </td>
      <td className={styles.td} onMouseEnter={hoverEnter} onMouseLeave={hoverLeave}>
        <div>
          <span className={styles.tableName}>{card.name}</span>
          {card.foil && <span className={styles.tableFoil}>✦</span>}
          {mobileMeta.length > 0 && (
            <div className={styles.tableMetaMobile}>{mobileMeta.join(' | ')}</div>
          )}
          {rowFolderMeta(card)}
        </div>
      </td>
      {visibleCols.mana && (
        <td className={`${styles.td} ${getTableColClass('mana')}`.trim()} style={{ textAlign: 'center' }}>
          <InlineMana cost={mc} size={13} />
        </td>
      )}
      {visibleCols.cmc && (
        <td className={`${styles.td} ${getTableColClass('cmc')}`.trim()} style={{ textAlign: 'center', color: 'var(--text-dim)', fontSize: '0.8rem' }}>
          {sf?.cmc ?? '—'}
        </td>
      )}
      {visibleCols.type && (
        <td className={`${styles.td} ${getTableColClass('type')}`.trim()} style={{ color: 'var(--text-faint)', fontSize: '0.76rem' }}>
          {(sf?.type_line || '—').split('—')[0].trim()}
        </td>
      )}
      {visibleCols.set && (
        <td className={`${styles.td} ${getTableColClass('set')}`.trim()} style={{ fontSize: '0.72rem', color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
          <span style={{ textTransform: 'uppercase' }}>{card.set_code || sf?.set || '—'}</span>
          {(card.collector_number || sf?.collector_number)
            ? <span style={{ color: 'var(--text-faint)' }}> #{card.collector_number || sf?.collector_number}</span>
            : null}
        </td>
      )}
      {visibleCols.rarity && (
        <td className={`${styles.td} ${getTableColClass('rarity')}`.trim()} style={{ fontSize: '0.7rem', textTransform: 'capitalize', color: ({ common: 'var(--text-faint)', uncommon: '#a0a8b8', rare: 'var(--gold)', mythic: '#e07020' })[sf?.rarity] || 'var(--text-faint)' }}>
          {sf?.rarity || '—'}
        </td>
      )}
      {visibleCols.color && (
        <td className={`${styles.td} ${getTableColClass('color')}`.trim()} style={{ textAlign: 'center' }}>
          {(sf?.color_identity || []).length
            ? <span style={{ display: 'inline-flex', gap: 2, alignItems: 'center' }}>
                {sf.color_identity.map(c => (
                  <img key={c} src={`https://svgs.scryfall.io/card-symbols/${c}.svg`} alt={c} style={{ width: 13, height: 13 }} />
                ))}
              </span>
            : <span style={{ color: 'var(--text-faint)', fontSize: '0.7rem' }}>C</span>}
        </td>
      )}
      {visibleCols.pt && (
        <td className={`${styles.td} ${getTableColClass('pt')}`.trim()} style={{ textAlign: 'center', fontSize: '0.8rem', color: 'var(--text-dim)' }}>
          {sf?.power != null
            ? `${sf.power}/${sf.toughness ?? '?'}`
            : sf?.card_faces?.[0]?.power != null
              ? `${sf.card_faces[0].power}/${sf.card_faces[0].toughness ?? '?'}`
              : '—'}
        </td>
      )}
      {visibleCols.price && (
        <td className={`${styles.td} ${getTableColClass('price')}`.trim()} style={{ textAlign: 'right', fontFamily: 'var(--font-display)', fontSize: '0.8rem', color: (scryfallPrice == null && price != null) ? 'var(--text-dim)' : 'var(--green)' }}>
          {price != null ? formatPrice(price, priceSource) : '—'}
        </td>
      )}
    </tr>
  )
}

const TABLE_OPTIONAL_COLS = [
  ['mana',   'Mana Cost'],
  ['cmc',    'CMC'],
  ['type',   'Type'],
  ['set',    'Set'],
  ['rarity', 'Rarity'],
  ['color',  'Color'],
  ['pt',     'P / T'],
  ['price',  'Price'],
]

const LS_COL_KEY = 'arcanevault_browser_table_columns_v1'
const DEFAULT_VISIBLE_COLS = { mana: true, cmc: false, type: true, set: false, rarity: false, color: false, pt: false, price: true }
const TABLE_COL_FOLD_CLASS = {
  mana: 'colFoldSm',
  cmc: 'colFoldSm',
  rarity: 'colFoldSm',
  color: 'colFoldSm',
  type: 'colFoldXs',
  pt: 'colFoldXs',
  set: 'colFoldXxs',
  price: 'colFoldXxs',
}

function loadVisibleCols() {
  try { return { ...DEFAULT_VISIBLE_COLS, ...JSON.parse(localStorage.getItem(LS_COL_KEY) || 'null') } } catch { return { ...DEFAULT_VISIBLE_COLS } }
}

function getTableColClass(col) {
  return TABLE_COL_FOLD_CLASS[col] ? styles[TABLE_COL_FOLD_CLASS[col]] : ''
}

function TableView({ cards, sfMap, priceSource, groups, groupOrder, groupBy, onSelect, selectMode, selectedCards, onToggleSelect, onEnterSelectMode, onAdjustQty, splitState, onHover, onHoverEnd, collapsedGroups, onToggleGroup, onVisibleOrder }) {
  const [sortCol, setSortCol] = useState('name')
  const [sortDir, setSortDir] = useState(1)
  const [visibleCols, setVisibleCols] = useState(loadVisibleCols)

  const toggleCol = col => setVisibleCols(prev => {
    const next = { ...prev, [col]: !prev[col] }
    try { localStorage.setItem(LS_COL_KEY, JSON.stringify(next)) } catch {}
    return next
  })

  const isGrouped = groupBy && groupBy !== 'none'
  const visCount = Object.values(visibleCols).filter(Boolean).length
  const colCount = (selectMode ? 1 : 0) + 2 + visCount

  const sorted = useMemo(() => {
    if (isGrouped) return cards
    return [...cards].sort((a, b) => {
      const sfA = sfMap[getScryfallKey(a)]
      const sfB = sfMap[getScryfallKey(b)]
      let va
      let vb
      if (sortCol === 'name') {
        va = a.name
        vb = b.name
        return sortDir * (va < vb ? -1 : va > vb ? 1 : 0)
      }
      if (sortCol === 'mana' || sortCol === 'cmc') {
        va = sfA?.cmc ?? 99
        vb = sfB?.cmc ?? 99
      }
      if (sortCol === 'set') {
        va = sfA?.set || a.set_code || ''
        vb = sfB?.set || b.set_code || ''
        return sortDir * (va < vb ? -1 : va > vb ? 1 : 0)
      }
      if (sortCol === 'rarity') {
        const RO = { common: 0, uncommon: 1, rare: 2, mythic: 3 }
        va = RO[sfA?.rarity] ?? 0
        vb = RO[sfB?.rarity] ?? 0
      }
      if (sortCol === 'color') {
        va = (sfA?.color_identity || []).length
        vb = (sfB?.color_identity || []).length
      }
      if (sortCol === 'pt') {
        va = parseFloat(sfA?.power) || 0
        vb = parseFloat(sfB?.power) || 0
      }
      if (sortCol === 'type') {
        va = getCardType(sfA?.type_line || sfA?.card_faces?.[0]?.type_line || '')
        vb = getCardType(sfB?.type_line || sfB?.card_faces?.[0]?.type_line || '')
        return sortDir * (va < vb ? -1 : va > vb ? 1 : 0)
      }
      if (sortCol === 'price') {
        va = getPrice(sfA, a.foil, { price_source: priceSource }) ?? -1
        vb = getPrice(sfB, b.foil, { price_source: priceSource }) ?? -1
      }
      if (sortCol === 'qty') {
        va = a._folder_qty || a.qty || 1
        vb = b._folder_qty || b.qty || 1
      }
      return sortDir * (va - vb)
    })
  }, [cards, priceSource, sfMap, sortCol, sortDir, isGrouped])

  // Ungrouped, the table sorts by its own column header rather than the page's
  // sort — so the table, not CardBrowserContent, is the authority on what order
  // its rows are actually in.
  const visibleOrder = useMemo(
    () => (isGrouped ? flattenGroups(groups, groupOrder) : sorted.map(getDisplayKey)),
    [isGrouped, groups, groupOrder, sorted]
  )
  useEffect(() => { onVisibleOrder?.(visibleOrder) }, [visibleOrder, onVisibleOrder])

  const arrow = col => (!isGrouped && sortCol === col) ? (sortDir > 0 ? '↑' : '↓') : ''

  const renderRows = cardList => cardList.map(card => {
    const key = getDisplayKey(card)
    return (
      <TableRow
        key={key}
        card={card}
        sf={sfMap[getScryfallKey(card)]}
        priceSource={priceSource}
        isSelected={selectedCards?.has(key)}
        selectMode={selectMode}
        onClick={() => selectMode ? onToggleSelect?.(key, card._folder_qty || card.qty || 1) : onSelect?.(card)}
        onEnterSelectMode={onEnterSelectMode}
        onToggleSelect={onToggleSelect}
        onAdjustQty={onAdjustQty}
        splitState={splitState}
        onHover={onHover}
        onHoverEnd={onHoverEnd}
        visibleCols={visibleCols}
      />
    )
  })

  return (
    <>
      <div className={styles.tableColPicker}>
        <DropdownMenu
          title="Visible Columns"
          align="left"
          wrapClassName={styles.columnMenuWrap}
          trigger={({ open, toggle }) => (
            <DropdownTrigger open={open} toggle={toggle} label="Columns" title="Choose visible columns" />
          )}
        >
          {() => (
            <div className={uiStyles.responsiveMenuList}>
              {TABLE_OPTIONAL_COLS.map(([col, label]) => (
                <label key={col} className={`${uiStyles.responsiveMenuAction}${visibleCols[col] ? ' ' + uiStyles.responsiveMenuActionActive : ''}`}>
                  <input type="checkbox" className={styles.columnMenuCheckbox} checked={!!visibleCols[col]} onChange={() => toggleCol(col)} />
                  <span>{label}</span>
                  <span className={uiStyles.responsiveMenuCheck} aria-hidden="true">{visibleCols[col] ? <CheckIcon size={11} /> : ''}</span>
                </label>
              ))}
            </div>
          )}
        </DropdownMenu>
      </div>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              {selectMode && <th className={styles.th} style={{ width: 32 }} />}
              {[['qty', 'Qty'], ['name', 'Name'], ...TABLE_OPTIONAL_COLS.filter(([col]) => visibleCols[col])].map(([col, label]) => (
                <th
                  key={col}
                  className={`${styles.th} ${getTableColClass(col)}`.trim()}
                  onClick={!isGrouped ? () => {
                    if (sortCol === col) setSortDir(dir => -dir)
                    else { setSortCol(col); setSortDir(1) }
                  } : undefined}
                  style={isGrouped ? { cursor: 'default' } : {}}
                >
                  {label}{arrow(col) ? <span className={styles.thArrow}>{arrow(col)}</span> : null}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {isGrouped
              ? groupOrder.filter(g => groups[g]?.length).map(group => {
                  const groupCards = groups[group]
                  const total = groupCards.reduce((s, c) => s + (c._folder_qty ?? c.qty ?? 1), 0)
                  const isCollapsed = collapsedGroups?.has(group)
                  return (
                    <Fragment key={group}>
                      <tr className={styles.tableGroupRow} onClick={() => onToggleGroup?.(group)}>
                        <td className={styles.tableGroupCell} colSpan={colCount}>
                          <span className={`${styles.groupArrow}${isCollapsed ? ` ${styles.groupArrowCollapsed}` : ''}`}>▾</span>
                          <span className={styles.tableGroupName} style={{ color: CAT_COLORS[group] || 'var(--gold-dim)' }}>{group}</span>
                          <span className={styles.tableGroupCount}>{total}</span>
                        </td>
                      </tr>
                      {!isCollapsed && renderRows(groupCards)}
                    </Fragment>
                  )
                })
              : renderRows(sorted)
            }
          </tbody>
        </table>
      </div>
    </>
  )
}

function StackCard({ card, sf, idx, isPushedDown, priceSource, stackWidth, selectMode, isSelected, onSelect, onToggleSelect, onAdjustQty, splitState, onHoverPreview, onHoverPreviewEnd, onPinPreview, onHoverStart, onHoverEnd, onEnterSelectMode }) {
  const img = getBrowserCardImage(card, sf, 'normal')
  const totalQty = card._folder_qty ?? card.qty ?? 1
  const scryfallPrice = getPrice(sf, card.foil, { price_source: priceSource })
  // Market price only. purchase_price used to stand in when this was null,
  // which showed what the user PAID where the card's value belongs — a real
  // number, in the right currency, answering the wrong question. It still
  // drives Stats' P&L and the CSV export. Collection dropped the same
  // stand-in; this keeps the browsers consistent with it.
  const unitPrice = scryfallPrice
  const price = unitPrice != null ? unitPrice * totalQty : null
  const key = getDisplayKey(card)
  const selQty = splitState?.get(key) ?? 1
  const cardRef = useRef(null)
  const hoverTimerRef = useRef(null)
  const longPress = useLongPress(() => {
    if (selectMode) return
    onEnterSelectMode?.()
    onToggleSelect?.(key, totalQty)
  }, { delay: 500 })
  const { onMouseLeave: lpLeave, consumeFired, ...lpRest } = longPress

  const getPreviewPos = () => {
    if (!img || !cardRef.current) return null
    const rect = cardRef.current.getBoundingClientRect()
    const pad = 14, previewWidth = 200, previewHeight = previewWidth * (88 / 63)
    const roomRight = window.innerWidth - rect.right
    const roomLeft = rect.left
    const side = roomRight >= previewWidth + pad ? 'right' : roomLeft >= previewWidth + pad ? 'left' : roomRight >= roomLeft ? 'right' : 'left'
    const top = Math.max(12, Math.min(rect.top, window.innerHeight - previewHeight - 12))
    const left = side === 'right' ? rect.right + pad : rect.left - previewWidth - pad
    return { img, top, left: Math.max(12, Math.min(left, window.innerWidth - previewWidth - 12)), width: previewWidth }
  }

  const handleMouseEnter = CAN_HOVER && !lastInputWasTouch && !selectMode && img
    ? () => {
        onHoverStart?.()
        if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = setTimeout(() => {
          const pos = getPreviewPos()
          if (pos) onHoverPreview?.(pos)
        }, 90)
      }
    : undefined

  const handleMouseLeave = e => {
    if (hoverTimerRef.current) { clearTimeout(hoverTimerRef.current); hoverTimerRef.current = null }
    onHoverEnd?.()
    onHoverPreviewEnd?.()
    lpLeave?.(e)
  }

  const handleContextMenu = e => {
    e.preventDefault()
    const pos = getPreviewPos()
    if (pos) onPinPreview?.(pos)
    // Clear push immediately — right-click triggers browser button-capture
    // which prevents mouseleave from firing until the button is released.
    onHoverEnd?.()
  }

  useEffect(() => () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
  }, [])

  return (
    <div
      {...lpRest}
      ref={cardRef}
      className={`${styles.stackCard}${isSelected ? ` ${styles.stackCardSelected}` : ''}${isPushedDown ? ` ${styles.stackCardPushedDown}` : ''}`}
      style={{ zIndex: idx }}
      onClick={() => {
        if (consumeFired()) return
        if (!selectMode) return onSelect?.(card)
        onToggleSelect?.(key, totalQty)
      }}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onContextMenu={handleContextMenu}
      title={card.name}
    >
      {selectMode && (
        <div className={`${styles.rowCheckbox} ${isSelected ? styles.rowCheckboxChecked : ''}`} style={{ position: 'absolute', top: 4, left: 4, zIndex: 10 }}>
          {isSelected && <CheckIcon size={12} />}
        </div>
      )}
      <div className={styles.stackImgWrap}>
        {img
          ? <CardImg url={img} width={stackWidth} alt={card.name} className={styles.stackCardImg} loading="lazy" {...NON_DRAGGABLE_IMG_PROPS} />
          : <div className={styles.stackCardPlaceholder}>{card.name}</div>}
        {totalQty > 1 && !isSelected && <div className={styles.stackQty}>×{totalQty}</div>}
        {card.foil && <div className={styles.stackFoil}><Badge variant="foil">Foil</Badge></div>}
        {card._trade_qty > 0 && (
          <div className={styles.tradeMark} aria-label={`${card._trade_qty} for trade`}>
            Trade{card._trade_qty < totalQty ? ` ×${card._trade_qty}` : ''}
          </div>
        )}
        {selectMode && isSelected && totalQty > 1 && (
          <div className={styles.qtyOverlay}>
            <button className={styles.qtyOverlayBtn} onClick={e => { e.stopPropagation(); onAdjustQty?.(key, +1, totalQty) }}>+</button>
            <div className={styles.qtyOverlayDisplay}>{selQty} of {totalQty}</div>
            <button className={styles.qtyOverlayBtn} onClick={e => { e.stopPropagation(); onAdjustQty?.(key, -1, totalQty) }}>−</button>
          </div>
        )}
      </div>
      {price != null && (
        <div className={styles.stackPrice}>
          {formatPrice(price, priceSource)}
        </div>
      )}
    </div>
  )
}

function StacksView({ groups, groupOrder, sfMap, priceSource, onSelect, selectMode, selectedCards, onToggleSelect, onAdjustQty, splitState, onEnterSelectMode, hideHeaders, collapsedGroups, onToggleGroup, density }) {
  const [activePreview, setActivePreview] = useState(null)
  const [pinnedPreview, setPinnedPreview] = useState(null)
  // { group, stackIdx } — which card is currently being hovered (mouse only)
  const [hoverState, setHoverState] = useState(null)

  useEffect(() => {
    if (!pinnedPreview) return
    const onKey = e => { if (e.key === 'Escape') setPinnedPreview(null) }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [pinnedPreview])

  const displayPreview = pinnedPreview ?? activePreview

  const stackGroups = useMemo(() => (
    groupOrder
      .filter(group => groups[group]?.length)
      .map(group => ({
        group,
        cards: groups[group],
        total: groups[group].reduce((sum, card) => sum + (card._folder_qty || card.qty || 1), 0),
      }))
  ), [groupOrder, groups])
  const stackWidth = STACK_WIDTH_BY_DENSITY[density] || STACK_WIDTH_BY_DENSITY.comfortable

  return (
    <div className={styles.stacksWrap} style={{ '--stack-col-w': `${stackWidth}px` }} onClick={() => setPinnedPreview(null)}>
      {stackGroups.map(({ group, cards, total }) => (
        <div key={group} className={styles.stackGroup}>
          {!hideHeaders && (
            <button className={`${styles.stackGroupHeader} ${styles.groupHeaderToggleBtn}`} onClick={() => onToggleGroup?.(group)}>
              <span className={`${styles.groupArrow}${collapsedGroups?.has(group) ? ` ${styles.groupArrowCollapsed}` : ''}`}>▾</span>
              <span className={styles.groupHeaderTitle} style={{ color: CAT_COLORS[group] || 'var(--gold-dim)' }}>{group}</span>
              <span className={styles.stackGroupCount}>{total}</span>
            </button>
          )}
          {!collapsedGroups?.has(group) && (
            <div className={styles.stackCards}>
              {cards.map((card, idx) => {
                const key = getDisplayKey(card)
                const isPushedDown = hoverState !== null && hoverState.group === group && idx > hoverState.stackIdx
                return (
                  <StackCard
                    key={key}
                    card={card}
                    sf={sfMap[getScryfallKey(card)]}
                    idx={idx + 1}
                    stackIdx={idx}
                    isPushedDown={isPushedDown}
                    priceSource={priceSource}
                    stackWidth={stackWidth}
                    selectMode={selectMode}
                    isSelected={selectedCards?.has(key)}
                    onSelect={onSelect}
                    onToggleSelect={onToggleSelect}
                    onAdjustQty={onAdjustQty}
                    splitState={splitState}
                    onHoverPreview={setActivePreview}
                    onHoverPreviewEnd={() => setActivePreview(null)}
                    onPinPreview={setPinnedPreview}
                    onHoverStart={() => setHoverState({ group, stackIdx: idx })}
                    onHoverEnd={() => setHoverState(null)}
                    onEnterSelectMode={onEnterSelectMode}
                  />
                )
              })}
            </div>
          )}
        </div>
      ))}
      {displayPreview?.img && createPortal(
        <div
          className={`${styles.stackHoverPreview}${pinnedPreview ? ` ${styles.stackHoverPreviewPinned}` : ''}`}
          style={{ top: `${displayPreview.top}px`, left: `${displayPreview.left}px`, width: `${displayPreview.width}px` }}
        >
          <CardImg url={displayPreview.img} width={displayPreview.width} className={styles.stackHoverPreviewImg} loading="lazy" {...NON_DRAGGABLE_IMG_PROPS} />
        </div>,
        document.body,
      )}
    </div>
  )
}

function GridCard({ card, sf, priceSource, selectMode, isSelected, onSelect, onToggleSelect, onAdjustQty, splitState, onEnterSelectMode, density }) {
  const spec = getCardGridDensity(density)
  const img = getBrowserCardImage(card, sf, 'normal')
  const totalQty = card._folder_qty ?? card.qty ?? 1
  const scryfallPrice = getPrice(sf, card.foil, { price_source: priceSource })
  // Market price only. purchase_price used to stand in when this was null,
  // which showed what the user PAID where the card's value belongs — a real
  // number, in the right currency, answering the wrong question. It still
  // drives Stats' P&L and the CSV export. Collection dropped the same
  // stand-in; this keeps the browsers consistent with it.
  const unitPrice = scryfallPrice
  const price = unitPrice != null ? unitPrice * totalQty : null
  const key = getDisplayKey(card)
  const selQty = splitState?.get(key) ?? 1
  const longPress = useLongPress(() => {
    if (selectMode) return
    onEnterSelectMode?.()
    onToggleSelect?.(key, totalQty)
  }, { delay: 500 })
  const { onMouseLeave: lpLeave, consumeFired, ...lpRest } = longPress

  const handleClick = () => {
    if (consumeFired()) return
    if (!selectMode) return onSelect?.(card)
    onToggleSelect?.(key, totalQty)
  }

  return (
    <div
      className={`${styles.gridCard} ${isSelected ? styles.gridCardSelected : ''}`}
      onClick={handleClick}
      onMouseLeave={e => { lpLeave?.(e) }}
      {...lpRest}
    >
      {selectMode && (
        <div className={`${styles.rowCheckbox} ${isSelected ? styles.rowCheckboxChecked : ''}`} style={{ position: 'absolute', top: 6, left: 6, zIndex: 10 }}>
          {isSelected && <CheckIcon size={12} />}
        </div>
      )}
      <div className={styles.gridImgWrap}>
        {img ? <CardImg url={img} width={spec.px} alt={card.name} className={styles.gridImg} loading="lazy" {...NON_DRAGGABLE_IMG_PROPS} /> : <div className={styles.gridImgPlaceholder}>{card.name}</div>}
        {totalQty > 1 && !isSelected && <div className={styles.gridQty}>×{totalQty}</div>}
        {card.foil && <div className={styles.gridFoil}><Badge variant="foil">Foil</Badge></div>}
        {card._trade_qty > 0 && (
          <div className={styles.tradeMark} aria-label={`${card._trade_qty} for trade`}>
            Trade{card._trade_qty < totalQty ? ` ×${card._trade_qty}` : ''}
          </div>
        )}
        {selectMode && isSelected && totalQty > 1 && (
          <div className={styles.qtyOverlay}>
            <button className={styles.qtyOverlayBtn} onClick={e => { e.stopPropagation(); onAdjustQty?.(key, +1, totalQty) }}>+</button>
            <div className={styles.qtyOverlayDisplay}>{selQty} of {totalQty}</div>
            <button className={styles.qtyOverlayBtn} onClick={e => { e.stopPropagation(); onAdjustQty?.(key, -1, totalQty) }}>−</button>
          </div>
        )}
      </div>
      <div className={styles.gridInfo}>
        <div className={styles.gridNameRow}>
          <div className={styles.gridName}>{card.name}</div>
          {card.foil && <span className={styles.foilMark}>✦</span>}
        </div>
        <div className={styles.gridSetRow}>
          <span className={styles.gridSet}>{(card.set_code || '').toUpperCase()}</span>
          {price != null && (
            <span className={styles.gridPrice}>
              {formatPrice(price, priceSource)}
            </span>
          )}
        </div>
        {card._folderName && (
          <div style={{ fontSize: '0.62rem', color: 'var(--gold-dim)', marginTop: 2, lineHeight: 1.2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {card._folderName}
          </div>
        )}
      </div>
    </div>
  )
}

// These are the ideal image widths for each density. Responsive grids stay
// anchored to them, then scale every column slightly so intermediate viewport
// widths do not leave a card-sized hole at the end of each row.
//
// The tier itself is not fixed per density — it depends on devicePixelRatio (see
// pickImageTier), because the browser scales to device pixels. At DPR 1 these
// widths land on 488/4, 146/1 and 488/2; at DPR 2 they all resolve to `normal`
// and cozy becomes a perfect 1:1.
//
// Only the 488 tier has a WebP (`grid`); 672/146 are JPEG-only, and JPEG's extra
// high-frequency detail shimmers even at a near-exact 4:1 — 672 at ~168 was tried
// and is visibly worse than 488-WebP off-level, so among *downscales* the tier
// matters more than hitting the level dead-on.
//
// That does not extend to `small`, and the grids used to force `normal` on the
// assumption that it did. Scryfall renders `small` at 146 with sharpening applied
// at that size, so at a 1:1 fit it resolves low-contrast card text (old frames
// print ~37 RMS in the text box, against ~60 for a modern one) that a 3.3:1
// browser reduction of the 488 averages away. Let pickImageTier choose: it takes
// `small` only where it lands 1:1 and stays on 488-WebP everywhere else.
//
// `px` is the width of the *image*, which is what the browser scales. The grid
// column has to carry the wrap's border on top — see GRID_IMG_BORDER_PX.
export const DENSITY_IMAGE = CARD_GRID_DENSITY

// `.gridImgWrap` is border-box with a 1px border, so the <img> inside renders 2px
// narrower than its grid column. Without this the caps miss by 2px and every
// density lands off its level — which is exactly what happened the first time.
const STACK_WIDTH_BY_DENSITY = { cozy: 240, comfortable: 200, compact: 170 }

function ResponsiveCardGrid({ density, children }) {
  const gridRef = useRef(null)
  const densitySpec = getCardGridDensity(density)
  const [layout, setLayout] = useState(null)

  useEffect(() => {
    const grid = gridRef.current
    if (!grid) return undefined

    const measure = () => {
      const width = grid.clientWidth
      const next = width <= MOBILE_CARD_GRID_BREAKPOINT
        ? { mobile: true, columns: densitySpec.mobileCols, columnGap: MOBILE_CARD_GRID_GAP }
        : { mobile: false, ...getDesktopCardGridMetrics(width, density) }

      setLayout(previous => (
        previous?.mobile === next.mobile
        && previous?.columns === next.columns
        && previous?.columnWidth === next.columnWidth
        && previous?.columnGap === next.columnGap
      ) ? previous : next)
    }

    const observer = new ResizeObserver(measure)
    observer.observe(grid)
    return () => observer.disconnect()
  }, [density, densitySpec])

  const gridStyle = !layout
    ? { gridTemplateColumns: gridColumnsForDensity(density) }
    : layout.mobile
      ? {
          gridTemplateColumns: `repeat(${layout.columns}, minmax(0, 1fr))`,
          columnGap: `${layout.columnGap}px`,
        }
      : {
          gridTemplateColumns: `repeat(${layout.columns}, minmax(0, ${layout.columnWidth}px))`,
          columnGap: `${layout.columnGap}px`,
        }

  return <div ref={gridRef} className={styles.cardGrid} style={gridStyle}>{children}</div>
}

function GridView({ cards, sfMap, priceSource, onSelect, selectMode, selectedCards, onToggleSelect, onAdjustQty, splitState, onEnterSelectMode, density, groups, groupOrder, groupBy, collapsedGroups, onToggleGroup }) {
  const renderCards = (cardList) => cardList.map(card => {
    const key = getDisplayKey(card)
    return (
      <GridCard
        key={key}
        card={card}
        sf={sfMap[getScryfallKey(card)]}
        priceSource={priceSource}
        selectMode={selectMode}
        isSelected={selectedCards?.has(key)}
        onSelect={onSelect}
        onToggleSelect={onToggleSelect}
        onAdjustQty={onAdjustQty}
        splitState={splitState}
        onEnterSelectMode={onEnterSelectMode}
        density={density}
      />
    )
  })

  if (groupBy && groupBy !== 'none' && groups && groupOrder) {
    return (
      <div className={styles.gridGroups}>
        {groupOrder.filter(g => groups[g]?.length).map(g => {
          const groupCards = groups[g]
          const total = groupCards.reduce((sum, c) => sum + (c._folder_qty ?? c.qty ?? 1), 0)
          const isCollapsed = collapsedGroups?.has(g)
          return (
            <div key={g} className={styles.gridGroup}>
              <button className={`${styles.textGroupHeader} ${styles.groupHeaderToggleBtn}`} onClick={() => onToggleGroup?.(g)}>
                <span className={`${styles.groupArrow}${isCollapsed ? ` ${styles.groupArrowCollapsed}` : ''}`}>▾</span>
                <span className={styles.groupHeaderTitle}>{g}</span>
                <span className={styles.textGroupCount}>{total}</span>
              </button>
              {!isCollapsed && (
                <ResponsiveCardGrid density={density}>
                  {renderCards(groupCards)}
                </ResponsiveCardGrid>
              )}
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <ResponsiveCardGrid density={density}>
      {renderCards(cards)}
    </ResponsiveCardGrid>
  )
}

export function CardBrowserViewControls({
  viewMode,
  setViewMode,
  groupBy,
  setGroupBy,
  selectMode = false,
  sort,
  setSort,
  filters,
  filterOpen = false,
  onToggleFilters,
  onAddCards,
  onToggleSelectMode,
  onImport,
  onExport,
  onDelete,
  deleteLabel = 'Delete',
  // { label, onClick }: the folder's own trade mark, e.g. "Mark binder for trade".
  tradeAction = null,
  bulkBarVisible = false,
}) {
  const activeFilters = countActive(filters)
  const sortLabel = BROWSER_SORT_OPTIONS.find(([value]) => value === sort)?.[1] || 'Sort'

  // The floating toolbar swaps out for the bulk bar in select mode, and that
  // bar registers its own clearance — claiming here too would keep a stale
  // reservation alive for whichever of the two is not on screen.
  useBottomBarClearance({
    active: !bulkBarVisible,
    height: MOBILE_TOOLBAR_HEIGHT,
    query: HEADER_TOOLBAR_QUERY,
  })

  return (
    <>
      <div className={styles.desktopControls}>
        <div className={styles.controlLeft}>
          <div className={styles.groupByToggle}>
            {CARD_BROWSER_GROUP_OPTIONS.map(option => (
              <button
                type="button"
                key={option.id}
                onClick={() => setGroupBy(option.id)}
                aria-pressed={groupBy === option.id}
              >
                {option.label}
              </button>
            ))}
          </div>
          <div className={styles.viewToggle}>
            {getOrderedBrowserViewModes().map(mode => (
              <button
                type="button"
                key={mode.id}
                onClick={() => setViewMode(mode.id)}
                title={mode.label}
                aria-label={`${mode.label} view`}
                aria-pressed={viewMode === mode.id}
              >
                <mode.Icon size={13} />
                <span>{mode.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
      {!bulkBarVisible && (
        <div className={`${uiStyles.headerFloatingToolbar} ${styles.browserToolbar}`} aria-label="Card browser actions">
          {selectMode ? (
            onToggleSelectMode && (
              <Button variant="default" size="sm" onClick={onToggleSelectMode} title="Exit select mode" aria-label="Exit select mode">
                <CheckIcon size={14} /> <span>Done</span>
              </Button>
            )
          ) : (
            onAddCards && (
              <Button variant="purple" size="sm" onClick={onAddCards} title="Add cards" aria-label="Add cards">
                <AddIcon size={14} /> <span>Add</span>
              </Button>
            )
          )}
          {setSort && (
            <DropdownMenu
              title="Sort Cards"
              options={BROWSER_SORT_OPTIONS} value={sort} onChange={setSort}
              portal
              trigger={({ open, toggle }) => (
                <DropdownTrigger open={open} toggle={toggle} icon={SortIcon} label="Sort" value={sortLabel} title={sortLabel} aria-label="Sort cards" />
              )}
            />
          )}
          {onToggleFilters && (
            <Button
              variant={filterOpen || activeFilters ? 'default' : 'ghost'}
              size="sm"
              onClick={onToggleFilters}
              aria-pressed={filterOpen}
              title={activeFilters ? `${activeFilters} active filters` : 'Filter cards'}
            >
              <FilterIcon size={14} /> <span>Filters</span>
            </Button>
          )}
          {onToggleSelectMode && !selectMode && (
            <Button variant="ghost" size="sm" onClick={onToggleSelectMode} aria-label="Select cards">
              <CheckIcon size={14} /> <span>Select</span>
            </Button>
          )}
          <DropdownMenu
            title="View & Actions"
            portal
            trigger={({ open, toggle }) => (
              <DropdownTrigger open={open} toggle={toggle} icon={SettingsIcon} label="More" title="More options" aria-label="More options" />
            )}
          >
            {({ close }) => (
              <div className={uiStyles.responsiveMenuList}>
                {tradeAction && (
                  <button className={uiStyles.responsiveMenuAction} onClick={() => { tradeAction.onClick(); close() }}>
                    <span><TradingIcon size={14} /> {tradeAction.label}</span>
                  </button>
                )}
                {onImport && (
                  <button className={uiStyles.responsiveMenuAction} onClick={() => { onImport(); close() }}>
                    <span><ImportIcon size={14} /> Import</span>
                  </button>
                )}
                {onExport && (
                  <button className={uiStyles.responsiveMenuAction} onClick={() => { onExport(); close() }}>
                    <span><ExportIcon size={14} /> Export</span>
                  </button>
                )}
                {onDelete && (
                  <button className={`${uiStyles.responsiveMenuAction} ${uiStyles.responsiveMenuActionDanger}`} onClick={() => { onDelete(); close() }}>
                    <span><DeleteIcon size={14} /> {deleteLabel}</span>
                  </button>
                )}
                <div className={uiStyles.responsiveMenuSectionLabel}>View</div>
                {getOrderedBrowserViewModes().map(mode => (
                  <button
                    key={mode.id}
                    className={`${uiStyles.responsiveMenuAction} ${viewMode === mode.id ? uiStyles.responsiveMenuActionActive : ''}`}
                    onClick={() => { setViewMode(mode.id); close() }}
                  >
                    <span><mode.Icon size={14} /> {mode.label}</span>
                    <span className={uiStyles.responsiveMenuCheck} aria-hidden="true">{viewMode === mode.id ? <CheckIcon size={12} /> : null}</span>
                  </button>
                ))}
                <div className={uiStyles.responsiveMenuSectionLabel}>Group by</div>
                {CARD_BROWSER_GROUP_OPTIONS.map(option => (
                  <button
                    key={option.id}
                    className={`${uiStyles.responsiveMenuAction} ${groupBy === option.id ? uiStyles.responsiveMenuActionActive : ''}`}
                    onClick={() => { setGroupBy(option.id); close() }}
                  >
                    <span>{option.label}</span>
                    <span className={uiStyles.responsiveMenuCheck} aria-hidden="true">{groupBy === option.id ? <CheckIcon size={12} /> : null}</span>
                  </button>
                ))}
              </div>
            )}
          </DropdownMenu>
        </div>
      )}
    </>
  )
}

export function CardBrowserContent({
  cards,
  renderGroups,
  sfMap,
  priceSource,
  viewMode,
  groupBy,
  groupResolver,
  groupOrder,
  density,
  onSelect,
  selectMode,
  selectedCards,
  onToggleSelect,
  onAdjustQty,
  splitState,
  onEnterSelectMode,
  onHover,
  onHoverEnd,
  onVisibleOrder,
}) {
  const effectiveViewMode = viewMode === 'list' ? 'table' : viewMode
  const alphabetical = effectiveViewMode === 'text' && !renderGroups
  const { groups, groupOrder: resolvedGroupOrder } = useMemo(() => {
    const result = buildGroups(cards, sfMap, groupBy, groupResolver, groupOrder)
    // Text rows are alphabetical. Use that same order for detail navigation
    // without reordering the source list used by grid and table.
    if (alphabetical) {
      for (const [group, rows] of Object.entries(result.groups)) {
        result.groups[group] = [...rows].sort((a, b) => a.name.localeCompare(b.name))
      }
    }
    return result
  }, [cards, groupBy, groupOrder, groupResolver, sfMap, alphabetical])
  const [collapsedGroups, setCollapsedGroups] = useState(new Set())

  // Report the on-screen card order so the detail modal's Prev/Next follows the
  // grid instead of the pre-grouping filter order. TableView reports its own
  // (it re-sorts when ungrouped), so skip it here to avoid two writers.
  const visibleOrder = useMemo(
    () => flattenGroups(groups, resolvedGroupOrder),
    [groups, resolvedGroupOrder]
  )
  const tableOwnsOrder = effectiveViewMode === 'table'
  useEffect(() => {
    if (!tableOwnsOrder) onVisibleOrder?.(visibleOrder)
  }, [tableOwnsOrder, visibleOrder, onVisibleOrder])

  const toggleGroup = group => {
    setCollapsedGroups(prev => {
      const next = new Set(prev)
      if (next.has(group)) next.delete(group)
      else next.add(group)
      return next
    })
  }

  // Alternate presentations can share the same grouping and detail navigation.
  if (renderGroups) {
    return renderGroups({ groups, groupOrder: resolvedGroupOrder, collapsedGroups, toggleGroup })
  }

  if (effectiveViewMode === 'stacks') {
    return (
      <StacksView
        groups={groups}
        groupOrder={resolvedGroupOrder}
        sfMap={sfMap}
        priceSource={priceSource}
        onSelect={onSelect}
        selectMode={selectMode}
        selectedCards={selectedCards}
        onToggleSelect={onToggleSelect}
        onAdjustQty={onAdjustQty}
        splitState={splitState}
        onEnterSelectMode={onEnterSelectMode}
        hideHeaders={groupBy === 'none'}
        collapsedGroups={collapsedGroups}
        onToggleGroup={toggleGroup}
        density={density}
      />
    )
  }

  if (effectiveViewMode === 'text') {
    return (
      <TextView
        groups={groups}
        groupOrder={resolvedGroupOrder}
        sfMap={sfMap}
        onSelect={onSelect}
        selectMode={selectMode}
        selectedCards={selectedCards}
        onToggleSelect={onToggleSelect}
        onEnterSelectMode={onEnterSelectMode}
        hideHeaders={groupBy === 'none'}
        onHover={onHover}
        onHoverEnd={onHoverEnd}
        collapsedGroups={collapsedGroups}
        onToggleGroup={toggleGroup}
      />
    )
  }

  if (effectiveViewMode === 'table') {
    return (
      <TableView
        cards={cards}
        sfMap={sfMap}
        priceSource={priceSource}
        groups={groups}
        groupOrder={resolvedGroupOrder}
        groupBy={groupBy}
        onSelect={onSelect}
        selectMode={selectMode}
        selectedCards={selectedCards}
        onToggleSelect={onToggleSelect}
        onEnterSelectMode={onEnterSelectMode}
        onAdjustQty={onAdjustQty}
        splitState={splitState}
        onHover={onHover}
        onHoverEnd={onHoverEnd}
        collapsedGroups={collapsedGroups}
        onToggleGroup={toggleGroup}
        onVisibleOrder={onVisibleOrder}
      />
    )
  }

  return (
    <GridView
      cards={cards}
      sfMap={sfMap}
      priceSource={priceSource}
      density={density}
      groups={groups}
      groupOrder={resolvedGroupOrder}
      groupBy={groupBy}
      onSelect={onSelect}
      onHover={onHover}
      onHoverEnd={onHoverEnd}
      selectMode={selectMode}
      selectedCards={selectedCards}
      onToggleSelect={onToggleSelect}
      onAdjustQty={onAdjustQty}
      splitState={splitState}
      onEnterSelectMode={onEnterSelectMode}
      collapsedGroups={collapsedGroups}
      onToggleGroup={toggleGroup}
    />
  )
}
