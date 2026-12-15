// Format context for the Build Assistant.
//
// The assistant was written for Commander: 100 cards, one command-zone card,
// Commander legality, a 37-land template. DeckBuilder offers it on every
// command-zone format, so until 2026-12 an Oathbreaker or Standard Brawl deck
// was planned as a 100-card Commander deck. This is the one place that says
// how each format differs; everything downstream reads the context.
//
// Base sizes follow deckMeta.FORMATS. Role quotas for the 60-card formats are
// the Commander template scaled to the playable slots (deterministic
// rounding), except Lands, which are set per format: a straight 37 × 58/99 is
// close for Oathbreaker but low for Standard Brawl, which plays no signature
// spell and runs the heavier curve of a 60-card constructed deck.

import { COMMANDER_TEMPLATE, COMMANDER_DECK_SIZE, LAND_FLOOR } from './deckBuildAssistant'
import { ROLE_LANDS } from './buildRoles'

const COMMANDER_PLAYABLE = COMMANDER_DECK_SIZE - 1

const FORMAT_SPECS = {
  commander: {
    label: 'Commander', deckSize: 100, commandSlots: 1,
    lands: null, landFloor: LAND_FLOOR, edhrecFormat: 'commander', commanderProviders: true,
  },
  brawl: {
    label: 'Brawl', deckSize: 100, commandSlots: 1,
    lands: null, landFloor: LAND_FLOOR, edhrecFormat: 'brawl', commanderProviders: false,
  },
  oathbreaker: {
    // The Oathbreaker and its Signature Spell both sit in the command zone.
    label: 'Oathbreaker', deckSize: 60, commandSlots: 2,
    lands: { min: 21, ideal: 22 }, landFloor: 19, edhrecFormat: 'commander', commanderProviders: false,
  },
  standardbrawl: {
    label: 'Standard Brawl', deckSize: 60, commandSlots: 1,
    lands: { min: 23, ideal: 24 }, landFloor: 21, edhrecFormat: 'brawl', commanderProviders: false,
  },
}

export const ASSISTANT_FORMAT_IDS = Object.keys(FORMAT_SPECS)

// Scale the Commander template's fixed roles to `playable` slots. Synergy
// stays the remainder, so the roles still add up to the deck.
export function scaleTemplate(template, playable, lands = null) {
  const ratio = playable / COMMANDER_PLAYABLE
  if (ratio === 1 && !lands) return template
  const out = {}
  for (const [role, spec] of Object.entries(template)) {
    if (!spec || spec === 'remainder') { out[role] = spec; continue }
    if (role === ROLE_LANDS && lands) { out[role] = { ...lands }; continue }
    const ideal = Math.max(0, Math.round((spec.ideal ?? 0) * ratio))
    const min = Math.min(ideal, Math.max(0, Math.round((spec.min ?? 0) * ratio)))
    out[role] = { min, ideal }
  }
  return out
}

// Archetype and bracket deltas are tuned in Commander cards (−2 lands, +3
// ramp). On a 60-card deck the same shift is proportionally smaller.
export function scaleDeltas(deltas, ratio) {
  if (!deltas || ratio === 1) return deltas
  const out = {}
  for (const [role, d] of Object.entries(deltas)) {
    if (!d) continue
    const scaled = Math.round(d * ratio)
    if (scaled) out[role] = scaled
  }
  return out
}

// A missing format means Commander (the deck predates the format field). An
// explicit id the assistant doesn't know returns null: no plan is better than
// a Commander plan for the wrong format.
export function assistantFormat(formatId) {
  const id = formatId || 'commander'
  const spec = FORMAT_SPECS[id]
  if (!spec) return null
  const playable = spec.deckSize - spec.commandSlots
  return {
    id,
    label: spec.label,
    deckSize: spec.deckSize,
    commandSlots: spec.commandSlots,
    playable,
    ratio: playable / COMMANDER_PLAYABLE,
    template: scaleTemplate(COMMANDER_TEMPLATE, playable, spec.lands),
    landFloor: spec.landFloor,
    edhrecFormat: spec.edhrecFormat,
    // Recommander and Commander Spellbook's completion data describe
    // Commander decks. Elsewhere EDHREC is only a candidate pool, filtered by
    // the format's own legality.
    commanderProviders: spec.commanderProviders,
    // Commander keeps the long-standing "missing legality = legal" fallback
    // for a cold cache. Every other format needs its own legality key.
    requiresLegalityKey: id !== 'commander',
  }
}

// Whether a card's legalities allow it in the format. `legalities` may be
// undefined (not fetched yet).
export function isLegalInAssistantFormat(legalities, fmt) {
  if (!fmt) return false
  const status = legalities?.[fmt.id]
  if (status == null) return !fmt.requiresLegalityKey
  return status === 'legal' || status === 'restricted'
}
