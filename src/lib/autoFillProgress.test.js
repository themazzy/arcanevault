import { describe, expect, it } from 'vitest'
import {
  ADD_UNITS,
  PHASE,
  createAutoFillProgress,
  planAutoFillPhases,
  progressPercent,
  totalUnits,
} from './autoFillProgress'

describe('planAutoFillPhases', () => {
  it('plans just the fill and basics for a plain run', () => {
    const phases = planAutoFillPhases({ comboPassTarget: 0, basicsExpected: true })
    expect(phases.map(p => p.id)).toEqual([PHASE.fill, PHASE.basics])
  })

  // Bracket <= 2 allows no combos, so the pass no-ops — budgeting for it would
  // leave the bar parked short of 100 while the summary says it finished.
  it('omits the combo phase when the bracket allows no combos', () => {
    const phases = planAutoFillPhases({ comboPassTarget: 0 })
    expect(phases.some(p => p.id === PHASE.combo)).toBe(false)
  })

  it('includes every optional phase when all are in force', () => {
    const phases = planAutoFillPhases({
      enginePass: true, comboPassTarget: 1, comboCheck: true,
    })
    expect(phases.map(p => p.id)).toEqual([
      PHASE.fill, PHASE.engine, PHASE.combo, PHASE.verify, PHASE.basics,
    ])
  })

  // The December 2026 rules set no Game Changer minimum, so Bracket 4 no longer
  // has a top-up phase.
  it('has no Game Changer top-up phase', () => {
    expect(PHASE.gc).toBeUndefined()
  })

  it('omits the combo check unless asked for', () => {
    expect(planAutoFillPhases({}).some(p => p.id === PHASE.verify)).toBe(false)
  })
})

describe('progressPercent', () => {
  it('clamps to 0-100 and tolerates a zero total', () => {
    expect(progressPercent(0, 0)).toBe(0)
    expect(progressPercent(-5, 10)).toBe(0)
    expect(progressPercent(50, 10)).toBe(100)
    expect(progressPercent(5, 10)).toBe(50)
  })
})

describe('createAutoFillProgress', () => {
  const phases = () => planAutoFillPhases({ comboPassTarget: 2, basicsExpected: true })

  it('reports sub-steps inside a phase', () => {
    const tracker = createAutoFillProgress(phases())
    tracker.beginPhase(PHASE.fill)
    expect(tracker.snapshot().percent).toBe(0)
    const half = tracker.phaseStep(ADD_UNITS / 2, ADD_UNITS)
    expect(half.percent).toBeGreaterThan(0)
    expect(half.percent).toBeLessThan(100)
    expect(half.phase).toBe(PHASE.fill)
  })

  it('never goes backwards', () => {
    const tracker = createAutoFillProgress(phases())
    tracker.beginPhase(PHASE.fill)
    const ahead = tracker.phaseStep(4, 4).percent
    // A late-arriving smaller step must not rewind the bar.
    expect(tracker.phaseStep(1, 4).percent).toBe(ahead)
  })

  // The combo pass can decide there is nothing to complete and return without
  // issuing a request. Its budget has to resolve forward or the bar strands.
  it('absorbs phases the run skipped', () => {
    const tracker = createAutoFillProgress(phases())
    tracker.beginPhase(PHASE.fill)
    tracker.completePhase()
    const atBasics = tracker.beginPhase(PHASE.basics)
    expect(atBasics.phase).toBe(PHASE.basics)
    // The skipped combo phase's units are behind us, not stranded.
    expect(atBasics.percent).toBeGreaterThan(progressPercent(ADD_UNITS, tracker.total))
  })

  it('always lands on exactly 100', () => {
    const tracker = createAutoFillProgress(phases())
    tracker.beginPhase(PHASE.fill)
    expect(tracker.finish().percent).toBe(100)
  })

  it('ignores a phase that is not in the plan', () => {
    const tracker = createAutoFillProgress(planAutoFillPhases({ comboPassTarget: 0 }))
    tracker.beginPhase(PHASE.fill)
    const before = tracker.snapshot().percent
    expect(tracker.beginPhase(PHASE.verify).percent).toBe(before)
  })

  it('sums plan weights into the total', () => {
    const plan = planAutoFillPhases({ comboPassTarget: 0, basicsExpected: true })
    expect(createAutoFillProgress(plan).total).toBe(totalUnits(plan))
  })
})
