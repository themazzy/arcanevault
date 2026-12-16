// Tune deck — the review screen for planDeckTuning (plan §6.5). Read-only until
// the owner acts: every proposal lives in memory. "Save as private copy" writes
// a new deck; "Apply to this deck" (only offered on the owner's own builder
// deck, via `onApply`) changes the deck in one transaction that can be undone
// until the deck is next edited.
//
// Rendered inside the Build Assistant, which owns the inputs (ranked deck rows,
// candidate pools, combo data) so the tuner judges cards by exactly the ranking
// Auto Build picks them by.

import { useMemo, useRef, useState } from 'react'
import { Button, useModalKeys } from '../UI'
import { BRACKET_LABELS } from '../../lib/commanderBracket'
import { BRACKET_LIMITS } from '../../lib/commanderBracketRules'
import {
  planDeckTuning,
  TUNE_FOCUS,
  TUNE_GOAL_LABELS,
  TUNE_GOALS,
  TUNE_MAX_SWAPS,
  TUNE_SWAP_PRESETS,
  tuneLimitBracket,
  tuneTargetsFor,
  keyOfName,
} from '../../lib/deckTuning'
import { LightningIcon } from '../../icons'
import styles from './TuneDeckPanel.module.css'

const GOAL_DESC = {
  stronger: 'Upgrade the weakest slots and stay in this bracket.',
  softer: 'Replace combo pieces, extra turns, tutors and fast mana with plain cards that do the same job.',
  up: 'Use what a higher bracket allows, ranked by real upgrades, not by filling its caps.',
  down: 'Remove everything that keeps the deck above a lower bracket, with the fewest swaps.',
}

const SOURCES = [
  { id: 'owned', label: 'My collection' },
  { id: 'recommended', label: 'Collection + suggestions' },
]

/**
 * @param {Object} props
 * @param {number} props.estimate       live bracket estimate (analyzeBracket)
 * @param {number|null} props.declared  owner's declared bracket, if any
 * @param {boolean} props.combosChecked whether the estimate includes Spellbook combos
 * @param {boolean} props.combosLoading
 * @param {Function} props.onCheckCombos
 * @param {Object} props.inputs         { rows, pools, pairs, comboCompleters, roleTargets, deckColors, fillerBasic }
 * @param {string} props.source         'owned' | 'recommended'
 * @param {Function} props.onSourceChange
 * @param {Function} props.estimateFor  (swaps) => analyzeBracket result for the proposal
 * @param {Function} props.priceLabelFor (incoming) => formatted price or null
 * @param {Function} props.costOf       (swaps) => number, out-of-pocket for unowned incoming cards
 * @param {Function} props.formatCost   (number) => string
 * @param {Function} props.verifyCombos (swaps) => Promise<{ pairs: string[][] } | null>
 * @param {Function} props.onSave       ({ swaps, goal, target }) => Promise
 * @param {Function} [props.onApply]    ({ swaps, goal, target }) => Promise; applies to the open deck
 * @param {Function} props.onClose
 * @param {boolean} props.unofficial
 * @param {string|null} props.blockedReason why the deck can't be tuned yet (incomplete or oversized)
 * @param {boolean} props.embedded render as the dialog's own content (Tune on a shared deck) instead of an overlay over the assistant
 * @param {string|null} props.ownerLabel whose deck this is, when it isn't the viewer's
 * @param {number|null} [props.spendLimit] most the unowned incoming cards may cost together; null = no limit
 * @param {Function} [props.candidatePrice] (candidate) => price of one copy, null/undefined when unknown
 * @param {boolean} [props.pricing] prices are still being looked up, so the limit may hold back more than it will
 * @param {import('react').ReactNode} [props.extraControls] the assistant's own spending and binder menus
 */
export default function TuneDeckPanel({
  estimate, declared = null, combosChecked, combosLoading = false, onCheckCombos,
  inputs, source, onSourceChange, estimateFor, priceLabelFor, costOf, formatCost,
  verifyCombos, onSave, onApply = null, onClose, unofficial = false, blockedReason = null,
  embedded = false, ownerLabel = null,
  spendLimit = null, candidatePrice = null, pricing = false, extraControls = null,
}) {
  // A stay is judged against the bracket the owner plays (declared, else the
  // estimate); a move starts from what the cards measure, so "move down to my
  // declared 3" works on a deck estimated at 4.
  const chosen = declared || estimate || 2
  const measured = estimate || declared || 2
  const [goal, setGoal] = useState(() => (estimate && declared && estimate > declared ? TUNE_GOALS.DOWN : TUNE_GOALS.STRONGER))
  const [target, setTarget] = useState(() => (estimate && declared && estimate > declared ? declared : null))
  const [focus, setFocus] = useState('any')
  const [maxSwaps, setMaxSwaps] = useState(5)
  const [customSwaps, setCustomSwaps] = useState('')
  const [keepIds, setKeepIds] = useState(() => new Set())
  const [rejected, setRejected] = useState(() => new Set())
  const [openWhy, setOpenWhy] = useState(null)
  const [saving, setSaving] = useState(null) // null | 'copy' | 'apply'
  const [verifyError, setVerifyError] = useState(null)
  const cardRef = useRef(null)

  useModalKeys(cardRef, { active: true, closeOnEscape: !saving, onClose })

  const isMove = goal === TUNE_GOALS.UP || goal === TUNE_GOALS.DOWN
  const current = isMove ? measured : chosen
  const targets = tuneTargetsFor(goal, measured)
  const effectiveTarget = (goal === TUNE_GOALS.UP || goal === TUNE_GOALS.DOWN)
    ? (targets.includes(target) ? target : (goal === TUNE_GOALS.DOWN ? targets[targets.length - 1] : targets[0]) ?? null)
    : null

  const plan = useMemo(() => {
    if (!inputs) return null
    if ((goal === TUNE_GOALS.UP || goal === TUNE_GOALS.DOWN) && effectiveTarget == null) return null
    return planDeckTuning({
      goal,
      current,
      target: effectiveTarget,
      focus,
      maxSwaps,
      keepIds,
      rejected,
      spendLimit,
      priceOf: candidatePrice || (() => null),
      ...inputs,
    })
  }, [inputs, goal, current, effectiveTarget, focus, maxSwaps, keepIds, rejected, spendLimit, candidatePrice])

  const after = useMemo(() => (plan?.swaps?.length ? estimateFor(plan.swaps) : null), [plan, estimateFor])
  const cost = useMemo(() => (plan?.swaps?.length ? costOf(plan.swaps) : 0), [plan, costOf])
  const unpriced = useMemo(
    () => (plan?.swaps || []).filter(s => !s.in.owned && !s.in.filler && !priceLabelFor(s.in)).length,
    [plan, priceLabelFor],
  )
  const limitBracket = tuneLimitBracket(goal, current, effectiveTarget)
  const needsComboCheck = !!BRACKET_LIMITS[limitBracket] && !BRACKET_LIMITS[limitBracket].twoCardCombos

  const pickGoal = g => { setGoal(g); setTarget(null); setVerifyError(null) }
  const keep = id => { setKeepIds(prev => new Set(prev).add(id)); setVerifyError(null) }
  const tryAnother = name => { setRejected(prev => new Set(prev).add(keyOfName(name))); setVerifyError(null) }
  const resetChoices = () => { setKeepIds(new Set()); setRejected(new Set()); setVerifyError(null) }

  const applyCustom = value => {
    setCustomSwaps(value)
    const n = Math.floor(Number(value))
    if (Number.isFinite(n) && n >= 1) setMaxSwaps(Math.min(TUNE_MAX_SWAPS, n))
  }

  async function handleSave(kind = 'copy') {
    if (!plan || plan.status !== 'ready' || saving) return
    setVerifyError(null)
    setSaving(kind)
    try {
      // The finished list is checked with Commander Spellbook before saving
      // whenever the destination forbids two-card combos: an incoming card
      // can complete one with a card the deck keeps, and only Spellbook knows.
      if (needsComboCheck) {
        const res = await verifyCombos(plan.swaps)
        if (!res) {
          setVerifyError({ text: `Couldn’t check combos with Commander Spellbook, so nothing was ${kind === 'apply' ? 'applied' : 'saved'}. Try again in a moment.` })
          return
        }
        // A move promises the destination bracket, so ANY two-card combo left
        // in the list blocks it, including one the deck already had: when
        // combos weren't checked before planning, Tune never saw it to cut.
        // Staying in a bracket only answers for what the swaps bring in.
        const incoming = new Set(plan.swaps.map(s => keyOfName(s.in.name)))
        const pairs = res.pairs || []
        const fresh = pairs.filter(names => names.some(n => incoming.has(keyOfName(n))))
        const surviving = isMove ? pairs.filter(names => !fresh.includes(names)) : []
        if (fresh.length) {
          setVerifyError({ text: `This proposal builds a two-card combo Bracket ${limitBracket} doesn’t allow: ${fresh.map(p => p.join(' + ')).join('; ')}. Use Try another on that card.`, names: fresh.flat() })
          return
        }
        if (surviving.length) {
          const fix = combosChecked
            ? 'Check combos again so Tune can plan a cut for it.'
            : 'Press Check combos so Tune can plan a cut for it.'
          setVerifyError({ text: `Bracket ${limitBracket} doesn’t allow two-card combos, and the ${kind === 'apply' ? 'deck' : 'copy'} would still have ${surviving.map(p => p.join(' + ')).join('; ')}. ${fix}`, names: surviving.flat() })
          return
        }
      }
      if (kind === 'apply') await onApply({ swaps: plan.swaps, goal, target: effectiveTarget })
      else await onSave({ swaps: plan.swaps, goal, target: effectiveTarget })
    } catch (err) {
      setVerifyError({ text: err?.message || (kind === 'apply' ? 'Applying the tune failed. Your deck is unchanged.' : 'Saving the copy failed. Your deck is unchanged.') })
    } finally {
      setSaving(null)
    }
  }

  const fromLabel = `B${chosen} ${BRACKET_LABELS[chosen] || ''}`.trim()
  const estimateNote = declared && estimate && declared !== estimate
    ? `Declared ${declared}, estimated ${estimate}.`
    : declared ? 'Declared bracket.' : 'Estimated bracket.'
  const canApply = typeof onApply === 'function' && !ownerLabel
  const saveNote = ownerLabel
    ? `${ownerLabel}\u2019s deck is never changed; saving makes a private copy in your decks.`
    : canApply
      ? 'Nothing changes until you apply or save a copy.'
      : 'Nothing changes until you save a private copy.'

  return (
    <div className={`${styles.overlay}${embedded ? ' ' + styles.embedded : ''}`} role="dialog" aria-modal="true" aria-label="Tune deck">
      <div className={styles.card} ref={cardRef} tabIndex={-1}>
        <div className={styles.head}>
          <span className={styles.headIcon}><LightningIcon size={16} /></span>
          <div>
            <div className={styles.title}>Tune deck</div>
            <div className={styles.subtitle}>
              Plays as {fromLabel}{unofficial ? ' (unofficial)' : ''}. {estimateNote} {saveNote}
            </div>
          </div>
        </div>

        {blockedReason ? (
          <div className={`${styles.note} ${styles.warn}`}>{blockedReason}</div>
        ) : (<>
        {!combosChecked && (
          <div className={styles.note}>
            Combos aren&apos;t checked yet, so two-card combos are missing from the plan.{' '}
            <Button size="sm" variant="ghost" onClick={onCheckCombos} disabled={combosLoading}>
              {combosLoading ? 'Checking…' : 'Check combos'}
            </Button>
          </div>
        )}

        <div className={styles.section}>
          <div className={styles.label}>Goal</div>
          <div className={styles.goals}>
            {Object.values(TUNE_GOALS).map(g => {
              const disabled = (g === TUNE_GOALS.UP || g === TUNE_GOALS.DOWN) && tuneTargetsFor(g, measured).length === 0
              return (
                <button
                  key={g}
                  type="button"
                  className={`${styles.goal}${goal === g ? ' ' + styles.goalActive : ''}`}
                  onClick={() => pickGoal(g)}
                  disabled={disabled}
                  aria-pressed={goal === g}
                >
                  <span className={styles.goalLabel}>{TUNE_GOAL_LABELS[g]}</span>
                  <span className={styles.goalDesc}>{GOAL_DESC[g]}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className={styles.row}>
          {(goal === TUNE_GOALS.UP || goal === TUNE_GOALS.DOWN) && (
            <div className={styles.section}>
              <div className={styles.label}>To bracket</div>
              <div className={styles.toggles}>
                {targets.map(b => (
                  <Button key={b} size="sm" variant="toggle" active={effectiveTarget === b} onClick={() => setTarget(b)}>
                    {b} · {BRACKET_LABELS[b]}
                  </Button>
                ))}
              </div>
            </div>
          )}
          {goal === TUNE_GOALS.STRONGER && (
            <div className={styles.section}>
              <div className={styles.label}>Focus</div>
              <div className={styles.toggles}>
                {Object.entries(TUNE_FOCUS).map(([id, f]) => (
                  <Button key={id} size="sm" variant="toggle" active={focus === id} onClick={() => setFocus(id)}>
                    {f.label}
                  </Button>
                ))}
              </div>
            </div>
          )}
          <div className={styles.section}>
            <div className={styles.label}>Most swaps</div>
            <div className={styles.toggles}>
              {TUNE_SWAP_PRESETS.map(n => (
                <Button key={n} size="sm" variant="toggle" active={maxSwaps === n && !customSwaps} onClick={() => { setCustomSwaps(''); setMaxSwaps(n) }}>
                  {n}
                </Button>
              ))}
              <input
                className={styles.custom}
                type="number"
                min={1}
                max={TUNE_MAX_SWAPS}
                inputMode="numeric"
                placeholder="Custom"
                aria-label="Custom swap limit"
                value={customSwaps}
                onChange={e => applyCustom(e.target.value)}
              />
            </div>
          </div>
          <div className={styles.section}>
            <div className={styles.label}>Cards from</div>
            <div className={styles.toggles}>
              {SOURCES.map(s => (
                <Button key={s.id} size="sm" variant="toggle" active={source === s.id} onClick={() => onSourceChange(s.id)}>
                  {s.label}
                </Button>
              ))}
            </div>
          </div>
          {extraControls && (
            <div className={styles.section}>
              <div className={styles.label}>Spending and binders</div>
              <div className={styles.toggles}>{extraControls}</div>
            </div>
          )}
        </div>

        {!inputs ? (
          <div className={styles.note}>Ranking your deck and collection{'…'}</div>
        ) : plan && (
          <>
            <div className={styles.summary}>
              <span><b>{TUNE_GOAL_LABELS[goal]}</b></span>
              <span>
                Estimate {measured}
                {' \u2192 '}
                {after ? after.bracket : measured}
                {after && !after.combosChecked ? ' before the combo check' : ''}
              </span>
              <span>{plan.swaps.length} swap{plan.swaps.length === 1 ? '' : 's'}</span>
              <span>
                {cost > 0 ? `${formatCost(cost)} to buy` : unpriced ? 'To buy' : 'Nothing to buy'}
                {unpriced > 0 ? ` (${unpriced} without a price)` : ''}
                {spendLimit != null && spendLimit > 0 ? ` of ${formatCost(spendLimit)}` : ''}
              </span>
            </div>
            {goal === TUNE_GOALS.DOWN && effectiveTarget === 1 && (
              <div className={styles.note}>Bracket 1 is about intent as much as cards. This removes what the rules measure; the theme is yours to judge.</div>
            )}
            {(goal === TUNE_GOALS.STRONGER || goal === TUNE_GOALS.SOFTER) && after && after.bracket !== estimate && (
              <div className={styles.note}>
                This changes the estimate from {estimate} to {after.bracket}. Your declared bracket stays as it is; review it after saving.
              </div>
            )}
            {spendLimit != null && pricing && (
              <div className={styles.note}>Checking prices, so the spending limit may still let in more cards{'…'}</div>
            )}
            {plan.message && <div className={`${styles.note} ${plan.status === 'ready' ? '' : styles.warn}`}>{plan.message}</div>}

            {plan.swaps.length > 0 && (
              <ul className={styles.swaps}>
                {plan.swaps.map(s => {
                  const price = s.in.owned ? null : priceLabelFor(s.in)
                  const flagged = verifyError?.names?.some(n => keyOfName(n) === keyOfName(s.in.name))
                  return (
                    <li key={s.key} className={`${styles.swap}${flagged ? ' ' + styles.swapFlagged : ''}`}>
                      <div className={styles.swapMain}>
                        <div className={styles.swapSide}>
                          <span className={styles.swapTag}>Out</span>
                          <span className={styles.swapName}>{s.out.name}</span>
                          <span className={styles.swapMeta}>{s.out.role}</span>
                        </div>
                        <div className={styles.swapSide}>
                          <span className={`${styles.swapTag} ${styles.swapTagIn}`}>In</span>
                          <span className={styles.swapName}>{s.in.name}</span>
                          <span className={styles.swapMeta}>
                            <span>{s.in.filler ? 'Basic land' : s.in.owned ? 'Owned' : 'To buy'}</span>
                            {price && <span>{price}</span>}
                          </span>
                        </div>
                      </div>
                      <div className={styles.swapReason}>{s.reason}</div>
                      {openWhy === s.key && (
                        <div className={styles.why}>
                          <div><b>Why {s.out.name} goes:</b> {s.reason}.</div>
                          {s.inReason && <div><b>Why {s.in.name}:</b> {s.inReason}</div>}
                          {s.gain != null && s.out.hasData !== false && s.in.hasData !== false && (
                            <div>Our ranking for this commander: {Math.round(s.out.strength)} {'→'} {Math.round(s.in.strength)}.</div>
                          )}
                        </div>
                      )}
                      <div className={styles.swapActions}>
                        <Button size="sm" variant="ghost" onClick={() => keep(s.out.id)} disabled={!!saving}>Keep this card</Button>
                        {!s.in.filler && <Button size="sm" variant="ghost" onClick={() => tryAnother(s.in.name)} disabled={!!saving}>Try another</Button>}
                        <Button size="sm" variant="ghost" onClick={() => setOpenWhy(k => (k === s.key ? null : s.key))} aria-expanded={openWhy === s.key}>
                          Why this swap?
                        </Button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
            {plan.skipped.length > 0 && plan.status === 'ready' && (
              <div className={styles.note}>Left alone, no fitting replacement: {plan.skipped.map(s => s.name).join(', ')}.</div>
            )}
            {(keepIds.size > 0 || rejected.size > 0) && (
              <div className={styles.note}>
                {keepIds.size > 0 && `${keepIds.size} card${keepIds.size === 1 ? '' : 's'} kept. `}
                {rejected.size > 0 && `${rejected.size} suggestion${rejected.size === 1 ? '' : 's'} skipped. `}
                <Button size="sm" variant="ghost" onClick={resetChoices}>Reset</Button>
              </div>
            )}
            {verifyError && <div className={`${styles.note} ${styles.warn}`}>{verifyError.text}</div>}
            {needsComboCheck && plan.status === 'ready' && (
              <div className={styles.hint}>{canApply ? 'Applying or saving' : 'Saving'} checks the finished list with Commander Spellbook first.</div>
            )}
            {canApply && plan.status === 'ready' && (
              <div className={styles.hint}>Apply changes this deck. You can undo it until the deck is next edited.</div>
            )}
          </>
        )}
        </>)}

        <div className={styles.actions}>
          <Button variant="ghost" onClick={onClose} disabled={!!saving}>Cancel</Button>
          <Button variant={canApply ? 'ghost' : 'primary'} onClick={() => handleSave('copy')} disabled={!!blockedReason || !plan || plan.status !== 'ready' || !!saving}>
            {saving === 'copy' ? 'Saving copy…' : 'Save as private copy'}
          </Button>
          {canApply && (
            <Button variant="primary" onClick={() => handleSave('apply')} disabled={!!blockedReason || !plan || plan.status !== 'ready' || !!saving}>
              {saving === 'apply' ? 'Applying…' : 'Apply to this deck'}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
