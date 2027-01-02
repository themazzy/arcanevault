import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CloseIcon } from '../icons'
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Button, ConfirmModal, Input, Modal, SectionHeader, Select as UISelect } from '../components/UI'
import { useAuth } from '../components/Auth'
import { sb } from '../lib/supabase'
import { isCurrentUserAdmin } from '../lib/admin'
import { sanitizeHtml } from '../lib/sanitizeHtml'
import styles from './Admin.module.css'

const STATUS_OPTIONS = ['pending', 'in_review', 'completed', 'rejected']
const ADMIN_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'traffic', label: 'Traffic' },
  { id: 'android', label: 'Android App' },
  { id: 'feedback', label: 'Feedback' },
  { id: 'users', label: 'Users' },
  { id: 'deletions', label: 'Deletions' },
  { id: 'content', label: 'Content' },
]

async function setPremiumForUser(userId, grant) {
  await updateUserSettingsAsAdmin(userId, { premium: grant })
}

async function loadResolvedFeedbackIds() {
  const { data } = await sb.from('app_config').select('value').eq('key', 'feedback_resolved').maybeSingle()
  return Array.isArray(data?.value) ? data.value : []
}

async function setFeedbackResolved(resolvedIds) {
  await sb.from('app_config').upsert(
    { key: 'feedback_resolved', value: resolvedIds, updated_at: new Date().toISOString() },
    { onConflict: 'key' }
  )
}

function FeedbackSection() {
  const [items, setItems] = useState([])
  const [attachmentsByFeedbackId, setAttachmentsByFeedbackId] = useState({})
  const [resolvedIds, setResolvedIds] = useState([])
  const [loading, setLoading] = useState(true)
  const [typeFilter, setTypeFilter] = useState('all')
  const [showResolved, setShowResolved] = useState(false)
  const [busy, setBusy] = useState(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState(null)
  const [previewAttachment, setPreviewAttachment] = useState(null)

  const load = async () => {
    setLoading(true)
    const [{ data }, resolved] = await Promise.all([
      sb.from('feedback').select('*').order('created_at', { ascending: false }),
      loadResolvedFeedbackIds(),
    ])
    const feedbackItems = data || []
    setItems(feedbackItems)
    setResolvedIds(resolved)
    await loadAttachments(feedbackItems)
    setLoading(false)
  }

  const loadAttachments = async (feedbackItems) => {
    const feedbackIds = feedbackItems.map(item => item.id).filter(Boolean)
    if (!feedbackIds.length) {
      setAttachmentsByFeedbackId({})
      return
    }

    const { data: attachmentRows, error } = await sb
      .from('feedback_attachments')
      .select('id,feedback_id,file_key,file_name,mime_type,file_size,uploaded_at')
      .in('feedback_id', feedbackIds)
      .order('uploaded_at', { ascending: true })

    if (error || !attachmentRows?.length) {
      setAttachmentsByFeedbackId({})
      return
    }

    const signedRows = await Promise.all(attachmentRows.map(async (attachment) => {
      const { data: signed } = await sb.storage
        .from('assets')
        .createSignedUrl(attachment.file_key, 60 * 60)
      return { ...attachment, url: signed?.signedUrl || '' }
    }))

    setAttachmentsByFeedbackId(signedRows.reduce((acc, attachment) => {
      if (!acc[attachment.feedback_id]) acc[attachment.feedback_id] = []
      acc[attachment.feedback_id].push(attachment)
      return acc
    }, {}))
  }

  // `load` is a plain async fn recreated each render — listing it would refetch
  // forever. Mount-only is the intent.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only, see above
  useEffect(() => { load() }, [])

  const markResolved = async (id) => {
    setBusy(id)
    const next = [...new Set([...resolvedIds, id])]
    await setFeedbackResolved(next)
    setResolvedIds(next)
    setBusy(null)
  }

  const markUnresolved = async (id) => {
    setBusy(id)
    const next = resolvedIds.filter(r => r !== id)
    await setFeedbackResolved(next)
    setResolvedIds(next)
    setBusy(null)
  }

  const deleteFeedback = async (id) => {
    setBusy(id)
    await sb.from('feedback').delete().eq('id', id)
    setItems(prev => prev.filter(item => item.id !== id))
    setResolvedIds(prev => prev.filter(r => r !== id))
    setBusy(null)
    setConfirmDeleteId(null)
  }

  const filtered = items.filter(item => {
    if (typeFilter !== 'all' && item.type !== typeFilter) return false
    const isResolved = resolvedIds.includes(item.id)
    if (!showResolved && isResolved) return false
    return true
  })

  return (
    <div className={styles.sectionBlock}>
      <div className={styles.sectionTitleRow}>
        <div>
          <div className={styles.sectionTitle}>Feedback Queue</div>
          <div className={styles.panelSub}>{items.length} total · {resolvedIds.length} resolved</div>
        </div>
        <div className={styles.heroActions}>
          <Button size="sm" onClick={load}>Refresh</Button>
        </div>
      </div>

      <div className={styles.filters} style={{ marginBottom: 8 }}>
        <UISelect value={typeFilter} onChange={e => setTypeFilter(e.target.value)} title="Type filter">
          <option value="all">All types</option>
          <option value="bug">Bug reports</option>
          <option value="feature">Feature requests</option>
        </UISelect>
        <label className={styles.resolvedToggleLabel}>
          <input type="checkbox" checked={showResolved} onChange={e => setShowResolved(e.target.checked)} />
          Show resolved
        </label>
      </div>

      {loading ? (
        <div className={styles.emptyState}>Loading feedback...</div>
      ) : filtered.length === 0 ? (
        <div className={styles.emptyState}>No feedback matches the current filters.</div>
      ) : (
        <div className={styles.feedbackList}>
          {filtered.map(item => {
            const isResolved = resolvedIds.includes(item.id)
            return (
              <div key={item.id} className={`${styles.feedbackItem}${isResolved ? ' ' + styles.feedbackItemResolved : ''}`}>
                <div className={styles.feedbackTop}>
                  <span className={`${styles.badge} ${item.type === 'bug' ? styles.badgePending : styles.badgeReview}`}>
                    {item.type}
                  </span>
                  {isResolved && <span className={`${styles.badge} ${styles.badgeCompleted}`}>done</span>}
                  <span className={styles.activityMeta}>{formatDate(item.created_at)}</span>
                </div>
                <div className={styles.feedbackBody}>{item.description}</div>
                {item.contact && (
                  <div className={styles.activityMeta}>Contact: {item.contact}</div>
                )}
                {(attachmentsByFeedbackId[item.id] || []).length ? (
                  <div className={styles.attachmentStrip}>
                    {attachmentsByFeedbackId[item.id].map((attachment) => (
                      <button
                        key={attachment.id}
                        type="button"
                        className={styles.attachmentThumb}
                        onClick={() => setPreviewAttachment(attachment)}
                        title={attachment.file_name || 'Open screenshot'}
                      >
                        {attachment.url ? (
                          <img src={attachment.url} alt={attachment.file_name || 'Feedback screenshot'} loading="lazy" />
                        ) : (
                          <span>Unavailable</span>
                        )}
                      </button>
                    ))}
                  </div>
                ) : null}
                <div className={styles.feedbackActions}>
                  {isResolved ? (
                    <Button size="sm" onClick={() => markUnresolved(item.id)} disabled={busy === item.id}>
                      {busy === item.id ? '...' : 'Mark Open'}
                    </Button>
                  ) : (
                    <Button size="sm" variant="secondary" onClick={() => markResolved(item.id)} disabled={busy === item.id}>
                      {busy === item.id ? '...' : 'Mark Done'}
                    </Button>
                  )}
                  <Button size="sm" variant="danger" onClick={() => setConfirmDeleteId(item.id)} disabled={busy === item.id}>
                    Delete
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {previewAttachment ? (
        <div
          className={styles.screenshotOverlay}
          role="dialog"
          aria-modal="true"
          aria-label="Feedback screenshot preview"
          onClick={() => setPreviewAttachment(null)}
        >
          <button
            type="button"
            className={styles.screenshotClose}
            onClick={() => setPreviewAttachment(null)}
          >
            Close
          </button>
          <img
            className={styles.screenshotPreview}
            src={previewAttachment.url}
            alt={previewAttachment.file_name || 'Feedback screenshot'}
            onClick={e => e.stopPropagation()}
          />
        </div>
      ) : null}

      {confirmDeleteId != null && (
        <ConfirmModal
          title="Delete feedback?"
          message="This permanently deletes the feedback entry and cannot be undone."
          confirmLabel="Delete"
          busy={busy === confirmDeleteId}
          onConfirm={() => deleteFeedback(confirmDeleteId)}
          onClose={() => setConfirmDeleteId(null)}
        />
      )}
    </div>
  )
}

function formatDate(ts) {
  if (!ts) return '-'
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleString()
}

function formatAge(ts) {
  if (!ts) return '-'
  const diff = Date.now() - new Date(ts).getTime()
  if (diff < 60000) return 'just now'
  if (diff < 3600000) return `${Math.round(diff / 60000)}m`
  if (diff < 86400000) return `${Math.round(diff / 3600000)}h`
  return `${Math.round(diff / 86400000)}d`
}

function statusClass(status) {
  if (status === 'completed') return styles.badgeCompleted
  if (status === 'rejected') return styles.badgeRejected
  if (status === 'in_review') return styles.badgeReview
  return styles.badgePending
}

function eventLabel(type) {
  if (type === 'execution_started') return 'execution started'
  if (type === 'execution_completed') return 'execution completed'
  if (type === 'execution_failed') return 'execution failed'
  if (type === 'status_changed') return 'status changed'
  return 'requested'
}

function alertClass(severity) {
  if (severity === 'danger') return styles.alertDanger
  if (severity === 'warning') return styles.alertWarning
  if (severity === 'success') return styles.alertSuccess
  return styles.alertInfo
}

async function countRows(table, queryBuilder) {
  const query = queryBuilder(
    sb.from(table).select('*', { count: 'exact', head: true })
  )
  const { count, error } = await query
  if (error) throw error
  return count || 0
}

async function loadImpactSummary(request) {
  if (!request) return null
  const userId = request.user_id || null
  const userEmail = request.user_email || null

  const summary = {
    cards: 0,
    folders: 0,
    folder_cards: 0,
    deck_cards: 0,
    deck_allocations: 0,
    list_items: 0,
    game_results: 0,
    feedback: 0,
    feedback_attachments: 0,
  }

  if (userId) {
    summary.cards = await countRows('cards', q => q.eq('user_id', userId))
    summary.folders = await countRows('folders', q => q.eq('user_id', userId))
    summary.deck_cards = await countRows('deck_cards', q => q.eq('user_id', userId))
    summary.deck_allocations = await countRows('deck_allocations', q => q.eq('user_id', userId))
    summary.list_items = await countRows('list_items', q => q.eq('user_id', userId))
    summary.game_results = await countRows('game_results', q => q.eq('user_id', userId))
  }

  if (summary.folders > 0 && userId) {
    const { data: folderIds, error: folderErr } = await sb
      .from('folders')
      .select('id')
      .eq('user_id', userId)
    if (folderErr) throw folderErr
    const ids = (folderIds || []).map(row => row.id)
    if (ids.length) {
      summary.folder_cards = await countRows('folder_cards', q => q.in('folder_id', ids))
    }
  }

  if (userId && userEmail) {
    summary.feedback = await countRows('feedback', q => q.or(`user_id.eq.${userId},user_email.eq.${userEmail}`))
    summary.feedback_attachments = await countRows('feedback_attachments', q => q.or(`user_id.eq.${userId},user_email.eq.${userEmail}`))
  } else if (userId) {
    summary.feedback = await countRows('feedback', q => q.eq('user_id', userId))
    summary.feedback_attachments = await countRows('feedback_attachments', q => q.eq('user_id', userId))
  } else if (userEmail) {
    summary.feedback = await countRows('feedback', q => q.eq('user_email', userEmail))
    summary.feedback_attachments = await countRows('feedback_attachments', q => q.eq('user_email', userEmail))
  }

  return summary
}

async function getFunctionAuthHeaders() {
  const { data, error } = await sb.auth.getSession()
  const apiKey = import.meta.env.VITE_SUPABASE_ANON_KEY
  if (error) return apiKey ? { apikey: apiKey } : {}
  const token = data.session?.access_token
  const headers = {}
  if (apiKey) headers.apikey = apiKey
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

async function getFunctionErrorMessage(error, fallback) {
  try {
    const response = error?.context
    if (response && typeof response.json === 'function') {
      const body = await response.clone().json()
      return body?.details || body?.error || error?.message || fallback
    }
  } catch {}
  return error?.message || fallback
}

async function updateUserSettingsAsAdmin(userId, patch) {
  const headers = await getFunctionAuthHeaders()
  const { data, error } = await sb.functions.invoke('admin-update-user-settings', {
    body: { user_id: userId, patch },
    headers,
  })
  if (error) throw new Error(await getFunctionErrorMessage(error, 'Could not update user settings.'))
  if (data?.error) throw new Error(data.details || data.error)
  return data?.settings || null
}

// ── Changelog Editor ─────────────────────────────────────────────────────────
const CL_DEFAULT = [
  {
    version: 'Apr 2, 2026',
    label: 'Latest',
    updates: [
      'Collection decks are more reliable — adding, removing, and moving cards between decks works correctly',
      'When building a deck, you can now pick which printing or foil version of a card to use from your collection',
      'Deck Builder got a cleaner layout on mobile with better card images and improved tabs',
    ],
  },
]

let _bulletSeq = 0
const newBulletId = () => `b${++_bulletSeq}`

function normEntry(e) {
  const updates = e.updates || []
  return {
    version: e.version || '',
    label: e.label || '',
    updates: [...updates],
    _ids: updates.map(() => newBulletId()),
  }
}

function BulletEditor({ initialHtml, onChange, onRemove }) {
  const ref = useRef(null)
  const initRef = useRef(initialHtml)

  useEffect(() => {
    if (ref.current) ref.current.innerHTML = sanitizeHtml(initRef.current)
  }, [])

  const exec = (cmd, val) => {
    ref.current?.focus()
    // execCommand is deprecated but has no viable replacement for inline rich-text editing
    document.execCommand(cmd, false, val ?? null)
    if (ref.current) onChange(sanitizeHtml(ref.current.innerHTML))
  }

  return (
    <div className={styles.bulletRow}>
      <div className={styles.rtToolbar}>
        <button
          type="button"
          className={`${styles.rtBtn} ${styles.rtBold}`}
          onMouseDown={e => { e.preventDefault(); exec('bold') }}
          title="Bold"
        >B</button>
        <button
          type="button"
          className={`${styles.rtBtn} ${styles.rtItalic}`}
          onMouseDown={e => { e.preventDefault(); exec('italic') }}
          title="Italic"
        >I</button>
        <select
          className={styles.rtSelect}
          defaultValue=""
          onChange={e => { if (e.target.value) exec('fontSize', e.target.value); e.target.value = '' }}
          title="Font size"
        >
          <option value="" disabled>Size</option>
          <option value="2">Small</option>
          <option value="3">Normal</option>
          <option value="4">Large</option>
          <option value="5">XL</option>
        </select>
        <input
          type="color"
          className={styles.rtColor}
          defaultValue="#c9a84c"
          onChange={e => exec('foreColor', e.target.value)}
          title="Text color"
        />
        <button
          type="button"
          className={`${styles.rtBtn} ${styles.rtReset}`}
          onMouseDown={e => { e.preventDefault(); exec('removeFormat') }}
          title="Clear formatting"
        ><CloseIcon size={13} /></button>
      </div>
      <div
        ref={ref}
        contentEditable
        suppressContentEditableWarning
        onInput={() => ref.current && onChange(sanitizeHtml(ref.current.innerHTML))}
        className={styles.bulletEditable}
      />
      <button
        type="button"
        className={styles.bulletRemove}
        onClick={onRemove}
        title="Remove bullet"
      ><CloseIcon size={13} /></button>
    </div>
  )
}

function ChangelogEditorSection() {
  const [entries, setEntries] = useState([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving]   = useState(false)
  const [status, setStatus]   = useState(null)

  useEffect(() => {
    async function load() {
      const { data, error } = await sb.from('app_config').select('value').eq('key', 'changelog').maybeSingle()
      const source = (!error && Array.isArray(data?.value) && data.value.length) ? data.value : CL_DEFAULT
      setEntries(source.map(normEntry))
      setLoading(false)
    }
    load()
  }, [])

  const addEntry = () =>
    setEntries(prev => [{ version: '', label: '', updates: [''], _ids: [newBulletId()] }, ...prev])

  const removeEntry = idx =>
    setEntries(prev => prev.filter((_, i) => i !== idx))

  const updateField = (idx, field, value) =>
    setEntries(prev => prev.map((e, i) => i === idx ? { ...e, [field]: value } : e))

  const addBullet = (entryIdx) =>
    setEntries(prev => prev.map((e, i) => i !== entryIdx ? e : {
      ...e,
      updates: [...e.updates, ''],
      _ids: [...e._ids, newBulletId()],
    }))

  const removeBullet = (entryIdx, bulletIdx) =>
    setEntries(prev => prev.map((e, i) => i !== entryIdx ? e : {
      ...e,
      updates: e.updates.filter((_, j) => j !== bulletIdx),
      _ids: e._ids.filter((_, j) => j !== bulletIdx),
    }))

  const updateBullet = (entryIdx, bulletIdx, html) =>
    setEntries(prev => prev.map((e, i) => i !== entryIdx ? e : {
      ...e,
      updates: e.updates.map((u, j) => j === bulletIdx ? html : u),
    }))

  const save = async () => {
    setSaving(true)
    setStatus(null)
    const toSave = entries.map(({ _ids, ...e }) => e)
    const { error } = await sb.from('app_config').upsert(
      { key: 'changelog', value: toSave, updated_at: new Date().toISOString() },
      { onConflict: 'key' }
    )
    setStatus(error ? 'error' : 'saved')
    if (!error) localStorage.removeItem('av_changelog_data')
    setSaving(false)
  }

  return (
    <div className={styles.sectionBlock}>
      <div className={styles.sectionTitleRow}>
        <div>
          <div className={styles.sectionTitle}>Changelog</div>
          <div className={styles.panelSub}>Controls the "What's New" banner on the home page</div>
        </div>
        <div className={styles.heroActions}>
          <Button size="sm" onClick={addEntry}>+ Entry</Button>
          <Button size="sm" onClick={save} disabled={saving || loading}>
            {saving ? 'Saving…' : 'Publish'}
          </Button>
        </div>
      </div>

      {status === 'saved' && (
        <div className={`${styles.alertCard} ${styles.alertSuccess}`}>
          <div className={styles.alertMessage}>Published — home page updates within an hour or on next refresh.</div>
        </div>
      )}
      {status === 'error' && (
        <div className={`${styles.alertCard} ${styles.alertDanger}`}>
          <div className={styles.alertMessage}>Save failed — check your connection or Supabase RLS policy.</div>
        </div>
      )}

      {loading ? (
        <div className={styles.emptyState}>Loading changelog…</div>
      ) : (
        <div className={styles.clEditorList}>
          {entries.length === 0 && (
            <div className={styles.hint}>No entries yet. Click "+ Entry" to add one.</div>
          )}
          {entries.map((entry, idx) => (
            <div key={idx} className={styles.clEditorEntry}>
              <div className={styles.clEditorEntryTop}>
                <div className={styles.clEditorRow}>
                  <div className={styles.clEditorField}>
                    <label className={styles.clEditorLabel}>Date shown</label>
                    <input
                      className={styles.clEditorInput}
                      value={entry.version}
                      onChange={e => updateField(idx, 'version', e.target.value)}
                      placeholder="e.g. Apr 2, 2026"
                    />
                  </div>
                  <div className={styles.clEditorField}>
                    <label className={styles.clEditorLabel}>Badge label</label>
                    <input
                      className={styles.clEditorInput}
                      value={entry.label}
                      onChange={e => updateField(idx, 'label', e.target.value)}
                      placeholder="e.g. Latest"
                    />
                  </div>
                </div>
                <button
                  type="button"
                  className={styles.clEditorRemove}
                  onClick={() => removeEntry(idx)}
                  title="Remove this entry"
                ><CloseIcon size={13} /></button>
              </div>
              <div className={styles.clBulletList}>
                <label className={styles.clEditorLabel} style={{ marginTop: 10 }}>Bullets</label>
                {entry.updates.map((html, bIdx) => (
                  <BulletEditor
                    key={entry._ids[bIdx]}
                    initialHtml={html}
                    onChange={h => updateBullet(idx, bIdx, h)}
                    onRemove={() => removeBullet(idx, bIdx)}
                  />
                ))}
                <button type="button" className={styles.clAddBullet} onClick={() => addBullet(idx)}>
                  + bullet
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const SETTINGS_FIELDS = [
  { key: 'premium',          label: 'Premium',           type: 'boolean', highlight: true },
  { key: 'theme',            label: 'Theme',             type: 'select',  options: ['shadow','shadow_light','azorius','dimir','rakdos','gruul','selesnya','orzhov','izzet','golgari','boros','simic','archive_dark','archive_light'] },
  { key: 'oled_mode',        label: 'OLED Mode',         type: 'boolean' },
  { key: 'higher_contrast',  label: 'Higher Contrast',   type: 'boolean' },
  { key: 'reduce_motion',    label: 'Reduce Motion',     type: 'boolean' },
  { key: 'body_font',        label: 'Body Font',         type: 'select',  options: ['serif','sans'] },
  { key: 'font_size',        label: 'Font Size',         type: 'number' },
  { key: 'font_weight',      label: 'Font Weight',       type: 'number' },
  { key: 'card_name_size',   label: 'Card Name Size',    type: 'select',  options: ['compact','default','large'] },
  { key: 'grid_density',     label: 'Grid Density',      type: 'select',  options: ['cozy','comfortable','compact'] },
  { key: 'price_source',     label: 'Price Source',      type: 'text' },
  { key: 'show_price',       label: 'Show Price',        type: 'boolean' },
  { key: 'default_sort',     label: 'Default Sort (collection)', type: 'text' },
  { key: 'deckbuilder_sort', label: 'Deckbuilder Sort',  type: 'text' },
  { key: 'default_grouping', label: 'Deckbuilder Grouping', type: 'select', options: ['category','type','none'] },
  { key: 'binder_sort',      label: 'Binder Sort',       type: 'text' },
  { key: 'deck_sort',        label: 'Deck Sort',         type: 'text' },
  { key: 'list_sort',        label: 'List Sort',         type: 'text' },
  { key: 'nickname',         label: 'Nickname',          type: 'text' },
  { key: 'anonymize_email',  label: 'Anonymize Email',   type: 'boolean' },
  { key: 'keep_screen_awake',label: 'Keep Screen Awake', type: 'boolean' },
  { key: 'show_sync_errors', label: 'Show Sync Errors',  type: 'boolean' },
]

function UserSettingsEditor({ userId, settings, onSaved }) {
  const [draft, setDraft] = useState(null)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState(null)

  useEffect(() => {
    setDraft(settings ? { ...settings } : null)
    setStatus(null)
  }, [userId, settings])

  if (!draft) return <div className={styles.hint}>This user has no synced user_settings row yet.</div>

  const set = (key, value) => setDraft(prev => ({ ...prev, [key]: value }))

  const save = async () => {
    setSaving(true)
    setStatus(null)
    const editable = SETTINGS_FIELDS.reduce((acc, field) => {
      acc[field.key] = draft[field.key]
      return acc
    }, {})

    try {
      await updateUserSettingsAsAdmin(userId, editable)
      setStatus({ ok: true, msg: 'Saved' })
      onSaved?.()
    } catch (error) {
      setStatus({ ok: false, msg: error.message || 'Could not save settings.' })
    } finally {
      setSaving(false)
    }
  }

  const isDirty = JSON.stringify(draft) !== JSON.stringify(settings)

  return (
    <div className={styles.settingsEditor}>
      <div className={styles.settingsEditorGrid}>
        {SETTINGS_FIELDS.map(({ key, label, type, options, highlight }) => {
          const value = draft[key]
          return (
            <div key={key} className={`${styles.settingsEditorRow}${highlight ? ' ' + styles.settingsEditorRowHighlight : ''}`}>
              <div className={styles.settingsEditorLabel}>{label}</div>
              <div className={styles.settingsEditorControl}>
                {type === 'boolean' ? (
                  <button
                    type="button"
                    className={`${styles.seToggle}${value ? ' ' + styles.seToggleOn : ''}`}
                    onClick={() => set(key, !value)}
                  >
                    <span className={styles.seToggleKnob} />
                  </button>
                ) : type === 'select' ? (
                  <UISelect
                    className={styles.seSelect}
                    value={value ?? ''}
                    onChange={e => set(key, e.target.value)}
                    title={label}
                  >
                    {options.map(o => <option key={o} value={o}>{o}</option>)}
                  </UISelect>
                ) : type === 'number' ? (
                  <input
                    type="number"
                    className={styles.seInput}
                    value={value ?? ''}
                    onChange={e => set(key, Number(e.target.value))}
                  />
                ) : (
                  <input
                    type="text"
                    className={styles.seInput}
                    value={value ?? ''}
                    onChange={e => set(key, e.target.value)}
                  />
                )}
              </div>
            </div>
          )
        })}
      </div>

      <div className={styles.settingsEditorFooter}>
        {status && (
          <span className={status.ok ? styles.seStatusOk : styles.seStatusErr}>{status.msg}</span>
        )}
        <Button size="sm" onClick={save} disabled={saving || !isDirty}>
          {saving ? 'Saving…' : 'Save Changes'}
        </Button>
      </div>
    </div>
  )
}

// ── Traffic ──────────────────────────────────────────────────────────────────

const TRAFFIC_RANGES = [7, 30, 60]
const TRAFFIC_ACCENT = '#c9a84c'

function formatCount(n) {
  const value = Number(n) || 0
  if (value >= 1000000) return `${(value / 1000000).toFixed(1)}M`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  return String(Math.round(value))
}

function formatPct(n) {
  return n == null ? '—' : `${n}%`
}

function formatBytes(n) {
  const value = Number(n) || 0
  if (value >= 1e12) return `${(value / 1e12).toFixed(1)} TB`
  if (value >= 1e9) return `${(value / 1e9).toFixed(1)} GB`
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)} MB`
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)} KB`
  return `${Math.round(value)} B`
}

// One measure per chart, always. Zone requests and beacon page views differ by
// an order of magnitude, so plotting them together would need a second y-axis —
// which makes the two lines' relative heights meaningless.
function TrafficChart({ data, dataKey, label, gradientId }) {
  if (!data?.length) {
    return <div className={styles.emptyInline}>Nothing recorded in this range yet.</div>
  }
  return (
    <ResponsiveContainer width="100%" height={160}>
      <AreaChart data={data} margin={{ top: 6, right: 6, left: 0, bottom: 0 }}>
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={TRAFFIC_ACCENT} stopOpacity={0.35} />
            <stop offset="100%" stopColor={TRAFFIC_ACCENT} stopOpacity={0.02} />
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke="rgba(128,128,128,0.12)" vertical={false} />
        <XAxis
          dataKey="date"
          tick={{ fontSize: 10, fill: 'var(--text-faint)' }}
          tickFormatter={d => String(d).slice(5)}
          minTickGap={28}
        />
        <YAxis
          tick={{ fontSize: 10, fill: 'var(--text-faint)' }}
          tickFormatter={formatCount}
          width={44}
          domain={[0, 'auto']}
        />
        <Tooltip
          formatter={value => [Number(value).toLocaleString(), label]}
          labelStyle={{ color: 'var(--text-dim)' }}
          contentStyle={{
            background: 'var(--bg2)',
            border: '1px solid var(--border)',
            borderRadius: 8,
            fontSize: 12,
          }}
        />
        <Area
          type="monotone"
          dataKey={dataKey}
          stroke={TRAFFIC_ACCENT}
          strokeWidth={2}
          fill={`url(#${gradientId})`}
        />
      </AreaChart>
    </ResponsiveContainer>
  )
}

// Magnitude comparison across labelled rows. Colour carries no identity here —
// the label does — so every bar takes the same accent rather than a hue cycle.
function TrafficRanks({ rows, valueKey = 'page_views', emptyLabel }) {
  if (!rows?.length) return <div className={styles.emptyInline}>{emptyLabel}</div>
  const max = Math.max(...rows.map(r => Number(r[valueKey]) || 0), 1)
  return (
    <div className={styles.trafficRankList}>
      {rows.map((row, idx) => (
        <div className={styles.trafficRankRow} key={`${row.label}-${idx}`}>
          <div className={styles.trafficRankLabel} title={row.label}>{row.label || 'unknown'}</div>
          <div className={styles.trafficRankTrack}>
            <div
              className={styles.trafficRankBar}
              style={{ width: `${Math.max(2, ((Number(row[valueKey]) || 0) / max) * 100)}%` }}
            />
          </div>
          <div className={styles.trafficRankValue}>{formatCount(row[valueKey])}</div>
        </div>
      ))}
    </div>
  )
}

// Weekly cohorts. A table rather than a chart: at a handful of signups a week,
// three integers per row are read exactly, and a chart of n=1 is theatre.
function CohortTable({ rows }) {
  if (!rows?.length) return <div className={styles.emptyInline}>No signups yet.</div>
  return (
    <table className={styles.cohortTable}>
      <thead>
        <tr>
          <th>Week of</th>
          <th>Joined</th>
          <th>Started</th>
          <th>Came back</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(row => (
          <tr key={row.week}>
            <td>{String(row.week).slice(5)}</td>
            <td>{row.signups}</td>
            <td>{row.activated}</td>
            <td>{row.returning}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function personLabel(row) {
  if (row.nickname && row.email) return `${row.nickname} · ${row.email}`
  return row.nickname || row.email || row.user_id
}

// Downloads from /android and opens of the Android app itself
// (src/lib/androidAppStats.js). Downloads are counted for everyone, with the
// account when signed in; app use is per account with its build.
function AndroidAppSection() {
  const [rangeDays, setRangeDays] = useState(30)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async (days) => {
    setLoading(true)
    setError('')
    try {
      const { fetchAndroidAppSummary } = await import('../lib/androidAppStats')
      setData(await fetchAndroidAppSummary(days))
    } catch (err) {
      setData(null)
      setError(err?.message || 'Could not load Android app stats.')
    }
    setLoading(false)
  }, [])

  useEffect(() => { load(rangeDays) }, [load, rangeDays])

  const totals = data?.totals || {}
  const builds = (data?.builds || []).map(b => ({ label: `Build ${b.build}`, users: b.users }))

  return (
    <div className={styles.sectionBlock}>
      <div className={styles.sectionTitleRow}>
        <div>
          <div className={styles.sectionTitle}>Android App</div>
          <div className={styles.panelSub}>Downloads from deckloom.app/android and who uses the app</div>
        </div>
        <div className={styles.trafficControls}>
          <UISelect value={String(rangeDays)} onChange={e => setRangeDays(Number(e.target.value))} title="Date range">
            {TRAFFIC_RANGES.map(d => <option key={d} value={String(d)}>Last {d} days</option>)}
          </UISelect>
          <Button variant="secondary" onClick={() => load(rangeDays)} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </Button>
        </div>
      </div>

      {error ? <div className={styles.errorBox}>{error}</div> : null}

      {loading && !data ? (
        <div className={styles.emptyState}>Loading Android app stats...</div>
      ) : !data ? null : (
        <>
          <div className={styles.summaryGrid}>
            <div className={styles.summaryCard}>
              <div className={styles.summaryLabel}>Downloads</div>
              <div className={styles.summaryValue}>{formatCount(totals.downloads)}</div>
              <div className={styles.summaryMeta}>{formatCount(totals.downloads_range)} in the last {rangeDays} days</div>
            </div>
            <div className={styles.summaryCard}>
              <div className={styles.summaryLabel}>Downloaded, Signed In</div>
              <div className={styles.summaryValue}>{formatCount(totals.download_accounts)}</div>
              <div className={styles.summaryMeta}>Accounts that tapped Download</div>
            </div>
            <div className={styles.summaryCard}>
              <div className={styles.summaryLabel}>App Users</div>
              <div className={styles.summaryValue}>{formatCount(totals.app_users)}</div>
              <div className={styles.summaryMeta}>Accounts seen in the app</div>
            </div>
            <div className={styles.summaryCard}>
              <div className={styles.summaryLabel}>Active 7d</div>
              <div className={styles.summaryValue}>{formatCount(totals.active_7d)}</div>
              <div className={styles.summaryMeta}>{formatCount(totals.active_30d)} in 30 days</div>
            </div>
            <div className={styles.summaryCard}>
              <div className={styles.summaryLabel}>On Newest Build</div>
              <div className={styles.summaryValue}>{formatCount(totals.on_latest)}</div>
              <div className={styles.summaryMeta}>{data.latest_build ? `Build ${data.latest_build}, the newest seen` : 'No app opens yet'}</div>
            </div>
          </div>

          <div className={styles.trafficPanels}>
            <TrafficPanel title="Downloads" sub="Taps on Download, signed in or not" section={{ available: true }}>
              <TrafficChart data={data.daily} dataKey="downloads" label="Downloads" gradientId="androidDownloadsFill" />
            </TrafficPanel>
            <TrafficPanel title="Builds in use" sub="Accounts by the build they last opened" section={{ available: true }}>
              <TrafficRanks rows={builds} valueKey="users" emptyLabel="No app opens recorded yet." />
            </TrafficPanel>
          </div>

          <div className={styles.trafficPanels}>
            <TrafficPanel title="Who uses the app" sub="Newest activity first" section={{ available: true }}>
              {(data.app_users || []).length ? (
                <div className={styles.androidTableWrap}><table className={`${styles.cohortTable} ${styles.androidTable}`}>
                  <thead><tr><th>Account</th><th>Build</th><th>First seen</th><th>Last seen</th><th>Days</th></tr></thead>
                  <tbody>
                    {data.app_users.map(row => (
                      <tr key={row.user_id}>
                        <td>{personLabel(row)}</td>
                        <td>{row.build}</td>
                        <td>{formatDate(row.first_seen_at)}</td>
                        <td>{formatDate(row.last_seen_at)}</td>
                        <td>{row.days_seen}</td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              ) : <div className={styles.emptyInline}>No app opens recorded yet.</div>}
            </TrafficPanel>
            <TrafficPanel title="Who downloaded" sub="Signed-in accounts only; signed-out downloads are in the totals" section={{ available: true }}>
              {(data.downloaders || []).length ? (
                <div className={styles.androidTableWrap}><table className={`${styles.cohortTable} ${styles.androidTable}`}>
                  <thead><tr><th>Account</th><th>From</th><th>First</th><th>Last</th><th>Taps</th></tr></thead>
                  <tbody>
                    {data.downloaders.map(row => (
                      <tr key={row.user_id}>
                        <td>{personLabel(row)}</td>
                        <td>{row.last_source}</td>
                        <td>{formatDate(row.first_at)}</td>
                        <td>{formatDate(row.last_at)}</td>
                        <td>{row.taps}</td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              ) : <div className={styles.emptyInline}>No signed-in downloads yet.</div>}
            </TrafficPanel>
          </div>
        </>
      )}
    </div>
  )
}

function TrafficPanel({ title, sub, section, children }) {
  return (
    <div className={styles.trafficPanel}>
      <div className={styles.trafficPanelHead}>
        <div className={styles.panelTitle}>{title}</div>
        {sub ? <div className={styles.panelSub}>{sub}</div> : null}
      </div>
      {section?.available ? children : (
        <div className={styles.alertCard + ' ' + styles.alertWarning}>
          <div className={styles.alertTitle}>Not available</div>
          <div className={styles.alertMessage}>{section?.error || 'No data returned.'}</div>
        </div>
      )}
    </div>
  )
}

function TrafficSection() {
  const [rangeDays, setRangeDays] = useState(30)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async ({ days = rangeDays, refresh = false } = {}) => {
    setLoading(true)
    setError('')
    const headers = await getFunctionAuthHeaders()
    const { data: payload, error: invokeError } = await sb.functions.invoke('admin-traffic-summary', {
      body: { range_days: days, refresh },
      headers,
    })
    if (invokeError || payload?.error) {
      setData(null)
      setError(await getFunctionErrorMessage(invokeError, payload?.details || payload?.error || 'Could not load traffic stats.'))
      setLoading(false)
      return
    }
    setData(payload)
    setLoading(false)
  }, [rangeDays])

  useEffect(() => { load({ days: rangeDays }) }, [load, rangeDays])

  const zone = data?.zone
  const rum = data?.rum
  const decks = data?.decks
  const users = data?.users

  return (
    <div className={styles.sectionBlock}>
      <div className={styles.sectionTitleRow}>
        <div>
          <div className={styles.sectionTitle}>Traffic</div>
          <div className={styles.panelSub}>
            {data?.generated_at
              ? `Updated ${formatDate(data.generated_at)}${data.cached ? ' (cached)' : ''}`
              : 'Loading traffic metrics'}
          </div>
        </div>
        <div className={styles.trafficControls}>
          <UISelect
            value={String(rangeDays)}
            onChange={e => setRangeDays(Number(e.target.value))}
            title="Date range"
          >
            {TRAFFIC_RANGES.map(d => (
              <option key={d} value={String(d)}>Last {d} days</option>
            ))}
          </UISelect>
          <Button variant="secondary" onClick={() => load({ days: rangeDays, refresh: true })} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </Button>
        </div>
      </div>

      {error ? <div className={styles.errorBox}>{error}</div> : null}

      {loading && !data ? (
        <div className={styles.emptyState}>Loading traffic metrics...</div>
      ) : !data ? null : (
        <>
          {data.rum && !data.rum.available ? (
            <div className={styles.alertCard + ' ' + styles.alertInfo}>
              <div className={styles.alertTitle}>Beacon data unavailable</div>
              <div className={styles.alertMessage}>
                Zone and deck-view numbers below are live; only the human page-view panels
                are affected. See the panel error for the cause. If this account ever hosts
                more than one Web Analytics site, pin this one with the CF_RUM_SITE_TAG secret.
              </div>
            </div>
          ) : null}

          <div className={styles.trafficSubhead}>People</div>
          {users?.available ? (
            <div className={styles.summaryGrid}>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Accounts</div>
                <div className={styles.summaryValue}>{formatCount(users.totals?.accounts)}</div>
                <div className={styles.summaryMeta}>
                  {formatCount(users.totals?.signups_7d)} new in 7 days
                </div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Started Using It</div>
                <div className={styles.summaryValue}>{formatPct(users.totals?.activation_rate)}</div>
                <div className={styles.summaryMeta}>
                  {formatCount(users.totals?.activated)} ever created something
                </div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Came Back</div>
                <div className={styles.summaryValue}>{formatPct(users.totals?.return_rate)}</div>
                <div className={styles.summaryMeta}>
                  {formatCount(users.totals?.returning)} of those who started
                </div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Active 7d</div>
                <div className={styles.summaryValue}>{formatCount(users.totals?.active_7d)}</div>
                <div className={styles.summaryMeta}>Created or edited something</div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Active 30d</div>
                <div className={styles.summaryValue}>{formatCount(users.totals?.active_30d)}</div>
                <div className={styles.summaryMeta}>Created or edited something</div>
              </div>
            </div>
          ) : (
            <div className={styles.alertCard + ' ' + styles.alertWarning}>
              <div className={styles.alertTitle}>User activity not available</div>
              <div className={styles.alertMessage}>{users?.error || 'No data returned.'}</div>
            </div>
          )}

          <div className={styles.trafficSubhead}>Traffic</div>
          <div className={styles.summaryGrid}>
            <div className={styles.summaryCard}>
              <div className={styles.summaryLabel}>Page Views</div>
              <div className={styles.summaryValue}>{rum?.available ? formatCount(rum.totals?.page_views) : '—'}</div>
              <div className={styles.summaryMeta}>Real visitors, beacon</div>
            </div>
            <div className={styles.summaryCard}>
              <div className={styles.summaryLabel}>Visits</div>
              <div className={styles.summaryValue}>{rum?.available ? formatCount(rum.totals?.visits) : '—'}</div>
              <div className={styles.summaryMeta}>Sessions, beacon</div>
            </div>
            <div className={styles.summaryCard}>
              <div className={styles.summaryLabel}>Edge Requests</div>
              <div className={styles.summaryValue}>{zone?.available ? formatCount(zone.totals?.requests) : '—'}</div>
              <div className={styles.summaryMeta}>Includes bots and assets</div>
            </div>
            <div className={styles.summaryCard}>
              <div className={styles.summaryLabel}>Peak Daily Uniques</div>
              <div className={styles.summaryValue}>{zone?.available ? formatCount(zone.totals?.peak_daily_uniques) : '—'}</div>
              <div className={styles.summaryMeta}>Busiest single day</div>
            </div>
            <div className={styles.summaryCard}>
              <div className={styles.summaryLabel}>Deck Views</div>
              <div className={styles.summaryValue}>{decks?.available ? formatCount(decks.range_views) : '—'}</div>
              <div className={styles.summaryMeta}>
                {decks?.available ? `${formatCount(decks.total_views)} all time` : 'Shared /d/ links'}
              </div>
            </div>
            <div className={styles.summaryCard}>
              <div className={styles.summaryLabel}>Bandwidth</div>
              <div className={styles.summaryValue}>{zone?.available ? formatBytes(zone.totals?.bytes) : '—'}</div>
              <div className={styles.summaryMeta}>Served from the edge</div>
            </div>
          </div>

          <div className={styles.trafficPanels}>
            <TrafficPanel
              title="Human page views"
              sub="Cloudflare Web Analytics — cookieless, includes in-app route changes"
              section={rum}
            >
              <TrafficChart data={rum?.daily} dataKey="page_views" label="Page views" gradientId="trafficRumFill" />
            </TrafficPanel>

            <TrafficPanel
              title="Edge requests"
              sub="Zone analytics — every request including bots, assets and scanner noise"
              section={zone}
            >
              <TrafficChart data={zone?.daily} dataKey="requests" label="Requests" gradientId="trafficZoneFill" />
            </TrafficPanel>

            <TrafficPanel
              title="Shared deck views"
              sub="First-party counts from /d/ shortlinks, crawlers excluded"
              section={decks}
            >
              <TrafficChart data={decks?.daily} dataKey="views" label="Deck views" gradientId="trafficDeckFill" />
            </TrafficPanel>

            <TrafficPanel
              title="Signups"
              sub="New accounts per day"
              section={users}
            >
              <TrafficChart data={users?.signups_daily} dataKey="signups" label="Signups" gradientId="trafficSignupFill" />
            </TrafficPanel>
          </div>

          <div className={styles.trafficBreakdowns}>
            <TrafficPanel title="Top pages" section={rum}>
              <TrafficRanks rows={rum?.top_paths} emptyLabel="No beacon data yet." />
            </TrafficPanel>
            <TrafficPanel title="Referrers" section={rum}>
              <TrafficRanks rows={rum?.top_referrers} emptyLabel="No referrer data yet." />
            </TrafficPanel>
            <TrafficPanel title="Countries" section={rum}>
              <TrafficRanks rows={rum?.top_countries} emptyLabel="No country data yet." />
            </TrafficPanel>
            <TrafficPanel
              title="How far people get"
              sub="Distinct days each account created or edited something"
              section={users}
            >
              <TrafficRanks
                rows={users?.buckets}
                valueKey="count"
                emptyLabel="No accounts yet."
              />
            </TrafficPanel>

            <TrafficPanel
              title="Weekly cohorts"
              sub="Did each week's signups start, and did they return?"
              section={users}
            >
              <CohortTable rows={users?.cohorts} />
            </TrafficPanel>

            <TrafficPanel
              title="Most viewed decks"
              sub={decks?.available ? `${decks.tracked_decks} decks with views` : null}
              section={decks}
            >
              <TrafficRanks
                rows={(decks?.top || []).map(d => ({
                  label: d.name || d.deck_id?.slice(0, 8) || 'unknown',
                  views: d.range_views,
                }))}
                valueKey="views"
                emptyLabel="No shared deck has been opened yet."
              />
            </TrafficPanel>
          </div>
        </>
      )}
    </div>
  )
}

export default function AdminPage() {
  const { user } = useAuth()
  const [isAdmin, setIsAdmin] = useState(null)
  const [dashboard, setDashboard] = useState(null)
  const [dashboardLoading, setDashboardLoading] = useState(true)
  const [usersDirectory, setUsersDirectory] = useState([])
  const [selectedUserDetail, setSelectedUserDetail] = useState(null)
  const [usersLoading, setUsersLoading] = useState(true)
  const [userSearch, setUserSearch] = useState('')
  const [selectedUserId, setSelectedUserId] = useState(null)
  const [requests, setRequests] = useState([])
  const [events, setEvents] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [selectedId, setSelectedId] = useState(null)
  const [statusFilter, setStatusFilter] = useState('all')
  const [sourceFilter, setSourceFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [saving, setSaving] = useState(false)
  const [executing, setExecuting] = useState(false)
  const [eventsLoading, setEventsLoading] = useState(false)
  const [noteDraft, setNoteDraft] = useState('')
  const [impactSummary, setImpactSummary] = useState(null)
  const [impactLoading, setImpactLoading] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [confirmText, setConfirmText] = useState('')
  const [executeError, setExecuteError] = useState('')
  const [premiumBusy, setPremiumBusy] = useState(false)
  const [activeTab, setActiveTab] = useState('overview')

  const loadDashboard = async () => {
    setDashboardLoading(true)
    const headers = await getFunctionAuthHeaders()
    const { data, error: invokeError } = await sb.functions.invoke('admin-dashboard-summary', {
      body: {},
      headers,
    })
    if (invokeError || data?.error) {
      setDashboard(null)
      setDashboardLoading(false)
      return
    }
    setDashboard(data)
    setDashboardLoading(false)
  }

  const loadUsers = async ({ searchTerm = userSearch, nextSelectedUserId = selectedUserId } = {}) => {
    setUsersLoading(true)
    const headers = await getFunctionAuthHeaders()
    const { data, error: invokeError } = await sb.functions.invoke('admin-users-directory', {
      body: {
        search: searchTerm,
        selected_user_id: nextSelectedUserId,
      },
      headers,
    })

    if (invokeError || data?.error) {
      setUsersDirectory([])
      setSelectedUserDetail(null)
      setUsersLoading(false)
      return
    }

    const users = data?.users || []
    setUsersDirectory(users)

    const resolvedSelectedId =
      nextSelectedUserId && users.some(entry => entry.id === nextSelectedUserId)
        ? nextSelectedUserId
        : users[0]?.id || null

      if (resolvedSelectedId !== nextSelectedUserId) {
        const { data: fallbackData, error: fallbackError } = await sb.functions.invoke('admin-users-directory', {
          body: {
            search: searchTerm,
            selected_user_id: resolvedSelectedId,
          },
          headers,
        })

      if (!fallbackError && !fallbackData?.error) {
        setUsersDirectory(fallbackData?.users || users)
        setSelectedUserId(resolvedSelectedId)
        setSelectedUserDetail(fallbackData?.selected_user || null)
      } else {
        setSelectedUserId(resolvedSelectedId)
        setSelectedUserDetail(null)
      }
    } else {
      setSelectedUserId(resolvedSelectedId)
      setSelectedUserDetail(data?.selected_user || null)
    }

    setUsersLoading(false)
  }

  const loadRequests = async () => {
    if (!user?.id) return
    setLoading(true)
    setError('')
    const admin = await isCurrentUserAdmin(user.id)
    setIsAdmin(admin)
    if (!admin) {
      setRequests([])
      setDashboard(null)
      setLoading(false)
      setDashboardLoading(false)
      return
    }

    await loadDashboard()
    await loadUsers({ searchTerm: '', nextSelectedUserId: null })

    const { data, error: reqError } = await sb
      .from('account_deletion_requests')
      .select('*')
      .order('created_at', { ascending: false })

    if (reqError) {
      setError('Could not load deletion requests.')
      setLoading(false)
      return
    }

    setRequests(data || [])
    setSelectedId(prev => prev || data?.[0]?.id || null)
    setLoading(false)
  }

  const loadEvents = async (requestId) => {
    if (!requestId || !isAdmin) {
      setEvents([])
      return
    }
    setEventsLoading(true)
    const { data, error: eventsError } = await sb
      .from('account_deletion_request_events')
      .select('*')
      .eq('request_id', requestId)
      .order('created_at', { ascending: false })

    if (eventsError) {
      setEvents([])
      setEventsLoading(false)
      return
    }

    setEvents(data || [])
    setEventsLoading(false)
  }

  useEffect(() => {
    loadRequests()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadRequests is recreated each render; keyed on the user instead
  }, [user?.id])

  useEffect(() => {
    if (!isAdmin) return
    const timeout = window.setTimeout(() => {
      loadUsers()
    }, 250)
    return () => window.clearTimeout(timeout)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- debounced on userSearch only; loadUsers/isAdmin would retrigger every render
  }, [userSearch])

  const filteredRequests = useMemo(() => {
    return requests.filter((request) => {
      if (statusFilter !== 'all' && request.status !== statusFilter) return false
      if (sourceFilter !== 'all' && request.source !== sourceFilter) return false
      if (search.trim()) {
        const haystack = `${request.user_email || ''} ${request.user_id || ''} ${request.request_reason || ''}`.toLowerCase()
        if (!haystack.includes(search.trim().toLowerCase())) return false
      }
      return true
    })
  }, [requests, search, sourceFilter, statusFilter])

  const selectedRequest = useMemo(
    () => filteredRequests.find(request => request.id === selectedId) || filteredRequests[0] || null,
    [filteredRequests, selectedId]
  )

  const queueSummary = useMemo(() => {
    const byStatus = {
      pending: 0,
      in_review: 0,
      completed: 0,
      rejected: 0,
    }
    requests.forEach((request) => {
      byStatus[request.status] = (byStatus[request.status] || 0) + 1
    })
    const oldestPending = requests
      .filter(request => request.status === 'pending')
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))[0]

    return {
      ...byStatus,
      oldestPendingAge: oldestPending ? formatAge(oldestPending.created_at) : '-',
    }
  }, [requests])

  useEffect(() => {
    setNoteDraft(selectedRequest?.admin_notes || '')
    setConfirmText('')
    setConfirmOpen(false)
    setExecuteError('')
    // Keyed on the request id, not on admin_notes: re-running when the notes value
    // changes would clobber whatever the admin is mid-way through typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [selectedRequest?.id])

  useEffect(() => {
    let cancelled = false
    async function run() {
      if (!selectedRequest || !isAdmin) {
        setImpactSummary(null)
        return
      }
      setImpactLoading(true)
      try {
        const summaryData = await loadImpactSummary(selectedRequest)
        if (!cancelled) setImpactSummary(summaryData)
      } catch {
        if (!cancelled) setImpactSummary(null)
      } finally {
        if (!cancelled) setImpactLoading(false)
      }
    }
    run()
    return () => { cancelled = true }
  }, [selectedRequest, isAdmin])

  useEffect(() => {
    loadEvents(selectedRequest?.id)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadEvents is recreated each render
  }, [selectedRequest?.id, isAdmin])

  const updateRequest = async ({
    status = selectedRequest?.status,
    notes = noteDraft,
    processedAt = undefined,
    executionResult = undefined,
  }) => {
    if (!selectedRequest || !user?.id) return
    setSaving(true)
    setError('')
    const payload = {
      status,
      admin_notes: notes || null,
      processed_by: user.id,
    }

    if (processedAt !== undefined) {
      payload.processed_at = processedAt
    } else if (status === 'completed' || status === 'rejected') {
      payload.processed_at = new Date().toISOString()
    } else {
      payload.processed_at = null
    }

    if (executionResult !== undefined) {
      payload.execution_result = executionResult
    }

    const { error: updateError } = await sb
      .from('account_deletion_requests')
      .update(payload)
      .eq('id', selectedRequest.id)

    if (updateError) {
      setError('Could not save admin changes for this request.')
      setSaving(false)
      return
    }

    if (status !== selectedRequest.status && user?.id) {
      await sb.from('account_deletion_request_events').insert({
        request_id: selectedRequest.id,
        event_type: 'status_changed',
        actor_user_id: user.id,
        message: `Changed request status from ${selectedRequest.status} to ${status}.`,
        details: {
          from_status: selectedRequest.status,
          to_status: status,
        },
      })
    }

    await loadRequests()
    await loadEvents(selectedRequest.id)
    setSaving(false)
  }

  const executeDeletion = async () => {
    if (!selectedRequest?.id) return
    setExecuting(true)
    setError('')
    setExecuteError('')
    const headers = await getFunctionAuthHeaders()
    const { data, error: invokeError } = await sb.functions.invoke('admin-delete-account', {
      body: { request_id: selectedRequest.id },
      headers,
    })

    if (invokeError || data?.error) {
      // A non-2xx response puts the body on invokeError.context, not data, so the
      // function's `details` (the underlying Postgres/GoTrue message) is otherwise
      // lost — and without it the modal just sits there looking like a no-op.
      let detail = ''
      if (invokeError?.context && typeof invokeError.context.json === 'function') {
        const body = await invokeError.context.json().catch(() => null)
        detail = body?.details || body?.error || ''
      }
      const message = [data?.error || 'Deletion execution failed.', detail]
        .filter(Boolean)
        .join(' — ')
      setError(message)
      setExecuteError(message)
      setExecuting(false)
      await loadRequests()
      await loadEvents(selectedRequest.id)
      return
    }

    setConfirmOpen(false)
    setConfirmText('')
    setExecuteError('')
    await loadRequests()
    await loadEvents(selectedRequest.id)
    setExecuting(false)
  }

  const canExecuteDeletion =
    !!selectedRequest &&
    !!selectedRequest.user_id &&
    selectedRequest.status !== 'completed' &&
    !executing

  const executionSummary = selectedRequest?.execution_result?.summary || null
  const overview = dashboard?.overview || null

  if (loading) {
    return (
      <div className={styles.page}>
        <SectionHeader title="Admin" />
        <div className={styles.emptyState}>Loading admin console...</div>
      </div>
    )
  }

  if (!isAdmin) {
    return (
      <div className={styles.page}>
        <SectionHeader title="Admin" />
        <div className={styles.accessBox}>
          <h2 className={styles.accessTitle}>Admin access required</h2>
          <p>
            This route is restricted to users listed in <code>admin_users</code>. After you run the migration,
            add your own Supabase auth user id to that table and set <code>active = true</code>.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.page}>
      <SectionHeader title="Admin" />

      <div className={styles.hero}>
        <div className={styles.heroCopy}>
          <div className={styles.eyebrow}>Admin Home</div>
          <h1 className={styles.title}>Operations console</h1>
          <p className={styles.lead}>
            Monitor app health, support feedback, user accounts, privacy requests, and content updates by workspace.
          </p>
        </div>
        <div className={styles.heroActions}>
          <Button size="sm" onClick={loadRequests}>Refresh</Button>
        </div>
      </div>

      {error ? <div className={styles.errorBox}>{error}</div> : null}

      <div className={styles.tabBar} role="tablist" aria-label="Admin sections">
        {ADMIN_TABS.map(tab => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`${styles.tabButton}${activeTab === tab.id ? ` ${styles.tabButtonActive}` : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'overview' ? (
      <div className={styles.sectionBlock}>
        <div className={styles.sectionTitleRow}>
          <div>
            <div className={styles.sectionTitle}>Overview</div>
            <div className={styles.panelSub}>
              {dashboard?.generated_at ? `Updated ${formatDate(dashboard.generated_at)}` : 'Loading dashboard metrics'}
            </div>
          </div>
        </div>

        {dashboardLoading || !overview ? (
          <div className={styles.emptyState}>Loading overview metrics...</div>
        ) : (
          <>
            <div className={styles.summaryGrid}>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Total Users</div>
                <div className={styles.summaryValue}>{overview.total_users}</div>
                <div className={styles.summaryMeta}>Auth accounts</div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Active 30d</div>
                <div className={styles.summaryValue}>{overview.active_users_30d}</div>
                <div className={styles.summaryMeta}>Recent sign-ins</div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>New 7d</div>
                <div className={styles.summaryValue}>{overview.new_users_7d}</div>
                <div className={styles.summaryMeta}>Fresh signups</div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Pending Deletions</div>
                <div className={styles.summaryValue}>{overview.pending_deletion_requests}</div>
                <div className={styles.summaryMeta}>Needs triage</div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Feedback</div>
                <div className={styles.summaryValue}>{overview.feedback_total}</div>
                <div className={styles.summaryMeta}>
                  {overview.bug_reports} bugs, {overview.feature_requests} features
                </div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Cards</div>
                <div className={styles.summaryValue}>{overview.cards}</div>
                <div className={styles.summaryMeta}>Owned card rows</div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Binders</div>
                <div className={styles.summaryValue}>{overview.binders}</div>
                <div className={styles.summaryMeta}>Collection folders</div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Decks</div>
                <div className={styles.summaryValue}>{overview.decks}</div>
                <div className={styles.summaryMeta}>Deck and builder folders</div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Lists</div>
                <div className={styles.summaryValue}>{overview.lists}</div>
                <div className={styles.summaryMeta}>Wishlist folders</div>
              </div>
              <div className={styles.summaryCard}>
                <div className={styles.summaryLabel}>Price Snapshot</div>
                <div className={styles.summaryValue}>
                  {overview.latest_price_snapshot_age_days == null ? 'missing' : `${overview.latest_price_snapshot_age_days}d`}
                </div>
                <div className={styles.summaryMeta}>
                  {overview.latest_price_snapshot_date ? `Latest ${overview.latest_price_snapshot_date}` : 'No shared prices yet'}
                </div>
              </div>
            </div>

            <div className={styles.overviewGrid}>
              <div className={styles.panel}>
                <div className={styles.panelHeader}>
                  <div>
                    <div className={styles.panelTitle}>Health Alerts</div>
                    <div className={styles.panelSub}>Recommended admin follow-up</div>
                  </div>
                </div>
                <div className={styles.stackBody}>
                  {(dashboard.alerts || []).map((alert, idx) => (
                    <div key={`${alert.title}-${idx}`} className={`${styles.alertCard} ${alertClass(alert.severity)}`}>
                      <div className={styles.alertTitle}>{alert.title}</div>
                      <div className={styles.alertMessage}>{alert.message}</div>
                    </div>
                  ))}
                </div>
              </div>

              <div className={styles.panel}>
                <div className={styles.panelHeader}>
                  <div>
                    <div className={styles.panelTitle}>Recent Signups</div>
                    <div className={styles.panelSub}>Newest users entering the app</div>
                  </div>
                </div>
                <div className={styles.stackBody}>
                  {(dashboard.recent_signups || []).length ? dashboard.recent_signups.map((signup) => (
                    <div key={signup.id} className={styles.activityItem}>
                      <div className={styles.activityTitle}>{signup.email}</div>
                      <div className={styles.activityMeta}>Joined {formatDate(signup.created_at)}</div>
                      <div className={styles.activityMeta}>
                        Last sign-in {signup.last_sign_in_at ? formatDate(signup.last_sign_in_at) : 'never'}
                      </div>
                    </div>
                  )) : <div className={styles.emptyInline}>No recent signups found.</div>}
                </div>
              </div>

              <div className={styles.panel}>
                <div className={styles.panelHeader}>
                  <div>
                    <div className={styles.panelTitle}>Recent Feedback</div>
                    <div className={styles.panelSub}>Latest bug reports and feature requests</div>
                  </div>
                </div>
                <div className={styles.stackBody}>
                  {(dashboard.recent_feedback || []).length ? dashboard.recent_feedback.map((item) => (
                    <div key={item.id} className={styles.activityItem}>
                      <div className={styles.activityTop}>
                        <span className={styles.badge}>{item.type}</span>
                        <span className={styles.activityMeta}>{formatDate(item.created_at)}</span>
                      </div>
                      <div className={styles.activityTitle}>{item.user_email || 'Anonymous / unknown'}</div>
                      <div className={styles.activityExcerpt}>{item.description}</div>
                    </div>
                  )) : <div className={styles.emptyInline}>No feedback found.</div>}
                </div>
              </div>

              <div className={styles.panel}>
                <div className={styles.panelHeader}>
                  <div>
                    <div className={styles.panelTitle}>Recent Deletion Requests</div>
                    <div className={styles.panelSub}>Newest privacy/compliance actions</div>
                  </div>
                </div>
                <div className={styles.stackBody}>
                  {(dashboard.recent_deletion_requests || []).length ? dashboard.recent_deletion_requests.map((item) => (
                    <div key={item.id} className={styles.activityItem}>
                      <div className={styles.activityTop}>
                        <span className={`${styles.badge} ${statusClass(item.status)}`}>{item.status.replace('_', ' ')}</span>
                        <span className={styles.activityMeta}>{formatDate(item.created_at)}</span>
                      </div>
                      <div className={styles.activityTitle}>{item.user_email}</div>
                      <div className={styles.activityMeta}>{item.source === 'in_app_authenticated' ? 'In-app request' : 'Public request form'}</div>
                    </div>
                  )) : <div className={styles.emptyInline}>No deletion requests found.</div>}
                </div>
              </div>
            </div>
          </>
        )}
      </div>
      ) : null}

      {activeTab === 'traffic' ? <TrafficSection /> : null}

      {activeTab === 'android' ? <AndroidAppSection /> : null}

      {activeTab === 'content' ? <ChangelogEditorSection /> : null}

      {activeTab === 'feedback' ? <FeedbackSection /> : null}

      {activeTab === 'deletions' ? (
      <div className={styles.sectionBlock}>
        <div className={styles.sectionTitleRow}>
          <div>
            <div className={styles.sectionTitle}>Deletion Queue</div>
            <div className={styles.panelSub}>Review, notes, and destructive execution</div>
          </div>
        </div>

        <div className={styles.summaryGrid}>
          <div className={styles.summaryCard}>
            <div className={styles.summaryLabel}>Pending</div>
            <div className={styles.summaryValue}>{queueSummary.pending}</div>
            <div className={styles.summaryMeta}>Needs triage</div>
          </div>
          <div className={styles.summaryCard}>
            <div className={styles.summaryLabel}>In Review</div>
            <div className={styles.summaryValue}>{queueSummary.in_review}</div>
            <div className={styles.summaryMeta}>Active work</div>
          </div>
          <div className={styles.summaryCard}>
            <div className={styles.summaryLabel}>Completed</div>
            <div className={styles.summaryValue}>{queueSummary.completed}</div>
            <div className={styles.summaryMeta}>Closed requests</div>
          </div>
          <div className={styles.summaryCard}>
            <div className={styles.summaryLabel}>Rejected</div>
            <div className={styles.summaryValue}>{queueSummary.rejected}</div>
            <div className={styles.summaryMeta}>Declined requests</div>
          </div>
          <div className={styles.summaryCard}>
            <div className={styles.summaryLabel}>Oldest Pending</div>
            <div className={styles.summaryValue}>{queueSummary.oldestPendingAge}</div>
            <div className={styles.summaryMeta}>Request age</div>
          </div>
        </div>

        <div className={styles.layout}>
          <div className={styles.panel}>
            <div className={styles.panelHeader}>
              <div>
                <div className={styles.panelTitle}>Request Queue</div>
                <div className={styles.panelSub}>{filteredRequests.length} visible requests</div>
              </div>
              <div className={styles.filters}>
                <UISelect value={statusFilter} onChange={e => setStatusFilter(e.target.value)} title="Status filter">
                  <option value="all">All statuses</option>
                  {STATUS_OPTIONS.map(status => <option key={status} value={status}>{status}</option>)}
                </UISelect>
                <UISelect value={sourceFilter} onChange={e => setSourceFilter(e.target.value)} title="Source filter">
                  <option value="all">All sources</option>
                  <option value="in_app_authenticated">In-app</option>
                  <option value="public_request_form">Public form</option>
                </UISelect>
                <Input
                  className={styles.searchInput}
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  onClear={() => setSearch('')}
                  placeholder="Search email or reason"
                  clearable
                />
              </div>
            </div>
            <div className={styles.requestList}>
              {filteredRequests.length === 0 ? (
                <div className={styles.emptyState}>No deletion requests match the current filters.</div>
              ) : filteredRequests.map((request) => (
                <button
                  key={request.id}
                  type="button"
                  className={`${styles.requestItem}${selectedRequest?.id === request.id ? ` ${styles.requestItemActive}` : ''}`}
                  onClick={() => setSelectedId(request.id)}
                >
                  <div className={styles.requestTop}>
                    <div className={styles.requestEmail}>{request.user_email}</div>
                    <span className={`${styles.badge} ${statusClass(request.status)}`}>{request.status.replace('_', ' ')}</span>
                  </div>
                  <div className={styles.requestReason}>
                    {request.request_reason?.trim() || 'No reason supplied.'}
                  </div>
                  <div className={styles.requestMeta}>
                    <span className={styles.badge}>{request.source === 'in_app_authenticated' ? 'in app' : 'public form'}</span>
                    <span className={styles.badge}>{formatDate(request.created_at)}</span>
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div className={styles.panel}>
            <div className={styles.panelHeader}>
              <div>
                <div className={styles.panelTitle}>Request Details</div>
                <div className={styles.panelSub}>
                  {selectedRequest ? `Opened ${formatDate(selectedRequest.created_at)}` : 'Select a request'}
                </div>
              </div>
            </div>

            {!selectedRequest ? (
              <div className={styles.emptyState}>Select a deletion request to review its details.</div>
            ) : (
              <div className={styles.detailBody}>
                <div className={styles.detailSection}>
                  <div className={styles.detailTitle}>Identifiers</div>
                  <div className={styles.metaGrid}>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Email</div>
                      <div className={styles.metaValue}>{selectedRequest.user_email}</div>
                    </div>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>User ID</div>
                      <div className={styles.metaValue}>{selectedRequest.user_id || 'No linked account id'}</div>
                    </div>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Created</div>
                      <div className={styles.metaValue}>{formatDate(selectedRequest.created_at)}</div>
                    </div>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Updated</div>
                      <div className={styles.metaValue}>{formatDate(selectedRequest.updated_at)}</div>
                    </div>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Processed</div>
                      <div className={styles.metaValue}>{formatDate(selectedRequest.processed_at)}</div>
                    </div>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Processed By</div>
                      <div className={styles.metaValue}>{selectedRequest.processed_by || '-'}</div>
                    </div>
                  </div>
                </div>

                <div className={styles.detailSection}>
                  <div className={styles.detailTitle}>Request</div>
                  <div className={styles.metaGrid}>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Status</div>
                      <div className={styles.metaValue}>{selectedRequest.status}</div>
                    </div>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Source</div>
                      <div className={styles.metaValue}>{selectedRequest.source}</div>
                    </div>
                  </div>
                  <div className={styles.metaCard}>
                    <div className={styles.metaLabel}>Reason</div>
                    <div className={styles.metaValue}>{selectedRequest.request_reason || 'No reason supplied.'}</div>
                  </div>
                </div>

                <div className={styles.detailSection}>
                  <div className={styles.detailTitle}>Data Impact Summary</div>
                  {impactLoading ? (
                    <div className={styles.hint}>Loading related row counts...</div>
                  ) : impactSummary ? (
                    <div className={styles.impactGrid}>
                      {Object.entries(impactSummary).map(([key, value]) => (
                        <div key={key} className={styles.impactCard}>
                          <div className={styles.impactLabel}>{key.replace('_', ' ')}</div>
                          <div className={styles.impactValue}>{value}</div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className={styles.hint}>Impact summary unavailable for this request.</div>
                  )}
                </div>

                {executionSummary ? (
                  <div className={styles.detailSection}>
                    <div className={styles.detailTitle}>Last Execution Result</div>
                    <div className={styles.impactGrid}>
                      {Object.entries(executionSummary).map(([key, value]) => (
                        <div key={key} className={styles.impactCard}>
                          <div className={styles.impactLabel}>{key.replaceAll('_', ' ')}</div>
                          <div className={styles.impactValue}>{typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value)}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className={styles.detailSection}>
                  <div className={styles.detailTitle}>Timeline</div>
                  {eventsLoading ? (
                    <div className={styles.hint}>Loading events...</div>
                  ) : events.length ? (
                    <div className={styles.timeline}>
                      {events.map(event => (
                        <div key={event.id} className={styles.timelineItem}>
                          <div className={styles.timelineTop}>
                            <span className={styles.badge}>{eventLabel(event.event_type)}</span>
                            <span className={styles.timelineTime}>{formatDate(event.created_at)}</span>
                          </div>
                          <div className={styles.timelineMessage}>{event.message}</div>
                          {event.details && Object.keys(event.details).length ? (
                            <pre className={styles.timelineDetails}>{JSON.stringify(event.details, null, 2)}</pre>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className={styles.hint}>No timeline events recorded yet.</div>
                  )}
                </div>

                <div className={styles.detailSection}>
                  <div className={styles.detailTitle}>Admin Notes</div>
                  <textarea
                    className={styles.notesArea}
                    value={noteDraft}
                    onChange={e => setNoteDraft(e.target.value)}
                    placeholder="Write review notes, contact attempts, or handling details here."
                  />
                </div>

                <div className={styles.detailSection}>
                  <div className={styles.detailTitle}>Actions</div>
                  <div className={styles.actionRow}>
                    <Button size="sm" onClick={() => updateRequest({ status: 'pending' })} disabled={saving || executing}>Mark Pending</Button>
                    <Button size="sm" onClick={() => updateRequest({ status: 'in_review' })} disabled={saving || executing}>Mark In Review</Button>
                    <Button variant="danger" size="sm" onClick={() => updateRequest({ status: 'rejected' })} disabled={saving || executing}>Reject</Button>
                    <Button variant="secondary" size="sm" onClick={() => updateRequest({ status: selectedRequest.status })} disabled={saving || executing}>Save Notes</Button>
                    <Button variant="danger" size="sm" onClick={() => setConfirmOpen(true)} disabled={!canExecuteDeletion}>
                      {executing ? 'Deleting...' : 'Execute Deletion'}
                    </Button>
                  </div>
                  <div className={styles.hint}>
                    Execute deletion only when the request is verified. This removes the auth user and relies on database
                    cascades to clean up linked collection data. Requests without a linked <code>user_id</code> cannot be
                    executed automatically.
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      ) : null}

      {activeTab === 'users' ? (
      <div className={styles.sectionBlock}>
        <div className={styles.sectionTitleRow}>
          <div>
            <div className={styles.sectionTitle}>Users</div>
            <div className={styles.panelSub}>Search accounts and inspect app-level footprint</div>
          </div>
        </div>

        <div className={styles.layout}>
          <div className={styles.panel}>
            <div className={styles.panelHeader}>
              <div>
                <div className={styles.panelTitle}>User Directory</div>
                <div className={styles.panelSub}>{usersDirectory.length} visible users</div>
              </div>
              <div className={styles.filters}>
                <Input
                  className={styles.searchInput}
                  value={userSearch}
                  onChange={e => setUserSearch(e.target.value)}
                  onClear={() => setUserSearch('')}
                  placeholder="Search email or user id"
                  clearable
                />
              </div>
            </div>
            <div className={styles.requestList}>
              {usersLoading ? (
                <div className={styles.emptyState}>Loading users...</div>
              ) : usersDirectory.length === 0 ? (
                <div className={styles.emptyState}>No users matched the current search.</div>
              ) : usersDirectory.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  className={`${styles.requestItem}${selectedUserId === entry.id ? ` ${styles.requestItemActive}` : ''}`}
                  onClick={() => loadUsers({ searchTerm: userSearch, nextSelectedUserId: entry.id })}
                >
                  <div className={styles.requestTop}>
                    <div className={styles.requestEmail}>{entry.nickname ? `${entry.nickname} · ${entry.email}` : entry.email}</div>
                    {entry.deletion_status ? (
                      <span className={`${styles.badge} ${statusClass(entry.deletion_status)}`}>{entry.deletion_status.replace('_', ' ')}</span>
                    ) : null}
                  </div>
                  <div className={styles.requestMeta}>
                    <span className={styles.badge}>{entry.has_settings ? 'settings row' : 'no settings row'}</span>
                    <span className={styles.badge}>joined {formatDate(entry.created_at)}</span>
                  </div>
                  <div className={styles.requestReason}>
                    Last sign-in {entry.last_sign_in_at ? formatDate(entry.last_sign_in_at) : 'never'}
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div className={styles.panel}>
            <div className={styles.panelHeader}>
              <div>
                <div className={styles.panelTitle}>User Detail</div>
                <div className={styles.panelSub}>
                  {selectedUserDetail ? `Selected ${selectedUserDetail.email}` : 'Select a user'}
                </div>
              </div>
            </div>

            {!selectedUserDetail ? (
              <div className={styles.emptyState}>Select a user to inspect their app footprint and recent activity.</div>
            ) : (
              <div className={styles.detailBody}>
                <div className={styles.detailSection}>
                  <div className={styles.detailTitle}>Account</div>
                  <div className={styles.metaGrid}>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Email</div>
                      <div className={styles.metaValue}>{selectedUserDetail.email}</div>
                    </div>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>User ID</div>
                      <div className={styles.metaValue}>{selectedUserDetail.id}</div>
                    </div>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Joined</div>
                      <div className={styles.metaValue}>{formatDate(selectedUserDetail.created_at)}</div>
                    </div>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Last Sign-In</div>
                      <div className={styles.metaValue}>{selectedUserDetail.last_sign_in_at ? formatDate(selectedUserDetail.last_sign_in_at) : 'Never'}</div>
                    </div>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Nickname</div>
                      <div className={styles.metaValue}>{selectedUserDetail.settings?.nickname || '-'}</div>
                    </div>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Admin Access</div>
                      <div className={styles.metaValue}>
                        {selectedUserDetail.admin_membership?.active ? 'Active admin' : 'Standard user'}
                      </div>
                    </div>
                    <div className={styles.metaCard}>
                      <div className={styles.metaLabel}>Premium Status</div>
                      <div className={styles.metaValue}>
                        {selectedUserDetail.settings?.premium ? '✦ Premium' : 'Standard'}
                      </div>
                    </div>
                  </div>
                  <div className={styles.actionRow} style={{ marginTop: 10 }}>
                    {selectedUserDetail.settings?.premium ? (
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={premiumBusy}
                        onClick={async () => {
                          setPremiumBusy(true)
                          try {
                            await setPremiumForUser(selectedUserDetail.id, false)
                            await loadUsers({ searchTerm: userSearch, nextSelectedUserId: selectedUserDetail.id })
                          } finally {
                            setPremiumBusy(false)
                          }
                        }}
                      >
                        {premiumBusy ? 'Saving...' : 'Revoke Premium'}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        disabled={premiumBusy}
                        onClick={async () => {
                          setPremiumBusy(true)
                          try {
                            await setPremiumForUser(selectedUserDetail.id, true)
                            await loadUsers({ searchTerm: userSearch, nextSelectedUserId: selectedUserDetail.id })
                          } finally {
                            setPremiumBusy(false)
                          }
                        }}
                      >
                        {premiumBusy ? 'Saving...' : '✦ Grant Premium'}
                      </Button>
                    )}
                  </div>
                </div>

                <div className={styles.detailSection}>
                  <div className={styles.detailTitle}>Collection Summary</div>
                  <div className={styles.impactGrid}>
                    {Object.entries(selectedUserDetail.stats || {}).map(([key, value]) => (
                      <div key={key} className={styles.impactCard}>
                        <div className={styles.impactLabel}>{key.replaceAll('_', ' ')}</div>
                        <div className={styles.impactValue}>{value}</div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className={styles.detailSection}>
                  <div className={styles.detailTitle}>Settings</div>
                  <UserSettingsEditor
                    userId={selectedUserDetail.id}
                    settings={selectedUserDetail.settings}
                    onSaved={() => loadUsers({ searchTerm: userSearch, nextSelectedUserId: selectedUserDetail.id })}
                  />
                </div>

                <div className={styles.detailSection}>
                  <div className={styles.detailTitle}>Recent Folders</div>
                  {(selectedUserDetail.recent_folders || []).length ? (
                    <div className={styles.stackBodyCompact}>
                      {selectedUserDetail.recent_folders.map((folder) => (
                        <div key={folder.id} className={styles.activityItem}>
                          <div className={styles.activityTop}>
                            <span className={styles.badge}>{folder.type.replace('_', ' ')}</span>
                            <span className={styles.activityMeta}>{formatDate(folder.created_at)}</span>
                          </div>
                          <div className={styles.activityTitle}>{folder.name}</div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className={styles.hint}>No folders found for this user.</div>
                  )}
                </div>

                <div className={styles.detailSection}>
                  <div className={styles.detailTitle}>Recent Feedback</div>
                  {(selectedUserDetail.recent_feedback || []).length ? (
                    <div className={styles.stackBodyCompact}>
                      {selectedUserDetail.recent_feedback.map((item) => (
                        <div key={item.id} className={styles.activityItem}>
                          <div className={styles.activityTop}>
                            <span className={styles.badge}>{item.type}</span>
                            <span className={styles.activityMeta}>{formatDate(item.created_at)}</span>
                          </div>
                          <div className={styles.activityExcerpt}>{item.description}</div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className={styles.hint}>No feedback found for this user.</div>
                  )}
                </div>

                <div className={styles.detailSection}>
                  <div className={styles.detailTitle}>Deletion Requests</div>
                  {(selectedUserDetail.deletion_requests || []).length ? (
                    <div className={styles.stackBodyCompact}>
                      {selectedUserDetail.deletion_requests.map((item) => (
                        <div key={item.id} className={styles.activityItem}>
                          <div className={styles.activityTop}>
                            <span className={`${styles.badge} ${statusClass(item.status)}`}>{item.status.replace('_', ' ')}</span>
                            <span className={styles.activityMeta}>{formatDate(item.created_at)}</span>
                          </div>
                          <div className={styles.activityMeta}>{item.source === 'in_app_authenticated' ? 'In-app request' : 'Public request form'}</div>
                          <div className={styles.activityExcerpt}>{item.request_reason || 'No reason supplied.'}</div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className={styles.hint}>No deletion requests found for this user.</div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      ) : null}

      {confirmOpen && selectedRequest ? (
        <Modal onClose={() => { if (!executing) { setConfirmOpen(false); setExecuteError('') } }}>
          <div className={styles.confirmBox}>
            <h3 className={styles.confirmTitle}>Confirm destructive deletion</h3>
            <p className={styles.confirmBody}>
              This will delete the auth user for <strong>{selectedRequest.user_email}</strong> and cascade their app
              data. Type <code>DELETE</code> to enable execution.
            </p>
            <Input
              value={confirmText}
              onChange={e => setConfirmText(e.target.value)}
              placeholder="Type DELETE"
              className={styles.confirmInput}
            />
            {executeError ? <div className={styles.errorBox}>{executeError}</div> : null}
            <div className={styles.actionRow}>
              <Button variant="secondary" onClick={() => { setConfirmOpen(false); setExecuteError('') }} disabled={executing}>Cancel</Button>
              <Button
                variant="danger"
                onClick={executeDeletion}
                disabled={executing || confirmText !== 'DELETE'}
              >
                {executing ? 'Deleting...' : 'Delete Account'}
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
