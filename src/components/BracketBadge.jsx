import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { BRACKET_META, UNOFFICIAL_BRACKET_NOTE } from '../lib/commanderBracket'
import { BRACKET_LIMITS, LEGACY_BRACKET_LABELS } from '../lib/commanderBracketRules'
import { EditIcon } from '../icons'
import styles from './BracketBadge.module.css'

export { BRACKET_META }

/**
 * Commander Bracket pill for the deck stats row. Click to expand the full
 * estimate: rule-by-rule reasons, flagged cards, soft signals, the combo
 * check, and a manual 1–5 override.
 *
 * @param {Object}   analysis     analyzeBracket() result
 * @param {number}   bracket      Effective bracket (override ?? estimated)
 * @param {boolean}  isOverridden Whether a manual override is active
 * @param {Function} onOverride   (n|null) => void — null resets to auto
 * @param {Object}   combos       Optional: { fetched, loading, onCheck }
 * @param {number}   legacy       Optional: a manual bracket the owner chose
 *                                under the pre-December 2026 rules and has not
 *                                reviewed yet. Shown, never applied: the numbers
 *                                changed meaning, so the owner re-picks or keeps
 *                                the estimate (onOverride(null)).
 */
const COMBO_PREVIEW_COUNT = 5

// `unofficial`: the deck is Oathbreaker or Brawl, where brackets are only an
// estimate on Commander's scale (isUnofficialBracketFormat).
export default function BracketBadge({ analysis, bracket, isOverridden, onOverride, combos, variant, legacy = null, unofficial = false }) {
  const [open, setOpen] = useState(false)
  const [showAllCombos, setShowAllCombos] = useState(false)
  const [popoverStyle, setPopoverStyle] = useState(null)
  const rootRef = useRef(null)
  const popoverRef = useRef(null)
  const meta = BRACKET_META[bracket] || BRACKET_META[1]
  const canOverride = typeof onOverride === 'function'
  const legacyLabel = legacy != null ? LEGACY_BRACKET_LABELS[legacy] : null

  useEffect(() => {
    if (!open) return
    const onDocClick = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target) &&
          !(popoverRef.current && popoverRef.current.contains(e.target))) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])

  // Positioned as a fixed-position portal so the popover always renders above
  // surrounding chrome and is never clipped by an ancestor's overflow:hidden
  // (e.g. the deck art banner).
  useLayoutEffect(() => {
    if (!open) return
    const updatePosition = () => {
      const rootEl = rootRef.current
      if (!rootEl) return
      const rect = rootEl.getBoundingClientRect()
      const sideGap = 12
      const width = Math.min(360, window.innerWidth - sideGap * 2)
      const left = Math.min(
        Math.max(sideGap, Math.floor(rect.left)),
        Math.max(sideGap, window.innerWidth - sideGap - width)
      )
      const availableBelow = window.innerHeight - rect.bottom - 12
      const availableAbove = rect.top - 12
      const openAbove = availableBelow < 200 && availableAbove > availableBelow
      const maxHeight = Math.min(480, Math.max(160, openAbove ? availableAbove : availableBelow))
      const style = { position: 'fixed', left, width, maxHeight, zIndex: 1000 }
      if (openAbove) style.bottom = Math.max(12, window.innerHeight - rect.top + 6)
      else style.top = Math.min(rect.bottom + 6, window.innerHeight - 12 - maxHeight)
      setPopoverStyle(style)
    }
    // Scrolling the popover's own content never moves its anchor; skip it so
    // a scroll there doesn't force a layout and re-render on every frame.
    const onScroll = (e) => {
      if (popoverRef.current && e.target instanceof Node && popoverRef.current.contains(e.target)) return
      updatePosition()
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open])

  if (!analysis) return null

  // Caps follow the bracket on the pill (the declared one when overridden),
  // so "5 / 6" reads against the limit the owner is actually claiming.
  const limits = BRACKET_LIMITS[bracket] || null
  const capOf = n => (limits && Number.isFinite(n) ? n : null)
  const chipGroups = [
    { title: 'Game Changers', items: analysis.gameChangers, cap: capOf(limits?.gc) },
    { title: 'Permanent Fast Mana', items: analysis.permanentFastMana || [], cap: capOf(limits?.pfm) },
    { title: 'Mass land denial', items: analysis.massLandDenial },
    { title: 'Extra turns', items: analysis.extraTurns },
  ].filter(g => g.items.length > 0)

  const comboList = analysis.twoCardCombos
  const shownCombos = showAllCombos ? comboList : comboList.slice(0, COMBO_PREVIEW_COUNT)

  const softSignals = []
  if (analysis.tutors.length) softSignals.push(`${analysis.tutors.length} tutor${analysis.tutors.length === 1 ? '' : 's'}`)
  if (analysis.fastMana.length) softSignals.push(`fast mana ×${analysis.fastMana.length}`)

  return (
    <div className={styles.root} ref={rootRef}>
      <button
        type="button"
        className={`${styles.pill} ${variant === 'onArt' ? styles.pillOnArt : ''}`}
        style={{ borderColor: `${meta.color}55`, color: meta.color }}
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
      >
        <span className={styles.pillNumber} style={{ background: meta.color }}>{bracket}</span>
        <span className={styles.pillLabel}>{meta.label}</span>
        {isOverridden
          ? <span className={styles.pillMark} title="Manually set"><EditIcon size={10} /></span>
          : legacyLabel
            ? <span className={styles.pillMark} title="A bracket chosen under the old rules needs a review">review</span>
            : <span className={styles.pillMark} title={unofficial ? UNOFFICIAL_BRACKET_NOTE : undefined}>{unofficial ? 'unofficial' : 'est.'}</span>}
        {unofficial && (isOverridden || legacyLabel) && (
          <span className={styles.pillMark} title={UNOFFICIAL_BRACKET_NOTE}>unofficial</span>
        )}
        <span className={styles.pillChevron}>{open ? '▴' : '▾'}</span>
      </button>

      {open && popoverStyle && createPortal(
        <div ref={popoverRef} className={styles.popover} style={popoverStyle}>
          <div className={styles.popHeader}>
            <span className={styles.popCircle} style={{ background: meta.color }}>{bracket}</span>
            <div>
              <div className={styles.popTitle} style={{ color: meta.color }}>
                Bracket {bracket} · {meta.label}
              </div>
              <div className={styles.popDesc}>{meta.desc}</div>
              {unofficial && <div className={styles.popDesc}>{UNOFFICIAL_BRACKET_NOTE}</div>}
            </div>
          </div>

          {legacyLabel && (
            <div className={`${styles.popSection} ${styles.legacySection}`}>
              <div className={styles.popSectionTitle}>Set before the December 2026 rules</div>
              <div className={styles.legacyText}>
                You chose Legacy B{legacy} {legacyLabel}. The brackets were redefined on
                14 December 2026, so that number no longer means the same thing.
                {canOverride ? ' Pick a bracket below, or keep the new estimate.' : ' Review it in the deck builder.'}
              </div>
              {canOverride && (
                <button type="button" className={styles.legacyKeepBtn} onClick={() => onOverride(null)}>
                  Keep the estimate (Bracket {analysis.bracket})
                </button>
              )}
            </div>
          )}

          <div className={styles.popSection}>
            <div className={styles.popSectionTitle}>
              Estimate{isOverridden ? ` — auto would be Bracket ${analysis.bracket}` : ''}
            </div>
            {analysis.reasons.length === 0 ? (
              <div className={styles.popClean}>
                No Game Changers, mass land denial, extra turns, or detected two-card
                combos, so it sits at the Bracket 2 (Battlecruiser) baseline. Exhibition
                has the same limits and differs only in intent, so set 1 manually for a
                theme-first deck.
              </div>
            ) : (
              <ul className={styles.reasonList}>
                {analysis.reasons.map((r, i) => (
                  <li key={i}>
                    <span className={styles.reasonLevel}>B{r.level}+</span> {r.reason}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {chipGroups.map(group => (
            <div key={group.title} className={styles.popSection}>
              <div className={styles.popSectionTitle}>
                {group.title}
                <span className={styles.flagCount}>{group.items.length}{group.cap != null ? ` / ${group.cap}` : ''}</span>
              </div>
              <div className={styles.chipRow}>
                {group.items.map(name => <span key={name} className={styles.chip}>{name}</span>)}
              </div>
            </div>
          ))}

          {comboList.length > 0 && (
            <div className={styles.popSection}>
              <div className={styles.popSectionTitle}>
                Two-card combos
                <span className={styles.flagCount}>{comboList.length}</span>
              </div>
              <div className={styles.comboList}>
                {shownCombos.map(c => (
                  <div key={c.names.join('|')} className={styles.comboRow}>
                    <span className={styles.comboNames}>{c.names.join(' + ')}</span>
                  </div>
                ))}
              </div>
              {comboList.length > COMBO_PREVIEW_COUNT && (
                <button type="button" className={styles.moreBtn} onClick={() => setShowAllCombos(v => !v)}>
                  {showAllCombos ? 'Show fewer' : `Show all ${comboList.length}`}
                </button>
              )}
            </div>
          )}

          {softSignals.length > 0 && (
            <div className={styles.popSoft}>Soft signals (no bracket impact): {softSignals.join(' · ')}</div>
          )}

          {combos && (
            <>
              <button
                type="button"
                className={styles.comboBtn}
                onClick={() => combos.onCheck()}
                disabled={combos.loading}
              >
                {combos.loading
                  ? 'Checking combos…'
                  : combos.fetched
                    ? 'Recheck combos'
                    : 'Run combo check for a full estimate'}
              </button>
              {combos.fetched && !combos.loading && (
                <div
                  className={`${styles.comboCheckResult} ${(combos.nameLists?.length || 0) > 0 ? styles.comboCheckSuccess : styles.comboCheckEmpty}`}
                  role="status"
                >
                  {(combos.nameLists?.length || 0) === 0
                    ? 'No combos found.'
                    : `Found ${combos.nameLists.length} combo${combos.nameLists.length === 1 ? '' : 's'}.`}
                </div>
              )}
            </>
          )}

          {canOverride && (
            <div className={styles.popSection}>
              <div className={styles.popSectionTitle}>Set manually</div>
              <div className={styles.overrideRow}>
                {[1, 2, 3, 4, 5].map(n => {
                  const m = BRACKET_META[n]
                  const active = n === bracket
                  return (
                    <button
                      key={n}
                      type="button"
                      className={styles.overrideBtn}
                      style={{
                        borderColor: `${m.color}66`,
                        color: active ? '#0a0a0f' : m.color,
                        background: active ? m.color : 'transparent',
                      }}
                      title={m.label}
                      onClick={() => onOverride(n)}
                    >
                      {n}
                    </button>
                  )
                })}
                {isOverridden && (
                  <button type="button" className={styles.resetBtn} onClick={() => onOverride(null)}>
                    Reset to auto
                  </button>
                )}
              </div>
            </div>
          )}

          <div className={styles.popFootnote}>
            Estimated minimum bracket from the official rules and Game Changers list
            of 14 December 2026. Brackets are a pregame conversation tool, and intent
            matters as much as the list.
            {!analysis.combosChecked && combos ? ' Combo detection has not run yet.' : ''}
          </div>
        </div>,
        document.body
      )}
    </div>
  )
}
