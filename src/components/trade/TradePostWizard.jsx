import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { sb } from '../../lib/supabase'
import { useAuth } from '../Auth'
import { useSettings } from '../SettingsContext'
import { useToast } from '../ToastContext'
import { Button, Modal, EmptyState, SearchInput } from '../UI'
import CardImg from '../CardImg'
import {
  fetchCollectionCards, fetchFolderPlacements, isGroupFolder, loadOwnedCardsByIds,
} from '../../lib/collectionFetchers'
import { getPublicAppUrl } from '../../lib/publicUrl'
import { getTradeSettings, setTradeSettings } from '../../lib/tradePost'
import {
  buildTradePlacementRows, getMyTradeHaves, setFolderForTrade, setTradeAll as saveTradeAll, setTradeMarks,
  setTradeNote, stopOfferingCards, tradeQtyForCount,
} from '../../lib/tradeMarks'
import { queryClient } from '../../lib/queryClient'
import { AddIcon, CheckIcon, EditIcon, RemoveIcon } from '../../icons'
import styles from './TradePostWizard.module.css'

// Guided setup for a Trade Post, modelled on the deck Build Assistant: a node
// stepper with one concern per step. The previous single-page version stacked
// availability, every card on offer, and the wishlist picker in
// one column — so choosing which wishlists to feature meant scrolling past a
// hundred card rows to reach them. Each of those is now its own step.

const STEPS = [
  { id: 'availability', label: 'Availability' },
  { id: 'haves', label: 'Trading away' },
  { id: 'wants', label: 'Looking for' },
  { id: 'share', label: 'Share' },
]

// The list is for notes and a quick check; the public post itself pages past
// this, so a whole collection doesn't render thousands of rows here.
const HAVES_SHOWN = 200
// Same for the whole-collection list: search narrows it.
const CARDS_SHOWN = 200

// Offered card rows with display fields, sorted by name.
async function loadHaves(userId) {
  const offered = await getMyTradeHaves()
  if (!offered.length) return []
  const owned = await loadOwnedCardsByIds(userId, offered.map(h => h.cardId))
  const byId = new Map(owned.map(c => [c.id, c]))
  return offered
    .map(h => {
      const c = byId.get(h.cardId) || {}
      return {
        ...h,
        name: c.name, set_code: c.set_code, collector_number: c.collector_number,
        foil: !!c.foil, image_uri: c.image_uri,
      }
    })
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
}

export default function TradePostWizard({ onClose, onSaved }) {
  const { user } = useAuth()
  const { nickname } = useSettings()
  const toast = useToast()

  const [stepIndex, setStepIndex] = useState(0)
  const [loading, setLoading] = useState(true)
  const [open, setOpen] = useState(false)
  const [wantIds, setWantIds] = useState([])
  const [wishlists, setWishlists] = useState([])
  const [haves, setHaves] = useState([])
  const [tradeAll, setTradeAll] = useState(false)
  const [tradeFolders, setTradeFolders] = useState([])
  const [haveQuery, setHaveQuery] = useState('')
  // The Trading away step has three views: what's on offer, whole binders and
  // decks, and every owned card.
  const [haveView, setHaveView] = useState('offer')
  const [folderQuery, setFolderQuery] = useState('')
  const [cardQuery, setCardQuery] = useState('')
  // Placement key → trade_qty written this session, so a card row shows what
  // was just saved without refetching every placement after each tap.
  const [overrides, setOverrides] = useState(() => new Map())
  const writeChain = useRef(Promise.resolve())
  const havesTimer = useRef(null)
  const placementsDirty = useRef(false)
  const [editingNote, setEditingNote] = useState(null)
  const [copied, setCopied] = useState(false)
  const stepperRef = useRef(null)

  useEffect(() => {
    if (!user?.id) return
    let cancelled = false
    ;(async () => {
      setLoading(true)
      try {
        const [{ trade_open, trade_wants, trade_all }, listRes, markedRes, offered] = await Promise.all([
          getTradeSettings(user.id),
          sb.from('folders').select('id,name,type,description').eq('user_id', user.id).eq('type', 'list'),
          sb.from('folders').select('id,name,type,description,for_trade').eq('user_id', user.id)
            .in('type', ['binder', 'deck']).order('name'),
          loadHaves(user.id),
        ])
        if (cancelled) return
        const lists = (listRes.data || []).filter(f => !isGroupFolder(f))

        // Per-list item counts, so the wishlist step shows what each contains
        // instead of a bare name. One HEAD count each — there are only ever a
        // handful of wishlists, and a single .in() select would silently cap at
        // 1000 rows.
        const counts = await Promise.all(lists.map(l =>
          sb.from('list_items')
            .select('id', { count: 'exact', head: true })
            .eq('folder_id', l.id)
            .then(r => r.count ?? 0)
            .catch(() => 0)
        ))
        if (cancelled) return

        setOpen(trade_open)
        setTradeAll(trade_all)
        setWantIds(trade_wants)
        setWishlists(lists.map((l, i) => ({ ...l, itemCount: counts[i] })))
        setTradeFolders((markedRes.data || []).filter(f => !isGroupFolder(f)))
        setHaves(offered)
      } catch {
        if (!cancelled) toast.error('Could not load your trade post.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [user?.id, toast])

  // Keep the active node in view when the stepper overflows on narrow screens.
  useEffect(() => {
    const el = stepperRef.current?.querySelector('[aria-current="step"]')
    el?.scrollIntoView({ block: 'nearest', inline: 'center' })
  }, [stepIndex])

  const persist = useCallback(async (patch) => {
    try {
      await setTradeSettings(user.id, patch)
      onSaved?.()
    } catch {
      toast.error('Could not save trade settings.')
    }
  }, [user?.id, toast, onSaved])

  const toggleOpen = async () => {
    const next = !open
    setOpen(next)
    await persist({ trade_open: next })
  }

  const toggleWant = async (id) => {
    const next = wantIds.includes(id) ? wantIds.filter(x => x !== id) : [...wantIds, id]
    setWantIds(next)
    await persist({ trade_wants: next })
  }

  const refreshHaves = useCallback(async () => {
    try {
      setHaves(await loadHaves(user.id))
    } catch {
      toast.error('Could not load the cards you offer.')
    }
  }, [user?.id, toast])

  const toggleTradeAll = async () => {
    const next = !tradeAll
    setTradeAll(next)
    try {
      await saveTradeAll(next)
      onSaved?.()
    } catch {
      setTradeAll(!next)
      toast.error('Could not save trade settings.')
      return
    }
    if (next) clearCountsWhere(() => true)
    queryClient.invalidateQueries({ queryKey: ['tradeSettings', user.id] })
    queryClient.invalidateQueries({ queryKey: ['folderPlacements', user.id] })
    refreshHaves()
  }

  // Every binder and collection deck, each one tap from being offered whole,
  // cards added later included. Nothing moves.
  const toggleFolder = async (folder) => {
    const next = !folder.for_trade
    setTradeFolders(prev => prev.map(f => (f.id === folder.id ? { ...f, for_trade: next } : f)))
    try {
      await setFolderForTrade(folder.id, next)
      // A fresh tick offers everything in it, exclusions included.
      if (next) {
        setOverrides(prev => {
          const m = new Map(prev)
          for (const r of placementRows) if (r.folderId === folder.id && r.tradeQty != null) m.set(r.key, null)
          return m
        })
      }
      onSaved?.()
      queryClient.invalidateQueries({ queryKey: ['folderPlacements', user.id] })
      refreshHaves()
    } catch {
      setTradeFolders(prev => prev.map(f => (f.id === folder.id ? { ...f, for_trade: !next } : f)))
      toast.error('Could not update the trade mark.')
    }
  }
  const markedFolderCount = tradeFolders.filter(f => f.for_trade).length

  // The collection and its placements load once the Trading away step opens;
  // both share Collection's cache keys, so a visit there usually fills them.
  const onHavesStep = STEPS[stepIndex].id === 'haves'
  const cardsQuery = useQuery({
    queryKey: ['cards', user?.id],
    queryFn: () => fetchCollectionCards(user.id),
    staleTime: 5 * 60 * 1000,
    enabled: !!user?.id && onHavesStep,
  })
  const placementsQuery = useQuery({
    queryKey: ['folderPlacements', user?.id],
    queryFn: fetchFolderPlacements,
    staleTime: 10 * 60 * 1000,
    enabled: !!user?.id && onHavesStep,
  })
  const placementRows = useMemo(() => buildTradePlacementRows({
    cards: cardsQuery.data,
    folders: tradeFolders,
    folderCards: placementsQuery.data?.folderCards,
    deckAllocations: placementsQuery.data?.deckAllocations,
    tradeAll,
    overrides,
  }), [cardsQuery.data, placementsQuery.data, tradeFolders, tradeAll, overrides])
  const placementsReady = !!cardsQuery.data && !!placementsQuery.data
  const folderCopies = useMemo(() => {
    const m = new Map()
    for (const r of placementRows) {
      const cur = m.get(r.folderId) || { copies: 0, offered: 0 }
      m.set(r.folderId, { copies: cur.copies + r.qty, offered: cur.offered + r.offered })
    }
    return m
  }, [placementRows])

  // Collection reads the same placements, so refetch them once on close rather
  // than after every tap.
  useEffect(() => () => {
    clearTimeout(havesTimer.current)
    if (placementsDirty.current && user?.id) {
      queryClient.invalidateQueries({ queryKey: ['folderPlacements', user.id] })
    }
  }, [user?.id])

  const scheduleHavesRefresh = () => {
    clearTimeout(havesTimer.current)
    havesTimer.current = setTimeout(() => { refreshHaves() }, 700)
  }

  // Mirrors set_trade_scope: turning a scope on drops the copy counts inside
  // it (the scope covers them) and keeps exclusions.
  const clearCountsWhere = (match) => {
    setOverrides(prev => {
      const next = new Map(prev)
      for (const r of placementRows) if (match(r) && (r.tradeQty ?? 0) > 0) next.set(r.key, null)
      return next
    })
  }

  // Offer `count` copies of one placement. Writes run one after another, so a
  // quick − + − can't land out of order.
  const setCardOffered = (row, count) => {
    const value = tradeQtyForCount(row, count, tradeAll)
    setOverrides(prev => new Map(prev).set(row.key, value))
    placementsDirty.current = true
    writeChain.current = writeChain.current
      .then(() => setTradeMarks([{ folderId: row.folderId, cardId: row.cardId, qty: value }]))
      .then(() => { onSaved?.(); scheduleHavesRefresh() })
      .catch(() => {
        setOverrides(prev => { const next = new Map(prev); next.delete(row.key); return next })
        toast.error('Could not update the trade mark.')
      })
  }

  const shownFolders = useMemo(() => {
    const q = folderQuery.trim().toLowerCase()
    return q ? tradeFolders.filter(f => (f.name || '').toLowerCase().includes(q)) : tradeFolders
  }, [tradeFolders, folderQuery])

  const filteredCards = useMemo(() => {
    const q = cardQuery.trim().toLowerCase()
    if (!q) return placementRows
    return placementRows.filter(r =>
      `${r.name} ${r.set_code || ''} ${r.collector_number || ''} ${r.folderName}`.toLowerCase().includes(q))
  }, [placementRows, cardQuery])
  const shownCards = filteredCards.slice(0, CARDS_SHOWN)

  // Drops the card from the post without touching where it is: an exclusion
  // inside a marked binder, deck or whole collection, else the mark cleared.
  const stopOfferingCard = async (have) => {
    setHaves(prev => prev.filter(h => h.cardId !== have.cardId))
    setOverrides(prev => {
      const next = new Map(prev)
      for (const r of placementRows) {
        if (r.cardId === have.cardId) next.set(r.key, tradeAll || r.folderForTrade ? 0 : null)
      }
      return next
    })
    try {
      await stopOfferingCards([have.cardId], { tradeAll })
      onSaved?.()
      queryClient.invalidateQueries({ queryKey: ['folderPlacements', user.id] })
    } catch {
      toast.error('Could not update the trade mark.')
      refreshHaves()
    }
  }

  const saveNote = (cardId, note) => {
    setHaves(prev => prev.map(h => h.cardId === cardId ? { ...h, note } : h))
    setEditingNote(null)
    setTradeNote(cardId, note)
      .catch(() => toast.error('Could not save the note.'))
  }

  const url = nickname ? getPublicAppUrl(`/trade/${encodeURIComponent(nickname)}`) : ''
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch { /* clipboard unavailable — the field is selectable */ }
  }

  const filteredHaves = useMemo(() => {
    const q = haveQuery.trim().toLowerCase()
    if (!q) return haves
    return haves.filter(h =>
      `${h.name || ''} ${h.set_code || ''} ${h.collector_number || ''}`.toLowerCase().includes(q))
  }, [haves, haveQuery])
  const shownHaves = filteredHaves.slice(0, HAVES_SHOWN)
  const offeredCopies = useMemo(() => haves.reduce((sum, h) => sum + (h.qty || 0), 0), [haves])

  const done = useMemo(() => ({
    availability: open && !!nickname,
    haves: haves.length > 0,
    wants: wantIds.length > 0,
    share: false,
  }), [open, nickname, haves.length, wantIds.length])

  const step = STEPS[stepIndex]
  const live = open && !!nickname && haves.length > 0

  return (
    <Modal
      onClose={onClose}
      // Every step persists as it changes, so closing costs nothing — except a
      // trade note mid-edit, which is the one thing worth holding the door for.
      closeOnOverlay={!editingNote}
      className={styles.modal}
      contentClassName={styles.modalContent}
    >
      <div className={styles.body}>
        <div className={styles.header}>
          <span className={styles.title}>Trade Post</span>
          <span className={`${styles.liveChip}${live ? ' ' + styles.liveChipOn : ''}`}>
            {live ? 'Live' : open ? 'Incomplete' : 'Closed'}
          </span>
        </div>

        {/* Node stepper — step links, not tabs. */}
        <nav className={styles.stepper} ref={stepperRef} aria-label="Trade post setup steps">
          {STEPS.map((s, i) => {
            const isDone = done[s.id]
            const active = i === stepIndex
            const isLast = s.id === 'share'
            return (
              <button
                key={s.id}
                type="button"
                className={`${styles.node}${active ? ' ' + styles.nodeActive : ''}${isDone ? ' ' + styles.nodeDone : ''}`}
                onClick={() => setStepIndex(i)}
                aria-current={active ? 'step' : undefined}
              >
                <span className={styles.nodeRow}>
                  <span className={`${styles.connector}${i === 0 ? ' ' + styles.connectorHidden : ''}${done[STEPS[i - 1]?.id] ? ' ' + styles.connectorFill : ''}`} />
                  <span className={styles.dot}>
                    {isDone ? <CheckIcon size={12} /> : <span className={styles.dotNum}>{isLast ? '★' : i + 1}</span>}
                  </span>
                  <span className={`${styles.connector}${i === STEPS.length - 1 ? ' ' + styles.connectorHidden : ''}${isDone ? ' ' + styles.connectorFill : ''}`} />
                </span>
                <span className={styles.nodeLabel}>{s.label}</span>
              </button>
            )
          })}
        </nav>

        <div className={styles.main}>
          {loading ? (
            <EmptyState>Loading your trade post…</EmptyState>
          ) : step.id === 'availability' ? (
            <>
              <p className={styles.stepDesc}>
                While you’re open, anyone with your link can see what you’ll trade away and what you want,
                and signed-in visitors can send you proposals.
              </p>
              <button
                type="button"
                className={`${styles.bigToggle}${open ? ' ' + styles.bigToggleOn : ''}`}
                aria-pressed={open}
                onClick={toggleOpen}
              >
                <span className={styles.toggleTrack}><span className={styles.knob} /></span>
                <span className={styles.toggleText}>
                  <span className={styles.toggleTitle}>{open ? 'Open to trades' : 'Closed'}</span>
                  <span className={styles.toggleSub}>
                    {open
                      ? 'Your post is visible to anyone with the link.'
                      : 'Visitors see “not open to trades right now”.'}
                  </span>
                </span>
              </button>

              {!nickname && (
                <div className={styles.warnBox}>
                  You need a nickname before your post has a shareable address.{' '}
                  <Link to="/settings" className={styles.inlineLink}>Set one in Settings →</Link>
                </div>
              )}
            </>
          ) : step.id === 'haves' ? (
            <>
              <p className={styles.stepDesc}>
                Marking a card for trade never moves it. Offer your whole collection, tick binders and decks to
                offer everything in them (cards added later included), or pick single cards.
              </p>

              <button
                type="button"
                className={`${styles.bigToggle}${tradeAll ? ' ' + styles.bigToggleOn : ''}`}
                aria-pressed={tradeAll}
                onClick={toggleTradeAll}
              >
                <span className={styles.toggleTrack}><span className={styles.knob} /></span>
                <span className={styles.toggleText}>
                  <span className={styles.toggleTitle}>{tradeAll ? 'Offering my whole collection' : 'Offer my whole collection'}</span>
                  <span className={styles.toggleSub}>
                    {tradeAll
                      ? 'Every card you own is listed, decks included, and new cards join automatically.'
                      : 'Lists every card you own, decks included, without marking anything.'}
                  </span>
                </span>
              </button>

              {(() => {
                const views = [
                  { id: 'offer', label: `On offer · ${offeredCopies}` },
                  ...(tradeAll ? [] : [{ id: 'folders', label: markedFolderCount ? `Binders & decks · ${markedFolderCount}` : 'Binders & decks' }]),
                  { id: 'cards', label: 'All cards' },
                ]
                const current = views.some(v => v.id === haveView) ? haveView : 'offer'
                const index = views.findIndex(v => v.id === current)
                return (
                  <>
                    <div
                      className={styles.viewTabs}
                      role="tablist"
                      aria-label="What you trade away"
                      style={{ '--tab-count': views.length, '--tab-index': index }}
                    >
                      {views.map(v => (
                        <button
                          key={v.id}
                          type="button"
                          role="tab"
                          aria-selected={v.id === current}
                          className={`${styles.viewTab}${v.id === current ? ' ' + styles.viewTabOn : ''}`}
                          onClick={() => setHaveView(v.id)}
                        >
                          {v.label}
                        </button>
                      ))}
                    </div>

                    {current === 'folders' ? (
                      <>
                        <SearchInput
                          wrapClassName={styles.stepSearchWrap}
                          className={styles.stepSearchInput}
                          value={folderQuery}
                          onChange={e => setFolderQuery(e.target.value)}
                          onClear={() => setFolderQuery('')}
                          placeholder={`Search ${tradeFolders.length} binders and decks…`}
                        />
                        {!tradeFolders.length ? (
                          <EmptyState>You have no binders or collection decks yet.</EmptyState>
                        ) : !shownFolders.length ? (
                          <EmptyState>No binders or decks match “{folderQuery}”.</EmptyState>
                        ) : (
                          <div className={styles.folderList}>
                            {shownFolders.map(f => {
                              const { copies, offered } = folderCopies.get(f.id) || { copies: 0, offered: 0 }
                              return (
                                <button
                                  key={f.id}
                                  type="button"
                                  className={`${styles.folderToggle}${f.for_trade ? ' ' + styles.folderToggleOn : ''}`}
                                  aria-pressed={!!f.for_trade}
                                  onClick={() => toggleFolder(f)}
                                >
                                  <span className={styles.wishCheck}>{f.for_trade ? <CheckIcon size={12} /> : null}</span>
                                  <span className={styles.wishMain}>
                                    <span className={styles.wishName}>{f.name}</span>
                                    <span className={styles.wishCount}>
                                      {f.type === 'deck' ? 'Deck' : 'Binder'}
                                      {placementsReady ? ` · ${copies} card${copies === 1 ? '' : 's'}` : ''}
                                      {/* A ticked binder can still offer less than all of it:
                                          cards stopped one by one stay excluded. */}
                                      {placementsReady && (f.for_trade || offered > 0)
                                        ? (offered >= copies && copies > 0 ? ' · all offered' : ` · ${offered} offered`)
                                        : ''}
                                    </span>
                                  </span>
                                </button>
                              )
                            })}
                          </div>
                        )}
                      </>
                    ) : current === 'cards' ? (
                      <>
                        <SearchInput
                          wrapClassName={styles.stepSearchWrap}
                          className={styles.stepSearchInput}
                          value={cardQuery}
                          onChange={e => setCardQuery(e.target.value)}
                          onClear={() => setCardQuery('')}
                          placeholder={placementsReady ? `Search ${placementRows.length} cards…` : 'Search your cards…'}
                        />
                        {!placementsReady ? (
                          (cardsQuery.isError || placementsQuery.isError)
                            ? <EmptyState>Could not load your collection.</EmptyState>
                            : <EmptyState>Loading your collection…</EmptyState>
                        ) : !placementRows.length ? (
                          <EmptyState>Your binders and decks are empty.</EmptyState>
                        ) : !filteredCards.length ? (
                          <EmptyState>No cards match “{cardQuery}”.</EmptyState>
                        ) : (
                          <div className={styles.haveList}>
                            {shownCards.map(r => (
                              <div key={r.key} className={`${styles.haveRow} ${styles.cardRow}${r.offered ? ' ' + styles.cardRowOn : ''}`}>
                                {r.image_uri
                                  ? <CardImg className={styles.haveThumb} url={r.image_uri} forceTier="small" loading="lazy" />
                                  : <div className={styles.haveThumbEmpty} />}
                                <div className={styles.haveMain}>
                                  <div className={styles.haveName}>{r.name || 'Card'}{r.foil ? ' ✦' : ''}</div>
                                  <div className={styles.haveSet}>
                                    {(r.set_code || '').toUpperCase()} #{r.collector_number}
                                    {r.qty > 1 ? ` · ×${r.qty}` : ''}
                                  </div>
                                  <div className={styles.haveSet}>
                                    In {r.folderName} {r.folderType === 'deck' ? '(deck)' : ''}
                                  </div>
                                </div>
                                <div className={styles.haveActions}>
                                  {r.qty > 1 ? (
                                    <div className={styles.copyStepper} aria-label={`${r.offered} of ${r.qty} copies offered`}>
                                      <button
                                        type="button"
                                        className={styles.stepBtn}
                                        disabled={r.offered <= 0}
                                        onClick={() => setCardOffered(r, r.offered - 1)}
                                        aria-label={`Offer one fewer ${r.name}`}
                                      >
                                        <RemoveIcon size={12} />
                                      </button>
                                      <span className={styles.stepCount}>{r.offered}/{r.qty}</span>
                                      <button
                                        type="button"
                                        className={styles.stepBtn}
                                        disabled={r.offered >= r.qty}
                                        onClick={() => setCardOffered(r, r.offered + 1)}
                                        aria-label={`Offer one more ${r.name}`}
                                      >
                                        <AddIcon size={12} />
                                      </button>
                                    </div>
                                  ) : (
                                    <button
                                      type="button"
                                      className={`${styles.noteBtn}${r.offered ? ' ' + styles.noteBtnOn : ''}`}
                                      aria-pressed={r.offered > 0}
                                      onClick={() => setCardOffered(r, r.offered ? 0 : 1)}
                                    >
                                      {r.offered ? <><CheckIcon size={12} /> Offered</> : 'Offer'}
                                    </button>
                                  )}
                                </div>
                              </div>
                            ))}
                            {filteredCards.length > shownCards.length && (
                              <div className={styles.haveMore}>
                                Showing {shownCards.length} of {filteredCards.length}. Search to find a card.
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        {haves.length > 0 && (
                          <SearchInput
                            wrapClassName={styles.stepSearchWrap}
                            className={styles.stepSearchInput}
                            value={haveQuery}
                            onChange={e => setHaveQuery(e.target.value)}
                            onClear={() => setHaveQuery('')}
                            placeholder={`Filter ${offeredCopies} card${offeredCopies === 1 ? '' : 's'}…`}
                          />
                        )}
                      {!haves.length ? (
                        <EmptyState>
                          Nothing is marked for trade yet. Tick binders and decks, pick cards, or offer your whole
                          collection above.
                        </EmptyState>
                      ) : !filteredHaves.length ? (
                        <EmptyState>No cards match “{haveQuery}”.</EmptyState>
                      ) : (
                        <div className={styles.haveList}>
                          {shownHaves.map(h => (
                            <div key={h.cardId} className={styles.haveRow}>
                              {h.image_uri
                                ? <CardImg className={styles.haveThumb} url={h.image_uri} forceTier="small" loading="lazy" />
                                : <div className={styles.haveThumbEmpty} />}
                              <div className={styles.haveMain}>
                                <div className={styles.haveName}>{h.name || 'Card'}{h.foil ? ' ✦' : ''}</div>
                                <div className={styles.haveSet}>
                                  {(h.set_code || '').toUpperCase()} #{h.collector_number}{h.qty > 1 ? ` · ×${h.qty}` : ''}
                                </div>
                                {editingNote === h.cardId ? (
                                  <input
                                    className={styles.haveNote}
                                    autoFocus
                                    defaultValue={h.note}
                                    maxLength={500}
                                    placeholder="Condition, language…"
                                    onBlur={e => saveNote(h.cardId, e.target.value.trim())}
                                    onKeyDown={e => {
                                      if (e.key === 'Enter') e.currentTarget.blur()
                                      if (e.key === 'Escape') setEditingNote(null)
                                    }}
                                  />
                                ) : h.note ? (
                                  <button type="button" className={styles.noteText} onClick={() => setEditingNote(h.cardId)}>
                                    “{h.note}”
                                  </button>
                                ) : null}
                              </div>
                              <div className={styles.haveActions}>
                                {editingNote !== h.cardId && !h.note && (
                                  <button
                                    type="button"
                                    className={styles.noteBtn}
                                    onClick={() => setEditingNote(h.cardId)}
                                    aria-label={`Add a note to ${h.name || 'this card'}`}
                                  >
                                    <EditIcon size={12} /> Note
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className={styles.noteBtn}
                                  onClick={() => stopOfferingCard(h)}
                                  aria-label={`Stop offering ${h.name || 'this card'}`}
                                >
                                  Stop
                                </button>
                              </div>
                            </div>
                          ))}
                          {filteredHaves.length > shownHaves.length && (
                            <div className={styles.haveMore}>
                              Showing {shownHaves.length} of {filteredHaves.length}. Filter to find a card.
                            </div>
                          )}
                        </div>
                      )}
                      </>
                    )}
                  </>
                )
              })()}
            </>
          ) : step.id === 'wants' ? (
            <>
              <p className={styles.stepDesc}>
                Pick the wishlists to show on your post. Everything in them becomes your public “looking for” list.
              </p>
              {!wishlists.length ? (
                <EmptyState>
                  You have no wishlists yet. <Link to="/lists" className={styles.inlineLink}>Create one →</Link>
                </EmptyState>
              ) : (
                <div className={styles.wishGrid}>
                  {wishlists.map(w => {
                    const on = wantIds.includes(w.id)
                    return (
                      <button
                        key={w.id}
                        type="button"
                        className={`${styles.wishCard}${on ? ' ' + styles.wishCardOn : ''}`}
                        aria-pressed={on}
                        onClick={() => toggleWant(w.id)}
                      >
                        <span className={styles.wishCheck}>{on ? <CheckIcon size={12} /> : null}</span>
                        <span className={styles.wishMain}>
                          <span className={styles.wishName}>{w.name}</span>
                          <span className={styles.wishCount}>
                            {w.itemCount} card{w.itemCount === 1 ? '' : 's'}
                          </span>
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}
            </>
          ) : (
            <>
              <p className={styles.stepDesc}>
                {live
                  ? 'Your post is live. Share this link — anyone can view it, and signed-in visitors can propose a trade.'
                  : 'Your post isn’t live yet. Finish the steps above and it becomes visible at this address.'}
              </p>

              <div className={styles.summary}>
                <div className={styles.summaryRow}>
                  <span>Status</span><strong>{open ? 'Open to trades' : 'Closed'}</strong>
                </div>
                <div className={styles.summaryRow}>
                  <span>Trading away</span><strong>{offeredCopies} card{offeredCopies === 1 ? '' : 's'}</strong>
                </div>
                <div className={styles.summaryRow}>
                  <span>Wishlists featured</span><strong>{wantIds.length}</strong>
                </div>
              </div>

              {nickname ? (
                <div className={styles.linkRow}>
                  <input readOnly value={url} className={styles.linkInput} onFocus={e => e.target.select()} />
                  <Button size="sm" onClick={copy} confirmed={copied}>{copied ? 'Copied' : 'Copy'}</Button>
                  <a className={styles.previewLink} href={url} target="_blank" rel="noreferrer">Preview</a>
                </div>
              ) : (
                <div className={styles.warnBox}>
                  Set a nickname to get a shareable link.{' '}
                  <Link to="/settings" className={styles.inlineLink}>Settings →</Link>
                </div>
              )}
            </>
          )}
        </div>

        <div className={styles.footer}>
          <Button
            variant="ghost"
            disabled={stepIndex === 0}
            onClick={() => setStepIndex(i => Math.max(0, i - 1))}
          >
            Back
          </Button>
          <div className={styles.footerSpacer} />
          {stepIndex < STEPS.length - 1 ? (
            <Button variant="primary" onClick={() => setStepIndex(i => i + 1)}>
              Next: {STEPS[stepIndex + 1].label}
            </Button>
          ) : (
            <Button variant="primary" onClick={onClose}>Done</Button>
          )}
        </div>
      </div>
    </Modal>
  )
}
