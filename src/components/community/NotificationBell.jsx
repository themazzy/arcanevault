import { DropdownPanel } from '../DropdownMenu'
import { useState, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { clearNotifications, deleteNotification, getMyNotifications, getUnreadNotificationCount, markAllNotificationsRead } from '../../lib/community'
import { MILESTONES } from '../../lib/milestones'
import { ANNOUNCEMENT_BY_ID, withKnownAnnouncements } from '../../lib/announcements'
import { fetchAlertDetails, parseAlertKey } from '../../lib/priceAlerts'
import { useAuth } from '../Auth'
import { useSettings } from '../SettingsContext'
import { BellIcon, CloseIcon } from '../../icons'
import styles from './NotificationBell.module.css'

function groupByDay(notes) {
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const groups = new Map()
  // The RPC returns newest first. Group by local calendar day, including
  // across daylight-saving changes, without reordering within a day.
  for (const note of notes) {
    const date = new Date(note.created_at)
    const key = date.toDateString()
    if (!groups.has(key)) {
      const label = key === today.toDateString() ? 'Today'
        : key === yesterday.toDateString() ? 'Yesterday'
        : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
      groups.set(key, { label, rows: [] })
    }
    groups.get(key).rows.push(note)
  }
  return [...groups.values()]
}

const VERB = {
  like: 'liked',
  comment: 'commented on',
  follow: 'started following you',
  trade_proposal: 'sent you a trade proposal',
  // Covers both an accept/decline and a "we traded" confirmation — the
  // proposals tab shows which, and it keeps one notification type for the
  // whole post-proposal conversation.
  trade_response: 'updated a trade with you',
}

const MILESTONE_BY_ID = new Map(MILESTONES.map(m => [m.id, m]))

function notificationContent(note, move) {
  if (note.type === 'announcement') {
    const release = ANNOUNCEMENT_BY_ID.get(note.milestone_id)
    return { category: 'What’s new', title: release.title, body: release.body }
  }
  if (note.type === 'milestone') {
    const milestone = MILESTONE_BY_ID.get(note.milestone_id)
    return { category: 'Milestone', title: milestone?.label || 'New milestone', body: milestone?.req }
  }
  if (note.type === 'price_alert') {
    const category = 'Price alert'
    if (!move) return { category, title: 'A card in your collection changed in price' }
    const direction = move.delta > 0 ? 'rose' : 'fell'
    const price = (move.currency === 'usd' ? '$' : '€') + move.price_to.toFixed(2)
    return {
      category,
      title: (move.name || 'A card you own') + (move.finish === 'foil' ? ' (foil)' : ''),
      body: `Price ${direction} ${Math.abs(move.pct).toFixed(0)}% to ${price} on ${move.move_date}.`,
    }
  }
  return {
    category: note.type.startsWith('trade_') ? 'Trade' : 'Community',
    title: `${note.actor_name || 'Someone'} ${VERB[note.type] || 'interacted'}`,
    body: note.type !== 'follow' && note.deck_name,
  }
}

export default function NotificationBell() {
  const { user } = useAuth() ?? {}
  return user && <Inbox key={user.id} userId={user.id} />
}

function Inbox({ userId }) {
  const [open, setOpen] = useState(false)
  const [unread, setUnread] = useState(0)
  const [notes, setNotes] = useState(null)
  const [alertDetails, setAlertDetails] = useState(new Map())
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const wrapRef = useRef(null)
  const bellRef = useRef(null)
  const navigate = useNavigate()
  const { nickname } = useSettings()

  useEffect(() => {
    if (open || busy) return
    let cancelled = false
    const refresh = () => getUnreadNotificationCount().then(count => {
      if (!cancelled) setUnread(count)
    }).catch(() => {})
    refresh()
    const timer = setInterval(refresh, 60000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [open, busy])

  useEffect(() => {
    if (!open) return
    const onDown = e => { if (!wrapRef.current?.contains(e.target)) setOpen(false) }
    const onKey = e => {
      if (e.key === 'Escape') {
        setOpen(false)
        bellRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    getMyNotifications(30).then(all => {
      if (cancelled) return
      const rows = withKnownAnnouncements(all)
      setNotes(rows)
      const keys = rows.filter(r => r.type === 'price_alert').map(r => r.milestone_id)
      if (keys.length) fetchAlertDetails(keys).then(details => {
        if (!cancelled) setAlertDetails(details)
      }).catch(() => {})
      // A new row may arrive between badge polls. Mark only after a successful load.
      if (all.some(n => !n.read)) {
        markAllNotificationsRead().then(() => {
          if (!cancelled) setUnread(0)
        }).catch(() => { if (!cancelled) setError('Couldn’t mark notifications as read.') })
      } else setUnread(0)
    }).catch(() => {
      if (!cancelled) setError('Couldn’t load notifications. Reopen the inbox to try again.')
    })
    return () => { cancelled = true }
  }, [open])

  const toggle = () => {
    setConfirming(false)
    setError('')
    setNotes(null)
    setOpen(!open)
  }

  const dismiss = async id => {
    setConfirming(false)
    setBusy(true)
    setError('')
    try {
      if (id) {
        await deleteNotification(userId, id)
        setNotes(prev => prev?.filter(n => n.id !== id))
      } else {
        await clearNotifications(userId)
        setNotes([])
        setUnread(0)
        setAlertDetails(new Map())
      }
    } catch {
      setError(id ? 'Couldn’t dismiss this notification. Try again.' : 'Couldn’t clear notifications. Try again.')
    } finally {
      setBusy(false)
    }
  }

  const go = (n) => {
    setOpen(false)
    if (n.type === 'price_alert') {
      // Straight to the card that moved, so the alert is actionable.
      const parsed = parseAlertKey(n.milestone_id)
      if (parsed) navigate(`/collection?card=${parsed.scryfall_id}&foil=${parsed.finish === 'foil' ? 1 : 0}`)
    } else if (n.type === 'announcement') {
      // Straight to the feature being announced — an announcement nobody can
      // act on is just noise.
      const announcement = ANNOUNCEMENT_BY_ID.get(n.milestone_id)
      if (announcement?.href) navigate(announcement.href)
    } else if (n.type === 'milestone') {
      // The milestones block lives on the owner's own profile.
      navigate(nickname ? `/profile/${encodeURIComponent(nickname)}` : '/stats')
    } else if (n.type === 'trade_proposal' || n.type === 'trade_response') {
      navigate('/trading?tab=proposals')
    } else if (n.type === 'follow') {
      if (n.actor_name) navigate(`/profile/${encodeURIComponent(n.actor_name)}`)
    } else if (n.deck_id) {
      navigate(`/d/${n.deck_id}`)
    }
  }

  return (
    <div className={styles.wrap} ref={wrapRef}>
      <button ref={bellRef} type="button" className={styles.bell} onClick={toggle}
        aria-label="Notifications" aria-expanded={open} title="Notifications" disabled={!open && busy}>
        <BellIcon size={16} />
        {unread > 0 && <span className={styles.badge}>{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && (
        <DropdownPanel className={styles.dropdown} role="region" aria-label="Notifications">
          <div className={styles.head}>
            <h2>Notifications</h2>
            {!!notes?.length && (
              <div className={styles.actions}>
                {confirming && <button type="button" onClick={() => setConfirming(false)}>Cancel</button>}
                <button type="button" className={confirming ? styles.armed : undefined} disabled={busy}
                  onClick={() => confirming ? dismiss() : setConfirming(true)}>
                  {confirming ? 'Confirm clear' : 'Clear all'}
                </button>
              </div>
            )}
          </div>
          {error && <div role="alert" className={styles.error}>{error}</div>}
          {!error && !notes && <div role="status" className={styles.empty}>Loading…</div>}
          {notes?.length === 0 && <div className={styles.empty}>No notifications</div>}
          {!!notes?.length && (
            <div className={styles.list}>
              {groupByDay(notes).map(({ label, rows }) => (
                <section key={label}>
                  <h3 className={styles.day}>{label}</h3>
                  <ul>
                    {rows.map(n => {
                      const { category, title, body } = notificationContent(n, alertDetails.get(n.milestone_id))
                      return (
                        <li key={n.id} className={styles.row}>
                          <button type="button" className={styles.item} onClick={() => go(n)}>
                            <span className={styles.meta}>
                              {!n.read && <span className={styles.dot} role="img" aria-label="Unread" />}
                              {category}
                              <time dateTime={n.created_at}>
                                {new Date(n.created_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
                              </time>
                            </span>
                            <strong>{title}</strong>
                            {body && <span className={styles.body}>{body}</span>}
                          </button>
                          <button type="button" className={styles.dismiss} disabled={busy}
                            onClick={() => dismiss(n.id)} aria-label={`Dismiss ${title}`} title="Dismiss">
                            <CloseIcon size={12} />
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </DropdownPanel>
      )}
    </div>
  )
}
