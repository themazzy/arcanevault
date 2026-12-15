import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useParams } from 'react-router-dom'
import {
  BuilderIcon, CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon,
  CoinsIcon, CollectionIcon, CommentIcon, CopyIcon, CrownIcon, DecksIcon,
  ExternalLinkIcon, FlameIcon, FoilIcon, GridViewIcon, ImageIcon, LightningIcon,
  ListIcon, ListViewIcon, PlayerIcon, SearchIcon, ShareIcon, ShieldIcon,
  SortIcon, StacksViewIcon, StarIcon, StatsIcon, SwordIcon, TableViewIcon,
} from '../icons'
import BRAND_MARK from '../icons/DeckLoom_logo.png'
import { DeckComments, DeckLikeButton } from '../components/community/DeckSocial'
import { Modal, ResponsiveMenu, SearchInput } from '../components/UI'
import CardImg from '../components/CardImg'
import DeckBracketPill from '../components/DeckBracketPill'
import OfficialBadge from '../components/OfficialBadge'
import { getBrowserCardImage } from '../components/CardBrowserViews'
import PublicPageFooter from '../components/PublicPageFooter'
import GuestCta from '../components/GuestCta'
import { getDeckCoverArt, toArtCropImg } from '../lib/deckArt'
import { formatPrice, getPrice, getScryfallKey, scryfallImageUrlFromId } from '../lib/scryfall'
import { getPublicAppUrl } from '../lib/publicUrl'
import ui from '../components/UI.module.css'
import styles from './FantasyDeckView.module.css'

const VIEWS = [
  ['grid', 'Grid', GridViewIcon],
  ['stacks', 'Stacks', StacksViewIcon],
  ['text', 'List', ListViewIcon],
  ['table', 'Table', TableViewIcon],
]

const TYPE_ICONS = {
  Commander: CrownIcon, Creatures: SwordIcon, Planeswalkers: PlayerIcon, Battles: ShieldIcon,
  Instants: LightningIcon, Sorceries: FlameIcon, Artifacts: ListIcon, Enchantments: StarIcon, Lands: ImageIcon,
}

function TopBar({ user, onBack, builderId, onCopy, copying, copyDone, onTune }) {
  const { pathname, search } = useLocation()
  const classic = new URLSearchParams(search)
  classic.delete('style')
  return (
    <header className={styles.masthead}>
      <div className={styles.wrap}>
        <Link to="/" className={styles.brand}><img src={BRAND_MARK} alt="" />DeckLoom</Link>
        {user && onBack && <button className={styles.back} onClick={onBack}><ChevronLeftIcon size={13} />Back</button>}
        <Link className={styles.classic} aria-label="Classic view" to={{ pathname, search: classic.toString() }}>
          Classic<span> view</span>
        </Link>
        {!user && <>
          <Link className={styles.signIn} to="/login">Sign in</Link>
          <Link className={styles.outline} to="/login">Create account</Link>
        </>}
        {builderId && <Link className={styles.outline} to={`/builder/${builderId}`}>
          <BuilderIcon /><span>Open in deck</span> Builder
        </Link>}
        {onCopy && <button className={styles.outline} onClick={onCopy} disabled={copying || copyDone}>
          {copyDone ? <CheckIcon /> : <CopyIcon />}
          {copyDone ? 'Added' : copying ? 'Copying…' : <>Copy<span> to my builder</span></>}
        </button>}
        {onTune && <button className={styles.outline} onClick={onTune}
          aria-label="Tune a copy: preview swaps from your collection, saved as your own private copy">
          Tune<span> a copy</span>
        </button>}
      </div>
    </header>
  )
}

// Keep the selected illustration local to this visitor. Use only mainboard
// printings and keep the order stable as price and rules data arrive.
function ArtBanner({ cards, meta, onDetail, children }) {
  const main = cards.filter(c => !c.board || c.board === 'main')
  const commanders = main.filter(c => c.is_commander)
  const names = new Set([meta.commanderName, ...(meta.commanders || []).map(c => c.name)].filter(Boolean))
  const featured = commanders.length ? commanders : main.filter(c => names.has(c.name))
  const candidates = [...featured, ...main.filter(c => !featured.includes(c))]
  const art = candidates.map(card => ({
    card,
    url: card.art_crop_uri || toArtCropImg(card.image_uri) || scryfallImageUrlFromId(card.scryfall_id, 'art_crop'),
  })).filter(item => item.url)
  const cover = getDeckCoverArt(meta)
  if (cover) {
    const coverIndex = art.findIndex(item => item.url.split('?')[0] === cover.split('?')[0])
    art.unshift(coverIndex < 0 ? { url: cover } : art.splice(coverIndex, 1)[0])
  }
  const [index, setIndex] = useState(0)
  const [failed, setFailed] = useState(null)
  const current = art[index] || art[0]
  const card = current?.card
  const colors = new Set((featured.length ? featured : main).flatMap(c => c.color_identity || []))
  const identity = ['W', 'U', 'B', 'R', 'G'].filter(color => colors.has(color))
  const move = by => setIndex(i => (i + by + art.length) % art.length)

  return (
    <div className={styles.hero}>
      {current && failed !== current.url && (
        <img key={current.url} className={styles.art} src={current.url} alt="" fetchPriority="high"
          onError={() => setFailed(current.url)} />
      )}
      <div className={styles.shade} />
      <div className={styles.wrap}>
        <div className={styles.intro}>
          {children(main.length > 0 && (
            <span className={styles.identity}>
              {(identity.length ? identity : ['C']).map(color => (
                <img key={color} src={`https://svgs.scryfall.io/card-symbols/${color}.svg`} alt={`{${color}}`} />
              ))}
            </span>
          ))}
        </div>
        {current && (card || art.length > 1) && (
          <div className={styles.artControls}>
            {art.length > 1 && <button onClick={() => move(-1)} aria-label="Previous illustration"><ChevronLeftIcon size={14} /></button>}
            {card ? (
              <button className={styles.caption} onClick={() => onDetail(card)} title={card.name}>
                {featured.includes(card) && <CrownIcon />}
                <span>{card.name.split(' // ')[0]}</span><ExternalLinkIcon size={12} />
              </button>
            ) : <span>Deck cover</span>}
            {art.length > 1 && <button onClick={() => move(1)} aria-label="Next illustration"><ChevronRightIcon size={14} /></button>}
          </div>
        )}
      </div>
      <span className={styles.flourish} aria-hidden="true"><i /></span>
    </div>
  )
}

function CopyDialog({ kind, buildDecklist, onClose }) {
  const { id } = useParams()
  const sharing = kind === 'share'
  const text = sharing ? getPublicAppUrl(`/d/${id}?style=fantasy`) : buildDecklist()
  const area = useRef(null)
  const [status, setStatus] = useState(null)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setStatus('copied')
    } catch {
      area.current?.select()
      setStatus('manual')
    }
  }
  return (
    <Modal onClose={onClose} className={styles.dialog} allowOverflow={false}>
      <h2>{sharing ? 'Share deck' : 'Copy decklist'}</h2>
      <textarea aria-label={sharing ? 'Deck link' : 'Decklist'} rows={sharing ? 3 : 14}
        ref={area} value={text} readOnly onFocus={e => e.target.select()} />
      <button className={styles.primary} onClick={copy}>
        {status === 'copied' ? <><CheckIcon />Copied</> : <><CopyIcon />{sharing ? 'Copy link' : 'Copy to clipboard'}</>}
      </button>
      {status === 'manual' && <p role="status">Use your device’s copy command on the selected text.</p>}
    </Modal>
  )
}

function OptionMenu({ label, Icon, selection }) {
  const { value, change, options } = selection
  const selected = options.find(o => o.id === value)?.label
  return (
    <ResponsiveMenu title={label} trigger={({ open, toggle }) => (
      <button className={styles.choice} aria-expanded={open} aria-label={`${label}: ${selected}`} onClick={toggle}>
        <Icon size={15} /><span>{label}</span><b>{selected}</b><ChevronDownIcon size={11} />
      </button>
    )}>
      {({ close }) => (
        <div className={ui.responsiveMenuList}>
          {options.map(o => (
            <button key={o.id} aria-pressed={value === o.id}
              className={`${ui.responsiveMenuAction} ${value === o.id ? ui.responsiveMenuActionActive : ''}`}
              onClick={() => { change(o.id); close() }}>{o.label}
              {value === o.id && <CheckIcon size={13} />}
            </button>
          ))}
        </div>
      )}
    </ResponsiveMenu>
  )
}

function DeckToolbar({ boards, activeBoard, setBoard, group, sort, size, view, setView, search, setSearch }) {
  const searchRef = useRef(null)
  useEffect(() => {
    function focusSearch(e) {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return
      if (e.target.isContentEditable || e.target.closest('input, textarea, select, [role="dialog"]') || document.querySelector('[aria-modal="true"]')) return
      e.preventDefault()
      searchRef.current?.focus()
    }
    window.addEventListener('keydown', focusSearch)
    return () => window.removeEventListener('keydown', focusSearch)
  }, [])

  return (
    <div className={styles.toolbar}>
      <div className={styles.boards} role="group" aria-label="Deck boards">
        {boards.map(item => (
          <button key={item.board} aria-label={`${item.label} ${item.count}`} aria-pressed={item === activeBoard} onClick={() => setBoard(item.board)}>
            {item.label}<span>{item.count}</span>
          </button>
        ))}
      </div>
      <div className={styles.search}>
        <SearchInput ref={searchRef} value={search} onClear={() => setSearch('')} onChange={e => setSearch(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape') setSearch('') }}
          aria-label="Search current board" placeholder="Search cards…" leadingIcon={<SearchIcon size={16} />} />
        {!search && <kbd>/</kbd>}
      </div>
      <div className={styles.choices}>
        <OptionMenu label="Group" Icon={StacksViewIcon} selection={group} />
        <OptionMenu label="Sort" Icon={SortIcon} selection={sort} />
        {(view === 'grid' || view === 'stacks') && <OptionMenu label="Size" Icon={GridViewIcon} selection={size} />}
      </div>
      <div className={styles.views} role="group" aria-label="Card layout">
        {VIEWS.map(([key, title, Icon]) => (
          <button key={key} title={title} aria-label={title} aria-pressed={key === view} onClick={() => setView(key)}><Icon /></button>
        ))}
      </div>
    </div>
  )
}

function DeckCard({ card, sf, price, priceSource, onDetail, onHover, list, featured }) {
  const image = getBrowserCardImage(card, sf) || scryfallImageUrlFromId(card.scryfall_id)
  const art = card.art_crop_uri || toArtCropImg(image)
  return (
    <button className={styles.tile} title={card.name} onClick={() => { onHover(null); onDetail(card) }}
      onPointerEnter={e => { if (list && e.pointerType === 'mouse') onHover(image) }}
      onPointerLeave={list ? () => onHover(null) : undefined}>
      <span className={styles.image}>
        {image && !list && <CardImg url={image} forceTier="normal" loading={featured ? 'eager' : 'lazy'} />}
        {(list || featured) && art && <img className={styles.thumb} src={art} alt="" loading="lazy" />}
        {(card.qty > 1 || list) && <span className={styles.qty}>{card.qty}×</span>}
      </span>
      <span className={styles.legend}>
        <span className={styles.name}>{card.name}</span>
        {card.foil && <span className={styles.foil} aria-label="Foil" title="Foil"><FoilIcon size={13} /></span>}
        <span className={styles.price}>{formatPrice(price, priceSource)}</span>
      </span>
    </button>
  )
}

function Gallery({ groups, groupOrder, collapsedGroups, toggleGroup, sfMap, priceSource, onDetail, onHover, view, group, size }) {
  const list = view === 'text'
  const keys = groupOrder.filter(key => groups[key]?.length)
  const feature = group.value === 'type' && !!groups.Commander?.length && !list
  const targets = useRef(new Map())
  const counts = new Map(keys.map(key => [key, groups[key].reduce((sum, card) => sum + card.qty, 0)]))
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0)
  function jumpTo(key) {
    if (collapsedGroups.has(key)) toggleGroup(key)
    const target = targets.current.get(key)
    target?.scrollIntoView({ block: 'start' })
    target?.querySelector('button')?.focus({ preventScroll: true })
  }
  function section(key, featured = false) {
    const Icon = group.value === 'type' && TYPE_ICONS[key]
    const rows = groups[key].map(card => {
      const sf = sfMap[getScryfallKey(card)]
      return { card, sf, price: getPrice(sf, card.foil, { price_source: priceSource }) }
    })
    const value = rows.reduce((sum, {card, price}) => sum + card.qty * (price || 0), 0)
    const expanded = group.value === 'none' || !collapsedGroups.has(key)
    return (
      <section key={key} className={featured ? styles.command : styles.group}
        ref={node => { if (node) targets.current.set(key, node); else targets.current.delete(key) }}>
        {group.value !== 'none' && <h2>
          <button aria-expanded={expanded} onClick={() => toggleGroup(key)}>
            {Icon && <Icon size={20} />}
            {key}<span>{counts.get(key)}</span><i />
            {!!value && !featured && <small>{formatPrice(value, priceSource)}</small>}
            <ChevronDownIcon size={14} />
          </button>
        </h2>}
        {expanded && <div className={styles.cards}>
          {rows.map(row => (
            <DeckCard key={row.card.id} {...row} featured={featured} list={list} priceSource={priceSource} onDetail={onDetail} onHover={onHover} />
          ))}
        </div>}
      </section>
    )
  }
  return (
    <div className={`${styles.gallery} ${feature ? styles.split : ''} ${list ? styles.list : ''}`} data-size={size.value}>
      {feature && <div className={styles.rail}>
        {section('Commander', true)}
        {keys.length > 2 && <nav className={styles.index} aria-label="Jump to card type">
          <h3>Card types</h3>
          {keys.map(key => {
            const Icon = TYPE_ICONS[key] || DecksIcon
            return <button key={key} onClick={() => jumpTo(key)}>
              <Icon size={15} />{key}
              <i><span style={{ width: `${100 * counts.get(key) / total}%` }} /></i>
              <b>{counts.get(key)}</b>
            </button>
          })}
        </nav>}
      </div>}
      <div className={styles.groups}>{keys.filter(key => !feature || key !== 'Commander').map(key => section(key))}</div>
    </div>
  )
}

export default function FantasyDeckView(props) {
  const { deck, user, loading, error, cards, creator, meta, format, officialLabel, totalCards, value, onDetail,
    renderBoard, section, view, primer, combos, stats, buildDecklist, search, setSearch } = props
  const [tab, setTab] = useState('deck')
  const [dialog, setDialog] = useState(null)
  if (loading || error) return (
    <div className={styles.realm} aria-busy={loading}>
      <TopBar user={user} />
      {error ? <div className={styles.empty}><h1>{error}</h1><Link to="/">Go to DeckLoom</Link></div> :
        <div className={styles.skeleton} role="status"><span className="sr-only">Loading deck</span></div>}
    </div>
  )
  const tabs = [
    ['deck', 'Decklist', CollectionIcon],
    ...(cards.length ? [['stats', 'Stats', StatsIcon], ['combos', 'Combos', LightningIcon]] : []),
    ...(primer ? [['primer', 'Primer', ListIcon]] : []),
    ...(meta.is_public ? [['comments', 'Comments', CommentIcon]] : []),
  ]
  const gallery = view === 'grid' || view === 'text'
  return (
    <div className={styles.realm}>
      <TopBar {...props} />
      <main>
        <ArtBanner cards={cards} meta={meta} onDetail={onDetail}>
          {identity => <>
            <div className={styles.kicker}>
              {identity}{format?.id === 'commander' ? 'Commander' : format?.label || 'Deck'}
              <DeckBracketPill meta={meta} prefix="Bracket " tinted={false} />
            </div>
            <h1>{deck.name}</h1>
            <div className={styles.byline}>
              {creator && <span>By <Link to={`/profile/${encodeURIComponent(creator)}`}>{creator}</Link>
                <OfficialBadge label={officialLabel} />
              </span>}
              <span><DecksIcon size={17} />{totalCards} cards</span>
              {value && <span title="Value of all boards"><CoinsIcon size={17} />{value}</span>}
            </div>
            <div className={styles.actions}>
              <button className={styles.primary} onClick={() => setDialog('copy')} disabled={!cards.length}><CopyIcon />Copy decklist</button>
              {meta.is_public && <>
                <button className={styles.outline} onClick={() => setDialog('share')}><ShareIcon />Share</button>
                <DeckLikeButton deckId={deck.id} user={user} />
              </>}
            </div>
          </>}
        </ArtBanner>
        <div className={styles.nav}>
          <div className={styles.wrap} role="group" aria-label="Deck sections">
            {tabs.map(([id, name, Icon]) => <button key={id} onClick={() => setTab(id)} aria-pressed={tab === id}>
              <Icon size={17} />{name}
            </button>)}
          </div>
        </div>
        <div className={styles.wrap}>
          {tab === 'deck' && (cards.length ? <>
            <DeckToolbar {...props} />
            {search.trim() && <div className={styles.matchCount} role="status">
              {section?.count || 0} matching {section?.count === 1 ? 'card' : 'cards'} <button onClick={() => setSearch('')}>Show all</button>
            </div>}
            {section ? renderBoard(section, gallery ? data => <Gallery {...props} {...data} /> : undefined) :
              <p className={styles.empty}>No cards match this search on this board.</p>}
          </> : <p className={styles.empty}>This deck has no cards yet.</p>)}
          {tab !== 'deck' && <div className={styles.panel}>
            {tab === 'stats' && stats}
            {tab === 'combos' && combos}
            {tab === 'primer' && primer}
            {tab === 'comments' && <DeckComments deckId={deck.id} user={user} />}
          </div>}
        </div>
      </main>
      <GuestCta show={!user} />
      <PublicPageFooter />
      {dialog && <CopyDialog kind={dialog} onClose={() => setDialog(null)} buildDecklist={buildDecklist} />}
    </div>
  )
}
