import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { CheckIcon, CloseIcon, StacksViewIcon, UndoIcon, WarningIcon } from '../icons'
import styles from './ToastContext.module.css'

const ToastContext = createContext(null)

/**
 * House style for toast copy: one complete sentence, ending in a full stop.
 *
 * Applied centrally rather than left to 62 call sites, because half the
 * messages end in an interpolated runtime string — `Rename failed:
 * ${err.message}` — and whether *that* arrives punctuated depends on whoever
 * threw it. Postgres, fetch, and our own `new Error()` all differ, so a literal
 * "." in the template produces "…already exists.." about a third of the time.
 *
 * Idempotent: a message already ending in terminal punctuation is untouched, so
 * call sites that read as finished sentences in source stay that way.
 */
const TERMINAL_PUNCTUATION = /[.!?…:]$/

export function formatToastMessage(message) {
  const text = String(message ?? '').trimEnd()
  if (!text) return text
  return TERMINAL_PUNCTUATION.test(text) ? text : `${text}.`
}

function Toast({ toast, dismiss, act }) {
  const [failed, setFailed] = useState(false)
  const actionable = toast.actionLabel && toast.onAction
  const card = actionable && toast.undoCard
  return (
    <div className={styles.toast} data-card={card ? 'true' : undefined}>
      {card ? (
        <>
          {card.image && !failed
            ? <img className={styles.cardThumb} alt="" src={card.image} onError={() => setFailed(true)} />
            : <span className={styles.cardThumb}><StacksViewIcon size={20} /></span>}
          <div className={styles.cardCopy}>
            <strong>{card.name}</strong>
            <span>{toast.message}</span>
          </div>
        </>
      ) : (
        <>
          {toast.tone === 'success' && <CheckIcon size={18} className={styles.success} />}
          {toast.tone === 'error' && <WarningIcon size={18} className={styles.error} />}
          <span className={styles.message}>{toast.message}</span>
        </>
      )}
      {actionable && (
        <button type="button" className={styles.action} onClick={() => act(toast)}>
          {card && <UndoIcon size={16} />}{toast.actionLabel}
        </button>
      )}
      <button type="button" className={styles.dismiss} onClick={() => dismiss(toast.id)} aria-label="Dismiss notification">
        <CloseIcon size={16} />
      </button>
      {card && Number.isFinite(toast.duration) && toast.duration > 0 && (
        <span className={styles.timer} style={{ animationDuration: `${toast.duration}ms` }} aria-hidden="true" />
      )}
    </div>
  )
}

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([])
  const timers = useRef(new Map())

  const dismissToast = useCallback((id) => {
    const timer = timers.current.get(id)
    if (timer) clearTimeout(timer)
    timers.current.delete(id)
    setToasts(prev => prev.filter(toast => toast.id !== id))
  }, [])

  const showToast = useCallback((message, opts = {}) => {
    if (!message) return null
    const text = formatToastMessage(message)
    if (!text) return null
    const id = crypto.randomUUID()
    const duration = opts.duration ?? 3200
    setToasts(prev => [...prev.slice(-2), {
      id,
      duration,
      undoCard: opts.undoCard,
      message: text,
      tone: opts.tone || 'success',
      actionLabel: opts.actionLabel || null,
      onAction: typeof opts.onAction === 'function' ? opts.onAction : null,
    }])
    // `duration: 0` (or Infinity) keeps a toast up until it is acted on or
    // dismissed. Needed for the service-worker update prompt, whose entire
    // value is still being there when the user is ready to reload.
    //
    // Passing Infinity to setTimeout does NOT do this: the spec coerces a
    // non-finite delay to 0, so the toast would vanish on the next tick —
    // looking like a flicker rather than a notification.
    if (Number.isFinite(duration) && duration > 0) {
      timers.current.set(id, window.setTimeout(() => dismissToast(id), duration))
    }
    return id
  }, [dismissToast])

  useEffect(() => () => {
    for (const timer of timers.current.values()) clearTimeout(timer)
    timers.current.clear()
  }, [])

  const value = useMemo(() => ({
    showToast,
    success: (message, opts) => showToast(message, { ...opts, tone: 'success' }),
    error: (message, opts) => showToast(message, { ...opts, tone: 'error' }),
    dismissToast,
  }), [showToast, dismissToast])

  const runAction = toast => {
    dismissToast(toast.id)
    Promise.resolve(toast.onAction()).catch(() => {})
  }

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        className={styles.toastStack}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {toasts.map(toast => (
          <Toast key={toast.id} toast={toast} dismiss={dismissToast} act={runAction} />
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast must be used inside ToastProvider')
  return ctx
}
