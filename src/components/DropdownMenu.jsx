import { useState, useRef, useEffect, useCallback, useLayoutEffect } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon, ChevronDownIcon, CloseIcon } from '../icons'
import styles from './UI.module.css'
import { useModalKeys } from './useModalKeys'
import menu from './DropdownMenu.module.css'

// Search suggestions and context menus supply their own anchor and interactions.
export function DropdownPanel({ as: Tag = 'div', className = '', ...props }) {
  return <Tag className={`${menu.surface} ${className}`} {...props} />
}

// Keep the full accessible name when a narrow toolbar hides the value or label.
export function DropdownTrigger({ open, toggle, icon: Icon, label, value, fullWidth = false, className = '', ...props }) {
  const hasValue = value !== undefined && value !== null && value !== ''
  return (
    <button type="button" className={`${menu.trigger} ${fullWidth ? menu.fullWidth : ''} ${className}`} aria-expanded={open}
      aria-label={[label, value].filter(v => v || v === 0).join(': ')} onClick={toggle} {...props}>
      {Icon && <Icon size={15} />}
      {label && <span>{label}</span>}
      {hasValue && <b>{value}</b>}
      <ChevronDownIcon size={11} />
    </button>
  )
}

function DropdownOptions({ title, options, value, onChange, close, searchable, emptyLabel }) {
  const [filter, setFilter] = useState('')
  const inputRef = useRef(null)
  const listRef = useRef(null)
  useEffect(() => { if (searchable) inputRef.current?.focus() }, [searchable])

  // Keep the selection visible on opening and rotation. Scroll only the
  // options, since scrollIntoView can move the page behind a bottom sheet.
  useLayoutEffect(() => {
    const list = listRef.current
    const revealSelection = () => {
      const item = list.querySelector('[aria-pressed="true"]')
      if (!item || !list.clientHeight) return
      const top = item.offsetTop
      const bottom = top + item.offsetHeight
      if (top < list.scrollTop || bottom > list.scrollTop + list.clientHeight) {
        list.scrollTop = top - (list.clientHeight - item.offsetHeight) / 2
      }
    }
    revealSelection()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(revealSelection)
    observer.observe(list)
    return () => observer.disconnect()
  }, [])

  // While filtering, drop group headers and match options flat.
  const query = filter.trim().toLowerCase()
  const rows = options.map(o => Array.isArray(o) ? { id: o[0], label: o[1] } : o)
  const visible = (searchable && query)
    ? rows.filter(o => !o.isGroup && String(o.label).toLowerCase().includes(query))
    : rows

  return (
    <>
      {searchable && (
        <input
          ref={inputRef}
          type="text"
          className={styles.selectSearch}
          value={filter}
          onChange={e => setFilter(e.target.value)}
          aria-label={`Filter ${title}`}
          placeholder="Filter…"
          onClick={e => e.stopPropagation()}
        />
      )}
      <div ref={listRef} className={styles.responsiveMenuList} role="group" aria-label={title}>
        {visible.map((option, index) => option.isGroup ? (
          <div key={`group:${option.label}:${index}`} className={styles.selectGroupLabel}>{option.label}</div>
        ) : (
          <button
            key={String(option.id)}
            type="button"
            disabled={option.disabled}
            aria-pressed={String(option.id) === String(value)}
            className={`${styles.responsiveMenuAction} ${String(option.id) === String(value) ? styles.responsiveMenuActionActive : ''}`}
            onClick={() => {
              if (option.disabled) return
              onChange?.(option.id)
              close()
            }}
          >
            <span>{option.label}</span>
            <span className={styles.responsiveMenuCheck} aria-hidden="true">
              {String(option.id) === String(value) ? <CheckIcon size={15} /> : null}
            </span>
          </button>
        ))}
        {visible.length === 0 && (
          <div className={styles.selectSearchEmpty}>{!rows.length && emptyLabel ? emptyLabel : 'No matches'}</div>
        )}
      </div>
    </>
  )
}

function sameStyle(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(key => a[key] === b[key])
}

// Supply { id, label, disabled? } or [id, label] for a single choice. Rich menus use
// children({ close }) to retain their own selection and dismissal behavior.
export function DropdownMenu({
  options,
  value,
  onChange,
  searchable = false,
  emptyLabel,
  title = 'Menu',
  trigger,
  children,
  align = 'right',
  direction = 'down',
  wrapClassName = '',
  panelClassName = '',
  closeLabel = 'Done',
  onOpenChange,
  portal: portalRequested = false,
  forceSheet = false,
}) {
  const [rendered, setRendered] = useState(false)
  const [closing, setClosing] = useState(false)
  const [narrow, setNarrow] = useState(false)
  const [inDialog, setInDialog] = useState(false)
  const sheet = forceSheet || narrow
  // Dialogs crop absolute descendants and backdrop-filter contains fixed ones.
  const portal = portalRequested || inDialog
  const [desktopPanelStyle, setDesktopPanelStyleState] = useState(null)
  const desktopPanelStyleRef = useRef(null)
  // Page scroll and resize re-measure continuously. Setting a fresh object
  // each time re-rendered the panel and every option in it per frame, so an
  // unchanged measurement is dropped before it reaches state.
  const setDesktopPanelStyle = useCallback((next) => {
    if (sameStyle(desktopPanelStyleRef.current, next)) return
    desktopPanelStyleRef.current = next
    setDesktopPanelStyleState(next)
  }, [])
  const ref = useRef(null)
  const panelRef = useRef(null)
  const backdropRef = useRef(null)

  const attachAnchor = useCallback(element => {
    ref.current = element
    if (element) setInDialog(!!element.closest('[role="dialog"]'))
  }, [])

  const openMenu = useCallback(() => {
    setNarrow(window.innerWidth <= 640)
    setClosing(false)
    setRendered(true)
  }, [])

  const closeMenu = useCallback(() => {
    if (!rendered || closing) return
    setClosing(true)
  }, [rendered, closing])

  useEffect(() => {
    if (!closing) return
    const closeTimeout = setTimeout(() => {
      setRendered(false)
      setClosing(false)
    }, 220)
    return () => clearTimeout(closeTimeout)
  }, [closing])

  const setOpen = (next) => {
    const current = rendered && !closing
    const nextValue = typeof next === 'function' ? next(current) : next
    if (nextValue) openMenu()
    else closeMenu()
  }

  useEffect(() => {
    if (!rendered || sheet) return
    const close = (e) => {
      if (ref.current && !ref.current.contains(e.target) &&
          !(portal && panelRef.current && panelRef.current.contains(e.target))) {
        closeMenu()
      }
    }
    document.addEventListener('mousedown', close)
    return () => {
      document.removeEventListener('mousedown', close)
    }
  }, [rendered, portal, sheet, closeMenu])

  useLayoutEffect(() => {
    if (!rendered) return

    const viewport = window.visualViewport
    const updateBounds = () => {
      const small = window.innerWidth <= 640
      if (small !== narrow) {
        setNarrow(small)
        return // Re-measure once the new panel layout is mounted.
      }
      const keyboard = viewport && viewport.height < window.innerHeight && viewport.scale === 1
      if (sheet) {
        const next = portal ? { zIndex: 750 } : {}
        // A phone keyboard can shrink the visible area without resizing the page.
        if (keyboard) {
          next.bottom = Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height)
          next.maxHeight = Math.min(540, Math.max(0, viewport.height - 12))
        }
        setDesktopPanelStyle(next)
        return
      }

      const panel = panelRef.current
      const anchor = ref.current
      if (!panel || !anchor) return
      const rect = anchor.getBoundingClientRect()
      const gap = 6
      const edge = 8
      // Wide touch screens can keep the anchored layout with the keyboard up.
      const visibleTop = keyboard ? viewport.offsetTop : 0
      const visibleBottom = keyboard ? visibleTop + viewport.height : window.innerHeight
      const above = Math.floor(rect.top - visibleTop - gap - edge)
      const below = Math.floor(visibleBottom - rect.bottom - gap - edge)
      const up = direction === 'up' ? above >= 180 || above >= below : below < 180 && above > below
      const available = up ? above : below
      // Layout widths exclude the scale transform of the opening animation.
      const width = panel.offsetWidth
      const fromLeft = align === 'left' ? rect.left + width <= window.innerWidth - edge : rect.right - width < edge
      const left = Math.max(edge, Math.min(fromLeft ? rect.left : rect.right - width, window.innerWidth - edge - width))
      const next = {
        '--menu-origin-x': fromLeft ? 'left' : 'right',
        '--menu-origin-y': up ? 'bottom' : 'top',
        '--menu-shift': up ? '6px' : '-6px',
        maxHeight: Math.min(360, Math.max(0, available)) + 'px',
        right: 'auto',
        left: (portal ? left : left - rect.left) + 'px',
        top: up ? 'auto' : (portal ? rect.bottom + gap + 'px' : 'calc(100% + 6px)'),
        bottom: up ? (portal ? window.innerHeight - rect.top + gap + 'px' : 'calc(100% + 6px)') : 'auto',
      }
      if (portal) {
        next.position = 'fixed'
        next.zIndex = 750
        next['--dropdown-anchor-width'] = rect.width + 'px'
      }
      setDesktopPanelStyle(next)
    }

    // Capture-phase, so it also hears scrolls of the menu's own option list.
    // Those never move the trigger or the panel, and re-measuring on them
    // forced a layout and re-rendered every option on every scroll frame.
    const onScroll = (e) => {
      if (panelRef.current && e.target instanceof Node && panelRef.current.contains(e.target)) return
      updateBounds()
    }

    updateBounds()
    // Asynchronous and filtered lists can change the panel's natural width.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateBounds)
    if (panelRef.current && !sheet) observer?.observe(panelRef.current)
    window.addEventListener('resize', updateBounds)
    window.addEventListener('scroll', onScroll, true)
    viewport?.addEventListener('resize', updateBounds)
    viewport?.addEventListener('scroll', updateBounds)

    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', updateBounds)
      window.removeEventListener('scroll', onScroll, true)
      viewport?.removeEventListener('resize', updateBounds)
      viewport?.removeEventListener('scroll', updateBounds)
    }
  }, [rendered, align, direction, portal, narrow, sheet, setDesktopPanelStyle])

  // Attach touchstart as non-passive so preventDefault actually works,
  // preventing the synthetic click that would otherwise activate elements beneath
  useEffect(() => {
    const el = backdropRef.current
    if (!el) return
    const handler = (e) => {
      e.preventDefault()
      e.stopPropagation()
      closeMenu()
    }
    el.addEventListener('touchstart', handler, { passive: false })
    return () => el.removeEventListener('touchstart', handler, { passive: false })
  }, [rendered, closeMenu, portal])

  const toggleMenu = () => {
    if (rendered && !closing) closeMenu()
    else openMenu()
  }
  const open = rendered && !closing

  const focusTrigger = () => ref.current?.querySelector('button:not(:disabled)')?.focus({ preventScroll: true })
  useModalKeys(panelRef, {
    active: open,
    onClose: () => { closeMenu(); focusTrigger() },
    manageFocus: false,
    trapTab: sheet || inDialog,
  })

  useEffect(() => {
    const panel = panelRef.current
    if (!open || !panel || panel.contains(document.activeElement)) return
    // A portal is outside the trigger's tab order. Enter it so Tab reaches
    // its controls, unless the trigger itself is a live search input.
    const typing = ref.current?.contains(document.activeElement) && document.activeElement.matches('input, textarea')
    if (sheet || (portal && !typing)) panel.focus({ preventScroll: true })
  }, [open, sheet, portal])

  function moveFocus(event) {
    if (!options || !open || !['ArrowDown', 'ArrowUp'].includes(event.key)) return
    const buttons = Array.from(panelRef.current.querySelectorAll('button[aria-pressed]:not(:disabled)'))
    if (!buttons.length) return
    event.preventDefault()
    const index = buttons.indexOf(event.target)
    const next = event.key === 'ArrowDown' ? index + 1 : (index < 0 ? buttons.length - 1 : index - 1)
    buttons[(next + buttons.length) % buttons.length].focus()
  }

  useEffect(() => {
    onOpenChange?.(open)
  }, [open, onOpenChange])

  const handleBackdropPointerDown = (e) => {
    e.stopPropagation()
    closeMenu()
  }

  const panelMarkup = rendered && (
    <>
      <button
        ref={backdropRef}
        tabIndex={-1}
        style={portal && sheet ? { zIndex: 749 } : undefined}
        type="button"
        className={`${styles.responsiveMenuBackdrop} ${sheet ? styles.responsiveMenuBackdropForceSheet : ''} ${closing ? styles.responsiveMenuBackdropClosing : ''}`}
        aria-label={`Close ${title}`}
        onMouseDown={handleBackdropPointerDown}
        onClick={e => { e.stopPropagation(); closeMenu() }}
      />
      <DropdownPanel
        ref={panelRef}
        role={sheet ? 'dialog' : undefined}
        aria-modal={sheet || undefined}
        aria-label={sheet ? title : undefined}
        tabIndex={sheet || portal ? -1 : undefined}
        inert={closing}
        className={`${styles.responsiveMenuPanel} ${sheet ? styles.responsiveMenuPanelForceSheet : ''} ${closing ? styles.responsiveMenuPanelClosing : ''} ${panelClassName}`}
        style={desktopPanelStyle || undefined}
        onClick={e => e.stopPropagation()}
      >
        <div className={styles.responsiveMenuHeader}>
          <div className={styles.responsiveMenuHeaderTop}>
            <span className={styles.responsiveMenuTitle}>{title}</span>
            <button type="button" className={styles.responsiveMenuClose} onClick={closeMenu} aria-label={closeLabel}>
              <CloseIcon size={14} />
            </button>
          </div>
        </div>
        <div className={styles.responsiveMenuBody}>
          {options ? (
            <DropdownOptions title={title} options={options} value={value}
              onChange={onChange} close={() => { closeMenu(); focusTrigger() }} searchable={searchable} emptyLabel={emptyLabel} />
          ) : typeof children === 'function' ? children({ close: closeMenu }) : children}
        </div>
      </DropdownPanel>
    </>
  )

  return (
    <div ref={attachAnchor} onKeyDown={moveFocus} className={`${styles.responsiveMenuWrap} ${open ? styles.responsiveMenuWrapOpen : ''} ${wrapClassName}`}>
      {trigger({ open, setOpen, toggle: toggleMenu, close: closeMenu })}
      {portal ? (rendered && createPortal(panelMarkup, document.body)) : panelMarkup}
    </div>
  )
}
