/**
 * The bell looks up release copy by a stable key. A broadcast is inserted
 * once for all current accounts after deployment. Other releases are
 * delivered by AnnouncementWatcher on sign-in, gated by the release date.
 * Both paths share the database's per-account delivery history.
 */
export const ANNOUNCEMENTS = [
  {
    id: 'announce:set-previews',
    since: '2027-01-01',
    title: 'Set previews for every set',
    body: 'Every released set now has a full card list, not just upcoming ones. Open Sets from the menu, or tap the set name in any card’s details to see the whole set.',
    href: '/sets?tab=released',
  },
  {
    id: 'announce:scanner-android-beta',
    since: '2026-12-31',
    title: 'A sharper scanner, and DeckLoom for Android',
    body: 'Card scanner improvements: scanning algorithm now finds the exact printing more often and copes better with sleeves, glare, tilted cards, uneven stacks and upside down cards. On Android, get the beta app from the menu. On iPhone, tap Share in Safari and choose Add to Home Screen.',
    href: '/scanner',
  },
  {
    id: 'announce:commander-brackets-tune-up',
    since: '2026-12-16',
    broadcast: true,
    title: 'Commander Brackets and Tune Up',
    body: 'Check your deck’s estimate under the December bracket rules. Open a Commander deck and choose Tune Deck to compare swaps for your target bracket and budget.',
    href: '/builder',
  },
]

export const ANNOUNCEMENT_BY_ID = new Map(ANNOUNCEMENTS.map(a => [a.id, a]))

/**
 * Hide announcement rows whose entry no longer exists.
 *
 * A row is recorded per account, so it outlives the release it describes. Two
 * ways an orphan appears: the rows already delivered when a feature is
 * withdrawn, and the new ones a client keeps writing for as long as its service
 * worker still serves the previous bundle (~20 min after a deploy — this
 * happened on 2026-09-18, 13 minutes after the price-chart removal shipped).
 *
 * The bell fell back to a bare "What's new" with no body and no destination for
 * those, so dropping them is the difference between a withdrawn feature being
 * invisible and it being a broken row. Every other type passes through
 * untouched — only announcements carry copy that lives in the bundle.
 */
export function withKnownAnnouncements(rows) {
  return (rows || []).filter(n => n.type !== 'announcement' || ANNOUNCEMENT_BY_ID.has(n.milestone_id))
}

/**
 * Which announcements this account should be shown.
 *
 * `existing` is the set of ids already recorded, so this stays correct when the
 * list grows: a user who has seen one announcement still gets the next.
 *
 * `list` exists only so the tests can exercise the release gating against a
 * fixture. ANNOUNCEMENTS is legitimately empty between features, and the rules
 * below are subtle enough that they should stay covered while it is.
 */
export function pendingAnnouncements(existingIds, accountCreatedAt, now = new Date(), list = ANNOUNCEMENTS) {
  const seen = existingIds instanceof Set ? existingIds : new Set(existingIds || [])
  const created = accountCreatedAt ? Date.parse(accountCreatedAt) : null

  return list.filter(a => {
    if (a.broadcast || seen.has(a.id)) return false
    const releasedAt = Date.parse(`${a.since}T00:00:00Z`)
    // Not yet released — lets an entry be merged ahead of its ship date.
    if (Number.isFinite(releasedAt) && releasedAt > now.getTime()) return false
    // Account predates the feature, or we cannot tell. An unreadable created_at
    // is a data anomaly, and showing one extra notification is a far smaller
    // cost than silently never announcing anything to that account.
    if (!Number.isFinite(created) || !Number.isFinite(releasedAt)) return true
    return created < releasedAt
  })
}
