import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import PublicPageFooter from '../components/PublicPageFooter'
import GuestCta from '../components/GuestCta'
import { useAuth } from '../components/Auth'
import { EmptyState, ErrorBox, SearchInput, Select } from '../components/UI'
import detail from '../components/CardComponents.module.css'
import uiStyles from '../components/UI.module.css'
import { ChevronLeftIcon, ChevronRightIcon, SearchIcon } from '../icons'
import {
  RELEASED_SET_FILTERS,
  fetchReleasedSets,
  fetchUpcomingSets,
  groupSetsByParent,
  groupSetsByYear,
  matchesReleasedFilter,
  searchSets,
  setTypeLabel,
  formatReleaseDate,
  daysUntil,
  countdownLabel,
  todayIso,
} from '../lib/upcomingSets'
import { useWindowScrollMemory } from '../hooks/useWindowScrollMemory'
import styles from './UpcomingSets.module.css'

// Public set index at /sets: the release calendar (default) and, under
// ?tab=released, every released paper set. Every set here links to its own
// full-set page rather than out to Scryfall — see SetSpoiler.jsx.

const TABS = [
  { id: 'upcoming', label: 'Upcoming' },
  { id: 'released', label: 'Released' },
]

function SetSymbol({ set, size = 'md' }) {
  if (!set.icon_svg_uri) return <span className={`${styles.symbol} ${styles[size]}`} aria-hidden="true" />
  return (
    <img
      className={`${styles.symbol} ${styles[size]}`}
      src={set.icon_svg_uri}
      alt=""
      loading="lazy"
      aria-hidden="true"
    />
  )
}

function CardCount({ set, released = false }) {
  // `card_count` is how many printings Scryfall currently holds for the set,
  // which for an unreleased set is exactly what has been revealed so far. The
  // spoiler page counts distinct cards instead, so both numbers are labelled
  // for what they are rather than presented as one figure.
  const plural = set.card_count === 1 ? '' : 's'
  if (released) return <span>{set.card_count} printing{plural}</span>
  if (!set.card_count) return <span className={styles.metaQuiet}>Nothing revealed yet</span>
  return <span>{set.card_count} printing{plural} revealed</span>
}

function SetRow({ set, today, nested = false, released = false }) {
  const days = daysUntil(set.released_at, today)
  return (
    <Link
      to={`/sets/${set.code}`}
      className={nested ? styles.childRow : styles.setRow}
      aria-label={`${set.name} — ${formatReleaseDate(set.released_at)}`}
    >
      <SetSymbol set={set} size={nested ? 'sm' : 'md'} />
      <span className={styles.setCopy}>
        <span className={styles.setName}>{set.name}</span>
        <span className={styles.setMeta}>
          <span>{setTypeLabel(set.set_type)}</span>
          <CardCount set={set} released={released} />
        </span>
      </span>
      <span className={styles.setDates}>
        <span className={styles.setDate}>{formatReleaseDate(set.released_at)}</span>
        {!nested && !released && <span className={styles.countdown}>{countdownLabel(days)}</span>}
      </span>
      <ChevronRightIcon size={12} />
    </Link>
  )
}

function SetSkeleton() {
  return (
    <div className={styles.list}>
      {Array.from({ length: 5 }).map((_, i) => <div key={i} className={styles.rowSkeleton} />)}
    </div>
  )
}

function SetList({ sets, today, released = false }) {
  return (
    <div className={styles.list}>
      {sets.map(set => (
        <article key={set.code} className={styles.setCard}>
          <SetRow set={set} today={today} released={released} />
          {set.children.length > 0 && (
            <div className={styles.children}>
              {set.children.map(child => (
                <SetRow key={child.code} set={child} today={today} released={released} nested />
              ))}
            </div>
          )}
        </article>
      ))}
    </div>
  )
}

function UpcomingTab({ today }) {
  const [sets, setSets] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    fetchUpcomingSets(today)
      .then(list => { if (!cancelled) setSets(list) })
      .catch(() => { if (!cancelled) { setSets([]); setError('Could not load the release calendar. Try again shortly.') } })
    return () => { cancelled = true }
  }, [today])
  // Back from a set page lands where the list was left, once it has rendered.
  useWindowScrollMemory(sets !== null)

  const grouped = sets ? groupSetsByParent(sets) : []

  return (
    <>
      {sets && sets.length > 0 && <p className={styles.tabCount}>{sets.length} announced</p>}
      {error && <ErrorBox>{error}</ErrorBox>}
      {!sets ? <SetSkeleton /> : grouped.length === 0 ? (
        <EmptyState>No sets have been announced yet. Check back after the next preview season.</EmptyState>
      ) : (
        <SetList sets={grouped} today={today} />
      )}
    </>
  )
}

function ReleasedTab({ today }) {
  const [sets, setSets] = useState(null)
  const [error, setError] = useState('')
  // Search and type live in the URL (replaced, not pushed), so Back from a set
  // page returns to the same filtered list the scroll position belongs to.
  const [searchParams, setSearchParams] = useSearchParams()
  const query = searchParams.get('q') || ''
  const typeFilter = searchParams.get('type') || ''
  const setParam = (name, value) => setSearchParams(prev => {
    const params = new URLSearchParams(prev)
    if (value) params.set(name, value)
    else params.delete(name)
    return params
  }, { replace: true })
  const setQuery = value => setParam('q', value)
  const setTypeFilter = value => setParam('type', value)

  useEffect(() => {
    let cancelled = false
    fetchReleasedSets(today)
      .then(list => { if (!cancelled) setSets(list) })
      .catch(() => { if (!cancelled) { setSets([]); setError('Could not load the released sets. Try again shortly.') } })
    return () => { cancelled = true }
  }, [today])
  useWindowScrollMemory(sets !== null)

  // Filter before nesting, so a Commander product whose parent is filtered out
  // still shows on its own instead of vanishing with it.
  const years = useMemo(() => {
    const matching = searchSets(sets || [], query).filter(set => matchesReleasedFilter(set, typeFilter))
    return groupSetsByYear(groupSetsByParent(matching))
  }, [sets, query, typeFilter])
  const shown = years.reduce((n, y) => n + y.sets.reduce((m, s) => m + 1 + s.children.length, 0), 0)

  return (
    <>
      <div className={styles.toolbar}>
        <SearchInput
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Search set name or code"
          className={styles.search}
          wrapClassName={styles.searchWrap}
          leadingIcon={<SearchIcon size={13} />}
        />
        <Select value={typeFilter} onChange={e => setTypeFilter(e.target.value)} title="Set type" className={styles.typeSelect}>
          {RELEASED_SET_FILTERS.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
        </Select>
        {sets && sets.length > 0 && (
          <span className={styles.tabCount}>
            {shown === sets.length ? `${sets.length} sets` : `${shown} of ${sets.length} sets`}
          </span>
        )}
      </div>
      {error && <ErrorBox>{error}</ErrorBox>}
      {!sets ? <SetSkeleton /> : years.length === 0 ? (
        <EmptyState>{sets.length ? 'No released set matches this search.' : 'No released sets to show.'}</EmptyState>
      ) : (
        <div className={styles.years}>
          {years.map(({ year, sets: yearSets }) => (
            <section key={year} aria-label={`Sets released in ${year}`}>
              <h2 className={styles.yearHeading}>{year}</h2>
              <SetList sets={yearSets} today={today} released />
            </section>
          ))}
        </div>
      )}
    </>
  )
}

export default function UpcomingSetsPage() {
  const { user } = useAuth() ?? {}
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = searchParams.get('tab') === 'released' ? 'released' : 'upcoming'
  const tabIndex = TABS.findIndex(t => t.id === tab)
  const today = todayIso()

  const selectTab = (id) => {
    setSearchParams(prev => {
      const params = new URLSearchParams(prev)
      if (id === 'released') params.set('tab', 'released')
      else params.delete('tab')
      // A tab starts unfiltered, as it did when the filters were local state.
      params.delete('q')
      params.delete('type')
      return params
    }, { replace: true })
  }

  return (
    <div className={styles.page}>
      {/* The page sits outside the app shell, and the app menu now links here,
          so it needs its own way back. */}
      <Link to="/" className={styles.back}><ChevronLeftIcon size={12} /> Home</Link>
      <header className={styles.header}>
        <div>
          <div className={styles.eyebrow}>{tab === 'released' ? 'Set archive' : 'Release calendar'}</div>
          <h1 className={styles.title}>{tab === 'released' ? 'Released Sets' : 'Upcoming Sets'}</h1>
          <p className={styles.subtitle}>
            {tab === 'released'
              ? 'Every released Magic set, with its full card list.'
              : 'Every announced Magic set, with the cards spoiled so far.'}
          </p>
        </div>
      </header>

      <div
        className={`${detail.detailTabs} ${styles.tabs}`}
        role="tablist"
        aria-label="Sets"
        style={{ '--tab-index': tabIndex, '--tab-count': TABS.length }}
      >
        {TABS.map(t => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`${detail.detailTab}${tab === t.id ? ` ${detail.detailTabActive}` : ''}`}
            onClick={() => selectTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div key={tab} className={uiStyles.tabSwap} role="tabpanel">
        {tab === 'released' ? <ReleasedTab today={today} /> : <UpcomingTab today={today} />}
      </div>

      <p className={styles.sourceNote}>
        Set and card data from <a href="https://scryfall.com" target="_blank" rel="noopener noreferrer">Scryfall</a>
        {tab === 'released' ? '.' : ', refreshed as previews are revealed.'}
      </p>

      <GuestCta show={!user} />
      <PublicPageFooter />
    </div>
  )
}
