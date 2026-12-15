import { useEffect, useLayoutEffect, useRef } from 'react'

/**
 * Open-modal stack. Modals nest (a confirm dialog on top of a form modal), and
 * each puts a capture-phase keydown listener on `document`. Listeners on the
 * SAME node fire in registration order, so the OUTER modal — registered first —
 * would see Escape first and close, taking the inner one with it.
 * `e.stopPropagation()` cannot prevent this; it doesn't stop other listeners on
 * the same node. So the stack decides: only the topmost modal reacts to keys.
 */
const modalStack = []

/**
 * Modal-stack keyboard + focus management, shared by Modal and any in-panel
 * overlay that must behave like a stacked dialog (e.g. the Build Assistant's
 * auto-fill dialog). While `active`, it claims the top of the modal stack —
 * modals underneath ignore keys entirely — moves focus into `elRef`, traps Tab
 * inside it, closes on Escape when `closeOnEscape` allows, and restores focus
 * on release. `onClose`/`closeOnEscape` are read through refs so the effect
 * runs once per activation yet always sees the latest values.
 *
 * Popovers (autocomplete results) claim Escape the same way but are not
 * dialogs: pass `trapTab: false` (focus moves on naturally) and
 * `manageFocus: false` (typing focus must stay where it is).
 */
export function useModalKeys(elRef, { active = true, onClose, closeOnEscape = true, trapTab = true, manageFocus = true, initialFocusRef = null } = {}) {
  const onCloseRef = useRef(onClose)
  const closeOnEscapeRef = useRef(closeOnEscape)
  useLayoutEffect(() => {
    onCloseRef.current = onClose
    closeOnEscapeRef.current = closeOnEscape
  }, [onClose, closeOnEscape])

  useEffect(() => {
    if (!active) return
    const modalEl = elRef.current
    if (!modalEl) return
    const prevActive = document.activeElement
    const focusables = () => Array.from(
      modalEl.querySelectorAll(
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter(el => el.offsetParent !== null || el === document.activeElement)

    // Claim the top of the stack for as long as this dialog is active.
    const token = {}
    modalStack.push(token)
    const isTopmost = () => modalStack[modalStack.length - 1] === token

    // Move focus into the dialog without auto-selecting a control (least
    // surprising — lands on the container, Tab then enters the content).
    // `initialFocusRef` opts a dialog out of that for search-first flows where
    // typing is the whole point: this effect runs *after* the children's, so a
    // child's autoFocus would otherwise be taken back by the line below.
    if (manageFocus) (initialFocusRef?.current || modalEl).focus({ preventScroll: true })

    const onKeyDown = (e) => {
      // A modal underneath an open one must ignore keys entirely — otherwise
      // Escape closes the whole stack and Tab is trapped by the wrong dialog.
      if (!isTopmost()) return
      if (e.key === 'Escape') {
        // Topmost owns Escape either way: close when allowed, otherwise swallow
        // it so a lower modal can't close out from under this dialog.
        e.stopPropagation()
        if (closeOnEscapeRef.current) onCloseRef.current?.()
        return
      }
      if (e.key !== 'Tab' || !trapTab) return
      const items = focusables()
      if (!items.length) { e.preventDefault(); modalEl.focus({ preventScroll: true }); return }
      const first = items[0]
      const last = items[items.length - 1]
      const focused = document.activeElement
      if (e.shiftKey && (focused === first || focused === modalEl)) {
        e.preventDefault(); last.focus()
      } else if (!e.shiftKey && focused === last) {
        e.preventDefault(); first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      const i = modalStack.indexOf(token)
      if (i !== -1) modalStack.splice(i, 1)
      if (manageFocus && prevActive && typeof prevActive.focus === 'function') {
        prevActive.focus({ preventScroll: true })
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, trapTab, manageFocus])
}
