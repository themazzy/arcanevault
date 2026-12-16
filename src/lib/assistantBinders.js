// Binders the Build Assistant leaves out of its owned pool (a trade binder,
// cards set aside to sell). Remembered per device and per account in
// localStorage, not synced: it is a working preference for building, and the
// copies in a skipped binder still count as owned (just not free to use).

const KEY_PREFIX = 'deckloom:assistant-skip-binders:'

export function skippedBindersKey(userId) {
  return `${KEY_PREFIX}${userId || 'anon'}`
}

// Set of folder ids. Unreadable or malformed storage reads as nothing skipped.
export function readSkippedBinders(userId, storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem(skippedBindersKey(userId))
    const ids = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id) : [])
  } catch {
    return new Set()
  }
}

export function writeSkippedBinders(userId, ids, storage = globalThis.localStorage) {
  try {
    const list = [...(ids || [])].filter(Boolean).sort()
    if (list.length) storage?.setItem(skippedBindersKey(userId), JSON.stringify(list))
    else storage?.removeItem(skippedBindersKey(userId))
  } catch { /* storage full or blocked: the choice lasts for this session only */ }
}

// Drop ids of binders that no longer exist, so a deleted binder can't keep a
// phantom "1 skipped" count.
export function pruneSkippedBinders(ids, folders) {
  const live = new Set((folders || []).filter(f => f?.type === 'binder').map(f => f.id))
  return new Set([...(ids || [])].filter(id => live.has(id)))
}
