import { Children, isValidElement, forwardRef, useState, useRef, useEffect } from 'react'
import { DropdownMenu, DropdownPanel, DropdownTrigger } from './DropdownMenu'
import styles from './UI.module.css'
import { useModalKeys } from './useModalKeys'
import { ChevronDownIcon, CloseIcon, ImportIcon } from '../icons'
import { useBottomBarClearance, MOBILE_TOOLBAR_HEIGHT, HEADER_TOOLBAR_QUERY } from './bottomBarClearance'

export { DropdownMenu, DropdownPanel, DropdownTrigger, useModalKeys }

// Chevron with the open-state rotation the menus need. The glyph itself comes
// from the icon system — this only adds the rotate class.
function Chevron({ open = false }) {
  return (
    <ChevronDownIcon
      size={10}
      className={`${styles.chevronIcon}${open ? ` ${styles.chevronIconOpen}` : ''}`}
    />
  )
}

export function Button({
  children,
  variant = 'default',
  size = 'md',
  onClick,
  disabled,
  type = 'button',
  className = '',
  active = false,
  block = false,
  icon = false,
  style,
  // Pass the success flag of a Save/Copy-style button ("Copied", "Saved").
  // Turning it on pulses the button once and fades the new label in;
  // turning it off swaps back instantly. Leave undefined on ordinary buttons —
  // it adds a wrapper span around the children.
  confirmed,
  ...props
}) {
  const content = confirmed === undefined ? children : (
    <span
      key={confirmed ? 'confirmed' : 'idle'}
      className={`${styles.btnSwap}${confirmed ? ` ${styles.btnSwapIn}` : ''}`}
    >
      {children}
    </span>
  )
  return (
    <button
      type={type}
      className={[
        styles.btn,
        styles[variant],
        styles[size],
        active ? styles.active : '',
        block ? styles.block : '',
        icon ? styles.iconOnly : '',
        confirmed ? styles.btnConfirmed : '',
        className,
      ].filter(Boolean).join(' ')}
      onClick={onClick}
      disabled={disabled}
      style={style}
      {...props}
    >
      {content}
    </button>
  )
}

// forwardRef so callers can focus the field (the Move dialog autofocuses its
// "new folder name" input the moment the create form opens).
export const Input = forwardRef(function Input(
  { value, onChange, placeholder, type = 'text', className = '', clearable = false, onClear, ...props },
  ref,
) {
  const hasValue = value != null && String(value).length > 0
  const clear = () => { if (onClear) onClear(); else onChange?.({ target: { value: '' } }) }
  if (!clearable) {
    return (
      <input
        ref={ref}
        type={type}
        className={`${styles.input} ${className}`}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        {...props}
      />
    )
  }
  return (
    <span className={styles.searchWrap}>
      <input
        ref={ref}
        type={type}
        className={`${styles.input} ${className}`}
        style={{ paddingRight: 32 }}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        {...props}
      />
      {hasValue && (
        <button
          type="button"
          className={styles.searchClear}
          onMouseDown={e => e.preventDefault()}
          onClick={clear}
          aria-label="Clear"
        >
          <CloseIcon size={12} />
        </button>
      )}
    </span>
  )
})

/**
 * Search/filter input with a built-in clear (✕) button. A drop-in for a raw
 * `<input>`: the passed `className` styles the inner input exactly as before, a
 * flex wrapper positions the clear button on the right, and every extra prop
 * (name, onKeyDown, onFocus, autoFocus, …) forwards through. Clearing calls
 * `onClear` when given, else fires `onChange` with an empty value. The clear
 * button prevents default on mousedown so it never blurs the input (keeps
 * focus-driven autocomplete dropdowns open).
 */
export const SearchInput = forwardRef(function SearchInput(
  { value, onChange, onClear, className = '', style, wrapClassName = '', wrapStyle, leadingIcon = null, ...props },
  ref,
) {
  const hasValue = value != null && String(value).length > 0
  const clear = () => { if (onClear) onClear(); else onChange?.({ target: { value: '' } }) }
  return (
    <span className={`${styles.searchWrap} ${wrapClassName}`} style={wrapStyle}>
      {leadingIcon && <span className={styles.searchLeadingIcon} aria-hidden="true">{leadingIcon}</span>}
      <input
        ref={ref}
        className={className}
        // paddingRight last so it wins over a caller `padding` shorthand and
        // always leaves room for the clear button.
        style={{ width: '100%', ...(leadingIcon ? { paddingLeft: 34 } : {}), ...style, paddingRight: 32 }}
        value={value}
        onChange={onChange}
        {...props}
      />
      {hasValue && (
        <button
          type="button"
          className={styles.searchClear}
          onMouseDown={e => e.preventDefault()}
          onClick={clear}
          aria-label="Clear search"
        >
          <CloseIcon size={12} />
        </button>
      )}
    </span>
  )
})

export function Select({ value, onChange, children, className = '', panelClassName = '', style, disabled = false, title = 'Select option', menuDirection = 'down', portal = false, searchable = false }) {
  // Flatten <option> and <optgroup> children. Groups become non-selectable
  // header rows ({ isGroup, label }) followed by their options.
  const rawOptions = []
  for (const child of Children.toArray(children)) {
    if (!isValidElement(child)) continue
    if (child.type === 'option') {
      rawOptions.push({ id: child.props.value, label: child.props.children, disabled: !!child.props.disabled })
    } else if (child.type === 'optgroup') {
      const groupOptions = Children.toArray(child.props.children)
        .filter(c => isValidElement(c) && c.type === 'option')
      if (!groupOptions.length) continue
      rawOptions.push({ isGroup: true, label: child.props.label })
      for (const c of groupOptions) {
        rawOptions.push({ id: c.props.value, label: c.props.children, disabled: !!c.props.disabled })
      }
    }
  }

  const createOption = rawOptions.find(option => {
    if (option.isGroup) return false
    const labelText = typeof option.label === 'string' ? option.label : ''
    return String(option.id) === 'new' || /create new/i.test(labelText)
  })

  const options = createOption
    ? [createOption, ...rawOptions.filter(option => option !== createOption)]
    : rawOptions

  const selected = options.find(option => !option.isGroup && String(option.id) === String(value))
    || options.find(option => !option.isGroup)
    || null

  const handleSelect = (nextValue) => {
    if (!onChange) return
    onChange({
      target: { value: nextValue },
      currentTarget: { value: nextValue },
    })
  }

  return (
    <DropdownMenu
      options={options}
      value={value}
      onChange={handleSelect}
      searchable={searchable}
      title={title}
      align="left"
      direction={menuDirection}
      wrapClassName={styles.selectWrap}
      panelClassName={panelClassName}
      portal={portal}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className={`${styles.select} ${open ? styles.selectOpen : ''} ${disabled ? styles.selectDisabled : ''} ${className}`}
          style={style}
          onClick={() => !disabled && toggle()}
          aria-haspopup="menu"
          aria-expanded={disabled ? false : open}
          disabled={disabled}
        >
          <span className={styles.selectLabel}>{selected?.label || ''}</span>
          <span className={styles.selectChevron}><Chevron open={open} /></span>
        </button>
      )}
    />
  )
}

export function ProgressBar({ value, label }) {
  return (
    <div className={styles.progressWrap}>
      <div className={styles.progressBar} style={{ width: `${value}%` }} />
      {label && <div className={styles.progressLabel}>{label}</div>}
    </div>
  )
}

export function ErrorBox({ children }) {
  if (!children) return null
  return <div className={styles.errorBox}>{children}</div>
}

export function EmptyState({ children }) {
  return <div className={styles.empty}>{children}</div>
}

export function LibraryEmptyState({
  icon,
  title,
  description,
  importAction,
  manualAction,
  importFirst = true,
  footer,
  compact = false,
}) {
  const [dragover, setDragover] = useState(false)
  const [fileError, setFileError] = useState('')

  const handleDrop = async (event) => {
    event.preventDefault()
    setDragover(false)
    if (importAction?.disabled) return

    const file = event.dataTransfer.files?.[0]
    if (!file) return
    if (!/\.(csv|txt)$/i.test(file.name || '')) {
      setFileError('Use a .csv or .txt file.')
      return
    }

    setFileError('')
    try {
      await importAction?.onFile?.(file)
    } catch {
      setFileError('Could not read that file. Try again or open the import flow.')
    }
  }

  const importControl = importAction ? (
    <button
      type="button"
      className={`${styles.libraryImport}${dragover ? ` ${styles.libraryImportDragover}` : ''}${importFirst ? '' : ` ${styles.libraryImportSecondary}`}`}
      onClick={importAction.onClick}
      onDragOver={event => {
        event.preventDefault()
        if (!importAction.disabled) setDragover(true)
      }}
      onDragLeave={() => setDragover(false)}
      onDrop={handleDrop}
      disabled={importAction.disabled}
      title={importAction.disabledTitle}
    >
      <span className={styles.libraryImportIcon}><ImportIcon size={22} /></span>
      <span className={styles.libraryImportCopy}>
        <strong>{importAction.label}</strong>
        <span>{importAction.description}</span>
      </span>
      <span className={styles.libraryImportArrow} aria-hidden="true">›</span>
    </button>
  ) : null

  const manualControl = manualAction ? (
    <Button
      variant={importFirst ? 'secondary' : 'default'}
      onClick={manualAction.onClick}
      disabled={manualAction.disabled}
      title={manualAction.disabledTitle}
      className={styles.libraryManualAction}
    >
      {manualAction.icon}
      <span>{manualAction.label}</span>
    </Button>
  ) : null

  return (
    <section className={`${styles.libraryEmpty}${compact ? ` ${styles.libraryEmptyCompact}` : ''}`} aria-label={title}>
      <div className={styles.libraryEmptyIcon} aria-hidden="true">{icon}</div>
      <h2 className={styles.libraryEmptyTitle}>{title}</h2>
      <p className={styles.libraryEmptyDescription}>{description}</p>

      <div className={styles.libraryEmptyActions}>
        {importFirst ? importControl : manualControl}
        {importControl && manualControl && (
          <div className={styles.libraryEmptyDivider}><span>or</span></div>
        )}
        {importFirst ? manualControl : importControl}
        {fileError && <p className={styles.libraryFileError} role="alert">{fileError}</p>}
      </div>

      {footer && <div className={styles.libraryEmptyFooter}>{footer}</div>}
    </section>
  )
}

export function DropZone({ onFile, title, subtitle, onActivate, accept = '.csv' }) {
  const [dragover, setDragover] = useState(false)
  const ref = useRef()
  return (
    <div
      className={`${styles.dropZone}${dragover ? ' ' + styles.dragover : ''}`}
      onClick={() => onActivate ? onActivate() : ref.current?.click()}
      onDragOver={e => { e.preventDefault(); setDragover(true) }}
      onDragLeave={() => setDragover(false)}
      onDrop={e => { e.preventDefault(); setDragover(false); onFile(e.dataTransfer.files[0]) }}
    >
      <div className={styles.dropIcon}>⬡</div>
      <div className={styles.dropTitle}>{title}</div>
      {/* Text, never HTML: the old innerHTML render was an XSS sink waiting for a caller. */}
      <div className={styles.dropSub}>{subtitle}</div>
      <input ref={ref} type="file" accept={accept} style={{ display: 'none' }}
        onChange={e => e.target.files[0] && onFile(e.target.files[0])} />
    </div>
  )
}

export function Modal({
  ariaLabel,
  children,
  onClose,
  allowOverflow = true,
  // Modal normally measures its content and animates its own height to fit.
  // That is right for a dialog whose content is stable, and wrong for one whose
  // content changes as you use it — a multi-step flow resizes under the
  // pointer on every step, every status line and every expanded row. Pass
  // false and size the dialog from CSS instead; the content is then expected to
  // scroll inside it.
  autoHeight = true,
  showClose = true,
  closeOnOverlay = true,
  closeOnEscape = true,
  className = '',
  contentClassName = '',
  sideRails = null,
  // Focus this control on open instead of the dialog container. For dialogs
  // that exist to be typed into; leave unset everywhere else.
  initialFocusRef = null,
}) {
  const modalRef = useRef(null)
  const modalContentRef = useRef(null)
  const [modalHeight, setModalHeight] = useState(null)
  const handleOverlayClick = (e) => {
    if (e.target !== e.currentTarget) return
    if (!closeOnOverlay) return
    onClose?.()
  }

  // Keyboard + focus management: Escape closes, Tab is trapped within the
  // dialog, and focus is restored to the previously-focused element on close.
  useModalKeys(modalRef, { onClose, closeOnEscape, initialFocusRef })

  useEffect(() => {
    if (!autoHeight) { setModalHeight(null); return }
    const modalEl = modalRef.current
    const contentEl = modalContentRef.current
    if (!modalEl || !contentEl) return

    let frame = 0
    const updateHeight = () => {
      const computed = window.getComputedStyle(modalEl)
      const paddingY =
        parseFloat(computed.paddingTop || '0') +
        parseFloat(computed.paddingBottom || '0') +
        parseFloat(computed.borderTopWidth || '0') +
        parseFloat(computed.borderBottomWidth || '0')
      const nextHeight = contentEl.offsetHeight + paddingY
      setModalHeight(prev => (prev === nextHeight ? prev : nextHeight))
    }

    updateHeight()
    frame = window.requestAnimationFrame(updateHeight)

    const observer = new ResizeObserver(() => {
      if (frame) window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(updateHeight)
    })

    observer.observe(contentEl)
    window.addEventListener('resize', updateHeight)

    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', updateHeight)
    }
  }, [autoHeight])

  const dialog = (
    <div
      ref={modalRef}
      role="dialog"
      aria-label={ariaLabel}
      aria-modal="true"
      tabIndex={-1}
      className={`${styles.modal} ${allowOverflow ? styles.modalAllowOverflow : ''} ${className}`}
      style={modalHeight ? { height: `${modalHeight}px` } : undefined}
      onClick={e => e.stopPropagation()}
    >
      {showClose && (
        <button className={styles.closeBtn} onClick={e => { e.stopPropagation(); onClose?.() }}><CloseIcon size={13} /></button>
      )}
      <div ref={modalContentRef} className={`${styles.modalContent} ${allowOverflow ? styles.modalContentAllowOverflow : ''} ${contentClassName}`}>
        {children}
      </div>
    </div>
  )

  return (
    <div className={styles.overlay} onClick={handleOverlayClick}>
      {/* `sideRails` puts controls in the gutter beside the dialog rather than
          inside it — the dialog clips its own overflow, so anything hung off
          its edge would be cut. The stage is what centres the group; clicking
          its empty space still closes, same as the overlay. */}
      {sideRails ? (
        <div className={styles.modalStage} onClick={handleOverlayClick}>
          {sideRails.before}
          {dialog}
          {sideRails.after}
        </div>
      ) : dialog}
    </div>
  )
}

/**
 * Destructive-action confirm. Use instead of window.confirm() — the native
 * dialog can't be themed, blocks the event loop, and looks like a browser
 * warning rather than part of the app. Built on Modal, so it gets the focus
 * trap, Escape handling and scroll lock for free.
 */
export function ConfirmModal({
  title = 'Are you sure?',
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  variant = 'danger',
  busy = false,
  onConfirm,
  onClose,
}) {
  return (
    <Modal onClose={onClose} allowOverflow={false} className={styles.confirmModal}>
      {/* title={null} for callers that only need a message */}
      {title && <h3 className={styles.confirmTitle}>{title}</h3>}
      {/* div, not p: `message` may be a node (e.g. split paragraphs), and a <p>
          inside a <p> is invalid and gets re-parented by the browser. */}
      {message && <div className={styles.confirmMessage}>{message}</div>}
      <div className={styles.confirmActions}>
        <Button variant="secondary" size="sm" onClick={onClose} disabled={busy}>{cancelLabel}</Button>
        <Button variant={variant} size="sm" onClick={onConfirm} disabled={busy}>
          {busy ? 'Working…' : confirmLabel}
        </Button>
      </div>
    </Modal>
  )
}

export function SectionHeader({ title, action }) {
  return (
    <div className={styles.sectionHeader}>
      <h2 className={styles.sectionTitle}>{title}</h2>
      {action}
    </div>
  )
}

export function ResponsiveHeaderActions({ primary = null, children, menuLabel = 'More actions', mobileExtra = null, mobileToolbar = false }) {
  const [open, setOpen] = useState(false)
  const [panelClosing, setPanelClosing] = useState(false)
  const panelTimerRef = useRef(null)
  const ref = useRef(null)

  const openPanel  = () => {
    clearTimeout(panelTimerRef.current)
    panelTimerRef.current = null
    setPanelClosing(false)
    setOpen(true)
  }
  const closePanel = () => {
    if (panelTimerRef.current) return
    setPanelClosing(true)
    panelTimerRef.current = setTimeout(() => {
      setOpen(false)
      setPanelClosing(false)
      panelTimerRef.current = null
    }, 150)
  }
  const togglePanel = () => { if (open && !panelClosing) closePanel(); else openPanel() }

  useEffect(() => () => clearTimeout(panelTimerRef.current), [])
  const mobileToolbarChildren = isValidElement(children) ? children.props.children : children

  // .headerFloatingToolbar goes position:fixed at the bottom edge below 980px;
  // tell anything else anchored down there (the toast stack) to clear it.
  useBottomBarClearance({
    active: mobileToolbar,
    height: MOBILE_TOOLBAR_HEIGHT,
    query: HEADER_TOOLBAR_QUERY,
  })

  useEffect(() => {
    if (!open) return
    const handle = (e) => {
      if (ref.current && !ref.current.contains(e.target)) closePanel()
    }
    document.addEventListener('mousedown', handle)
    return () => document.removeEventListener('mousedown', handle)
  }, [open])

  return (
    <div className={styles.headerActionShell} ref={ref}>
      <div className={styles.headerActionDesktop}>
        {primary}
        {children}
      </div>

      <div className={styles.headerActionMobile}>
        {mobileExtra ? <div className={styles.headerActionMobileExtra}>{mobileExtra}</div> : null}
        {mobileToolbar ? (
          <div className={styles.headerFloatingToolbar} aria-label={menuLabel}>
            {primary}
            {mobileToolbarChildren}
          </div>
        ) : (
          <>
            {primary}
            <button
              className={styles.headerMenuBtn}
              onClick={togglePanel}
              aria-label={menuLabel}
              aria-expanded={open}
            >
              <span />
              <span />
              <span />
            </button>
            {(open || panelClosing) && (
              <DropdownPanel className={`${styles.headerMenuPanel}${panelClosing ? ` ${styles.headerMenuPanelClosing}` : ''}`}>
                {children}
              </DropdownPanel>
            )}
          </>
        )}
      </div>
    </div>
  )
}

export function Badge({ children, variant = 'default' }) {
  return <span className={`${styles.badge} ${styles['badge_' + variant]}`}>{children}</span>
}
