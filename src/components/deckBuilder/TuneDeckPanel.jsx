// Both deck views save the selected swaps to a new private builder deck.
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button, Modal, Select } from '../UI'
import CardImg from '../CardImg'
import { ManaCostInline } from './primitives'
import { getImageUri, scryfallImageUrlFromId } from '../../lib/scryfall'
import { BRACKET_LABELS } from '../../lib/commanderBracket'
import { BRACKET_LIMITS } from '../../lib/commanderBracketRules'
import {
  planDeckTuning, nextTuneSuggestions, tuneSelectionProblem, TUNE_FOCUS, TUNE_GOAL_LABELS, TUNE_GOALS,
  tuneLimitBracket, tuneTargetsFor, keyOfName,
} from '../../lib/deckTuning'
import {
  CheckIcon, ChevronDownIcon, ChevronRightIcon, CloseIcon, CrownIcon, DeckIcon,
  LockIcon, SettingsIcon, ShieldIcon, SwordIcon, SyncIcon, ChevronUpIcon,
} from '../../icons'
import styles from './TuneDeckPanel.module.css'

const GOAL_ICONS = { stronger: SwordIcon, softer: ShieldIcon, up: ChevronUpIcon, down: ChevronDownIcon }
const roleName = role => ({ 'Game Plan / Win Cons': 'Win condition', Draw: 'Card draw', Lands: 'Land' })[role] || role

// Prefer the actual deck or collection printing, including the front of a
// double-faced card. A recommendation may carry only a name and a display print.
function cardFace(entry, candidate, display) {
  const { card, sfCard } = candidate || {}
  const exact = getImageUri(sfCard) || getImageUri(card) || card?.image_uri
    || scryfallImageUrlFromId(card?.scryfall_id || candidate?.scryfall_id)
  const image = exact || display?.image || candidate?.image
  const mana = sfCard?.mana_cost || sfCard?.card_faces?.[0]?.mana_cost
    || card?.mana_cost || candidate?.mana_cost || display?.manaCost
  const manaValue = sfCard?.cmc ?? card?.cmc ?? candidate?.cmc
  return { name: entry.name, role: roleName(entry.role), image, mana, manaValue, fallback: display?.image || candidate?.image }
}

function SwapCard({ face, incoming, price, onPreview, requestPrintings }) {
  const [failed, setFailed] = useState([])
  const { name, mana, role } = face
  const image = [face.image, face.fallback].find(url => url && !failed.includes(url))
  const retry = () => {
    setFailed(prev => [...prev, image])
    requestPrintings?.([name])
  }
  return (
    <div className={styles.side}>
      {image ? (
        <button type="button" className={styles.art} onClick={() => onPreview({ ...face, image })}
          aria-label={`Enlarge ${name}`}>
          <CardImg url={image} forceTier="small" alt={name} loading="lazy" onError={retry} />
        </button>
      ) : (
        <div className={styles.noArt} aria-label="Card image unavailable"><DeckIcon size={28} /></div>
      )}
      <div className={styles.details}>
        <span className={incoming ? styles.add : styles.cut}>{incoming ? 'Add' : 'Cut'}</span>
        <strong>{name}</strong>
        {mana && <div className={styles.mana}><ManaCostInline cost={mana} size={16} /></div>}
        <span className={styles.role}>{role}</span>
        {incoming && (
          <span className={styles.ownership}>
            {incoming.filler ? 'Basic land' : incoming.owned
              ? <><CheckIcon size={12} /> In your binders</>
              : incoming.ownedElsewhere
                ? <span>Owned elsewhere<br />{price ? `${price} for another copy` : 'Extra copy unpriced'}</span>
                : price ? `${price} to buy` : 'Not owned'}
          </span>
        )}
      </div>
    </div>
  )
}

export default function TuneDeckPanel({
  estimate, declared = null, combosChecked, combosLoading = false, onCheckCombos,
  inputs, source, onSourceChange, estimateFor, priceLabelFor, costOf, formatCost,
  verifyCombos, onSave, onClose, unofficial = false, blockedReason = null,
  ownerLabel = null, commanderName, printingFor, requestPrintings,
  spendLimit = null, candidatePrice, pricing = false, extraControls, binderKey,
}) {
  // A stay is judged against the bracket the owner plays (declared, else the
  // estimate); a move starts from what the cards measure, so "move down to my
  // declared 3" works on a deck estimated at 4.
  const chosen = declared || estimate || 2
  const measured = estimate || declared || 2
  const [goal, setGoal] = useState(() => (estimate && declared && estimate > declared ? TUNE_GOALS.DOWN : TUNE_GOALS.STRONGER))
  const [target, setTarget] = useState(() => (estimate && declared && estimate > declared ? declared : null))
  const [focus, setFocus] = useState('any')
  const [review, setReview] = useState(null)
  const [openWhy, setOpenWhy] = useState(null)
  const [saving, setSaving] = useState(false)
  const [verifyError, setVerifyError] = useState(null)
  const [preview, setPreview] = useState(null)
  const [optionsOpen, setOptionsOpen] = useState(false)

  const isMove = goal === TUNE_GOALS.UP || goal === TUNE_GOALS.DOWN
  const current = isMove ? measured : chosen
  const targets = tuneTargetsFor(goal, measured)
  const effectiveTarget = isMove
    ? (targets.includes(target) ? target : (goal === TUNE_GOALS.DOWN ? targets[targets.length - 1] : targets[0]) ?? null)
    : null

  // A new goal, filter or discovered combo changes the plan. Price and art
  // refreshes (or a combo check with no new pairs) leave the review intact.
  const pairKey = JSON.stringify(inputs?.pairs || [])
  useEffect(() => {
    setReview(null)
    setVerifyError(null)
    setOpenWhy(null)
  }, [goal, current, effectiveTarget, focus, source, spendLimit, binderKey, pairKey])

  const args = useMemo(() => {
    if (!inputs || (isMove && effectiveTarget == null)) return null
    return { ...inputs, goal, current, target: effectiveTarget, focus, spendLimit, priceOf: candidatePrice }
  }, [inputs, goal, current, isMove, effectiveTarget, focus, spendLimit, candidatePrice])
  const plan = useMemo(() => {
    if (!args) return null
    if (review) return review
    return { ...planDeckTuning(args), kept: new Set(), rejected: new Set() }
  }, [args, review])
  const selected = useMemo(() => plan?.swaps.filter(s => !plan.kept.has(s.key)) ?? [], [plan])
  const more = useMemo(() => {
    if (goal === TUNE_GOALS.DOWN || !plan?.swaps.length) return []
    return nextTuneSuggestions(args, plan)
  }, [args, plan, goal])
  const after = useMemo(() => selected.length ? estimateFor(selected) : null, [selected, estimateFor])
  const cost = useMemo(() => selected.length ? costOf(selected) : 0, [selected, costOf])
  const unpriced = useMemo(
    () => selected.filter(s => !s.in.owned && !s.in.filler && !priceLabelFor(s.in)).length,
    [selected, priceLabelFor],
  )
  const limitBracket = tuneLimitBracket(goal, current, effectiveTarget)
  const needsComboCheck = !!BRACKET_LIMITS[limitBracket] && !BRACKET_LIMITS[limitBracket].twoCardCombos

  const pickGoal = g => {
    setGoal(g)
    setTarget(null)
    setOptionsOpen(g === TUNE_GOALS.UP || g === TUNE_GOALS.DOWN)
    setVerifyError(null)
  }
  const updateReview = patch => {
    setReview({ ...plan, exhausted: null, ...patch })
    setVerifyError(null)
  }
  const toggleKeep = key => {
    const kept = new Set(plan.kept)
    if (kept.has(key)) kept.delete(key)
    else kept.add(key)
    updateReview({ kept })
  }
  const tryAnother = swap => {
    const [next] = nextTuneSuggestions(args, plan, swap)
    if (!next) return updateReview({ exhausted: swap.key })
    updateReview({
      swaps: plan.swaps.map(s => s.key === swap.key ? next : s),
      rejected: new Set(plan.rejected).add(keyOfName(swap.in.name)),
    })
  }
  const resetChoices = () => {
    setReview(null)
    setOpenWhy(null)
    setVerifyError(null)
  }

  const problem = useMemo(() => {
    if (plan?.status !== 'ready') return null
    const conflict = tuneSelectionProblem(args, plan.swaps, plan.kept)
    if (conflict) return conflict
    // Exhibition is assigned by the player. The analyzer's floor is B2.
    if (isMove && after?.bracket > Math.max(2, effectiveTarget)) {
      return `These swaps still leave the deck in Bracket ${after.bracket}. ${after.reasons?.find(r => r.level === after.bracket)?.reason || ''}`
    }
    return null
  }, [plan, args, isMove, after, effectiveTarget])
  const canSave = !blockedReason && plan?.status === 'ready' && selected.length > 0 && !problem && !saving
  async function handleSave() {
    if (!canSave) return
    setVerifyError(null)
    setSaving(true)
    try {
      // The finished list is checked with Commander Spellbook before saving
      // whenever the destination forbids two-card combos: an incoming card
      // can complete one with a card the deck keeps, and only Spellbook knows.
      if (needsComboCheck) {
        const res = await verifyCombos(selected)
        if (!res) {
          setVerifyError({ text: 'Couldn’t check combos with Commander Spellbook. No changes were made. Try again.' })
          return
        }
        // A move promises the destination bracket, so ANY two-card combo left
        // in the list blocks it, including one the deck already had: when
        // combos weren't checked before planning, Tune never saw it to cut.
        // Staying in a bracket only answers for what the swaps bring in.
        const incoming = new Set(selected.map(s => keyOfName(s.in.name)))
        const pairs = res.pairs || []
        const fresh = pairs.filter(names => names.some(n => incoming.has(keyOfName(n))))
        const surviving = isMove ? pairs.filter(names => !fresh.includes(names)) : []
        if (fresh.length) {
          setVerifyError({ text: `This swap builds a two-card combo with ${fresh.map(p => p.join(' + ')).join(', ')}. Choose “Try another” to stay in Bracket ${limitBracket}.`, names: fresh.flat() })
          return
        }
        if (surviving.length) {
          setVerifyError({ text: `The deck still has ${surviving.map(p => p.join(' + ')).join(', ')}. Check combos again to find a cut for Bracket ${limitBracket}.`, names: surviving.flat() })
          return
        }
      }
      await onSave({ swaps: selected, goal, target: effectiveTarget })
    } catch (err) {
      setVerifyError({ text: err?.message || 'Saving the copy failed. Your deck is unchanged.' })
    } finally {
      setSaving(false)
    }
  }

  const rowsById = useMemo(() => new Map(inputs?.rows.map(row => [row.id, row])), [inputs])

  // Only the visible swaps need display printings. Basic land fillers and
  // suggestions from outside the collection may have no cached art at all.
  useEffect(() => {
    if (!plan?.swaps.length || !requestPrintings) return
    const names = new Set()
    for (const swap of plan.swaps) {
      if (!cardFace(swap.out, rowsById.get(swap.out.id)).image) names.add(swap.out.name)
      if (!swap.in.owned || !cardFace(swap.in, swap.in.cand).image) names.add(swap.in.name)
    }
    if (names.size) requestPrintings([...names])
  }, [plan, rowsById, requestPrintings])

  const goalHint = {
    stronger: `Find upgrades that fit Bracket ${chosen}.`,
    softer: 'Trim fast mana, tutors and combo pieces for a slower game.',
    up: `Include upgrades allowed in Bracket ${effectiveTarget}.`,
    down: `Cut the fewest cards needed to fit Bracket ${effectiveTarget}.`,
  }
  const swapCount = plan?.swaps.length || 0
  const hasPicks = !!(plan?.kept.size || plan?.rejected.size)
  const bracketSummary = `Est. B${measured}${after && after.bracket !== measured ? ` → B${after.bracket}` : ''}`
  const summary = [
    isMove ? `Bracket ${effectiveTarget}` : goal === TUNE_GOALS.STRONGER && TUNE_FOCUS[focus].label,
    source === 'owned' ? 'Selected binders' : 'All suggestions',
    spendLimit != null && `Budget ${formatCost(spendLimit)}`,
  ].filter(Boolean).join(' · ')
  const priceSummary = [
    spendLimit > 0 ? `${formatCost(cost)} of ${formatCost(spendLimit)} budget` : cost > 0 && `${formatCost(cost)} to buy`,
    unpriced > 0 && `${unpriced} unpriced`,
  ].filter(Boolean).join(' · ')
  const close = () => { if (!saving) onClose() }

  return (
    <Modal ariaLabel="Tune deck" onClose={close} showClose={false} closeOnEscape={!saving}
      autoHeight={false} allowOverflow={false} className={styles.modal}>
      <div className={styles.panel}>
        <header className={styles.header}>
          <div className={styles.heading}>
            <h2>Tune deck</h2>
            <span className={styles.bracket}>B{chosen} · {BRACKET_LABELS[chosen]}{unofficial && ' (unofficial)'}</span>
          </div>
          {commanderName && <div className={styles.commander}><CrownIcon size={15} />{commanderName}</div>}
          <button type="button" className={styles.close} onClick={close} disabled={saving} aria-label="Close tuning">
            <CloseIcon size={15} />
          </button>
        </header>

        <div className={styles.body}>
          {blockedReason ? <p className={styles.note}>{blockedReason}</p> : (
            <>
              <fieldset disabled={saving} className={styles.setup}>
                <div className={styles.goals} role="group" aria-label="Tuning goal">
                  {Object.values(TUNE_GOALS).map(g => {
                    const Icon = GOAL_ICONS[g]
                    const move = g === TUNE_GOALS.UP || g === TUNE_GOALS.DOWN
                    return (
                      <button key={g} type="button" aria-pressed={goal === g} onClick={() => pickGoal(g)}
                        disabled={move && !tuneTargetsFor(g, measured).length}>
                        <Icon size={15} />{TUNE_GOAL_LABELS[g]}
                      </button>
                    )
                  })}
                </div>
                <p className={styles.hint}>{goalHint[goal]}</p>
                <button className={styles.optionsToggle} type="button" aria-expanded={optionsOpen}
                  onClick={() => setOptionsOpen(v => !v)}>
                  <SettingsIcon size={15} />
                  <span>{optionsOpen ? 'Hide options' : summary}</span>
                  <ChevronDownIcon size={12} />
                </button>
                <div className={styles.settings} data-open={optionsOpen}>
                  {isMove && (
                    <div className={styles.field}>
                      <span>Target bracket</span>
                      <Select title="Target bracket" value={effectiveTarget} onChange={e => { setTarget(e.target.value); setVerifyError(null) }}>
                        {targets.map(b => <option key={b} value={b}>{`${b} · ${BRACKET_LABELS[b]}`}</option>)}
                      </Select>
                    </div>
                  )}
                  {goal === TUNE_GOALS.STRONGER && (
                    <div className={styles.field}>
                      <span>Focus</span>
                      <Select title="Focus" value={focus} onChange={e => { setFocus(e.target.value); setVerifyError(null) }}>
                        {Object.entries(TUNE_FOCUS).map(([id, f]) => <option key={id} value={id}>{f.label}</option>)}
                      </Select>
                    </div>
                  )}
                  <div className={styles.field}>
                    <span>Card pool</span>
                    <Select title="Card pool" value={source} onChange={e => { onSourceChange(e.target.value); setVerifyError(null) }}>
                      <option value="owned">Selected binders</option>
                      <option value="recommended">All suggestions</option>
                    </Select>
                  </div>
                  {extraControls && <div className={styles.extraControls}>{extraControls}</div>}
                </div>
              </fieldset>

              <div className={styles.summary} data-edited={hasPicks}>
                <h3>{goal === TUNE_GOALS.DOWN ? 'Required cuts' : 'Suggested swaps'}</h3>
                {hasPicks && <button type="button" onClick={resetChoices} disabled={saving}>Reset picks</button>}
                {combosChecked
                  ? <span className={styles.checked}><CheckIcon size={13} /> Combos checked</span>
                  : <button type="button" className={styles.checked} onClick={onCheckCombos} disabled={combosLoading || saving}
                      title="Include two-card combos in the bracket estimate">
                      {combosLoading ? 'Checking…' : 'Check combos'}
                    </button>}
              </div>
              {goal === TUNE_GOALS.DOWN && effectiveTarget === 1 && (
                <p className={styles.hint}>Exhibition decks put theme first. Check that the swaps still fit yours.</p>
              )}
              {!isMove && after && after.bracket !== estimate && declared && (
                <p className={styles.hint}>Your copy starts with an automatic bracket estimate.</p>
              )}
              {spendLimit != null && pricing && (
                <p className={styles.hint} role="status">Checking which cards fit your budget…</p>
              )}
              {!inputs && <p role="status" className={styles.note}>Finding swaps…</p>}
              {plan?.message && <p className={styles.note} role="status">{plan.message}</p>}
              {swapCount > 0 && (
                <ul className={styles.swaps}>
                  {plan.swaps.map(s => {
                    const kept = plan.kept.has(s.key)
                    const flagged = kept ? goal === TUNE_GOALS.DOWN : verifyError?.names?.some(n => keyOfName(n) === keyOfName(s.in.name))
                    const out = cardFace(s.out, rowsById.get(s.out.id), printingFor?.(s.out.name))
                    const add = cardFace(s.in, s.in.cand, printingFor?.(s.in.name))
                    return (
                      <li key={s.key} className={styles.swap} data-flagged={!!flagged} data-kept={kept}
                        aria-label={kept ? `Keeping ${out.name}` : `Swap ${out.name} for ${add.name}`}>
                        <div className={styles.pair}>
                          <SwapCard face={out} onPreview={setPreview} requestPrintings={requestPrintings} />
                          <span className={styles.arrow}><ChevronRightIcon size={17} /></span>
                          <SwapCard key={add.name} face={add} incoming={s.in} onPreview={setPreview} requestPrintings={requestPrintings}
                            price={s.in.owned ? null : priceLabelFor(s.in)} />
                        </div>
                        <div className={styles.tools}>
                          <button type="button" disabled={saving} aria-pressed={kept} onClick={() => toggleKeep(s.key)}>
                            {kept ? <><CheckIcon size={13} /> Undo keep</> : <><LockIcon size={12} /> Keep this card</>}
                          </button>
                          <button type="button" aria-expanded={openWhy === s.key}
                            onClick={() => setOpenWhy(k => (k === s.key ? null : s.key))}>
                            Why? <ChevronDownIcon size={11} />
                          </button>
                          {kept ? <span className={styles.kept}><LockIcon size={12} /> Kept</span> : !s.in.filler && (
                            <button type="button" disabled={saving} onClick={() => tryAnother(s)}>
                              <SyncIcon size={13} /> Try another
                            </button>
                          )}
                        </div>
                        {plan.exhausted === s.key && <p role="status" className={styles.hint}>No other replacement fits these settings.</p>}
                        {openWhy === s.key && (
                          <div className={styles.why}>
                            <strong>{s.reason}</strong>
                            <p>{s.inReason}</p>
                            {s.in.ownedElsewhere && (
                              <p>Your copies are in other decks or skipped binders. Tune counts the cost of another copy.</p>
                            )}
                            <span>{[
                              out.manaValue != null && add.manaValue != null && out.manaValue !== add.manaValue &&
                                `Mana value ${out.manaValue} → ${add.manaValue}`,
                              s.gain != null && s.out.hasData !== false && s.in.hasData !== false &&
                                `Commander rating ${Math.round(s.out.strength)} → ${Math.round(s.in.strength)}`,
                            ].filter(Boolean).join(' · ')}</span>
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
              {more.length > 0 && (
                <button type="button" className={styles.more} disabled={saving}
                  onClick={() => updateReview({ swaps: [...plan.swaps, ...more] })}>
                  Show more <ChevronDownIcon size={14} />
                </button>
              )}
              {plan?.skipped.length > 0 && plan.status === 'ready' && (
                <p className={styles.note}>No replacement found for {plan.skipped.map(s => s.name).join(', ')}.</p>
              )}
              {needsComboCheck && canSave && <p className={styles.hint}>Commander Spellbook checks the new list before you save.</p>}
            </>
          )}
        </div>

        <footer className={styles.actions}>
          {(problem || verifyError) && <p role="alert" className={styles.warning}>{problem || verifyError.text}</p>}
          <div className={styles.footerText} aria-live="polite" aria-atomic="true">
            {swapCount > 0 && (
              <strong className={styles.totals}>
                <span>{selected.length} of {swapCount} selected</span>
                <span>{bracketSummary}</span>
                <span>{priceSummary || 'No cards to buy'}</span>
              </strong>
            )}
            <span>{ownerLabel ? `${ownerLabel}’s deck won’t change.` : 'Your original deck stays intact.'} No owned cards move.</span>
          </div>
          <div className={styles.footerButtons}>
            <Button variant="ghost" onClick={close} disabled={saving}>Cancel</Button>
            <Button variant="primary" onClick={handleSave} disabled={!canSave}>
              {saving ? 'Saving copy…' : 'Save as private copy'}
            </Button>
          </div>
        </footer>
      </div>
      {preview && createPortal(
        <Modal ariaLabel={preview.name} onClose={() => setPreview(null)} autoHeight={false}
          className={styles.lightbox} showClose={false}>
          <button type="button" onClick={() => setPreview(null)} aria-label="Close preview">
            <CardImg url={preview.image} width={420} alt={preview.name} />
          </button>
        </Modal>, document.body,
      )}
    </Modal>
  )
}
