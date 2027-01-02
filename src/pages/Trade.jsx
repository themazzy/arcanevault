import { useEffect, useMemo, useState } from 'react'
import { useParams, Link } from 'react-router-dom'
import PublicPageFooter from '../components/PublicPageFooter'
import GuestCta from '../components/GuestCta'
import { useAuth } from '../components/Auth'
import { useToast } from '../components/ToastContext'
import { useSettings } from '../components/SettingsContext'
import { EmptyState, Button, SearchInput } from '../components/UI'
import { getMyCardsByNames, getTradePost, getTradePostPrices, proposeTrade } from '../lib/tradePost'
import { groupOwnedByName, ownedCopies, pickOfferRow } from '../lib/tradeProposals'
import { formatPrice, getPrice } from '../lib/scryfall'
import { CloseIcon, AddIcon, RemoveIcon } from '../icons'
import styles from './Trade.module.css'

// Public, per-user Trade Post at /trade/:username. Anyone can view the owner's
// "haves" (every card they marked for trade) and "wants" (featured wishlists).
// A post can hold a whole collection, so the server returns the first
// `haves_limit` by name and a search reaches the rest.
// Signed-in viewers (other than the owner) can submit a trade proposal.

function cardKey(c) {
  return `${c.scryfall_id || `${c.set_code}-${c.collector_number}`}-${c.foil ? 'f' : 'n'}`
}

// A picked card in the composer: its name and, when more than one copy is
// possible, a - n + stepper. Removing is the x; - at 1 does nothing.
function QtyChip({ label, qty, max, onChange, onRemove }) {
  const canStep = max == null || max > 1
  return (
    <span className={styles.chip}>
      {label}
      {canStep && (
        <span className={styles.chipQty}>
          <button type="button" className={styles.chipX} onClick={() => onChange(Math.max(1, qty - 1))}
            disabled={qty <= 1} aria-label={`One fewer ${label}`}><RemoveIcon size={12} /></button>
          <span className={styles.chipQtyNum}>×{qty}</span>
          <button type="button" className={styles.chipX} onClick={() => onChange(max == null ? qty + 1 : Math.min(max, qty + 1))}
            disabled={max != null && qty >= max} aria-label={`One more ${label}`}><AddIcon size={12} /></button>
        </span>
      )}
      <button type="button" className={styles.chipX} onClick={onRemove} aria-label={`Remove ${label}`}><CloseIcon size={10} /></button>
    </span>
  )
}

const FREE_OFFER_MAX = 99

function CardTile({ card, price, priceSource, ownedQty = 0, selectable, selected, onToggle }) {
  return (
    <button
      type="button"
      className={`${styles.card}${selected ? ' ' + styles.cardSelected : ''}${selectable ? ' ' + styles.cardSelectable : ''}`}
      onClick={selectable ? onToggle : undefined}
      title={card.name}
      disabled={!selectable}
    >
      {card.image_uri
        ? <img className={styles.cardImg} src={card.image_uri} alt="" loading="lazy" />
        : <div className={styles.cardImgEmpty}><span>{card.name}</span></div>}
      <div className={styles.cardInfo}>
        <span className={styles.cardName}>{card.name}{card.foil ? ' ✦' : ''}</span>
        <span className={styles.cardMeta}>
          {(card.set_code || '').toUpperCase()}
          {card.qty > 1 ? ` · ×${card.qty}` : ''}
          {price != null ? ` · ${formatPrice(price, priceSource)}` : ''}
        </span>
        {card.note ? <span className={styles.cardNote}>{card.note}</span> : null}
        {ownedQty > 0 ? <span className={styles.cardOwned}>You own {ownedQty}</span> : null}
      </div>
      {selectable && <span className={styles.cardCheck}>{selected ? '✓' : '+'}</span>}
    </button>
  )
}

export default function TradePage() {
  const { username } = useParams()
  const { user } = useAuth()
  // Signed-in visitors get their own settings (SignedInSettings in App.jsx);
  // signed-out ones the defaults. The visitor's price source values only the
  // cards they offer; the post's own cards use the owner's (post.price_source).
  const { price_source: myPriceSource, nickname: myNickname } = useSettings()
  const toast = useToast()

  const [post, setPost] = useState(undefined) // undefined = loading, null = not found
  const [error, setError] = useState('')

  // key -> { card, qty }, so a requested card survives the list changing under a search.
  const [requested, setRequested] = useState(() => new Map())
  const [haveQuery, setHaveQuery] = useState('')
  const [searched, setSearched] = useState(null) // { query, haves, total } while a search is active
  const [searching, setSearching] = useState(false)
  // { id, name, qty, max?, wantKey?, set_code?, collector_number?, scryfall_id?, foil? }:
  // a copy the visitor owns from the owner's wants, or a typed name.
  const [offered, setOffered] = useState([])
  const [ownedByName, setOwnedByName] = useState({})
  const [offerDraft, setOfferDraft] = useState('')
  const [note, setNote] = useState('')
  const [composing, setComposing] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const decodedUsername = decodeURIComponent(username || '')

  useEffect(() => {
    let cancelled = false
    setPost(undefined)
    setError('')
    getTradePost(decodedUsername)
      .then(data => { if (!cancelled) setPost(data ?? null) })
      .catch(() => { if (!cancelled) { setPost(null); setError('Could not load this trade post.') } })
    return () => { cancelled = true }
  }, [decodedUsername])

  useEffect(() => {
    const q = haveQuery.trim()
    if (!q || !post?.open) { setSearched(null); setSearching(false); return }
    let cancelled = false
    setSearching(true)
    const timer = setTimeout(() => {
      getTradePost(decodedUsername, q)
        .then(data => {
          if (cancelled) return
          setSearched({ query: q, haves: data?.haves || [], total: data?.haves_total ?? 0 })
        })
        .catch(() => { if (!cancelled) setSearched({ query: q, haves: [], total: 0 }) })
        .finally(() => { if (!cancelled) setSearching(false) })
    }, 300)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [haveQuery, decodedUsername, post?.open])

  const haves = searched ? searched.haves : (post?.haves || [])
  const havesTotal = searched ? searched.total : (post?.haves_total ?? haves.length)
  const postTotal = post?.haves_total ?? (post?.haves?.length || 0)
  const wants = post?.wants || []

  // Each card is priced in its owner's source: the post's cards in the post
  // owner's (older servers send none, so Cardmarket), a copy the visitor offers
  // in the visitor's. The post's built-in price is Cardmarket only, a stand-in
  // for that source while these load.
  const ownerPriceSource = post?.price_source || 'cardmarket_trend'
  const [priceMap, setPriceMap] = useState(null)
  const offeredIdsKey = offered.map(o => o.scryfall_id).filter(Boolean).join(',')
  const priceIdsKey = useMemo(
    () => [...(searched ? searched.haves : (post?.haves || [])), ...(post?.wants || [])]
      .map(c => c.scryfall_id).concat(offeredIdsKey ? offeredIdsKey.split(',') : [])
      .filter(Boolean).sort().join(','),
    [searched, post, offeredIdsKey],
  )
  useEffect(() => {
    if (!priceIdsKey) return
    let cancelled = false
    getTradePostPrices(priceIdsKey.split(','))
      .then(map => { if (!cancelled) setPriceMap(prev => new Map([...(prev || []), ...map])) })
      .catch(() => { /* keep the post's own prices */ })
    return () => { cancelled = true }
  }, [priceIdsKey])
  const priceOf = (card, source = ownerPriceSource) => {
    const prices = priceMap?.get(card.scryfall_id)
    if (prices) return getPrice({ prices }, card.foil, { price_source: source })
    return source === 'cardmarket_trend' ? (card.price ?? null) : null
  }

  const isOwner = !!user && !!myNickname && !!post?.nickname
    && myNickname.trim().toLowerCase() === post.nickname.trim().toLowerCase()

  // Which of the owner's wants the visitor holds, any printing, so they can
  // offer those with a tap instead of typing names.
  const wantNamesKey = useMemo(
    () => [...new Set((post?.wants || []).map(c => c.name).filter(Boolean))].sort().join('\n'),
    [post],
  )
  useEffect(() => {
    if (!user?.id || isOwner || !wantNamesKey) { setOwnedByName({}); return }
    let cancelled = false
    getMyCardsByNames(user.id, wantNamesKey.split('\n'))
      .then(rows => { if (!cancelled) setOwnedByName(groupOwnedByName(rows)) })
      .catch(() => { if (!cancelled) setOwnedByName({}) })
    return () => { cancelled = true }
  }, [user?.id, isOwner, wantNamesKey])

  const toggleRequested = (card) => {
    const key = cardKey(card)
    setRequested(prev => {
      const next = new Map(prev)
      next.has(key) ? next.delete(key) : next.set(key, { card, qty: 1 })
      return next
    })
  }

  const setRequestedQty = (key, qty) => {
    setRequested(prev => {
      const entry = prev.get(key)
      if (!entry) return prev
      const next = new Map(prev)
      next.set(key, { ...entry, qty: Math.max(1, Math.min(entry.card.qty || 1, qty)) })
      return next
    })
  }

  const toggleOfferedWant = (want) => {
    const key = cardKey(want)
    if (offered.some(o => o.wantKey === key)) {
      setOffered(prev => prev.filter(o => o.wantKey !== key))
      return
    }
    const row = pickOfferRow(want, ownedByName[(want.name || '').trim().toLowerCase()])
    if (!row) return
    setOffered(prev => [...prev, {
      id: `want-${key}`, wantKey: key, name: row.name, qty: 1, max: Math.max(1, row.qty || 1),
      set_code: row.set_code, collector_number: row.collector_number, scryfall_id: row.scryfall_id, foil: !!row.foil,
    }])
  }

  const addOffer = () => {
    const name = offerDraft.trim()
    if (!name) return
    setOffered(prev => [...prev, { id: `${Date.now()}-${prev.length}`, name, qty: 1, max: FREE_OFFER_MAX }])
    setOfferDraft('')
  }

  const setOfferedQty = (id, qty) => {
    setOffered(prev => prev.map(o => (o.id === id ? { ...o, qty: Math.max(1, Math.min(o.max || FREE_OFFER_MAX, qty)) } : o)))
  }

  const requestedCards = useMemo(() => [...requested.entries()], [requested])
  const requestedCopies = requestedCards.reduce((sum, [, e]) => sum + e.qty, 0)
  const offeredCopies = offered.reduce((sum, o) => sum + (o.qty || 1), 0)
  const offerableWants = useMemo(
    () => (post?.wants || []).filter(w => ownedCopies(ownedByName, w.name) > 0).length,
    [post, ownedByName],
  )

  const canSubmit = !submitting && (requestedCards.length > 0 || offered.length > 0)

  const submit = async () => {
    if (!canSubmit) return
    setSubmitting(true)
    try {
      await proposeTrade(decodedUsername, {
        requested: requestedCards.map(([, { card: c, qty }]) => ({
          name: c.name, set_code: c.set_code, collector_number: c.collector_number,
          scryfall_id: c.scryfall_id, foil: c.foil, qty,
        })),
        // A copy picked from the wants carries its printing, so settling can
        // find it in the proposer's collection; a typed name is just a name.
        offered: offered.map(o => (o.wantKey
          ? { name: o.name, set_code: o.set_code, collector_number: o.collector_number,
              scryfall_id: o.scryfall_id, foil: o.foil, qty: o.qty }
          : { name: o.name, qty: o.qty })),
        note,
      })
      toast.success('Proposal sent. Track it under Trading → Trade Post.')
      setRequested(new Map())
      setOffered([])
      setNote('')
      setComposing(false)
    } catch (e) {
      toast.error(e?.message || 'Could not send proposal.')
    } finally {
      setSubmitting(false)
    }
  }

  if (post === undefined) return <div className={styles.page}><EmptyState>Loading trade post…</EmptyState></div>

  if (post === null) {
    return (
      <div className={styles.page}>
        <EmptyState>
          {error || `No trade post found for “${decodedUsername}”.`}
        </EmptyState>
      </div>
    )
  }

  if (post.open === false) {
    return (
      <div className={styles.page}>
        <div className={styles.header}>
          <h1 className={styles.title}>{post.nickname}</h1>
        </div>
        <EmptyState>{post.nickname} isn’t open to trades right now.</EmptyState>
      </div>
    )
  }

  const canPropose = !!user && !isOwner

  return (
    <div className={styles.page} style={post.accent ? { '--trade-accent': post.accent } : undefined}>
      <div className={styles.header}>
        <div>
          <div className={styles.eyebrow}>Trade post</div>
          <h1 className={styles.title}>{post.nickname}</h1>
          <Link className={styles.profileLink} to={`/profile/${encodeURIComponent(post.nickname)}`}>View profile →</Link>
        </div>
        {canPropose && !composing && (
          <Button onClick={() => setComposing(true)}>Propose a trade</Button>
        )}
      </div>

      {composing && (
        <div className={styles.composer}>
          <div className={styles.composerHead}>
            <strong>Propose a trade to {post.nickname}</strong>
            <button className={styles.iconBtn} onClick={() => setComposing(false)} aria-label="Cancel"><CloseIcon size={14} /></button>
          </div>
          <p className={styles.composerHint}>
            Tap cards under <em>Trading away</em> to request them.
            {offerableWants > 0
              ? <> Tap cards under <em>Looking for</em> that you own to offer them, or type any card.</>
              : ' Type the cards you’d give.'}
            {' '}A proposal is a message — no cards move until you’ve met up and both of you confirm the trade.
          </p>
          <div className={styles.composerRow}>
            <span className={styles.composerLabel}>You want ({requestedCopies})</span>
            <span className={styles.composerChips}>
              {requestedCards.length
                ? requestedCards.map(([key, { card: c, qty }]) => (
                    <QtyChip
                      key={key}
                      label={`${c.name}${c.foil ? ' ✦' : ''}${priceOf(c) != null ? ` · ${formatPrice(priceOf(c), ownerPriceSource)}` : ''}`}
                      qty={qty}
                      max={Math.max(1, c.qty || 1)}
                      onChange={q => setRequestedQty(key, q)}
                      onRemove={() => toggleRequested(c)}
                    />
                  ))
                : <span className={styles.composerEmpty}>Tap cards below to add.</span>}
            </span>
          </div>
          <div className={styles.composerRow}>
            <span className={styles.composerLabel}>You give ({offeredCopies})</span>
            <span className={styles.composerChips}>
              {offered.map(o => (
                <QtyChip
                  key={o.id}
                  label={`${o.name}${o.foil ? ' ✦' : ''}${o.scryfall_id && priceOf(o, myPriceSource) != null ? ` · ${formatPrice(priceOf(o, myPriceSource), myPriceSource)}` : ''}`}
                  qty={o.qty || 1}
                  max={o.max}
                  onChange={q => setOfferedQty(o.id, q)}
                  onRemove={() => setOffered(prev => prev.filter(x => x.id !== o.id))}
                />
              ))}
            </span>
          </div>
          <div className={styles.offerAdd}>
            <input
              className={styles.offerInput}
              placeholder="Card you’d offer…"
              value={offerDraft}
              onChange={e => setOfferDraft(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addOffer() } }}
              maxLength={120}
            />
            <button className={styles.offerAddBtn} onClick={addOffer} aria-label="Add offered card"><AddIcon size={14} /></button>
          </div>
          <textarea
            className={styles.noteInput}
            placeholder="Add a note (optional)…"
            value={note}
            onChange={e => setNote(e.target.value)}
            maxLength={500}
            rows={2}
          />
          <div className={styles.composerActions}>
            <Button variant="secondary" onClick={() => setComposing(false)}>Cancel</Button>
            <Button onClick={submit} disabled={!canSubmit}>{submitting ? 'Sending…' : 'Send proposal'}</Button>
          </div>
        </div>
      )}

      {!user && (
        <div className={styles.signInNote}>Sign in to propose a trade.</div>
      )}
      {isOwner && (
        <div className={styles.signInNote}>
          This is your trade post, as visitors see it. <Link to="/trading">Edit it in Trading →</Link>
        </div>
      )}

      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>Trading away <span className={styles.count}>{postTotal}</span></h2>
        {postTotal > 24 && (
          <SearchInput
            wrapClassName={styles.haveSearchWrap}
            className={styles.haveSearchInput}
            value={haveQuery}
            onChange={e => setHaveQuery(e.target.value)}
            onClear={() => setHaveQuery('')}
            placeholder={`Search ${postTotal} cards…`}
            aria-label="Search cards for trade"
          />
        )}
        {havesTotal > haves.length && (
          <p className={styles.haveLimitNote}>
            Showing the first {haves.length} of {havesTotal}{searched ? ` matching “${searched.query}”` : ''} by name. Search to find a card.
          </p>
        )}
        {searching && !searched
          ? <EmptyState>Searching…</EmptyState>
          : haves.length
          ? <div className={styles.grid}>
              {haves.map((c, i) => (
                <CardTile
                  key={`${cardKey(c)}-${i}`}
                  card={c}
                  price={priceOf(c)}
                  priceSource={ownerPriceSource}
                  selectable={composing}
                  selected={requested.has(cardKey(c))}
                  onToggle={() => toggleRequested(c)}
                />
              ))}
            </div>
          : <EmptyState>{searched ? `No cards match “${searched.query}”.` : 'No cards listed for trade yet.'}</EmptyState>}
      </section>

      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>Looking for <span className={styles.count}>{wants.length}</span></h2>
        {wants.length
          ? <div className={styles.grid}>
              {wants.map(c => {
                const owned = ownedCopies(ownedByName, c.name)
                return (
                  <CardTile
                    key={cardKey(c)}
                    card={c}
                    price={priceOf(c)}
                    priceSource={ownerPriceSource}
                    ownedQty={owned}
                    selectable={composing && owned > 0}
                    selected={offered.some(o => o.wantKey === cardKey(c))}
                    onToggle={() => toggleOfferedWant(c)}
                  />
                )
              })}
            </div>
          : <EmptyState>No wants listed.</EmptyState>}
      </section>
      <GuestCta show={!user} />
      <PublicPageFooter />
    </div>
  )
}
