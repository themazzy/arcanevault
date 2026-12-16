import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Modal, ConfirmModal, Button, ProgressBar, DropdownMenu, DropdownTrigger, useModalKeys } from '../UI'
import uiStyles from '../UI.module.css'
import { CheckIcon, DeleteIcon, WarningIcon, ChevronDownIcon, LightningIcon, ExternalLinkIcon, CloseIcon } from '../../icons'
import { useCardSearch } from '../../hooks/useCardSearch'
import { getLocalCards, getLocalCardPrints, getLocalFolders, getAllLocalFolderCards, getDeckAllocations } from '../../lib/db'
import { pruneSkippedBinders, readSkippedBinders, writeSkippedBinders } from '../../lib/assistantBinders'
import { refreshLocalCollection } from '../../lib/collectionFetchers'
import { getInstantCache, getScryfallKey, getPrice, formatPrice } from '../../lib/scryfall'
import CardImg from '../CardImg'
import { useCombosFetch } from '../../hooks/useCombosFetch'
import { useSettings } from '../SettingsContext'
import { fetchEdhrecCommander, fetchRecommendationMetadataByNames, fetchRecommendationMetadataCached, fetchCardsByScryfallIds, fetchRecommenderRecs, getCardImageUri } from '../../lib/deckBuilderApi'
import { assistantFormat, isLegalInAssistantFormat, scaleDeltas } from '../../lib/assistantFormat'
import { createOwnedPrintingCandidateSession } from '../../lib/deckPlacementData'
import { PHASE, createAutoFillProgress, planAutoFillPhases } from '../../lib/autoFillProgress'
import { cardImageUrl, tileArt } from './buildAssistantTiles'
import { displayPrintingKey, resolveDisplayPrintings } from './buildAssistantPricing'
import { useCardPreview, HOVER_PREVIEW_W } from './useCardPreview'
import { fetchCardPrintsByScryfallIds, fetchCardPrintsByOracleIds, fetchOracleTextByNames, cardPrintRowToSfEntry } from '../../lib/cardPrints'
import {
  analyzeBracket,
  fetchGameChangerNames,
  BRACKET_LABELS,
  isUnofficialBracketFormat,
  UNOFFICIAL_BRACKET_NOTE,
  isNonlandTutor,
  FAST_MANA_NAMES,
} from '../../lib/commanderBracket'
import { lookupCombos } from '../../lib/comboLookup'
import { keyOfName, proposedBracketInput, tuneCandidatesForRole } from '../../lib/deckTuning'
import TuneDeckPanel from './TuneDeckPanel'
import {
  analyzeBuildPlan,
  binderPlacedCardIds,
  binderStockByName,
  fitsSpendLimit,
  buildBuyList,
  buyListText,
  tcgplayerMassEntryUrl,
  planAutoFill,
  passesPriceCap,
  enrichPlanWithEdhrec,
  archetypeAdjustments,
  bracketAdjustments,
  combineTemplateDeltas,
  applyTemplateAdjustments,
  bracketFlagFor,
  bracketFactsFor,
  bracketTotalsFromAnalysis,
  addBracketFacts,
  breachesBracketTarget,
  fitsBracketTotals,
  planTwoCardComboDrops,
  comboFitsBracket,
  comboInColorIdentity,
  mapAlmostCombos,
  comboTargetForBracket,
  producedColors,
  BASIC_LAND_BY_COLOR,
  faceOracleText,
  faceTypeLine,
  countManaSources,
  karstenColorRequirements,
  roleOfDeckCard,
  coarseRole,
  countByRole,
  recommendedBasicCount,
  basicsForAutoFill,
  describeAutoFillShortfall,
  isBasicLandName,
  analyzeCut,
  attachRecommenderUpgrades,
  selectUpgrades,
  rankOverallRecommendations,
  upgradeDisplayLimit,
  upgradePoolDepth,
  deckAvgCmc,
  planTargetAvgCmc,
  curveVerdict,
  ROLE_ORDER,
  ROLE_RAMP,
  ROLE_DRAW,
  ROLE_REMOVAL,
  ROLE_WIPE,
  ROLE_PROTECTION,
  ROLE_WINCON,
  ROLE_SYNERGY,
  ROLE_LANDS,
  recRank,
} from '../../lib/deckBuildAssistant'
import { cardNameMatchKeys, countDeckCards, isGroupFolder } from '../../lib/deckBuilderHelpers'
import { toAutomaticDeckPrintingRequest, toAutomaticDeckPrintingRequests } from '../../lib/deckPrintingResolution'
import { isOfflineError } from '../../lib/networkUtils'
import { runComboPass as comboPassCore, runEnginePass as enginePassCore } from '../../lib/buildAssistantPasses'
import { buildCutBench, deckCardToCutCandidate } from '../../lib/cutBench'
import {
  EXPERIMENTAL_DEFAULTS,
  SHIPPED_SIGNALS,
  buildScoringContext,
  scoreCandidate,
  scoreBonusCeiling,
  makeExperimentalComparator,
  makeExperimentalComparatorFor,
  makeExperimentalExclude,
  countTopEnd,
  isNoveltyPick,
  candidateOracle,
  candidateType,
} from '../../lib/buildAssistExperimental'
import { cardRoleTagsFromCard } from '../../lib/cardRoles'
import { commanderNeeds, analyzeEngineCoverage, cardEnablers, isTribeMember, isCardType } from '../../lib/engineEnablers'
import { SpecificCardSearch } from './SpecificCardSearch'
import styles from './BuildAssistant.module.css'

// Guided "build from collection" wizard. Walks the user role-by-role (Ramp →
// Draw → Removal → …), surfacing their owned color-legal cards first
// and EDHREC suggestions for what they don't own yet. Adding a card delegates
// to the parent's addCardToDeck as a name-only automatic-printing request;
// deck_cards is intended contents, so unowned cards are addable.

// What each role does + why the target count, shown at the top of each step.
const ROLE_INFO = {
  [ROLE_RAMP]: 'Mana acceleration — Mana rocks, dorks, and land fetching. Helps you deploy your commander and spells ahead of curve, before your opponents do.',
  [ROLE_DRAW]: 'Draw — Card advantage engines and tutors that refill your hand and find your key pieces to stay ahead of your opponents.',
  [ROLE_REMOVAL]: 'Spot interaction — Destroy, exile, bounce, counter, or burn a single problematic permanent or spell that threatens your position.',
  [ROLE_WIPE]: 'Board wipes — Mass removal to reset the board when you fall behind.',
  [ROLE_PROTECTION]: 'Protection — Keep your commander and key cards safe with hexproof, indestructibility and redirects.',
  [ROLE_WINCON]: 'Game plan — How the deck actually closes the game: combos, extra turns, and big finishers.',
  [ROLE_SYNERGY]: 'Synergy — cards that support your commander’s theme and strategy. This will take majority of your deck.',
  [ROLE_LANDS]: 'Mana base — Lands, including utility lands. Aim for roughly the recommended ammount to hit your colors consistently.',
}

// Compact labels for the node stepper (full role names are too wide to sit
// under a 24px dot). The full name still shows in the role header + tooltip.
const STEP_SHORT = {
  [ROLE_RAMP]: 'Ramp',
  [ROLE_DRAW]: 'Draw',
  [ROLE_REMOVAL]: 'Removal',
  [ROLE_WIPE]: 'Wipe',
  [ROLE_PROTECTION]: 'Protection',
  [ROLE_WINCON]: 'Win Cons',
  [ROLE_SYNERGY]: 'Synergy',
  [ROLE_LANDS]: 'Lands',
}

// A deck row that taps for mana. Used to protect the manabase from the engine
// pass's cuts; matches the same shape the goldfish simulation counts.
const MANA_SOURCE_RE = /\{t\}[^.\n]{0,40}\badd\b/

function roleNameSet(deckCards) {
  // Full + front-face keys, so EDHREC/combo names (front face for DFCs) still
  // match deck rows stored under the full "Front // Back" name.
  return new Set((deckCards || []).flatMap(c => cardNameMatchKeys(c?.name)))
}

// Overlay new fields onto an existing sfMap entry, skipping null/empty values
// (mirrors mergeSfEntry in scryfall.js). Used when backfilling from card_prints,
// whose entries carry null prices/images — a blind spread would wipe the
// prices/art the cached entry already has.
function overlayNonNull(base, next) {
  const out = { ...(base || {}) }
  for (const [k, v] of Object.entries(next || {})) {
    if (v == null) continue
    if (Array.isArray(v) && v.length === 0) continue
    out[k] = v
  }
  return out
}

const SUMMARY_STEP = '__summary__'
const MAX_TILES = 60 // cap owned tiles per step to keep the DOM light
// Names per display-printing request while pre-pricing the budget pool. Matches
// the RPC's own chunk size, so one slice is one round trip.
const BUDGET_PRICE_SLICE = 100

// Module-scope caches so reopening the assistant is instant — both hold
// intrinsic data that doesn't change within a page session:
//   • upgrade meta is keyed by card name (oracle/type/art — printing-agnostic)
//   • recommander picks are keyed by commander + sorted deck signature
// Bounded LRU (oldest evicted) so long sessions don't grow unbounded.
const UPGRADE_META_CACHE = new Map() // name → { name, oracle_text, type_line, image } | null
const RECOMMENDER_CACHE = new Map()  // sig  → rows[]
const CACHE_CAP = 4000
function cachePut(map, key, value) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > CACHE_CAP) map.delete(map.keys().next().value)
}

// ── Format context (assistantFormat.js) ─────────────────────────────────────
// The role template for a format, with the archetype and bracket shifts
// scaled to its size and its own land floor.
function formatTemplate(fmt, themeSlug, bracket) {
  return applyTemplateAdjustments(
    fmt.template,
    scaleDeltas(combineTemplateDeltas(archetypeAdjustments(themeSlug), bracketAdjustments(bracket)), fmt.ratio),
    { landFloor: fmt.landFloor },
  )
}

// The analyzeBuildPlan arguments every call shares. `data` is dataRef's
// contents (or anything carrying legalityByName).
function formatPlanArgs(fmt, data) {
  return {
    deckSize: fmt.deckSize,
    commandSlots: fmt.commandSlots,
    formatId: fmt.id,
    formatLabel: fmt.label,
    requireLegalityKey: fmt.requiresLegalityKey,
    legalityByName: data?.legalityByName || null,
  }
}

// Commander keeps every EDHREC suggestion (they come from Commander decks);
// other formats keep only suggestions whose resolved legality allows them.
function formatEnrichOpts(fmt) {
  return fmt.requiresLegalityKey
    ? { isLegal: meta => isLegalInAssistantFormat(meta?.legalities, fmt) }
    : {}
}

// Legalities by lowercased name for the owned cards that could make the deck
// (inside the commander's colors; an unknown identity is kept). Uses the
// session-cached name lookup, so a reopen or theme switch costs nothing.
async function loadOwnedLegalities(ownedCards, sfById, commanderIdentity) {
  const identity = (commanderIdentity || []).filter(c => 'WUBRG'.includes(c))
  const names = new Set()
  for (const c of ownedCards || []) {
    const name = c?.name
    if (!name) continue
    const colors = sfById?.[c.scryfall_id]?.color_identity || c.color_identity
    if (Array.isArray(colors) && !colors.every(col => identity.includes(col))) continue
    names.add(name)
  }
  const out = new Map()
  if (!names.size) return out
  const rows = await fetchRecommendationMetadataCached([...names]).catch(() => [])
  for (const row of rows) {
    const key = String(row?.requested_name || row?.name || '').toLowerCase()
    if (key && row.legalities) out.set(key, row.legalities)
  }
  return out
}

// Budget chip ceilings. Raw numbers compared directly against getPrice() output,
// which is in the active price_source's native currency — the same source
// formatPrice() uses below, so threshold and card price always share units.
const BUDGET_CHIPS = [null, 1, 5, 20]
// Total spending limits for one Auto Build run or Tune proposal. 0 = only
// cards you have free in your binders.
const TOTAL_BUDGET_CHIPS = [null, 0, 10, 25, 50, 100, 250]

// Suggestion source options (shown only when recommander returns picks).
const SUGGESTION_SOURCES = [
  { id: 'both', label: 'EDHREC + Recommander', desc: 'EDHREC staples blended with deck-aware picks' },
  { id: 'edhrec', label: 'EDHREC', desc: 'What real decks for this commander run, by inclusion %' },
  { id: 'recommander', label: 'Recommander', desc: 'Deck-aware ML picks that fit your current list' },
]

// One-line meaning for each Commander Bracket, shown under the option.
const BRACKET_DESC = {
  1: 'Theme first — no Game Changers',
  2: 'Gradual games — no Game Changers',
  3: 'Up to 3 Game Changers, no fast mana or 2-card combos',
  4: 'Up to 6 Game Changers (3 fast mana), combos allowed',
  5: 'No restrictions',
}

// Mana pip colors for the manabase step. A color is "thin" (amber) below this
// many sources — a soft floor, not a hard rule.
const MANA_HEX = { W: '#e9e0c0', U: '#3b7fd4', B: '#7a6b86', R: '#d4503b', G: '#4a9a5a' }
const THIN_SOURCE_FLOOR = 8
// Basic land name → its mana color, for the auto-basics breakdown pips.
const COLOR_OF_BASIC = { Plains: 'W', Island: 'U', Swamp: 'B', Mountain: 'R', Forest: 'G' }

// Render the planned basic-land split as colored count chips (e.g. ● 8  ● 5).
function BasicsBreakdown({ counts }) {
  const entries = Object.entries(counts || {})
  if (!entries.length) return null
  return (
    <span className={styles.basicsChips}>
      {entries.map(([name, n]) => (
        <span key={name} className={styles.basicChip} title={`${n} ${name}`}>
          <span className={styles.pip} style={{ background: MANA_HEX[COLOR_OF_BASIC[name]] || '#888' }} />
          {n}
        </span>
      ))}
    </span>
  )
}

function ColorPips({ colors }) {
  if (!colors?.length) return null
  return (
    <span className={styles.pips}>
      {colors.map(c => (
        <span key={c} className={styles.pip} style={{ background: MANA_HEX[c] || '#888' }} title={c} />
      ))}
    </span>
  )
}

// Flavor phrases cycled while auto-fill runs — pure garnish, MTG-themed so the
// wait reads as part of the game rather than a generic spinner.
const AUTOFILL_PHRASES = [
  'Untapping your lands…',
  'Consulting the Oracle…',
  'Shuffling up the library…',
  'Searching for the perfect curve…',
  'Paying the commander tax…',
  'Fetching dual lands…',
  'Weighing every ramp package…',
  'Tutoring for the answers…',
  'Drawing the opening hand…',
  'Counting your mana symbols…',
  'Assembling the game plan…',
  'Summoning your all-stars…',
]
// Order the pips animate through — WUBRG, the canonical color wheel.
const AUTOFILL_MANA = ['W', 'U', 'B', 'R', 'G']

// Animated auto-fill loader: a ring of pulsing mana pips over a cycling MTG
// flavor phrase. `progress` (optional { done, total }) shows a live count on the
// sequential add path; the bulk path just cycles phrases. Honors reduce_motion —
// with motion off the pips sit still and the phrase doesn't rotate.
// `work` is the real percentage + phase from the progress tracker; `progress`
// is the legacy per-card counter the sequential fallback still reports.
//
// The flavour phrases stay: they are the thing that makes a wait feel short,
// and they rotate independently of the bar on purpose. What they cannot do is
// answer "how much longer", so the bar underneath them says what is actually
// happening and how far in it is — a real fraction of the run's network work,
// never a timer pretending to be one.
function AutoFillLoader({ progress, work, reduceMotion }) {
  const [phrase, setPhrase] = useState(() => AUTOFILL_PHRASES[0])
  useEffect(() => {
    if (reduceMotion) return
    let i = 0
    const id = setInterval(() => {
      i = (i + 1) % AUTOFILL_PHRASES.length
      setPhrase(AUTOFILL_PHRASES[i])
    }, 1700)
    return () => clearInterval(id)
  }, [reduceMotion])
  return (
    <div className={styles.afLoader}>
      <div className={`${styles.afMana}${reduceMotion ? ' ' + styles.afManaStill : ''}`}>
        {AUTOFILL_MANA.map((c, i) => (
          <span
            key={c}
            className={styles.afManaPip}
            style={{ background: MANA_HEX[c], animationDelay: `${i * 0.13}s` }}
          />
        ))}
      </div>
      <div key={phrase} className={styles.afPhrase}>{phrase}</div>
      {progress
        ? <div className={styles.afCount}>{progress.done} / {progress.total} cards</div>
        : <div className={styles.afCount}>{work?.label || 'Building your deck'}</div>}
      {work && (
        <div
          className={styles.afProgress}
          role="progressbar"
          aria-valuenow={work.percent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Auto-fill progress"
        >
          <div className={styles.afProgressTrack}>
            <div
              className={`${styles.afProgressFill}${reduceMotion ? ' ' + styles.afProgressFillStill : ''}`}
              style={{ width: `${work.percent}%` }}
            />
          </div>
          <div className={styles.afProgressPct}>{work.percent}%</div>
        </div>
      )}
    </div>
  )
}

// Mana-curve buckets for the summary step (top end collapses into "6+").
const CURVE_BUCKETS = [0, 1, 2, 3, 4, 5, 6]
function curveLabel(b) { return b === 6 ? '6+' : String(b) }
// Tallest a curve bar can render (px). Heights are computed in px rather than as
// a % of the flex track — a percentage height inside a flex:1 wrapper collapses
// to nothing in some engines, which left the bars invisible.
const CURVE_BAR_MAX_PX = 96

// Painted width of the touch lightbox, so CardImg can pick the tier it needs.
// Keep in sync with `.previewLightboxImg`'s max-width in the stylesheet. The
// hover preview's equivalent (HOVER_PREVIEW_W) lives in useCardPreview.js
// alongside the geometry that uses it.
const LIGHTBOX_PREVIEW_W = 460

// NOTE: this is `.grid`'s minmax MINIMUM, not the painted width — an auto-fill
// 1fr track stretches, and it was measured at 224px on a wide panel. Every tier
// this and 224 resolve to is the same one at DPR 1, so it is left alone; if a
// future change makes the gap matter, measure the painted width rather than
// raising this constant to another guess.
const TILE_IMAGE_W = 132

// Blank stand-in for an optional tile line the tile itself doesn't have. Keeps
// the price/Add row at the same height across a grid row; aria-hidden so screen
// readers don't announce an empty line per card.
function BlankLine({ className }) {
  return <div className={className} aria-hidden="true">&nbsp;</div>
}

// Placeholder grid held until every wave that can reorder the tiles has landed
// (see gridSettled). Sized to the usual display cap so the section doesn't
// collapse and then shove the page down when the real tiles arrive.
function TileSkeletonGrid({ count = 12 }) {
  return (
    <div className={styles.grid} aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className={styles.tile}>
          <div className={styles.tileArt}>
            <div className={styles.tileImgSkeleton} />
          </div>
          <BlankLine className={styles.tileName} />
        </div>
      ))}
    </div>
  )
}

// One card tile: image + name + sub-meta + add action(s).
//
// `reserveNoteLine` / `reservePipsLine` mark the optional lines the *grid* can
// show, not the ones this tile has: every tile reserves them so the tiles that
// do carry one aren't a line taller than their neighbours. Everything above
// .tileActions has to stay uniform — the action block itself is top-aligned,
// because bottom-aligning it drops the price row on owned cards (which have no
// "+ Wishlist" row under it).
// One switchable signal in the lab panel. `children` holds the signal's weight
// input, which is hidden while the signal is off (a weight for something that
// isn't running is just noise).
function LabToggle({ on, onChange, label, desc, children }) {
  return (
    <div className={styles.labRow}>
      <label className={styles.labToggle}>
        <input type="checkbox" checked={!!on} onChange={e => onChange(e.target.checked)} />
        <span className={styles.labLabel}>{label}</span>
      </label>
      {desc && <div className={styles.labDesc}>{desc}</div>}
      {on && children ? <div className={styles.labControls}>{children}</div> : null}
    </div>
  )
}

// Score breakdown strip, lab mode only. Shows what the experimental ranking did
// to this card and why, so a build can be read back rather than just trusted.
function LabScore({ score }) {
  if (!score) return null
  const { rank, base, parts, labels } = score
  const bits = []
  if (parts.multiRole > 0) bits.push(`+${parts.multiRole} roles`)
  if (parts.keyword > 0) bits.push(`+${parts.keyword} kw`)
  if (parts.affinity > 0) bits.push(`+${parts.affinity} theme`)
  if (parts.drawPenalty < 0) bits.push(`${parts.drawPenalty} selection`)
  const why = labels?.length ? `Matches your commander: ${labels.join(', ')}` : 'No commander keyword overlap'
  return (
    <div className={styles.labScore} title={`rank ${rank} = base ${base}${bits.length ? ' · ' + bits.join(' · ') : ''}\n${why}`}>
      <span className={styles.labRank}>{rank}</span>
      {bits.length > 0 && <span className={styles.labBits}>{bits.join(' · ')}</span>}
    </div>
  )
}

function CardTile({ name, img, imgPending, pips, inclusion, tag, price, finish, priceNote = 'Lowest English price', flag, overTarget, added, wished, showWishlist, ownershipNote, reserveNoteLine, reservePipsLine, previewProps, labScore, onAdd, onUndo, onWishlist }) {
  const canUndo = added && typeof onUndo === 'function'
  // previewProps carries the hover/tap handlers for the large-image preview;
  // it's empty ({}) when the card has no art to enlarge. No special cursor — the
  // enlarge is a hover affordance, and a zoom-in cursor would wrongly imply a click.
  return (
    <div className={`${styles.tile}${added ? ' ' + styles.tileAdded : ''}`}>
      <div className={styles.tileArt} {...(previewProps || {})}>
        {/* Skeleton, not the name placeholder: the art is coming, and showing
            a stand-in printing here is exactly what made tiles flash. */}
        {imgPending
          ? <div className={styles.tileImgSkeleton} aria-hidden="true" />
          : img
            ? <CardImg url={img} width={TILE_IMAGE_W} alt={name} loading="lazy" className={styles.tileImg} />
            : <div className={styles.tileNoImg}>{name}</div>}
        {inclusion > 0
          ? <span className={styles.tileIncl}>{inclusion}%</span>
          : tag ? <span className={`${styles.tileIncl} ${styles.tileTag}`}>{tag}</span> : null}
        {flag && (
          <span
            className={`${styles.tileFlag}${overTarget ? ' ' + styles.tileFlagWarn : ''}`}
            title={overTarget
              ? `${flag.label} — pushes deck to Bracket ${flag.level} (${BRACKET_LABELS[flag.level]}), above your target`
              : `${flag.label} — Bracket ${flag.level}+ signal`}
          >
            {overTarget && <WarningIcon size={11} />}{flag.label}
          </span>
        )}
        {added && <span className={styles.tileCheck}><CheckIcon size={18} /></span>}
      </div>
      <div className={styles.tileName} title={name}>{name}</div>
      <LabScore score={labScore} />
      {reserveNoteLine && (ownershipNote
        ? (
          <div
            className={styles.tileOwnedNote}
            title={ownershipNote === 'Owned elsewhere'
              ? 'You own this card, but every copy is in another deck or a binder you skip'
              : 'An available copy is in one of your binders'}
          >
            {ownershipNote}
          </div>
        )
        : <BlankLine className={styles.tileOwnedNote} />
      )}
      {/* Colorless lands produce no pips, so this line is reserved too — inside
          the lands step it's the same one-line-taller problem as the note. */}
      {pips?.length
        ? <div className={styles.tileSub}><ColorPips colors={pips} /></div>
        : reservePipsLine ? <BlankLine className={styles.tileSub} /> : null}
      <div className={styles.tileActions}>
        <div className={styles.tileActionRow}>
          {/* Price only — the finish used to render inline here, but "€0.14 ·
              Non-foil" overflows the ~50% half of the action row at tile width.
              It lives in the tooltip instead. */}
          <span
            className={`${styles.tilePriceTag}${price ? '' : ' ' + styles.tilePriceTagEmpty}`}
            title={price ? `${priceNote}${finish ? ` · ${finish}` : ''}` : 'No price data'}
          >
            {price || '—'}
          </span>
          <button
            className={`${styles.tileBtn}${added ? ' ' + styles.tileBtnDone : ''}${canUndo ? ' ' + styles.tileBtnUndo : ''}`}
            onClick={canUndo ? onUndo : onAdd}
            disabled={added && !canUndo}
            title={canUndo ? 'Remove from deck' : undefined}
          >
            {added ? (canUndo ? 'Remove' : 'Added') : 'Add'}
          </button>
        </div>
        {showWishlist && (
          <button
            className={`${styles.tileBtn} ${styles.tileBtnAlt}${wished ? ' ' + styles.tileBtnDone : ''}`}
            onClick={onWishlist}
            disabled={wished}
            title="Add to a wishlist"
          >
            {wished ? 'Wished' : '+ Wishlist'}
          </button>
        )}
      </div>
    </div>
  )
}

// (SpecificCardSearch — the persistent "add a specific card" search — lives in
// ./SpecificCardSearch.jsx so it can be tested without this module's heavy
// data-layer imports.)

// Labeled dropdown control (Theme / Bracket / Budget). Wraps DropdownMenu so
// it renders as a positioned panel on desktop and a bottom sheet on touch. The
// trigger shows a small uppercase label + the current value; `portal` keeps the
// panel from being clipped by the modal's overflow.
function ControlMenu({ label, valueLabel, title, hint, disabled, busy, onOpenChange, tuning, children }) {
  return (
    <DropdownMenu
      title={title || label}
      onOpenChange={onOpenChange}
      align="left"
      portal
      wrapClassName={styles.ctrlWrap}
      panelClassName={styles.ctrlPanel}
      trigger={({ open, toggle }) => tuning ? (
        <DropdownTrigger open={open} toggle={toggle} label={label} value={busy ? 'Updating…' : valueLabel}
          fullWidth disabled={disabled || busy} title={hint} />
      ) : (
        <button
          type="button"
          className={`${styles.ctrlBtn}${open ? ' ' + styles.ctrlBtnOpen : ''}`}
          onClick={() => !disabled && toggle()}
          disabled={disabled}
          aria-haspopup="menu"
          aria-expanded={disabled ? false : open}
          title={hint || undefined}
        >
          <span className={styles.ctrlLabel}>{label}</span>
          <span className={styles.ctrlValue}>{busy ? 'updating…' : valueLabel}</span>
          <ChevronDownIcon
            size={12}
            className={`${styles.ctrlChevron}${open ? ' ' + styles.ctrlChevronOpen : ''}`}
          />
        </button>
      )}
    >
      {({ close }) => (
        <div className={uiStyles.responsiveMenuList}>
          {children(close)}
        </div>
      )}
    </DropdownMenu>
  )
}

// One option row inside a ControlMenu — mirrors the Select dropdown styling
// (label on the left, a check on the active row). `desc` adds a muted sub-line
// explaining the option (so the dropdowns keep the guidance the old chips had).
function MenuOption({ active, onClick, children, desc }) {
  return (
    <button
      type="button"
      className={`${uiStyles.responsiveMenuAction}${active ? ' ' + uiStyles.responsiveMenuActionActive : ''}`}
      aria-pressed={active}
      onClick={onClick}
      title={typeof desc === 'string' ? desc : undefined}
    >
      {desc ? (
        <span className={styles.menuOptText}>
          <span>{children}</span>
          <span className={styles.menuOptDesc}>{desc}</span>
        </span>
      ) : (
        <span>{children}</span>
      )}
      <span className={uiStyles.responsiveMenuCheck} aria-hidden="true">
        {active ? <CheckIcon size={15} /> : ''}
      </span>
    </button>
  )
}

// `experimental` opens the assistant in "lab" mode. It is no longer a different
// ALGORITHM: every signal that survived measurement has been promoted, and the
// ones that didn't were deleted, so EXPERIMENTAL_DEFAULTS and SHIPPED_SIGNALS
// now hold the same values. Both paths run scoreCandidate out of
// src/lib/buildAssistExperimental.js.
//
// What lab mode still gives you, and the only reason to keep it: the signals
// become TUNABLE (the panel can switch each one off), and each candidate shows
// its score breakdown so you can see why it ranked where it did. That is a
// measurement harness with a UI, which is what the next round of signals will
// need. Admin-gated at the call site.
//
// Nothing here is a value a normal user has to pick. Every number the assistant
// needs — enabler targets, type floors, top-end allowance, the draw sub-curve
// share — is derived per commander from that commander's EDHREC page, so the
// settings that used to be knobs tune themselves and stay hidden.
export function BuildAssistant({ userId, commander, format: formatId = 'commander', deckCards = [], experimental = false, rulebreakers = null, declaredBracket = null, initialTune = false, tuneOnly = false, ownerLabel = null, linkedDeckId = null, onAddCard, onAddCards, onUndoAutoFill, onPlaytest, onRemoveCard, onRemoveCards, onAddToWishlist, onAddBasics, onSaveTunedCopy, onClose }) {
  // Unknown ids fall back to Commander; DeckBuilder only opens the assistant
  // for the command-zone formats assistantFormat knows.
  const fmt = useMemo(() => assistantFormat(formatId) || assistantFormat('commander'), [formatId])
  const bracketUnofficial = isUnofficialBracketFormat(fmt.id)
  const [loading, setLoading] = useState(true)
  // True between the EDHREC plan landing and the Recommander merge resolving —
  // the second of the two waves that used to reshuffle the grids mid-view.
  const [recsPending, setRecsPending] = useState(false)
  const [error, setError] = useState(null)
  const [plan, setPlan] = useState(null) // enriched plan (candidates + upgrades)
  const [sfMap, setSfMap] = useState({})
  const [stepIndex, setStepIndex] = useState(0)
  // Collapsible card sections (persist across steps). Default expanded.
  const [collapsed, setCollapsed] = useState({ owned: false, upgrades: false })
  const toggleCollapsed = key => setCollapsed(prev => ({ ...prev, [key]: !prev[key] }))
  // Cheapest *English* paper printing per card name → { price, image }. price is
  // in the active price_source currency (null = no price); image is that printing's
  // English art. Drives the per-tile price tag, the budget-per-card filter, and the
  // suggestion-tile art — so a foreign printing never makes a card look cheaper
  // than its English copy, and foreign card art never shows in recommendations.
  const [cheapestByName, setCheapestByName] = useState(() => new Map())
  // Cache keys whose display-printing lookup failed. Only drives the art
  // skeleton — see artResolved.
  const [artLookupFailed, setArtLookupFailed] = useState(() => new Set())
  // Cache keys with a display-printing request already in flight. Two effects
  // fill `cheapestByName` — the per-step tile lookup and the budget gate's
  // whole-pool sweep — and their name sets overlap heavily. Neither can see the
  // other's pending request in state (it lands a tick later), so without this
  // they both fetch the same names on the first pass.
  const priceInFlightRef = useRef(null)
  if (priceInFlightRef.current === null) priceInFlightRef.current = new Set()
  const stepperRef = useRef(null)   // scroll container for the node stepper
  const activeStepRef = useRef(null) // current node, auto-centered on mobile
  const afCardRef = useRef(null)     // auto-fill dialog card, focused on open
  const [themes, setThemes] = useState([])       // EDHREC archetypes for this commander
  const [selectedTheme, setSelectedTheme] = useState('') // '' = Balanced
  const [rebuilding, setRebuilding] = useState(false)
  const [gameChangers, setGameChangers] = useState(null) // Set of GC names (null until loaded)
  const [targetBracket, setTargetBracket] = useState(null) // null = no target; 1-4
  const [showBracketReasons, setShowBracketReasons] = useState(false) // inline "why" disclosure
  const [maxPrice, setMaxPrice] = useState(null) // budget filter ceiling, null = off
  // Total spending limit for one Auto Build run or one Tune proposal: the most
  // the cards it adds that aren't free in your binders may cost together.
  // null = off; 0 = build only from what you have free. Hard, like maxPrice.
  const [totalBudget, setTotalBudget] = useState(null)
  // Binders left out of the owned pool, remembered per device (assistantBinders.js).
  const [skipBinderIds, setSkipBinderIds] = useState(() => readSkippedBinders(userId))
  // The pool reloads from the choice once the binder menu closes, so ticking
  // three binders costs one reload rather than three.
  const [appliedSkipKey, setAppliedSkipKey] = useState(() => [...skipBinderIds].sort().join(','))
  const [binderFolders, setBinderFolders] = useState([]) // [{ id, name }] for the binder menu
  // Copies per name (binderStockByName): free in usable binders vs owned elsewhere.
  const [binderStock, setBinderStock] = useState(null)
  const [tuneStock, setTuneStock] = useState(null)
  const [curveTarget, setCurveTarget] = useState(null) // target avg CMC (EDHREC data → archetype fallback)
  const [suggestionSource, setSuggestionSource] = useState('both') // 'both' | 'edhrec' | 'recommander'
  // Which pool auto-fill builds from. Declared up here with the rest of the
  // state rather than next to the auto-fill memos, because the cut helper's
  // bench reads it too and sits above them.
  const [autoFillSource, setAutoFillSource] = useState('owned') // 'owned' | 'recommended'
  // Tune deck (plan §6.5): a read-only proposal over the finished deck, saved
  // only as a private copy. The editor's "Tune deck" action opens it directly.
  const [tuneOpen, setTuneOpen] = useState(!!initialTune || !!tuneOnly)
  const [tuneSource, setTuneSource] = useState('owned') // 'owned' | 'recommended'
  const [lockedCutIds, setLockedCutIds] = useState(() => new Set()) // deck-card ids kept off the cut list
  const [applyingCuts, setApplyingCuts] = useState(false)
  // Large-image card preview shown from the summary lists: hover-follows the
  // cursor on pointer devices, or a centered tap-to-dismiss lightbox on touch.
  // The cursor position deliberately lives outside React state — see
  // useCardPreview.js for why.
  const { preview, hoverCapable, previewHandlers, anchorProps, clearPreview, clearPreviewFor } = useCardPreview()
  const [ownedNameSet, setOwnedNameSet] = useState(() => new Set())
  // Names owned overall but with every copy allocated to another collection
  // deck — excluded from the owned pool, badged on suggestion tiles instead.
  const [inOtherDeckNames, setInOtherDeckNames] = useState(() => new Set())
  const metaFetchedRef = useRef(false) // owned-card oracle-text backfill settled for this commander
  // Scryfall ids the backfill already asked for (found or not), so a run the
  // plan cancelled halfway resumes instead of refetching or giving up.
  const metaAttemptedRef = useRef(new Set())
  // The running Auto Build's owned-printing lookup: every pass of one run
  // shares it, so the user's placements are read once per run, not per pass.
  const runOwnedLookupRef = useRef(null)
  // Enriched metadata is in dataRef but no plan has been built from it yet.
  const metaReplanPendingRef = useRef(false)
  const selectedThemeRef = useRef('')  // latest theme, read by the async backfill to avoid a stale-closure revert
  const targetBracketRef = useRef(null) // latest target bracket, read by the async re-plans (same stale-closure guard)

  const { price_source, reduce_motion } = useSettings()
  // Persistent "add a specific card" search. Reuses the builder's Supabase
  // search hook so results carry full card data for classification and legality.
  const cardSearch = useCardSearch({ priceSource: price_source })
  // Confirm before dismissing the assistant only while an operation is in
  // flight (auto-fill, undo, cuts, finish) — leaving mid-run can strand the
  // deck half-updated. An idle close loses nothing (every add is already
  // saved), so it just closes; a confirm on every X was pure friction.
  const [confirmClose, setConfirmClose] = useState(false)
  // Names added/wishlisted this session — instant feedback before the deckCards
  // prop round-trips back from the parent.
  const [addedNames, setAddedNames] = useState(() => new Set())
  const [wishlistedNames, setWishlistedNames] = useState(() => new Set())

  // Cached collection data so theme switches re-plan without re-reading IDB.
  const dataRef = useRef(null) // { ownedNorm, sfById }

  // Commander Spellbook combo lookup (shared hook). Drives an accurate bracket
  // estimate + the "combos you're close to" panel on the summary step.
  const combos = useCombosFetch({ commanderCard: commander, deckCards })

  const hasCommander = !!commander?.name

  // Resolve oracle text + small art for unowned EDHREC cards so enrichment can
  // classify them by function (Draw, Removal, …) and the tiles have
  // art. One batched name lookup, injected into every enrichPlanWithEdhrec call.
  // Card meta is intrinsic (commander-independent), so we cache by name across
  // the load, the owned-oracle backfill re-plan, and theme switches — fetching
  // each name at most once. A null entry marks a name we tried but couldn't
  // resolve, so it isn't retried.
  const fetchUpgradeMeta = useCallback(async (names) => {
    const cache = UPGRADE_META_CACHE
    const missing = names.filter(n => !cache.has(n.toLowerCase()))
    if (missing.length) {
      const cards = await fetchRecommendationMetadataByNames(missing).catch(() => [])
      for (const c of cards) {
        const requestedName = c.requested_name || c.name
        cachePut(cache, (requestedName || '').toLowerCase(), {
          name: requestedName,
          oracle_text: c.oracle_text || c.card_faces?.[0]?.oracle_text || '',
          type_line: c.type_line || c.card_faces?.[0]?.type_line || '',
          image: getCardImageUri(c, 'small'),
          // Read by the format gate (isLegalInAssistantFormat) outside Commander.
          legalities: c.legalities || null,
        })
      }
      for (const n of missing) if (!cache.has(n.toLowerCase())) cachePut(cache, n.toLowerCase(), null)
    }
    return names.map(n => cache.get(n.toLowerCase())).filter(Boolean)
  }, [])

  // Deck-aware recommander.cards picks, resolved to metadata via card_prints
  // (by oracle_id — no Scryfall call) so they can be classified + shown. Cached
  // per deck snapshot; best-effort (returns [] on any failure → EDHREC-only).
  const fetchRecommenderUpgrades = useCallback(async (deck) => {
    if (!commander?.name) return []
    const deckNames = (deck || []).filter(d => !d?.is_commander).map(d => d?.name).filter(Boolean)
    const sig = `${commander.name}|${commander.partnerName || ''}|${[...deckNames].sort().join(',')}`
    const cache = RECOMMENDER_CACHE
    if (cache.has(sig)) return cache.get(sig)
    const recs = await fetchRecommenderRecs(commander.name, deckNames, commander.partnerName || null)
    if (!recs.length) { cachePut(cache, sig, []); return [] }
    const printMap = await fetchCardPrintsByOracleIds(recs.map(r => r.oracle_id)).catch(() => new Map())
    const rows = []
    for (const r of recs) {
      const row = printMap.get(r.oracle_id)
      if (!row) continue // not in our dictionary — skip rather than hit Scryfall
      rows.push({
        name: r.name || row.name,
        type_line: row.type_line || '',
        oracle_text: row.oracle_text || '',
        cmc: row.cmc ?? 0,
        colorIdentity: row.color_identity || [],
        image: getCardImageUri(cardPrintRowToSfEntry(row), 'small'),
        score: r.score ?? 0,
      })
    }
    cachePut(cache, sig, rows)
    return rows
  }, [commander])

  // Layer recommander picks onto an EDHREC-enriched plan. Best-effort: any
  // failure leaves the EDHREC-only plan intact.
  const mergeRecommender = useCallback(async (plan, deck) => {
    if (!plan) return plan
    // Recommander is trained on Commander decks and its picks carry no legality,
    // so other formats plan from EDHREC + the collection only.
    if (!fmt.commanderProviders) return plan
    try {
      const recRows = await fetchRecommenderUpgrades(deck)
      return recRows.length ? attachRecommenderUpgrades(plan, recRows) : plan
    } catch {
      return plan
    }
  }, [fetchRecommenderUpgrades, fmt])

  // Re-run the plan for a given archetype theme: flex the role quotas and swap
  // the suggestion source to that theme's EDHREC page (owned cards re-ranked by
  // theme synergy, upgrades drawn from the theme). '' = balanced template.
  const rebuildPlan = useCallback(async (themeSlug) => {
    const d = dataRef.current
    if (!d || !commander?.name) return
    setRebuilding(true)
    try {
      const template = formatTemplate(fmt, themeSlug, targetBracketRef.current)
      const base = analyzeBuildPlan({
        commander,
        ownedCards: d.ownedNorm,
        sfMap: d.sfById,
        currentDeckCards: deckCards,
        rulebreakers,
        template,
        ...formatPlanArgs(fmt, d),
      })
      const edhrec = await fetchEdhrecCommander(commander.name, fmt.edhrecFormat, { themeSlug: themeSlug || '', partnerName: commander.partnerName || '' })
      setCurveTarget(planTargetAvgCmc(edhrec, themeSlug))
      const enriched = await enrichPlanWithEdhrec(base, async () => edhrec, fetchUpgradeMeta, formatEnrichOpts(fmt))
      setPlan(await mergeRecommender(enriched, deckCards))
    } finally {
      setRebuilding(false)
    }
  }, [commander, deckCards, fetchUpgradeMeta, mergeRecommender, rulebreakers, fmt])

  useEffect(() => {
    let cancelled = false
    if (!hasCommander) { setLoading(false); return }
    ;(async () => {
      try {
        setLoading(true)
        setSelectedTheme('')
        selectedThemeRef.current = ''
        metaFetchedRef.current = false
        metaAttemptedRef.current = new Set()
        metaReplanPendingRef.current = false
        // Opening Tune directly from either deck page needs current placements,
        // including cards moved into a deck on another device.
        let snapshot = null
        if (tuneOnly || initialTune) {
          try { snapshot = await refreshLocalCollection(userId) }
          catch (err) { throw new Error(`Couldn't load your collection: ${err?.message || err}`) }
          if (cancelled) return
        }
        const [owned, prints, cache, edhrec, gcNames, folders] = await Promise.all([
          snapshot ? snapshot.cards : getLocalCards(userId),
          getLocalCardPrints().catch(() => []),
          getInstantCache().catch(() => null),
          fetchEdhrecCommander(commander.name, fmt.edhrecFormat, { partnerName: commander.partnerName || '' }).catch(() => null),
          fetchGameChangerNames().catch(() => null),
          snapshot ? snapshot.folders : getLocalFolders(userId).catch(() => null),
        ])
        // The instant cache is keyed by `${set}-${collector}` (getScryfallKey),
        // but the engine looks cards up by scryfall_id. Build a scryfall_id →
        // cached-entry map from local card_prints (no network — we already store
        // this data). This is what makes oracle-text classification and card art
        // work; without it everything fell back to Synergy with no images.
        const cacheBySetCol = cache || {}
        const sfById = {}
        const printById = new Map()
        for (const p of prints || []) {
          if (p?.id) printById.set(p.id, p)
          if (!p?.scryfall_id) continue
          const entry = cacheBySetCol[getScryfallKey(p)]
          if (entry) sfById[p.scryfall_id] = entry
        }
        // Local card_prints is usually empty, but the Scryfall instant cache is
        // keyed by set-collector and already holds art / oracle text / prices for
        // every card the user has browsed. Map owned + deck cards into it by their
        // own set/collector so the engine's sfMap[scryfall_id] lookup resolves
        // immediately — otherwise tiles render blank (and cards misclassify)
        // until the slow per-card backfills finish.
        for (const c of [...(owned || []), ...(deckCards || [])]) {
          const sid = c?.scryfall_id
          if (!sid || sfById[sid]) continue
          const entry = cacheBySetCol[getScryfallKey(c)]
          if (entry) sfById[sid] = entry
        }
        // Post-5d owned rows may lack scryfall_id; resolve it via card_prints so
        // the engine's sfMap[card.scryfall_id] lookup hits.
        let ownedNorm = (owned || []).map(c => {
          if (c?.scryfall_id) return c
          const print = c?.card_print_id ? printById.get(c.card_print_id) : null
          return print?.scryfall_id ? { ...c, scryfall_id: print.scryfall_id } : c
        })
        // Only binder-placed copies are available to build with — a card whose
        // every copy is allocated to another collection deck is already in use.
        // Skipped when either IDB read failed (null), so a local hiccup degrades
        // to the old everything-owned pool instead of emptying the wizard.
        // Names removed here (owned, but no free binder copy) are remembered so
        // suggestion tiles can carry an "In another deck" note instead of
        // silently presenting the card as unowned.
        // Binders the player chose to skip count like another deck: owned,
        // but not free to build with.
        let elsewhereKeys = new Set()
        let binderRows = null
        const skipIds = pruneSkippedBinders(skipBinderIds, folders || [])
        if (folders) {
          const binderFolderIds = folders.filter(f => f?.type === 'binder').map(f => f.id)
          binderRows = binderFolderIds.length
            ? (snapshot ? snapshot.folderCards : await getAllLocalFolderCards(binderFolderIds).catch(() => null))
            : []
          if (binderRows) {
            const availableIds = binderPlacedCardIds(folders, binderRows, skipIds)
            const excluded = ownedNorm.filter(c => !availableIds.has(c.id))
            ownedNorm = ownedNorm.filter(c => availableIds.has(c.id))
            elsewhereKeys = new Set(excluded.flatMap(c => cardNameMatchKeys(c?.name)))
            // A name with both a binder copy and a deck copy is still available.
            for (const c of ownedNorm) for (const k of cardNameMatchKeys(c?.name)) elsewhereKeys.delete(k)
          }
        }
        // Per-copy stock for the summary's free / elsewhere / to-buy counts.
        // The deck's own allocations (a collection deck's, or a builder deck's
        // linked collection half) already hold its cards, so they count as
        // free here.
        const linkedAllocations = linkedDeckId && !tuneOnly && !initialTune
          ? await getDeckAllocations(linkedDeckId).catch(() => [])
          : []
        const inventory = { owned: owned || [], folders, folderCards: binderRows, skipIds }
        const stock = binderStockByName({ ...inventory, extraFree: linkedAllocations })
        // Tune always creates an unlinked copy. It cannot borrow the original
        // deck's allocations or assume every card is free if placements failed.
        const forCopy = folders && binderRows
          ? (linkedAllocations.length ? binderStockByName(inventory) : stock)
          : null
        // Oracle text for the cards already in the deck, up front (one fast
        // Supabase query). deck_cards_view carries no oracle text, so without
        // this every existing deck card classifies as Synergy until the much
        // larger owned-collection backfill finishes — which on big collections
        // can take many seconds, leaving the other roles looking empty.
        // Includes the COMMANDER: its rules text is what the engine needs are
        // derived from (a commander that says "sacrifice" needs outlets and
        // fodder), so every build needs it, not just lab mode.
        const deckIds = [...new Set(
          (deckCards || [])
            .filter(dc => dc?.scryfall_id && !sfById[dc.scryfall_id]?.oracle_text)
            .map(dc => dc.scryfall_id),
        )]
        if (deckIds.length) {
          try {
            const printRows = await fetchCardPrintsByScryfallIds(deckIds)
            // Some printings' rows carry no oracle text (and sometimes no
            // oracle_id either); remember the card name so we can recover the
            // text from a sibling printing below.
            const needOracle = [] // { sid, name }
            const idToName = new Map((deckCards || []).map(dc => [dc.scryfall_id, dc.name]))
            for (const sid of deckIds) {
              const row = printRows.get(sid)
              const entry = row ? cardPrintRowToSfEntry(row) : null
              if (entry) sfById[sid] = overlayNonNull(sfById[sid], entry)
              const name = row?.name || idToName.get(sid)
              if (!sfById[sid]?.oracle_text && name) needOracle.push({ sid, name })
            }
            // Fallback: pull oracle text (+ type/keywords) from any printing of
            // the same card that has it. Oracle text is identical across
            // printings, so this fixes cards whose exact printing's row is blank
            // (otherwise they'd misclassify as Synergy). Keyed by name because
            // the blank rows can also lack oracle_id. Art/price are left as the
            // deck's own printing — only classification fields are overlaid.
            if (needOracle.length) {
              const byName = await fetchOracleTextByNames(needOracle.map(x => x.name))
              for (const { sid, name } of needOracle) {
                const alt = byName.get(name)
                if (alt?.oracle_text) {
                  sfById[sid] = overlayNonNull(sfById[sid], {
                    oracle_text: alt.oracle_text,
                    type_line: alt.type_line,
                    keywords: alt.keywords,
                  })
                }
              }
            }
          } catch { /* counts will correct once the owned backfill runs */ }
        }
        // Outside Commander the owned pool needs each card's legality in this
        // format, and the local caches often have none (card_prints carries no
        // legalities). One cached name lookup over the color-legal owned names.
        const legalityByName = fmt.requiresLegalityKey
          ? await loadOwnedLegalities(ownedNorm, sfById, commander.color_identity)
          : null
        if (cancelled) return
        const base = analyzeBuildPlan({
          commander,
          ownedCards: ownedNorm,
          sfMap: sfById,
          currentDeckCards: deckCards,
          rulebreakers,
          template: fmt.template,
          ...formatPlanArgs(fmt, { legalityByName }),
        })
        const enriched = await enrichPlanWithEdhrec(base, async () => edhrec, fetchUpgradeMeta, formatEnrichOpts(fmt))
        if (cancelled) return
        dataRef.current = { ownedNorm, sfById, legalityByName }
        setSfMap(sfById)
        setThemes(edhrec?.themes || [])
        setCurveTarget(planTargetAvgCmc(edhrec, ''))
        setGameChangers(gcNames || null)
        setOwnedNameSet(new Set((ownedNorm || []).flatMap(c => cardNameMatchKeys(c?.name))))
        setInOtherDeckNames(elsewhereKeys)
        setBinderStock(stock)
        setTuneStock(forCopy)
        setBinderFolders((folders || [])
          .filter(f => f?.type === 'binder' && !isGroupFolder(f))
          .map(f => ({ id: f.id, name: f.name || 'Binder' }))
          .sort((a, b) => a.name.localeCompare(b.name)))
        // Show the EDHREC plan immediately — it's the reliable base. The deck-aware
        // Recommander picks layer on asynchronously, so a slow/down recommender
        // never blocks the initial render; if it returns nothing, EDHREC stands.
        // Guarded on the theme (still Balanced) so a theme switch mid-fetch wins.
        setPlan(enriched)
        // recsPending keeps the tile grids on skeletons until this second wave
        // lands. Without it the grid painted EDHREC-only picks, then re-ranked
        // and swapped cards out the moment Recommander answered.
        setRecsPending(true)
        mergeRecommender(enriched, deckCards)
          .then(withRecs => {
            if (!cancelled && selectedThemeRef.current === '' && withRecs !== enriched) setPlan(withRecs)
          })
          .catch(() => {})
          .finally(() => { if (!cancelled) setRecsPending(false) })
      } catch (err) {
        if (!cancelled) setError(err?.message || 'Failed to analyze your collection.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
    // Re-run only when the commander identity changes — not on every deck edit
    // — or when the skipped binders change, which reshapes the owned pool.
    // Rulebreaker exemptions widen the legal candidate pool, so a change to
    // them (including the player picking Tolabow's color) counts as an identity
    // change; `rulebreakers` is memoized upstream so this stays stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, commander?.name, commander?.partnerName, (commander?.color_identity || []).join(''), rulebreakers, fmt, tuneOnly, initialTune, appliedSkipKey, linkedDeckId])

  function onSelectTheme(slug) {
    if (slug === selectedTheme) return
    setSelectedTheme(slug)
    selectedThemeRef.current = slug
    rebuildPlan(slug)
  }

  // Re-plan when the target bracket changes: the bracket reshapes the whole
  // fixed-role template (bracketAdjustments), composed with the active archetype.
  // Skips the initial mount (bracket starts null = no shift) and waits until the
  // collection has loaded. rebuildPlan reads the live bracket from the ref.
  const bracketInit = useRef(true)
  useEffect(() => {
    targetBracketRef.current = targetBracket
    if (bracketInit.current) { bracketInit.current = false; return }
    if (!dataRef.current) return
    rebuildPlan(selectedThemeRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetBracket])

  // Name → role from the (EDHREC-hybrid) plan, so the live counter and trim
  // logic classify deck cards the same way the steps display them.
  const roleByName = useMemo(() => {
    const m = new Map()
    for (const role of plan?.roles || []) {
      for (const c of role.ownedCandidates) for (const k of cardNameMatchKeys(c.name)) m.set(k, role.role)
      for (const u of role.edhrecUpgrades) for (const k of cardNameMatchKeys(u.name)) m.set(k, role.role)
      for (const u of role.recommenderUpgrades || []) for (const k of cardNameMatchKeys(u.name)) m.set(k, role.role)
    }
    return m
  }, [plan])

  // Whether recommander returned anything (gates the source toggle).
  const hasRecommender = useMemo(
    () => (plan?.roles || []).some(r => (r.recommenderUpgrades || []).length > 0),
    [plan],
  )

  // ── Experimental scoring (lab mode only) ──────────────────────────────────
  // Every value below is inert when `experimental` is false: the memos return
  // null/defaults and nothing downstream consults them.
  const [expCfg, setExpCfg] = useState(EXPERIMENTAL_DEFAULTS)
  const setExpField = (key, value) => setExpCfg(prev => ({ ...prev, [key]: value }))
  // The signals actually in force. Lab mode uses the tunable panel state;
  // everyone else gets SHIPPED_SIGNALS — the measured subset (top-end cap, draw
  // quality, multi-role) that was promoted out of the experiment.
  const activeCfg = experimental ? expCfg : SHIPPED_SIGNALS

  // The commander's own rules text, which is what the keyword-overlap signal
  // reads. It lives on the is_commander deck row; the loader is told to include
  // it in the oracle prefetch when this mode is on (it is skipped otherwise,
  // since the shipped assistant never classifies the commander).
  const commanderRow = useMemo(
    () => (deckCards || []).find(d => d?.is_commander) || null,
    [deckCards],
  )
  const commanderSf = commanderRow ? (sfMap?.[commanderRow.scryfall_id] || null) : null

  const scoringCtx = useMemo(() => {
    return buildScoringContext({
      commanderOracle: commanderSf?.oracle_text || commanderRow?.oracle_text || '',
      commanderType: commanderSf?.type_line || commanderRow?.type_line || '',
      commanderCmc: commanderSf?.cmc ?? commanderRow?.cmc ?? null,
      deckTexts: (deckCards || [])
        .filter(d => !d?.is_commander)
        .map(d => {
          const sf = sfMap?.[d?.scryfall_id] || null
          return { oracle: sf?.oracle_text || d?.oracle_text || '', type: sf?.type_line || d?.type_line || '' }
        }),
    })
    // Keyed on the deck's SIZE rather than the array identity: the profile only
    // shifts when cards are added or removed, and deckCards gets a new reference
    // on every metadata backfill. Rebuilding it each time re-ran ~20 regexes
    // across every card in the deck for no change in result.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commanderRow, commanderSf, deckCards.length, sfMap])

  // ── Engine coverage ───────────────────────────────────────────────────────
  // What the commander's own text says the deck needs in order to FUNCTION —
  // a sacrifice commander needs outlets, a graveyard commander needs fuel. This
  // is a different question from "are these good cards": a deck of 99
  // individually-popular cards can still have three sacrifice outlets and not
  // work. Measured across 51 commanders, roughly one in ten auto-filled decks
  // comes up short on something its commander requires.
  const engineNeeds = useMemo(() => {
    if (!scoringCtx) return []
    const oracle = commanderSf?.oracle_text || commanderRow?.oracle_text || ''
    return commanderNeeds(scoringCtx.keywords, scoringCtx.tribe, oracle, plan?.engineTargets, plan?.typeFloors)
  }, [scoringCtx, commanderSf, commanderRow, plan])

  const engineCoverage = useMemo(() => {
    if (!engineNeeds.length) return []
    const cards = (deckCards || [])
      .filter(d => !d?.is_commander)
      .map(d => {
        const sf = sfMap?.[d?.scryfall_id] || null
        return {
          name: d.name,
          oracle: sf?.oracle_text || d?.oracle_text || '',
          type: sf?.type_line || d?.type_line || '',
        }
      })
    return analyzeEngineCoverage(cards, engineNeeds)
  }, [engineNeeds, deckCards, sfMap])

  // Per-card rank + breakdown, memoised by name so a tile and the ranker never
  // disagree. Returns null outside lab mode so callers can fall back cheaply.
  // Memoised per candidate: this runs once per rendered tile (up to MAX_TILES
  // per section) and scoreCandidate is not cheap. The cache is rebuilt whenever
  // the context or config changes, which is what invalidates it.
  // The deps are cache keys, not values read by the factory: minting a new Map
  // when the config changes is exactly what invalidates the cache (see above).
  // eslint-disable-next-line react-hooks/exhaustive-deps -- cache keys, see above
  const expScoreCache = useMemo(() => new Map(), [experimental, scoringCtx, expCfg])
  const expScore = useCallback(cand => {
    if (!experimental || !scoringCtx || !cand) return null
    if (expScoreCache.has(cand)) return expScoreCache.get(cand)
    const v = scoreCandidate(cand, scoringCtx, expCfg)
    expScoreCache.set(cand, v)
    return v
  }, [experimental, scoringCtx, expCfg, expScoreCache])
  // Ranking used by the engine pass — must follow the ACTIVE config, since that
  // pass now runs for everyone and lab mode's tile readout does not.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- deps are cache keys, see expScoreCache
  const rankCache = useMemo(() => new Map(), [scoringCtx, activeCfg])
  const rankOf = useCallback(cand => {
    if (rankCache.has(cand)) return rankCache.get(cand)
    const v = scoreCandidate(cand, scoringCtx, activeCfg).rank
    rankCache.set(cand, v)
    return v
  }, [scoringCtx, activeCfg, rankCache])

  // Role of a card already in the deck. In lab mode a card whose only "draw" is
  // looting or a cantrip is moved out of Draw, so the progress bar counts the
  // same thing the Draw quota now fills — otherwise the bar would read 12/12
  // off a pile of rummaging.
  const roleOfDeck = useCallback(dc => {
    const role = roleOfDeckCard(dc, sfMap, roleByName)
    if (!activeCfg.drawQuality || role !== ROLE_DRAW) return role
    const sf = sfMap?.[dc?.scryfall_id] || null
    // Same rule as the pick gate: demote only when there is text saying it
    // isn't card advantage. With no text we can't tell, and guessing "no" made
    // the bar under-read a deck that was actually fine.
    if (!(sf?.oracle_text || dc?.oracle_text)) return role
    return cardRoleTagsFromCard(dc, sf).roles.has(ROLE_DRAW) ? role : ROLE_SYNERGY
  }, [activeCfg.drawQuality, sfMap, roleByName])

  const liveCounts = useMemo(() => {
    if (!activeCfg.drawQuality) return countByRole(deckCards, sfMap, roleByName)
    const counts = new Map(ROLE_ORDER.map(r => [r, 0]))
    for (const dc of deckCards || []) {
      if (dc?.is_commander) continue
      const role = roleOfDeck(dc)
      counts.set(role, (counts.get(role) || 0) + (dc.qty || 1))
    }
    return counts
  }, [activeCfg.drawQuality, deckCards, sfMap, roleByName, roleOfDeck])
  const deckNames = useMemo(() => roleNameSet(deckCards), [deckCards])

  const steps = useMemo(() => [...ROLE_ORDER, SUMMARY_STEP], [])
  const currentRoleName = steps[stepIndex]
  const onSummary = currentRoleName === SUMMARY_STEP
  const roleData = onSummary ? null : (plan?.roles?.find(r => r.role === currentRoleName) || null)

  // Keep the active node centered when the stepper overflows (mobile / narrow).
  useEffect(() => {
    activeStepRef.current?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' })
  }, [stepIndex])

  const isAdded = name => addedNames.has(name.toLowerCase()) || deckNames.has(name.toLowerCase())
  const isWishlisted = name => wishlistedNames.has(name.toLowerCase())

  const curve = useMemo(() => {
    const counts = CURVE_BUCKETS.map(() => 0)
    for (const dc of deckCards || []) {
      if (dc?.is_commander) continue
      const sfCard = sfMap?.[dc?.scryfall_id] || null
      const type = (sfCard?.type_line || dc?.type_line || '').toLowerCase()
      if (type.includes('land')) continue
      const cmc = Math.floor(sfCard?.cmc ?? dc?.cmc ?? 0)
      counts[Math.min(cmc, 6)] += dc.qty || 1
    }
    return counts
  }, [deckCards, sfMap])

  // Deck's current average nonland mana value + verdict vs. the target curve
  // (EDHREC data for this commander/theme, or an archetype fallback). Advisory —
  // shown on the summary curve so the player can see if the deck runs heavy.
  const avgCmc = useMemo(() => deckAvgCmc(deckCards, sfMap), [deckCards, sfMap])
  const curveStatus = useMemo(
    () => curveVerdict(avgCmc, curveTarget),
    [avgCmc, curveTarget],
  )

  const totalCards = useMemo(() => countDeckCards(deckCards), [deckCards])
  // Target deck size (100 for Commander) — drives the auto-fill "→ 100" framing.
  const afTarget = plan?.deckSize || 100

  // Pricing helpers. The budget cap is enforced, not advisory: cards with no
  // price data are excluded by it (see passesBudget). They still aren't counted
  // in deck value — an unknown price is 0 there, not a guess.
  const priceOf = useCallback(
    (sfCard, foil = false) => getPrice(sfCard, foil, { price_source }),
    [price_source],
  )
  // Cheapest English-printing price for a card name. undefined = not yet looked
  // up; null = looked up, no price; number = the price. (Entry is { price, image }.)
  const cheapestOf = useCallback(
    name => {
      const e = cheapestByName.get(`${price_source}:${(name || '').toLowerCase()}`)
      return e === undefined ? undefined : e.price
    },
    [cheapestByName, price_source],
  )
  // English image_uri for the cheapest English printing (used so suggestion tiles
  // never show a foreign printing's art). null when unknown.
  const imageEnFor = useCallback(
    name => cheapestByName.get(`${price_source}:${(name || '').toLowerCase()}`)?.image || null,
    [cheapestByName, price_source],
  )
  const finishFor = useCallback(
    name => cheapestByName.get(`${price_source}:${(name || '').toLowerCase()}`)?.finish || null,
    [cheapestByName, price_source],
  )
  // Formatted cheapest price for a tile (null when unknown → tile shows "—").
  const priceLabelFor = useCallback(
    name => {
      const v = cheapestOf(name)
      return v != null ? formatPrice(v, price_source) : null
    },
    [cheapestOf, price_source],
  )
  // An owned tile is priced as the copy you have, at its own finish — the same
  // printing its art shows and the one Add puts in the deck. passesBudget still
  // judges by the cheapest print on purpose: "can I afford this card" is a
  // question about the market, not about the copy already in your binder.
  const ownedPriceLabelFor = useCallback(
    cand => {
      const v = priceOf(cand?.sfCard || null, !!cand?.card?.foil)
      return v != null ? formatPrice(v, price_source) : null
    },
    [priceOf, price_source],
  )
  const ownedFinishFor = cand => (cand?.card?.foil ? 'Foil' : 'Non-foil')
  // Budget is "per card": judge by the cheapest available printing so an
  // expensive owned printing doesn't hide a card you could buy cheaply. Falls
  // back to the owned printing's price until the cheapest lookup resolves.
  //
  // The cap is a HARD ceiling: a card we cannot price is REJECTED, not admitted.
  // This used to be the other way round ("can't judge it → let it through"),
  // which quietly voided the whole filter during auto-fill. Auto-fill draws from
  // every role's full pool, but prices were only ever fetched for the ~60 tiles
  // of the step you happened to be looking at — and unowned EDHREC/recommander
  // suggestions carry no `sfCard` at all, so the fallback was null for them by
  // construction. Nearly every candidate hit the null branch and passed: a €1
  // build came out full of €20-60 cards.
  //
  // Fail-closed only works because price coverage is now guaranteed before the
  // gate matters — see budgetPoolNames / the pre-pricing effect below.
  const passesBudget = useCallback(
    (name, sfCard) => passesPriceCap(maxPrice, cheapestOf(name), priceOf(sfCard)),
    [maxPrice, cheapestOf, priceOf],
  )
  const deckValue = useMemo(() => {
    let total = 0
    for (const dc of deckCards || []) {
      const v = priceOf(sfMap?.[dc?.scryfall_id] || null, dc.foil)
      if (v != null) total += v * (dc.qty || 1)
    }
    return total
  }, [deckCards, sfMap, priceOf])

  // EDHREC inclusion by card name, from the enriched plan (owned + upgrades).
  // Deliberately holds inclusion ONLY: `deckNovelty` below reads a falsy lookup
  // as "the crowd doesn't play this", so a recommander pick must stay absent
  // here. Its score lives in recScoreByName instead.
  const inclusionByName = useMemo(() => {
    const m = new Map()
    for (const role of plan?.roles || []) {
      for (const c of role.ownedCandidates) for (const k of cardNameMatchKeys(c.name)) m.set(k, c.edhrecInclusion || 0)
      for (const u of role.edhrecUpgrades) for (const k of cardNameMatchKeys(u.name)) m.set(k, u.edhrecInclusion || 0)
    }
    return m
  }, [plan])

  // Recommander model score (0-1) by card name. Without this the cut helper put
  // every recommander pick at the very top of its list: those candidates carry
  // `edhrecInclusion: 0` by construction, so an inclusion-only lookup scored
  // them 0 — the maximum cuttability — and the assistant recommended cutting the
  // off-meta cards it had just deliberately chosen. recRank reads this and
  // scales it, so they now rank as what they are.
  const recScoreByName = useMemo(() => {
    const m = new Map()
    for (const role of plan?.roles || []) {
      for (const r of role.recommenderUpgrades || []) {
        for (const k of cardNameMatchKeys(r.name)) m.set(k, r.score || 0)
      }
    }
    return m
  }, [plan])

  // A deck row in the shape scoreCandidate reads, so a card in the deck is
  // judged by exactly the ranking that would have picked it. Cached on the row
  // object: candidateOracle and candidateRoleTags memoise per candidate
  // identity, and rebuilding the wrapper each time would miss both caches and
  // re-run ~20 regexes per card per render.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- deps are cache keys, see expScoreCache
  const cutCandCache = useMemo(() => new WeakMap(), [sfMap, inclusionByName, recScoreByName])
  const asCutCandidate = useCallback(dc => {
    const hit = cutCandCache.get(dc)
    if (hit) return hit
    const keys = cardNameMatchKeys(dc?.name || '')
    const cand = deckCardToCutCandidate({
      dc,
      sfCard: sfMap?.[dc?.scryfall_id] || null,
      inclusion: keys.map(k => inclusionByName.get(k)).find(v => v != null),
      score: keys.map(k => recScoreByName.get(k)).find(v => v != null),
    })
    cutCandCache.set(dc, cand)
    return cand
  }, [cutCandCache, sfMap, inclusionByName, recScoreByName])

  // Names in combos the deck has already completed. Cutting one piece leaves the
  // other as a dead card, so they sort last — the same lock runComboPass applies
  // when it does its own cutting.
  const comboPieceNames = useMemo(() => {
    if (!combos.fetched) return null
    const out = new Set()
    for (const c of combos.included || []) {
      for (const u of c.uses || []) {
        const n = u.card?.name || u.template?.name || ''
        for (const k of cardNameMatchKeys(n)) out.add(k)
      }
    }
    return out.size ? out : null
  }, [combos.fetched, combos.included])

  // Completed combos in the deck → card-name lists for the bracket analyzer.
  const comboCardLists = useMemo(() => {
    if (!combos.fetched) return null
    return (combos.included || []).map(c =>
      (c.uses || []).map(u => u.card?.name || u.template?.name || '').filter(Boolean),
    )
  }, [combos.fetched, combos.included])

  // Live Commander Bracket estimate from the current deck. Becomes accurate once
  // combos are checked; until then it's a lower bound (combos not counted).
  const deckBracket = useMemo(() => {
    if (!gameChangers) return null
    const cards = (deckCards || []).map(dc => {
      const sf = sfMap?.[dc?.scryfall_id] || null
      return {
        name: dc.name,
        oracle_text: sf?.oracle_text || '',
        cmc: sf?.cmc ?? dc?.cmc ?? 0,
        qty: dc.qty || 1,
      }
    })
    return analyzeBracket({ cards, gameChangerNames: gameChangers, comboCardLists })
  }, [deckCards, sfMap, gameChangers, comboCardLists])

  // What the deck already spends of each bracket allowance — the starting point
  // for the deck-wide caps auto-fill applies (breachesBracketTarget). Commanders
  // count: a Game Changer in the command zone uses a slot like any other.
  const bracketTotals = useMemo(() => bracketTotalsFromAnalysis(deckBracket), [deckBracket])
  // Bracket facts per candidate, cached by name for the life of one Game
  // Changer list. The exclude gate below runs for every candidate against every
  // pick made so far, so recomputing the Oracle-text tests each time would be
  // the dominant cost of a fill. Owned candidates carry Scryfall data in
  // `sfCard`; EDHREC and Recommander upgrades carry only the resolved rules
  // text in `oracle`, which is enough for the extra-turn and land-denial tests.
  const factsOf = useMemo(() => {
    const cache = new Map()
    return cand => {
      const sf = cand?.sfCard || (cand?.oracle ? { oracle_text: cand.oracle } : null)
      const key = `${String(cand?.name || '').toLowerCase()}|${cand?.sfCard ? 's' : cand?.oracle ? 'o' : '-'}`
      let facts = cache.get(key)
      if (!facts) {
        facts = bracketFactsFor(cand?.name, sf, gameChangers)
        cache.set(key, facts)
      }
      return facts
    }
  }, [gameChangers])
  // Running totals over a planAutoFill run's picks. planAutoFill appends to one
  // array, so only the new tail is added each call; a different array (a new
  // run) starts over from the deck's own totals.
  const pickTotalsRef = useRef({ picks: null, counted: 0, base: null, totals: null })
  const totalsWithPicks = useCallback(picks => {
    if (!picks?.length) return bracketTotals
    const memo = pickTotalsRef.current
    if (memo.picks !== picks || memo.base !== bracketTotals || memo.counted > picks.length) {
      memo.picks = picks
      memo.base = bracketTotals
      memo.counted = 0
      memo.totals = bracketTotals
    }
    for (let i = memo.counted; i < picks.length; i++) memo.totals = addBracketFacts(memo.totals, factsOf(picks[i]?.cand))
    memo.counted = picks.length
    return memo.totals
  }, [bracketTotals, factsOf])

  // What one copy of a card costs against the total budget: nothing when you
  // have it free in a usable binder, else its cheapest English printing
  // (undefined/null while unknown, which fitsSpendLimit refuses under a limit).
  // A copy owned only in another deck or a skipped binder costs its price: the
  // budget is a promise about what you won't have to buy or take apart.
  const spendCostOf = useCallback(name => {
    if (cardNameMatchKeys(name).some(k => ownedNameSet.has(k))) return 0
    return cheapestOf(name)
  }, [ownedNameSet, cheapestOf])
  // Running out-of-pocket total over a planAutoFill run's picks, kept the same
  // incremental way as totalsWithPicks.
  const pickSpendRef = useRef({ picks: null, counted: 0, spent: 0, costOf: null })
  const spentWithPicks = useCallback(picks => {
    if (!picks?.length) return 0
    const memo = pickSpendRef.current
    if (memo.picks !== picks || memo.costOf !== spendCostOf || memo.counted > picks.length) {
      memo.picks = picks
      memo.costOf = spendCostOf
      memo.counted = 0
      memo.spent = 0
    }
    for (let i = memo.counted; i < picks.length; i++) memo.spent += spendCostOf(picks[i]?.cand?.name) || 0
    memo.counted = picks.length
    return memo.spent
  }, [spendCostOf])

  const overTarget = targetBracket != null && deckBracket && deckBracket.bracket > targetBracket

  // Combos you're close to completing (1-2 missing pieces), owned-missing first.
  // Spellbook's `almost` merges the "by adding colors" group — combos whose
  // pieces sit outside the commander's identity — so filter by identity BEFORE
  // mapping (mapAlmostCombos drops `identity`); otherwise the summary offers
  // one-click adds of identity-illegal cards. Mirrors runComboPass.
  const almostCombos = useMemo(() => {
    if (!combos.fetched) return []
    return mapAlmostCombos({
      almost: (combos.almost || []).filter(c => comboInColorIdentity(c, commander?.color_identity)),
      deckNameKeys: deckNames,
      ownedNameKeys: ownedNameSet,
    })
  }, [combos.fetched, combos.almost, deckNames, ownedNameSet, commander])

  // Combos that suit the target bracket (B3 → 3+ card, B4/B5 → incl.
  // 2-card, B≤2 → none). Drives the summary suggestion list. Bracket filter
  // first, display cap second — capping first could read as "no combos" while
  // bracket-fitting ones sat beyond the cut. When combos were hidden purely by
  // the bracket filter we say so.
  const suggestedCombos = useMemo(
    () => almostCombos.filter(c => comboFitsBracket(c.uses.length, targetBracket)).slice(0, 12),
    [almostCombos, targetBracket],
  )
  const combosHiddenByBracket = almostCombos.length > 0 && suggestedCombos.length === 0 && targetBracket != null

  // Auto-check combos the first time the summary step is opened. Intentionally
  // one-shot (fires only on the first summary visit) to avoid hammering the
  // combo proxy on every deck edit — if the deck changes afterward the user
  // re-runs it via the "Check combos" button, and the bracket pill shows a
  // "(combos not checked)" hint until then.
  useEffect(() => {
    if (onSummary && hasCommander && !combos.fetched && !combos.loading) combos.fetchCombos()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onSummary])

  // (Unowned EDHREC upgrade art is resolved during enrichment via
  // fetchUpgradeMeta and attached to each upgrade as `image`; owned-card art
  // comes from the cached sfMap entry. No separate per-tile image fetch.)

  // Backfill oracle text for color-legal owned cards so the role classifier can
  // sort them into Ramp/Draw/Removal/… — without it every non-land owned card
  // collapses into Synergy and the other steps look empty. Source priority:
  // check our own card_prints (Supabase) FIRST — it now carries oracle text for
  // ~99.85% of printings, so no rate-limited Scryfall hit is needed for them —
  // and fall back to Scryfall (by exact scryfall_id, preserving the printing)
  // only for the residual it can't supply. Merged into the shared sfById map,
  // then we re-plan. Progressive enhancement: the first plan renders instantly
  // from cache, this corrects it shortly after. Settles once per commander.
  //
  // The effect re-runs on every plan change, and a change cancels the run in
  // flight. It used to mark itself done before fetching, so a plan change mid-
  // fetch (a theme pick, the recommender landing) dropped the enrichment for
  // good and left owned cards stuck in Synergy. Now fetched metadata is kept in
  // dataRef even when cancelled, attempted ids are remembered, and the run only
  // counts as settled once a plan was built from the enriched data.
  useEffect(() => {
    const d = dataRef.current
    if (!plan || !d || !commander?.name || metaFetchedRef.current) return
    const attempted = metaAttemptedRef.current
    const identity = (commander.color_identity || []).filter(c => 'WUBRG'.includes(c))
    const ids = []
    const seen = new Set()
    for (const c of d.ownedNorm || []) {
      const sid = c?.scryfall_id
      if (!sid || seen.has(sid)) continue
      if (attempted.has(sid)) continue
      const entry = d.sfById[sid]
      if (entry?.oracle_text) continue // already have oracle text → classifiable
      const colors = entry?.color_identity || c?.color_identity || []
      if (!colors.every(col => identity.includes(col))) continue // outside colors
      seen.add(sid)
      ids.push(sid)
    }
    // Also enrich cards already in the deck. deck_cards_view carries no oracle
    // text, so without this the live per-role counts (and cut/bracket analysis)
    // classify every existing deck card as Synergy — emptying the other roles
    // whenever the assistant opens on a filled deck. No color-identity filter:
    // a card that's in the deck should be classified regardless.
    for (const dc of deckCards || []) {
      if (dc?.is_commander) continue
      const sid = dc?.scryfall_id
      if (!sid || seen.has(sid) || attempted.has(sid)) continue
      if (d.sfById[sid]?.oracle_text) continue
      seen.add(sid)
      ids.push(sid)
    }
    if (!ids.length && !metaReplanPendingRef.current) {
      metaFetchedRef.current = true
      return
    }
    let cancelled = false
    ;(async () => {
      if (ids.length) {
        const fetched = {} // only the entries this run enriched
        let enrichedAny = false
        // 1) Supabase card_prints first (our DB, no rate limit, has oracle text).
        const stillMissing = []
        try {
          const printRows = await fetchCardPrintsByScryfallIds(ids)
          for (const sid of ids) {
            const row = printRows.get(sid)
            const entry = row ? cardPrintRowToSfEntry(row) : null
            if (entry) { fetched[sid] = overlayNonNull(d.sfById[sid], entry); enrichedAny = true }
            if (!entry || entry.oracle_text == null) stillMissing.push(sid)
          }
        } catch {
          stillMissing.push(...ids)
        }
        // 2) Scryfall fallback only for what card_prints couldn't supply.
        if (stillMissing.length) {
          const cards = await fetchCardsByScryfallIds(stillMissing.slice(0, 500)).catch(() => [])
          for (const sf of cards) {
            if (sf?.id) { fetched[sf.id] = overlayNonNull(fetched[sf.id] ?? d.sfById[sf.id], sf); enrichedAny = true }
          }
        }
        // Keep what was fetched even if the plan moved on meanwhile: it is
        // data, not a plan, and rebuildPlan reads dataRef too. A commander
        // switch replaces dataRef, so this never leaks into another deck.
        for (const sid of ids) attempted.add(sid)
        if (enrichedAny) {
          d.sfById = { ...d.sfById, ...fetched }
          metaReplanPendingRef.current = true
        }
      }
      // A newer plan cancelled this run; the effect runs again for it and
      // re-plans from the metadata kept above.
      if (cancelled) return
      if (!metaReplanPendingRef.current) {
        metaFetchedRef.current = true
        return
      }
      const merged = d.sfById
      setSfMap(merged)
      // Re-plan with the enriched metadata, reading the *live* theme from the
      // ref (not the stale closure) so a theme picked during the fetch isn't
      // reverted. rebuildPlan also runs on theme switch, so the maps converge.
      const theme = selectedThemeRef.current
      const template = formatTemplate(fmt, theme, targetBracketRef.current)
      const base = analyzeBuildPlan({
        commander,
        ownedCards: d.ownedNorm,
        sfMap: merged,
        currentDeckCards: deckCards,
        rulebreakers,
        template,
        ...formatPlanArgs(fmt, d),
      })
      const edhrec = await fetchEdhrecCommander(
        commander.name, fmt.edhrecFormat, { themeSlug: theme || '', partnerName: commander.partnerName || '' },
      ).catch(() => null)
      if (cancelled) return
      // The user switched themes again while we were fetching EDHREC —
      // rebuildPlan owns the plan for the newer selection, and it reads the
      // enriched dataRef, so the backfill is settled either way.
      if (selectedThemeRef.current !== theme) {
        metaReplanPendingRef.current = false
        metaFetchedRef.current = true
        return
      }
      setCurveTarget(planTargetAvgCmc(edhrec, theme))
      const enriched = await enrichPlanWithEdhrec(base, async () => edhrec, fetchUpgradeMeta, formatEnrichOpts(fmt))
      const withRecs = await mergeRecommender(enriched, deckCards)
      if (cancelled) return
      metaReplanPendingRef.current = false
      metaFetchedRef.current = true
      if (selectedThemeRef.current === theme) setPlan(withRecs)
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan, commander])

  // Manabase: commander colors + live colored-source counts from the deck.
  const cmdColors = useMemo(
    () => (commander?.color_identity || []).filter(c => 'WUBRG'.includes(c)),
    [commander],
  )
  const manaSources = useMemo(() => countManaSources(deckCards, sfMap), [deckCards, sfMap])
  // Karsten per-color source targets from the deck's own pip demands (incl.
  // the commander — you want to cast it on curve too).
  const karstenReqs = useMemo(() => karstenColorRequirements(deckCards, sfMap), [deckCards, sfMap])
  const onLands = currentRoleName === ROLE_LANDS

  // Annotate land candidates with the colors they produce; rank lands covering
  // colors that are BELOW their Karsten source target first, then broader
  // fixers. Basics are excluded — they're added automatically on finish, not
  // picked here. Computed from the plan (not the current step) because
  // auto-fill needs it on any step; auto-fill consumes this same order, so its
  // land picks chase the shortfalls too.
  const landCandidates = useMemo(() => {
    const landsRole = plan?.roles?.find(r => r.role === ROLE_LANDS)
    if (!landsRole) return []
    const needy = cmdColors.filter(c => (karstenReqs[c]?.needed || 0) > (manaSources[c] || 0))
    return landsRole.ownedCandidates
      .filter(cand => !isBasicLandName(cand.name))
      .map(cand => {
        const colors = [...producedColors(faceOracleText(cand.sfCard), faceTypeLine(cand.sfCard))]
        const matching = colors.filter(c => cmdColors.includes(c))
        const needScore = matching.filter(c => needy.includes(c)).length
        return { cand, colors, score: matching.length, needScore }
      })
      .sort((a, b) => (b.needScore - a.needScore) || (b.score - a.score) || (b.colors.length - a.colors.length) || a.cand.name.localeCompare(b.cand.name))
  }, [plan, cmdColors, karstenReqs, manaSources])

  // Land target (Lands role target, theme-adjusted) and the basic/nonbasic split.
  // recommendedBasics scales with color count; nonbasicTarget is what to aim for
  // in this step. plannedBasics is the top-up applied on finish (Karsten
  // shortfalls first, then pip weights — see planBasicLands).
  const landsTarget = useMemo(
    () => plan?.roles?.find(r => r.role === ROLE_LANDS)?.target || 37,
    [plan],
  )
  const recommendedBasics = useMemo(() => recommendedBasicCount(cmdColors.length), [cmdColors])
  const nonbasicTarget = Math.max(0, landsTarget - recommendedBasics)
  // Finish top-up: fill the manabase toward the land target, but never past the
  // deck's open slots — a deck already at (or over) deckSize gets 0 basics, so
  // "Finish" can't push a 100/101-card deck to 101/102. Mirrors the auto-fill
  // path (basicsForAutoFill); planBasicLands alone ignores deck size.
  const plannedBasics = useMemo(
    () => basicsForAutoFill({
      deckCards, sfMap, colors: cmdColors, landTarget: landsTarget,
      openSlots: Math.max(0, afTarget - totalCards),
    }),
    [deckCards, sfMap, cmdColors, landsTarget, afTarget, totalCards],
  )

  // ── Auto-fill ───────────────────────────────────────────────────────────────
  // One click adds the top binder-available candidate for every remaining role
  // slot (budget + target bracket respected), plus nonbasic lands; basics still
  // top up on finish. The dry-run memo drives the button label, so the user
  // sees exactly how many cards a click will add.
  const currentBasicLands = useMemo(() => {
    let n = 0
    for (const dc of deckCards || []) {
      if (!dc?.is_commander && isBasicLandName(dc?.name)) n += dc.qty || 1
    }
    return n
  }, [deckCards])

  // Expensive (6+ MV) nonland cards already in the deck — the running total the
  // lab-mode top-end cap counts against.
  const deckTopEnd = useMemo(
    () => countTopEnd(deckCards, sfMap, activeCfg.topEndThreshold),
    [deckCards, sfMap, activeCfg.topEndThreshold],
  )

  // Shape constraints: top-end cap, draw-quota quality, and the draw sub-curve.
  // Composed with — never replacing — the live budget/bracket filters below.
  const expExclude = useMemo(() => {
    return makeExperimentalExclude({
      cfg: activeCfg,
      deckTopEnd,
      topEndAllowance: plan?.topEndAllowance ?? null,
      drawRole: ROLE_DRAW,
      drawTarget: plan?.roles?.find(r => r.role === ROLE_DRAW)?.target || 0,
      drawExpensiveShare: plan?.drawExpensiveShare ?? null,
      nonlandBudget: Math.max(1, (plan?.deckSize || 100) - (plan?.commandSlots || 1) - landsTarget),
      // Novelty already in the deck counts against the ceiling, so re-running
      // auto-fill on a part-built deck can't stack a second helping.
      deckNovelty: (deckCards || []).filter(d => !d?.is_commander && !inclusionByName.get(
        cardNameMatchKeys(d?.name)[0])).length,
    })
  }, [activeCfg, deckTopEnd, plan, landsTarget, deckCards, inclusionByName])

  const autoFillExclude = useCallback((cand, info) => {
    if (!cand?.name || isAdded(cand.name)) return true
    if (!passesBudget(cand.name, cand.sfCard)) return true
    // Deck-wide, not per card: the deck plus this run's picks plus the
    // candidate must stay inside the target's Game Changer, Permanent Fast
    // Mana, extra-turn and land-denial allowances.
    // A post-fill pass passes its own running totals (info.bracketTotals),
    // since the fill's rows are already in the deck by then.
    if (targetBracket != null && breachesBracketTarget(targetBracket, info?.bracketTotals ?? totalsWithPicks(info?.picks), factsOf(cand))) return true
    // The total budget, as a running total like the bracket caps: this run's
    // picks so far plus the candidate. A post-fill pass passes its own
    // (info.spent), since the fill's rows are in the deck by then.
    if (totalBudget != null && !fitsSpendLimit(totalBudget, info?.spent ?? spentWithPicks(info?.picks), spendCostOf(cand.name))) return true
    if (expExclude && expExclude(cand, info)) return true
    return false
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addedNames, deckNames, passesBudget, targetBracket, totalsWithPicks, factsOf, expExclude, totalBudget, spentWithPicks, spendCostOf])

  // ── Cut to 100 ──────────────────────────────────────────────────────────────
  // The best card for each role that is available and NOT in the deck — the
  // bench a deck card is measured against. A card clearly weaker than what's
  // sitting on its own bench is bad in a way that has nothing to do with
  // category counts, which is what makes it the first thing to cut.
  //
  // Two things keep this honest. The pool follows `autoFillSource`, so on the
  // binder path the bench is cards you actually own and haven't played — the
  // same rule that decided what went in decides what comes out. And every
  // candidate goes through `autoFillExclude`, so the cut list can't tell you to
  // lose a card in favour of one your budget, bracket or top-end cap already
  // ruled out.
  // Recomputed on every deck change, and on the binder path the pool is the
  // user's whole collection bucketed by role — uncapped, unlike the upgrade
  // pools. Measured at ~10ms per 1,000 candidates to score, that was ~80ms per
  // keystroke-equivalent for a large binder, so buildCutBench orders by the
  // cheap recRank and stops as soon as the remaining candidates cannot beat the
  // best found. Same answer, a fraction of the work — see cutBench.js.
  const cutBench = useMemo(() => buildCutBench({
    roles: plan?.roles || [],
    source: autoFillSource,
    rankOf,
    baseOf: recRank,
    ceiling: scoreBonusCeiling(activeCfg),
    // A role can never need more replacements than it has cards to replace, and
    // the tighter bound also lets the top-K walk stop sooner.
    limitFor: role => liveCounts.get(role) || 0,
    isExcluded: (cand, role) => autoFillExclude(cand, { role, picks: [] }),
  }), [plan, autoFillSource, autoFillExclude, rankOf, activeCfg, liveCounts])

  // Every cut analysis in the assistant runs through this one binding: the
  // advisory list on the summary step and both post-fill passes, which do their
  // own cutting to make room. They were three independent `analyzeCut` calls
  // that each restated how a card is ranked, so a change to one silently left
  // the others behind — the passes would cut by one rule while the list
  // recommended by another. Callers supply only what differs (the deck snapshot,
  // what's locked, which protections apply).
  // No shape categories are passed here, and that is a measured decision.
  //
  // The obvious next move was to hand analyzeCut the two constraints auto-fill
  // enforces that no role expresses — the top-end cap and the draw sub-curve —
  // as excess categories. Both are gates on ADDING a card and nothing else, so
  // a deck that arrives over the line is never told about it, and the top-end
  // cap came from a cut rubric in the first place (see the note above
  // countTopEnd). It is built, tested, and reachable: pass `excessCategories`
  // to analyzeCut and it works.
  //
  // HARNESS_CUT=1 measured it as the `cutshape` arm over 51 commanders and it
  // does not earn its slot. Auto-fill already enforces both caps, so on a deck
  // the assistant built the categories are empty — they changed the cut on ONE
  // commander family (wheels) out of 51, and there every metric moved the wrong
  // way: engine coverage 81.2 -> 80.8, enablers missing 10.5 -> 11.0, off-plan
  // 6.5 -> 7.0, net card advantage 15.5 -> 15.0, no-hook 70.5 -> 71.4.
  //
  // The population it is actually for — imported and hand-built decks that were
  // never filtered by the fill gates — is one this harness cannot build, so
  // there is no evidence for it and a little against. Re-run `cutshape` and beat
  // `cuttier` before wiring it in.
  const runCutAnalysis = useCallback(args => analyzeCut({
    plan, sfMap,
    roleOf: roleOfDeck,
    inclusionOf: name => cardNameMatchKeys(name).map(k => inclusionByName.get(k)).find(v => v != null),
    // Rank the cut by the same score the fill ranked the pick — see asCutCandidate.
    strengthOf: dc => rankOf(asCutCandidate(dc)),
    benchFor: role => cutBench.get(role) || null,
    ...args,
  }), [plan, sfMap, roleOfDeck, inclusionByName, rankOf, asCutCandidate, cutBench])

  const cutAnalysis = useMemo(() => runCutAnalysis({
    deckCards, totalCards, lockedIds: lockedCutIds,
    // Stop the advisory list recommending what the automated passes protect.
    // The passes don't pass these: each already excludes its own protected cards
    // from the cuttable pool before calling, so this would be a second, slightly
    // different statement of the same rule.
    engineNeeds,
    comboNames: comboPieceNames,
  }), [runCutAnalysis, deckCards, totalCards, lockedCutIds, engineNeeds, comboPieceNames])

  // Spells and lands are shown as two independent lists rather than one ranked
  // column. The two claims aren't comparable: "this land is one of 26 more than
  // the manabase wants" and "this creature is beaten by something on your bench"
  // answer different questions, and ordering them against each other by score
  // buried a badly bloated manabase under a run of marginal spell swaps.
  //
  // Purely presentational. The recommendation is still one ranking over the
  // whole deck, so the two columns together are exactly the overage — splitting
  // the budget per column would let one side recommend cuts the deck doesn't
  // need while the other came up short.
  const cutColumns = useMemo(() => {
    const rows = cutAnalysis?.recommended || []
    return { spells: rows.filter(c => !c.isLand), lands: rows.filter(c => c.isLand) }
  }, [cutAnalysis])

  // ── Tune deck ───────────────────────────────────────────────────────────────
  // Inputs for planDeckTuning, built only while the panel is open: ranking the
  // whole owned pool is the expensive part (~10ms per 1,000 candidates), and
  // nothing else reads it. Deck rows and candidates are scored by the same
  // rankOf the fill and the cut list use, so "weaker" means one thing across
  // the assistant.
  const tuneComplete = !!plan && totalCards === plan.deckSize
  const tuneInputs = useMemo(() => {
    if (!tuneOpen || !plan || loading || !gameChangers || !tuneComplete || !tuneStock) return null
    const hasDataFor = name => cardNameMatchKeys(name).some(k => (inclusionByName.get(k) || 0) > 0 || (recScoreByName.get(k) || 0) > 0)
    const isLandType = t => /\bland\b/i.test(t || '')
    const rows = (deckCards || []).map(dc => {
      const sf = sfMap?.[dc?.scryfall_id] || null
      const oracle = faceOracleText(sf, dc)
      const type = faceTypeLine(sf, dc)
      const land = isLandType(type)
      return {
        id: dc.id,
        name: dc.name,
        card: dc,
        sfCard: sf,
        qty: dc.qty || 1,
        isCommander: !!dc.is_commander,
        isLand: land,
        role: land ? ROLE_LANDS : roleOfDeck(dc),
        strength: dc.is_commander ? null : rankOf(asCutCandidate(dc)),
        hasData: !isBasicLandName(dc.name) && hasDataFor(dc.name),
        facts: factsOf({ name: dc.name, sfCard: sf || (oracle ? { oracle_text: oracle } : null) }),
        tutor: isNonlandTutor(oracle),
        fastMana: FAST_MANA_NAMES.has(String(dc.name || '').toLowerCase()),
      }
    })
    const seen = new Set()
    const pools = {}
    for (const role of plan.roles || []) {
      const entries = []
      for (const { cand, owned, ownedElsewhere } of tuneCandidatesForRole(role, tuneSource, tuneStock)) {
        const k = keyOfName(cand?.name)
        if (!k || cand.inDeck || seen.has(k) || deckNames.has(k) || isBasicLandName(cand.name)) continue
        if (!passesBudget(cand.name, cand.sfCard)) continue
        seen.add(k)
        const oracle = cand.sfCard ? faceOracleText(cand.sfCard) : (cand.oracle || '')
        const type = cand.sfCard ? faceTypeLine(cand.sfCard) : (cand.type || '')
        entries.push({
          name: cand.name,
          role: role.role,
          strength: rankOf(cand),
          hasData: (cand.edhrecInclusion || 0) > 0 || (cand.score || 0) > 0,
          facts: factsOf(cand),
          tutor: isNonlandTutor(oracle),
          fastMana: FAST_MANA_NAMES.has(String(cand.name).toLowerCase()),
          isLand: isLandType(type),
          colors: [...producedColors(oracle, type)],
          owned,
          ownedElsewhere,
          cand,
        })
      }
      // Lands keep the plan's order (colours the deck is short of first);
      // everything else is strongest first.
      if (role.role !== ROLE_LANDS) entries.sort((a, b) => (b.strength - a.strength) || a.name.localeCompare(b.name))
      pools[role.role] = entries
    }
    // Cards that would complete a two-card combo with what the deck holds.
    const comboCompleters = new Set()
    for (const c of combos.almost || []) {
      const names = (c?.uses || []).map(u => u?.card?.name || u?.template?.name || '').filter(Boolean)
      if (names.length !== 2) continue
      for (const n of names) if (!cardNameMatchKeys(n).some(k => deckNames.has(k))) comboCompleters.add(keyOfName(n))
    }
    const needy = cmdColors.filter(c => (karstenReqs[c]?.needed || 0) > (manaSources[c] || 0))
    const fillColor = needy[0] || cmdColors[0] || null
    return {
      rows,
      pools,
      pairs: (deckBracket?.twoCardCombos || []).map(c => c.names),
      comboCompleters,
      roleTargets: new Map((plan.roles || []).map(r => [r.role, r.target])),
      deckColors: cmdColors,
      fillerBasic: fillColor ? BASIC_LAND_BY_COLOR[fillColor] : 'Wastes',
      basicStock: tuneSource === 'owned' ? tuneStock : null,
    }
  }, [tuneOpen, plan, loading, gameChangers, tuneComplete, deckCards, sfMap, roleOfDeck, rankOf, asCutCandidate,
    factsOf, inclusionByName, recScoreByName, tuneSource, deckNames, passesBudget, combos.almost, deckBracket,
    cmdColors, karstenReqs, manaSources, tuneStock])

  const tuneOracleOf = useCallback(entry => {
    const c = entry?.cand
    return (c?.sfCard ? faceOracleText(c.sfCard) : c?.oracle) || ''
  }, [])
  // The proposal's bracket, by the same analyzer as the live badge. Combos
  // with a piece cut are dropped; one an incoming card completes is unknown
  // until the save-time Spellbook check, so the panel marks it unchecked.
  const tuneEstimateFor = useCallback(swaps => {
    const cards = (deckCards || []).map(dc => {
      const sf = sfMap?.[dc?.scryfall_id] || null
      return { id: dc.id, name: dc.name, oracle_text: sf?.oracle_text || '', cmc: sf?.cmc ?? dc?.cmc ?? 0, qty: dc.qty || 1 }
    })
    const input = proposedBracketInput({ cards, swaps, comboCardLists, oracleOf: tuneOracleOf })
    const result = analyzeBracket({ cards: input.cards, gameChangerNames: gameChangers, comboCardLists: input.comboCardLists })
    // Incoming cards were never checked together with the rest of the deck.
    return { ...result, combosChecked: result.combosChecked && swaps.length === 0 }
  }, [deckCards, sfMap, comboCardLists, tuneOracleOf, gameChangers])
  const tuneCostOf = useCallback(swaps => {
    let total = 0
    for (const s of swaps || []) {
      if (s.in.owned || s.in.filler) continue
      const v = cheapestOf(s.in.name)
      if (v != null) total += v
    }
    return total
  }, [cheapestOf])
  // Swaps can come from any role, including roles the player never opens in
  // the assistant. Share its cache and request just the prints under review.
  const requestTunePrintings = useCallback(names => {
    const missing = names.filter(name => {
      const key = displayPrintingKey(price_source, name)
      return !cheapestByName.has(key) && !priceInFlightRef.current.has(key) && !artLookupFailed.has(key)
    })
    if (!missing.length) return
    resolveDisplayPrintings({
      names: missing, priceSource: price_source, inFlight: priceInFlightRef.current,
      setCheapest: setCheapestByName, setFailed: setArtLookupFailed,
    })
  }, [price_source, cheapestByName, artLookupFailed])
  const tunePrintingFor = name => cheapestByName.get(displayPrintingKey(price_source, name))
  const tunePriceLabel = useCallback(entry => priceLabelFor(entry?.name), [priceLabelFor])
  // One copy's price for the spending limit; planDeckTuning only asks about
  // cards you don't have free.
  const tuneCandidatePrice = useCallback(entry => cheapestOf(entry?.name), [cheapestOf])
  const tuneFormatCost = useCallback(v => formatPrice(v, price_source), [price_source])
  // Spellbook check of the finished list, without touching the live combo
  // state (fetchCombos would overwrite the deck's own result with the
  // proposal's). Resolves to the two-card pairs it finds, or null on failure.
  const verifyTuneCombos = useCallback(async swaps => {
    const outQty = new Map()
    for (const s of swaps) outQty.set(s.id, (outQty.get(s.id) || 0) + 1)
    const commanders = new Set()
    const main = []
    for (const dc of deckCards || []) {
      if (dc?.is_commander) { if (dc.name) commanders.add(dc.name); continue }
      if ((dc.qty || 1) - (outQty.get(dc.id) || 0) > 0) main.push({ card: dc.name })
    }
    if (commander?.name) commanders.add(commander.name)
    if (commander?.partnerName) commanders.add(commander.partnerName)
    for (const s of swaps) main.push({ card: s.in.name })
    try {
      const data = await lookupCombos({ commanders: [...commanders].map(card => ({ card })), main })
      const pairs = (data?.results?.included || [])
        .map(c => (c.uses || []).map(u => u.card?.name || u.template?.name || '').filter(Boolean))
        .filter(names => names.length === 2)
      return { pairs }
    } catch {
      return null
    }
  }, [deckCards, commander])
  const handleTuneSave = useCallback(async ({ swaps, goal, target }) => {
    if (typeof onSaveTunedCopy !== 'function') throw new Error('Saving a copy isn\u2019t available here.')
    await onSaveTunedCopy({ swaps, goal, target })
  }, [onSaveTunedCopy])
  const autoFillBase = useMemo(() => {
    if (!plan || loading) return null
    return {
      liveCounts,
      totalCards,
      deckSize: plan.deckSize,
      landsTarget,
      currentLands: manaSources.lands,
      nonbasicTarget,
      currentNonbasicLands: Math.max(0, manaSources.lands - currentBasicLands),
      landCandidates: landCandidates.map(l => l.cand),
      // Curve plays a subordinate role in which good cards get picked: within a
      // band of similarly-recommended cards, auto-fill favors the ones that pull
      // the deck toward its target curve (see rankComparator/curveFitKey).
      targetCmc: curveTarget,
      curveStatus: curveStatus.status,
      exclude: autoFillExclude,
      // Novelty band: the exclude gate caps off-meta picks, this guarantees a
      // few. Only meaningful for the ownership-blind source — the binder path
      // has no unowned suggestions to reserve.
      noveltyFloor: Math.floor(
        Math.max(1, (plan?.deckSize || 100) - (plan?.commandSlots || 1) - landsTarget) * (activeCfg.noveltyMinShare || 0),
      ),
      isNovel: isNoveltyPick,
      // Per-ROLE ranking, not one comparator for everything. Lands are exempt:
      // landCandidates is already sorted by which colours the deck is short of,
      // and re-ranking it by card quality threw that away — measured, the deck
      // was picking lands by EDHREC inclusion rather than by what they fix, at a
      // cost of 2.0 colours per land, 13 points of enters-tapped and 11 points of
      // simulated colour screw.
      comparatorFor: makeExperimentalComparatorFor({
        ctx: scoringCtx, cfg: activeCfg,
        targetCmc: curveTarget, curveStatus: curveStatus.status,
      }),
    }
  }, [plan, loading, liveCounts, totalCards, landsTarget, manaSources.lands,
      nonbasicTarget, currentBasicLands, landCandidates, autoFillExclude,
      curveTarget, curveStatus.status, scoringCtx, activeCfg])

  // Auto-fill draws the FULL retained pool (Infinity), not the small display
  // cap — planAutoFill's exclude gate then removes over-budget / over-bracket /
  // owned picks, so a deep pool is what keeps harsh filters from starving the
  // build short of 100.
  const upgradesFor = useCallback(
    role => selectUpgrades(role, hasRecommender ? suggestionSource : 'edhrec', Infinity),
    [hasRecommender, suggestionSource],
  )

  // ── Budget gate: price coverage ─────────────────────────────────────────────
  // Every name the budget cap has an opinion about — both auto-fill pools (all
  // roles' owned candidates + their full upgrade lists) and the nonbasic lands.
  // Empty when no cap is set, so a capless build fetches nothing extra.
  //
  // This exists because passesBudget fails closed. The gate can only be a hard
  // stop if the price behind it is known, so "which names must be priced" is the
  // same question as "which names could auto-fill pick" — and it is deliberately
  // the DEEP pool (upgradesFor is Infinity-depth), not the display cap, for the
  // same reason planAutoFill draws from the deep pool.
  const budgetPoolNames = useMemo(() => {
    const names = new Set()
    if ((maxPrice == null && totalBudget == null) || !plan) return names
    // Tune draws from both feeds even if the wizard was filtered to one.
    // Price every potential purchase before enforcing the spending limit.
    if (tuneOpen) {
      if (!tuneStock) return names
      for (const role of plan.roles || []) {
        for (const { cand, owned } of tuneCandidatesForRole(role, tuneSource, tuneStock)) {
          if (cand?.name && (!owned || maxPrice != null)) names.add(cand.name)
        }
      }
      return names
    }
    for (const role of plan.roles || []) {
      for (const c of role.ownedCandidates || []) if (c?.name) names.add(c.name)
      for (const u of upgradesFor(role)) if (u?.name) names.add(u.name)
    }
    for (const l of landCandidates) if (l?.cand?.name) names.add(l.cand.name)
    // Missing combo pieces too. The post-fill combo pass adds cards from outside
    // the role pools, and under a hard cap an unpriced piece is refused — so
    // without these a budgeted build would silently stop completing combos.
    // Best-effort by nature: the pass re-fetches combos against the populated
    // deck, so it can still reach for a piece nobody priced. That one is refused,
    // which is the right way to be wrong about a limit the user set.
    for (const c of almostCombos) for (const m of c.missing || []) if (m?.name) names.add(m.name)
    return names
  }, [maxPrice, totalBudget, plan, upgradesFor, landCandidates, almostCombos, tuneOpen, tuneStock, tuneSource])

  // Names in that pool with no price resolved yet (and no failed lookup to stop
  // retrying on). Non-zero = the gate would currently reject cards purely for
  // lack of data, so the build waits.
  const budgetUnpricedCount = useMemo(() => {
    if (!budgetPoolNames.size) return 0
    let n = 0
    for (const name of budgetPoolNames) {
      const k = `${price_source}:${name.toLowerCase()}`
      if (!cheapestByName.has(k) && !artLookupFailed.has(k)) n++
    }
    return n
  }, [budgetPoolNames, cheapestByName, artLookupFailed, price_source])
  const budgetPricing = budgetUnpricedCount > 0

  // What the cap actually removed from the pool. Reported on the result screen,
  // because "the deck is 12 cards short" is not an explanation on its own. Kept
  // as two numbers: over-cap is a budget decision the user can revisit, unpriced
  // is missing data they can't do anything about — conflating them would read as
  // "your budget is stricter than it is".
  const budgetExcluded = useMemo(() => {
    let overCap = 0
    let unpriced = 0
    if (maxPrice == null) return { overCap, unpriced }
    for (const name of budgetPoolNames) {
      const v = cheapestOf(name)
      if (v == null) unpriced++
      else if (v > maxPrice) overCap++
    }
    return { overCap, unpriced }
  }, [maxPrice, budgetPoolNames, cheapestOf])

  // Next chip up from the current cap for the one-click relax on the result
  // screen. `null` = "Any (no limit)"; undefined = nothing left to offer.
  const nextBudgetTier = useMemo(() => {
    if (maxPrice == null) return undefined
    const higher = BUDGET_CHIPS.filter(b => b != null && b > maxPrice)
    return higher.length ? Math.min(...higher) : null
  }, [maxPrice])

  // Resolve the pool a slice at a time. Each completed slice writes the cache,
  // which re-runs this effect on the next slice — self-throttling, and it moves
  // the progress readout without a second piece of state. Names are
  // cached for the session, so switching steps, re-opening the auto-fill dialog
  // or changing the cap costs nothing after the first sweep.
  useEffect(() => {
    if (!budgetPoolNames.size) return
    const cacheKey = name => `${price_source}:${name.toLowerCase()}`
    const missing = []
    for (const name of budgetPoolNames) {
      const k = cacheKey(name)
      if (cheapestByName.has(k) || artLookupFailed.has(k) || priceInFlightRef.current.has(k)) continue
      missing.push(name)
      if (missing.length >= BUDGET_PRICE_SLICE) break
    }
    if (!missing.length) return
    // Fire and forget, with no cancellation guard: a slice that lands after its
    // effect was superseded is still correct, and dropping it would strand those
    // names as permanently "unpriced" — see resolveDisplayPrintings.
    resolveDisplayPrintings({
      names: missing,
      priceSource: price_source,
      inFlight: priceInFlightRef.current,
      setCheapest: setCheapestByName,
      setFailed: setArtLookupFailed,
    })
  }, [budgetPoolNames, cheapestByName, artLookupFailed, price_source])

  // Two dry runs drive the modal's option labels: binders only, and the
  // ownership-blind "top recommendations" build.
  const autoFillPicksOwned = useMemo(
    () => (autoFillBase ? planAutoFill({ ...autoFillBase, roles: plan.roles }) : []),
    [autoFillBase, plan],
  )
  const autoFillPicksRec = useMemo(() => {
    if (!autoFillBase) return []
    const roles = plan.roles.map(r => ({ ...r, upgrades: upgradesFor(r) }))
    const landsRole = plan.roles.find(r => r.role === ROLE_LANDS)
    const landUpgrades = landsRole
      ? upgradesFor(landsRole).filter(u => (u.type || '').toLowerCase().includes('land'))
      : []
    return planAutoFill({ ...autoFillBase, roles, landUpgrades, source: 'recommended' })
  }, [autoFillBase, plan, upgradesFor])

  const [autoFillOpen, setAutoFillOpen] = useState(false)
  const [autoFilling, setAutoFilling] = useState(null) // { total, bulk } | { done, total }
  // Live percentage + phase label for the loader. Held in a ref as well as
  // state because finishAutoFill reads and advances it across awaits, and a
  // stale closure over the state value would rewind the bar.
  const [autoFillProgress, setAutoFillProgress] = useState(null)
  const progressRef = useRef(null)
  const emitProgress = useCallback(snapshot => {
    if (snapshot) setAutoFillProgress(snapshot)
  }, [])
  const [autoFillResult, setAutoFillResult] = useState(null) // { added, skipped, basics }

  // How many combos the post-fill pass will aim for at the current target
  // bracket — gates + labels the opt-in. Combos are completed in a SECOND pass
  // after the deck is populated (see runComboPass), not injected up front, so
  // this doesn't depend on the pre-fill deck already being close to a combo.
  // Commander only: completing combos adds Spellbook pieces, and Spellbook's
  // data describes Commander decks with Commander legality.
  const comboPassTarget = fmt.commanderProviders ? comboTargetForBracket(targetBracket) : 0
  // Bracket 1–3 bar two-card combos, so a targeted build there checks its
  // finished list once (finishAutoFill).
  const verifyCombos = targetBracket != null && targetBracket <= 3

  // Final auto-fill pick list: just the chosen source's role/land picks
  // (already capped to the deck's open slots by planAutoFill). Combo completion
  // happens post-fill in runComboPass, which cuts filler to make room.
  const autoFillSelected = autoFillSource === 'recommended' ? autoFillPicksRec : autoFillPicksOwned

  // What the selected build would spend on cards you don't have free, before
  // the post-fill passes (which only ever stay inside the same limit).
  const autoFillSpend = useMemo(() => {
    let total = 0
    let unpriced = 0
    for (const p of autoFillSelected) {
      const cost = spendCostOf(p.cand?.name)
      if (cost == null) unpriced++
      else total += cost
    }
    return { total, unpriced }
  }, [autoFillSelected, spendCostOf])

  // Either source having something to add is what makes Auto-fill actionable —
  // the dialog lets the user switch between them, so an empty owned pool alone
  // is not a dead end. `autoFillDeckShort` separates "nothing left to add" from
  // "the deck is already full", which are the same empty pick list.
  const autoFillHasPicks = autoFillPicksOwned.length > 0 || autoFillPicksRec.length > 0
  const autoFillDeckShort = !!plan && totalCards < (plan.deckSize || 0)

  // Pseudo-rows for the sequential fallback (no bulk-add return): built from the
  // picks so the basics predictor sees real mana_cost / type_line before the
  // deckCards prop round-trips. Owned picks carry sfCard for pips.
  const picksToPseudoRows = picks => picks.map(p => ({
    name: p.cand.name,
    type_line: p.cand.sfCard?.type_line || p.cand.type || '',
    mana_cost: p.cand.sfCard?.mana_cost || p.cand.mana_cost || '',
    cmc: p.cand.cmc ?? p.cand.sfCard?.cmc ?? 0,
    oracle_text: p.cand.sfCard?.oracle_text || '',
    qty: 1,
  }))

  // Where a click would actually leave the deck: the picks plus the basics that
  // top the manabase up afterwards. Deliberately the same basicsForAutoFill call
  // the run makes (finishAutoFill), so the projected number is the number the
  // user gets. Basics fill toward the LAND target, not to deckSize — they cannot
  // cover missing spell slots, which is why a thin candidate pool ends the build
  // short however many basics are available.
  const autoFillProjection = useMemo(() => {
    if (!plan) return null
    const added = autoFillSelected.length
    const openSlots = Math.max(0, afTarget - (totalCards + added))
    const basics = basicsForAutoFill({
      deckCards: [...(deckCards || []), ...picksToPseudoRows(autoFillSelected)],
      sfMap,
      colors: cmdColors,
      landTarget: landsTarget,
      openSlots,
    }).total
    const projected = totalCards + added + basics
    return { added, basics, projected, short: Math.max(0, afTarget - projected) }
  }, [plan, autoFillSelected, afTarget, totalCards, deckCards, sfMap, cmdColors, landsTarget])

  // Why the pool ran dry. Three different problems with three different fixes,
  // and telling the user "the deck will be short" without saying which one is
  // barely better than the silence this replaces: an empty collection, a
  // commander we have no data for, and a budget that rejects everything look
  // identical from the outside.
  //
  // Only computed when the build actually falls short, so the common path pays
  // nothing for it.
  const autoFillShortfall = useMemo(() => {
    if (!plan || !autoFillProjection?.short) return null
    return {
      ...autoFillProjection,
      ...describeAutoFillShortfall({
        roles: plan.roles || [],
        owned: autoFillSource === 'owned',
        upgradesFor,
        isOverBudget: cand => !passesBudget(cand.name, cand.sfCard)
          || (totalBudget != null && !fitsSpendLimit(totalBudget, 0, spendCostOf(cand.name))),
        isOverBracket: cand => targetBracket != null
          && breachesBracketTarget(targetBracket, bracketTotals, factsOf(cand)),
        budgetPhrase: [
          maxPrice != null && `your ≤ ${formatPrice(maxPrice, price_source)} per-card budget`,
          totalBudget != null && (totalBudget === 0 ? 'your nothing-to-buy limit' : `your ≤ ${formatPrice(totalBudget, price_source)} total budget`),
        ].filter(Boolean).join(' or ') || null,
        bracketLabel: targetBracket != null ? `Bracket ${targetBracket}` : null,
      }),
    }
  }, [plan, autoFillProjection, autoFillSource, upgradesFor,
      passesBudget, targetBracket, bracketTotals, factsOf, maxPrice, price_source, totalBudget, spendCostOf])

  // A deck row that plays as a land (sfMap metadata first, row's own type_line
  // as fallback) — used by the combo and engine passes' land accounting.
  const isLandRow = d => (sfMap?.[d?.scryfall_id]?.type_line || d?.type_line || '').toLowerCase().includes('land')
  // Role shown for a search result. Must apply the same draw-quality demotion the
  // progress bar does: without it the search labelled Faithless Looting "Draw",
  // you added it, and the Draw bar didn't move — the app contradicting itself.
  const searchRoleOf = card => {
    const role = coarseRole(card, card)
    if (!activeCfg.drawQuality || role !== ROLE_DRAW) return role
    if (!(card?.oracle_text || card?.card_faces?.[0]?.oracle_text)) return role
    return cardRoleTagsFromCard(card, card).roles.has(ROLE_DRAW) ? role : ROLE_SYNERGY
  }
  const isManaSourceRow = d =>
    MANA_SOURCE_RE.test((sfMap?.[d?.scryfall_id]?.oracle_text || d?.oracle_text || '').toLowerCase())

  // Post-fill combo pass (opt-in). Re-queries Commander Spellbook on the just-
  // populated deck, completes as many bracket-appropriate combos as the target
  // allows (source-aware: 'owned' uses owned pieces only, 'recommended' may reach
  // for unowned pieces → buy list), and cuts an equal number of just-filled
  // filler cards so the deck size holds. Only cards THIS run added are cuttable —
  // never the user's existing cards, and never a piece of a combo being completed
  // — which also keeps undo coherent (undo returns to the pre-fill deck).
  // `populated` = [...deckCards, ...fillRows]; `fillIds` = this run's added ids.
  // Returns { comboRows, cutIds, combosCompleted }; best-effort, zeros on failure.
  // Thin binding over the extracted pass runner (buildAssistantPasses.js):
  // injects the component's live filters/handlers and folds the returned rows
  // into the session "added" set. All decision logic lives in the lib, where
  // it's unit-tested.
  // A plan candidate by card name, for the Oracle text a pass needs when all it
  // holds is a name (Spellbook combo pieces, rows not yet in sfMap).
  function candidateByName(name) {
    const keys = cardNameMatchKeys(name)
    for (const role of plan?.roles || []) {
      // The stored plan keeps unowned suggestions in edhrecUpgrades and
      // recommenderUpgrades; `upgrades` only exists on the role copies handed
      // to planAutoFill. Both lists are searched whatever the source, since
      // any match carries the card's rules text.
      for (const c of [...(role.ownedCandidates || []), ...(role.edhrecUpgrades || []), ...(role.recommenderUpgrades || [])]) {
        if (cardNameMatchKeys(c?.name).some(k => keys.includes(k))) return c
      }
    }
    return null
  }

  // Bracket facts for a deck row a pass is handed: Scryfall data when sfMap has
  // the printing, else whatever the plan candidate of that name carries.
  function rowBracketFacts(row) {
    const cand = candidateByName(row?.name)
    return factsOf({ name: row?.name, sfCard: sfMap?.[row?.scryfall_id] || cand?.sfCard, oracle: cand?.oracle })
  }

  // What the populated deck (the deck plus this run's rows so far) spends of
  // each bracket allowance. The deck's own cards come from deckBracket; only
  // rows this run added are counted on top.
  function populatedBracketTotals(populated) {
    let totals = bracketTotals
    const deckIds = new Set((deckCards || []).map(d => d?.id))
    for (const row of populated || []) {
      if (deckIds.has(row?.id)) continue
      totals = addBracketFacts(totals, rowBracketFacts(row))
    }
    return totals
  }

  // What this run has spent so far against the total budget: every row the
  // populated deck holds that the deck didn't. Cuts a pass makes later are not
  // credited back, so the limit can only be undershot.
  function populatedSpend(populated) {
    let spent = 0
    const deckIds = new Set((deckCards || []).map(d => d?.id))
    for (const row of populated || []) {
      if (deckIds.has(row?.id)) continue
      spent += (spendCostOf(row?.name) || 0) * (row?.qty || 1)
    }
    return spent
  }

  async function runComboPass(populated, fillIds) {
    const pass = await comboPassCore({
      populated,
      fillIds,
      targetBracket,
      source: autoFillSource,
      commanderColorIdentity: commander?.color_identity,
      ownedNameKeys: ownedNameSet,
      deckSize: plan?.deckSize || 100,
      // Both post-fill passes run before the basics top-up, so the land slots
      // are still open and would otherwise read as free space to spend.
      landTarget: landsTarget,
      isLandRow,
      fetchCombos: combos.fetchCombos,
      passesBudget: name => passesBudget(name, null) && (totalBudget == null || spendCostOf(name) != null),
      // The fill's own rows already spend allowances; a combo's missing pieces
      // must fit what is left, all of them together. The total budget is
      // checked the same way: the fill, the pieces already accepted, then these.
      fitsBracket: (newNames, acceptedNames) => {
        if (totalBudget != null) {
          let spent = populatedSpend(populated)
          for (const name of acceptedNames) spent += spendCostOf(name) || 0
          let extra = 0
          for (const name of newNames) {
            const cost = spendCostOf(name)
            if (cost == null) return false
            extra += cost
          }
          if (!fitsSpendLimit(totalBudget, spent, extra)) return false
        }
        if (targetBracket == null) return true
        let totals = populatedBracketTotals(populated)
        for (const name of acceptedNames) totals = addBracketFacts(totals, factsOf(candidateByName(name) || { name }))
        return fitsBracketTotals(targetBracket, totals, newNames.map(name => factsOf(candidateByName(name) || { name })))
      },
      analyzeCutFn: runCutAnalysis,
      addCards: runAddCards,
      removeCards: onRemoveCards,
    })
    markAdded(pass.comboRows)
    return pass
  }

  // The bulk add, bound to the running Auto Build's shared owned lookup.
  function runAddCards(items, opts = {}) {
    const ownedLookup = runOwnedLookupRef.current
    return onAddCards(items, ownedLookup ? { ...opts, ownedLookup } : opts)
  }

  // Fold rows a pass added into the session "added" set so their tiles flip.
  function markAdded(rows) {
    if (!rows?.length) return
    setAddedNames(prev => {
      const next = new Set(prev)
      for (const r of rows) if (r?.name) next.add(r.name.toLowerCase())
      return next
    })
  }

  // Post-fill engine pass — see runEnginePass in buildAssistantPasses.js. Same
  // thin-binding pattern as runComboPass. Providers are drawn from the whole
  // candidate pool (an outlet can be classified into any role), ranked by the
  // active comparator so the pick is the best available, not the first found.
  async function runEnginePass(populated, fillIds) {
    const pool = []
    const seen = new Set()
    for (const role of plan?.roles || []) {
      for (const c of role.ownedCandidates || []) {
        const k = (c?.name || '').toLowerCase()
        if (k && !seen.has(k)) { seen.add(k); pool.push(c) }
      }
      if (autoFillSource === 'recommended') {
        for (const u of upgradesFor(role)) {
          const k = (u?.name || '').toLowerCase()
          if (k && !seen.has(k)) { seen.add(k); pool.push(u) }
        }
      }
    }
    const ranked = [...pool].sort((a, b) => rankOf(b) - rankOf(a))
    let engineTotals = null
    let engineSpent = null
    // Coverage recomputed from the POPULATED deck, not the engineCoverage memo.
    // That memo is keyed on the deckCards prop, which still holds the pre-fill
    // deck when this runs — so the pass believed the deck was empty, saw the
    // largest need short by its whole target, and spent its entire budget there
    // while leaving smaller needs (tutors) completely unfilled.
    const liveCoverage = analyzeEngineCoverage(
      populated.filter(d => !d?.is_commander).map(d => {
        const sf = sfMap?.[d?.scryfall_id] || null
        return {
          name: d.name,
          oracle: sf?.oracle_text || d?.oracle_text || '',
          type: sf?.type_line || d?.type_line || '',
        }
      }),
      engineNeeds,
    )
    const pass = await enginePassCore({
      populated,
      fillIds,
      coverage: liveCoverage,
      providersFor: enabler => ranked.filter(c => {
        const need = liveCoverage.find(n => n.enabler === enabler)
        if (need?.cardType) return isCardType(candidateType(c), need.cardType)
        if (need?.enabler === 'tribe') return isTribeMember(candidateType(c), need.tribe)
        return cardEnablers(candidateOracle(c), candidateType(c)).has(enabler)
      }),
      deckSize: plan?.deckSize || 100,
      landTarget: landsTarget,
      isLandRow,
      // Protect the manabase. Goldfish simulation caught this pass cutting mana
      // rocks to fit enablers: commander-cast-by-turn-5 fell 71.3% -> 68.4% and
      // mana screw rose 7.0% -> 9.8%. An engine the deck can't reach its
      // commander to run is not an improvement.
      isManaRow: isManaSourceRow,
      // The full auto-fill gate, not just the budget. Without this the engine
      // pass could add a Game Changer above the user's target bracket, or an
      // 8-mana sacrifice outlet straight through the top-end cap the rest of the
      // build just spent slots respecting.
      // The bracket check counts the populated deck plus every engine card
      // already accepted: runEnginePass takes a card the moment this answers
      // true, so a third Game Changer tutor can't slip past a Clash cap the
      // fill already spent.
      passesBudget: name => {
        const cand = ranked.find(c => (c.name || '').toLowerCase() === String(name).toLowerCase()) || { name }
        if (!engineTotals) engineTotals = populatedBracketTotals(populated)
        if (engineSpent == null) engineSpent = populatedSpend(populated)
        const ok = !autoFillExclude(cand, { role: ROLE_SYNERGY, picks: [], bracketTotals: engineTotals, spent: engineSpent })
        if (ok) {
          engineTotals = addBracketFacts(engineTotals, factsOf(cand))
          engineSpent += spendCostOf(cand.name) || 0
        }
        return ok
      },
      analyzeCutFn: runCutAnalysis,
      addCards: runAddCards,
      removeCards: onRemoveCards,
      maxAdd: activeCfg.engineMaxAdd,
    })
    markAdded(pass.engineRows)
    return pass
  }

  // Auto-fill completes the whole build in one go: role picks, nonbasic lands,
  // an optional post-fill combo pass, then the pip/Karsten-weighted basics — and
  // lands on the summary step so the result (composition, buy list, trim) is
  // immediately visible. `rows` are what actually landed (bulk path) or the
  // pseudo-rows (sequential path); `addedCardIds` are the deck-card ids to
  // remove on undo.
  async function finishAutoFill(rows, added, addedCardIds, skippedNames = []) {
    let engineAdded = 0
    // Ids the engine pass added. Held apart from `addedCardIds` on purpose: both
    // post-fill passes treat "cards this run added" as their cuttable pool, so
    // leaving engine additions in it lets the combo pass cut the very enablers
    // the engine pass just put in — the deck ends up with the combo and without
    // the engine that was the point. They stay in the UNDO list either way.
    let engineRowIds = new Set()

    // Engine pass runs FIRST (lab mode only): a deck that can't do what its
    // commander requires is broken in a way no combo fixes.
    if (activeCfg.enginePass && typeof onAddCards === 'function' && (addedCardIds?.length)) {
      emitProgress(progressRef.current?.beginPhase(PHASE.engine))
      const pass = await runEnginePass([...deckCards, ...rows], addedCardIds)
      emitProgress(progressRef.current?.completePhase())
      if (pass.added) {
        engineAdded = pass.engineRows.length
        const cutSet = new Set(pass.cutIds)
        rows = [...rows.filter(r => !cutSet.has(r.id)), ...pass.engineRows]
        added = added - pass.cutIds.length + engineAdded
        engineRowIds = new Set(pass.engineRows.map(r => r.id).filter(Boolean))
        addedCardIds = [
          ...(addedCardIds || []).filter(id => !cutSet.has(id)),
          ...engineRowIds,
        ]
      }
    }

    let effectiveRows = rows
    let effectiveAdded = added
    let effectiveAddedIds = addedCardIds || []
    let combosCompleted = 0
    let comboAdded = 0
    let cutCount = 0

    // Combo pass runs before basics so completed-combo pieces take real slots and
    // basics top up whatever's left. Bulk path only (needs the fill row ids to
    // know what's cuttable); the sequential fallback skips it. Whether it runs at
    // all is decided by the target bracket (comboPassTarget: ≤2 → none), not a
    // user toggle — runComboPass no-ops when the bracket allows no combos.
    if (comboPassTarget > 0 && typeof onAddCards === 'function' && (addedCardIds?.length)) {
      const populated = [...deckCards, ...rows]
      // Engine additions are withheld from the combo pass's cuttable pool (see
      // engineRowIds above) — anything not in fillIds is locked by runComboPass.
      emitProgress(progressRef.current?.beginPhase(PHASE.combo))
      const pass = await runComboPass(populated, addedCardIds.filter(id => !engineRowIds.has(id)))
      emitProgress(progressRef.current?.completePhase())
      combosCompleted = pass.combosCompleted
      comboAdded = pass.comboRows.length
      cutCount = pass.cutIds.length
      if (cutCount || comboAdded) {
        const cutSet = new Set(pass.cutIds)
        effectiveRows = [...rows.filter(r => !cutSet.has(r.id)), ...pass.comboRows]
        effectiveAdded = added - cutCount + comboAdded
        effectiveAddedIds = [
          ...(addedCardIds || []).filter(id => !cutSet.has(id)),
          ...pass.comboRows.map(r => r.id).filter(Boolean),
        ]
      }
    }

    // Two-card combo check (Bracket 1–3 targets). The fill picks cards one at a
    // time and the combo pass only completes long chains, so neither can see a
    // pair the build assembled by accident — Thassa's Oracle next to a
    // Demonic Consultation it pulled in for card selection. One lookup on the
    // finished list; for every two-card combo, drop a piece THIS run added so
    // the slot goes back to the basics. The owner's own cards are never
    // removed: a pair they already had is left for the bracket badge to show.
    // Runs before basics so dropped slots are refilled.
    let comboDropped = []
    // Nonland slots the combo check emptied. Basics only fill up to the land
    // target, so without this a complete build would end one card short per
    // removed spell; each one becomes an extra basic instead. A removed land
    // needs nothing extra: the land target already refills it.
    let comboFreedNonland = 0
    let comboCheck = null
    let verifiedCombos = null
    if (verifyCombos && typeof onAddCards === 'function') {
      emitProgress(progressRef.current?.beginPhase(PHASE.verify))
      const final = [...deckCards, ...effectiveRows]
      const res = await combos.fetchCombos(final).catch(() => null)
      if (!res) {
        comboCheck = 'failed'
      } else {
        comboCheck = 'ok'
        verifiedCombos = res
        const addedIdSet = new Set(effectiveAddedIds)
        const removable = new Map()
        for (const row of effectiveRows) {
          if (row?.id && addedIdSet.has(row.id) && !row.is_commander && row.name) removable.set(row.name, row.id)
        }
        const drops = planTwoCardComboDrops({ included: res.included, removable })
        if (drops.dropIds.length && typeof onRemoveCards === 'function') {
          let removedIds = drops.dropIds
          try {
            const removed = await onRemoveCards(drops.dropIds)
            if (Array.isArray(removed)) removedIds = removed
          } catch { removedIds = [] }
          const removedSet = new Set(removedIds)
          const removedRows = effectiveRows.filter(r => removedSet.has(r.id))
          comboDropped = removedRows.map(r => r.name)
          comboFreedNonland = removedRows.filter(r => !isLandRow(r)).length
          if (removedSet.size) {
            effectiveRows = effectiveRows.filter(r => !removedSet.has(r.id))
            effectiveAdded -= removedSet.size
            effectiveAddedIds = effectiveAddedIds.filter(id => !removedSet.has(id))
            verifiedCombos = null // the list changed; refresh below
          }
        }
      }
      emitProgress(progressRef.current?.completePhase())
    }

    let basics = 0
    let basicCounts = null
    // Basics top up the rest of the deck, capped to the open slots so a DFC/MDFC
    // land type quirk can't push the deck past deckSize (see basicsForAutoFill).
    const openSlots = Math.max(0, (plan?.deckSize || 100) - (totalCards + effectiveAdded))
    const planned = basicsForAutoFill({
      deckCards: [...deckCards, ...effectiveRows],
      sfMap,
      colors: cmdColors,
      landTarget: landsTarget + comboFreedNonland,
      openSlots,
    })
    if (planned.total > 0 && typeof onAddBasics === 'function') {
      try {
        emitProgress(progressRef.current?.beginPhase(PHASE.basics))
        await onAddBasics(planned.counts)
        basics = planned.total
        basicCounts = planned.counts
      } catch { /* parent surfaces errors; summary still offers the top-up */ }
    }
    // Slots the run could NOT fill (candidate pools ran dry) — called out in
    // the result so an under-100 build doesn't read as a complete deck.
    // totalCards is the pre-add count: this closure was created before the
    // deckCards prop round-tripped.
    const left = Math.max(0, (plan?.deckSize || 100) - (totalCards + effectiveAdded + basics))
    // Refresh the combo analysis on the FINAL deck: runComboPass fetched combos
    // on the pre-completion deck (to find pieces to add), so without this the
    // summary's combo panel shows the completed combos as still-incomplete until
    // the assistant is reopened. Basics don't form combos, so they're omitted.
    // A check above that removed nothing already ran on exactly this list.
    if (!verifiedCombos) combos.fetchCombos([...deckCards, ...effectiveRows]).catch(() => {})
    emitProgress(progressRef.current?.finish())
    setAutoFillResult({
      added: effectiveAdded, basics, left,
      addedCardIds: effectiveAddedIds, basicCounts,
      combosCompleted, comboAdded, cutCount, engineAdded,
      comboDropped, comboCheck,
      skippedNames,
      spent: totalBudget != null ? populatedSpend(effectiveRows) : null,
    })
    setStepIndex(steps.length - 1)
  }

  async function startAutoFill() {
    const picks = autoFillSelected
    if (!picks.length || autoFilling) return
    // Fast path: one batched parent call instead of a network round-trip per
    // card. Falls back to sequential adds when the parent doesn't provide it.
    if (typeof onAddCards === 'function') {
      // Built before the first request so the denominator can't move mid-run:
      // which passes will happen is already decided by the mode and bracket.
      progressRef.current = createAutoFillProgress(planAutoFillPhases({
        enginePass: !!activeCfg.enginePass,
        comboPassTarget,
        comboCheck: verifyCombos,
        basicsExpected: (plan?.deckSize || 100) > totalCards + picks.length,
      }))
      setAutoFilling({ total: picks.length, bulk: true })
      emitProgress(progressRef.current.beginPhase(PHASE.fill))
      runOwnedLookupRef.current = userId ? createOwnedPrintingCandidateSession(userId) : null
      try {
        const items = toAutomaticDeckPrintingRequests(picks.map(p => p.cand))
        const res = await runAddCards(items, {
          onProgress: (step, steps) => emitProgress(progressRef.current?.phaseStep(step, steps)),
        })
        emitProgress(progressRef.current?.completePhase())
        const rows = res?.rows || []
        // Mark exactly what landed (skipped names must not read as Added).
        setAddedNames(prev => {
          const next = new Set(prev)
          for (const r of rows) if (r?.name) next.add(r.name.toLowerCase())
          return next
        })
        await finishAutoFill(rows, res?.added ?? rows.length, rows.map(r => r.id), res?.skippedNames || [])
      } catch (err) {
        // Offline already carries a complete sentence; prefixing it would read
        // as "Could not verify card printings: You're offline…".
        setError(isOfflineError(err)
          ? err.message
          : `Could not verify card printings: ${err?.message || 'network error'}`)
        setAutoFillResult({ added: 0, basics: 0, left: 0, addedCardIds: [], basicCounts: null })
      } finally {
        runOwnedLookupRef.current = null
        setAutoFilling(null)
        setAutoFillProgress(null)
        progressRef.current = null
      }
      return
    }
    setAutoFilling({ done: 0, total: picks.length })
    try {
      const missed = []
      for (let i = 0; i < picks.length; i++) {
        const p = picks[i]
        if (!await handleAdd(p.cand, p.cand.name)) missed.push(p.cand.name)
        setAutoFilling({ done: i + 1, total: picks.length })
      }
      // Sequential path has no returned rows/ids — undo falls back to name-based
      // removal via the normal per-tile Remove, so no addedCardIds here.
      const landed = picks.filter(p => !missed.includes(p.cand.name))
      await finishAutoFill(picksToPseudoRows(landed), landed.length, [], missed)
    } finally {
      setAutoFilling(null)
    }
  }

  const [undoing, setUndoing] = useState(false)

  // The auto-fill dialog is an in-panel overlay, not a nested Modal — but for
  // keyboard routing it must behave like one. The assistant Modal's Escape
  // listener is capture-phase on document, so any handler on the overlay itself
  // can never run; instead the dialog claims the modal stack while open (the
  // assistant's own Escape/Tab handling stands down), traps Tab inside the
  // card, and swallows Escape entirely mid-run — a partial add is worse than
  // waiting, and mid-undo the same.
  useModalKeys(afCardRef, {
    active: autoFillOpen,
    closeOnEscape: !autoFilling && !undoing,
    onClose: () => { setAutoFillResult(null); setAutoFillOpen(false) },
  })
  async function handleAutoFillUndo() {
    const r = autoFillResult
    if (!r || undoing || typeof onUndoAutoFill !== 'function') return
    setUndoing(true)
    try {
      await onUndoAutoFill(r.addedCardIds || [], r.basicCounts || {})
      // Drop the session "added" flags for the removed cards so their tiles
      // revert (names aren't tracked per-id, so clear the whole session set —
      // deckNames still reflects anything the user added manually).
      setAddedNames(new Set())
      setAutoFillResult(null)
      setAutoFillOpen(false)
    } finally {
      setUndoing(false)
    }
  }
  // Undo is only reliable on the bulk path (we have the exact row ids).
  const canUndo = typeof onUndoAutoFill === 'function' && (autoFillResult?.addedCardIds?.length > 0 || autoFillResult?.basics > 0)

  // ── Buy the gap ─────────────────────────────────────────────────────────────
  // Every deck copy, counted as free in your binders, owned elsewhere (another
  // deck or a skipped binder) or missing. Prices come from the same
  // cheapest-English cache the tiles use (resolved for these names by the
  // effect below when the summary opens).
  const buyGap = useMemo(
    () => buildBuyList(deckCards, binderStock),
    [deckCards, binderStock],
  )
  const basicsMissing = useMemo(
    () => buyGap.basics.reduce((n, r) => n + r.missing, 0),
    [buyGap],
  )
  const buyGapPrice = useMemo(() => {
    let total = 0
    let unpriced = 0
    for (const m of buyGap.toBuy) {
      const v = cheapestOf(m.name)
      if (v != null) total += v * m.qty
      else unpriced++
    }
    return { total, unpriced }
  }, [buyGap, cheapestOf])
  const [copiedGap, setCopiedGap] = useState(false)
  async function handleCopyBuyList() {
    try {
      await navigator.clipboard.writeText(buyListText(buyGap.toBuy))
      setCopiedGap(true)
      setTimeout(() => setCopiedGap(false), 2000)
    } catch { /* clipboard unavailable — the list is still on screen */ }
  }

  // Every name this step will resolve a display printing for. Derived once and
  // shared with the effect below, so `artResolved` can tell "still loading"
  // apart from "never requested" — a tile whose name isn't in here would sit on
  // a skeleton forever waiting for a fetch that is never coming.
  const pricedNames = useMemo(() => {
    const names = new Set()
    if (onLands) {
      for (const l of landCandidates.slice(0, MAX_TILES)) if (l.cand?.name) names.add(l.cand.name)
    } else if (roleData) {
      for (const c of roleData.ownedCandidates.slice(0, MAX_TILES)) if (c?.name) names.add(c.name)
    }
    if (roleData) {
      // Price the DEEP pool (not just the display cap) so the budget filter that
      // trims this list downstream judges every candidate it might surface.
      for (const u of selectUpgrades(roleData, hasRecommender ? suggestionSource : 'edhrec', upgradePoolDepth(roleData.gap || 0))) {
        if (u?.name) names.add(u.name)
      }
    }
    // Summary: price the buy-the-gap list with the same cheapest-English data.
    if (onSummary) {
      for (const m of [...buyGap.toBuy, ...buyGap.elsewhere]) names.add(m.name)
    }
    return names
  }, [onLands, onSummary, buyGap, roleData, landCandidates, suggestionSource, hasRecommender])

  // False while a tile's display printing is still in flight. The tile paints a
  // skeleton until then rather than a placeholder printing it would visibly
  // swap out a moment later. Names outside pricedNames are "resolved" by
  // definition — nothing will ever fetch them, so they render their fallback
  // art immediately.
  //
  // A failed lookup counts as resolved too. The effect deliberately leaves the
  // price cache untouched on error (so a later run can retry), which without
  // this would leave every tile shimmering forever instead of falling back to
  // the art it already had.
  const artResolved = useCallback(
    name => !pricedNames.has(name)
      || cheapestByName.has(`${price_source}:${(name || '').toLowerCase()}`)
      || artLookupFailed.has(`${price_source}:${(name || '').toLowerCase()}`),
    [pricedNames, cheapestByName, artLookupFailed, price_source],
  )

  // The grids paint only once everything that can reorder them has landed:
  // the collection scan, the Recommander merge (which re-ranks the pool), and
  // the display-printing batch (which supplies prices the budget filter trims
  // by). Until then they show skeleton tiles. Cards used to appear, shuffle and
  // vanish across those three waves.
  const gridSettled = useMemo(
    () => !loading && !recsPending && !budgetPricing && [...pricedNames].every(artResolved),
    [loading, recsPending, budgetPricing, pricedNames, artResolved],
  )

  // Resolve the lowest-priced English printing across foil and non-foil. The
  // database returns one exact print so image, finish, and price always match;
  // without a price, it returns the newest English printing.
  useEffect(() => {
    const names = pricedNames
    const cacheKey = name => `${price_source}:${name.toLowerCase()}`
    // Skip anything the budget sweep already has in flight — the two effects'
    // name sets overlap, and state can't tell us about a request made this tick.
    const missing = [...names].filter(n =>
      !cheapestByName.has(cacheKey(n)) && !priceInFlightRef.current.has(cacheKey(n)))
    if (!missing.length) return
    // Fire and forget. This effect re-runs whenever `pricedNames` changes
    // identity (the recommander merge re-ranks the pool), and cancelling the
    // in-flight batch on that re-run left every tile shimmering forever — see
    // resolveDisplayPrintings for why the write must never be guarded.
    resolveDisplayPrintings({
      names: missing,
      priceSource: price_source,
      inFlight: priceInFlightRef.current,
      setCheapest: setCheapestByName,
      setFailed: setArtLookupFailed,
    })
  }, [pricedNames, price_source, cheapestByName])

  async function handleAdd(cardOrRec, name) {
    const key = name.toLowerCase()
    if (isAdded(name)) return false
    setAddedNames(prev => new Set(prev).add(key))
    try {
      const request = toAutomaticDeckPrintingRequest(cardOrRec || name)
      if (!request) throw new Error('Card name is unavailable.')
      const added = await onAddCard(request)
      if (!added) throw new Error('Card printing could not be verified.')
      return true
    } catch {
      setAddedNames(prev => { const next = new Set(prev); next.delete(key); return next })
      return false
    }
  }

  // Manual add from the "Add a specific card" search. Routes through the same
  // handleAdd as tiles (owned-vs-buy accounting + category persistence live in
  // the parent). The row's Add button flips to "Added to <role>" once it lands,
  // so no toast is needed. Full search results are reduced to a name-only
  // request before the parent resolves the preferred printing.
  async function addSpecificCard(card) {
    if (!card?.name || isAdded(card.name)) return
    await handleAdd(card, card.name)
  }

  async function handleWishlist(name) {
    const key = name.toLowerCase()
    if (isWishlisted(name) || typeof onAddToWishlist !== 'function') return
    setWishlistedNames(prev => new Set(prev).add(key))
    try {
      await onAddToWishlist(name)
    } catch {
      setWishlistedNames(prev => { const next = new Set(prev); next.delete(key); return next })
    }
  }

  // The one way this component removes deck rows. Prefers the parent's batch
  // handler: cutting per card re-renders the assistant and reruns the plan after
  // every single one.
  //
  // It is one function because it used to be three, and they did not agree —
  // the batch paths fell back to onRemoveCard when onRemoveCards was absent, but
  // the single-card path required onRemoveCard and silently returned without it.
  // A parent supplying only the batch handler would have had a working "Cut all"
  // and a dead per-card Cut button.
  async function removeDeckRows(ids) {
    const list = (ids || []).filter(Boolean)
    if (!list.length) return
    if (typeof onRemoveCards === 'function') {
      try { await onRemoveCards(list) } catch { /* parent surfaces errors */ }
    } else if (typeof onRemoveCard === 'function') {
      for (const id of list) { try { await onRemoveCard(id) } catch { /* parent surfaces errors */ } }
    }
  }

  async function handleRemove(deckCardId) {
    await removeDeckRows([deckCardId])
  }

  // Resolve a card name to the scryfall_id of its deck row, so the buy-list
  // (whose items are merged by name) can still show art + remove the right rows.
  const deckRowsForName = name => {
    const key = (name || '').toLowerCase()
    return (deckCards || []).filter(c => !c?.is_commander && cardNameMatchKeys(c?.name).includes(key))
  }

  // `previewHandlers(card)` from useCardPreview drives the large-image preview.
  // `card` = { name, scryfall_id?, img?, fallbackImg?, compare? }:
  //   img         — the exact URL the caller painted; wins outright, so the
  //                 enlarged card is the same printing the grid tile shows.
  //   scryfall_id — resolves large art from sfMap when there's no `img`.
  //   fallbackImg — last resort for rows whose sfMap entry has no art.
  //   compare     — a second card, shown side by side (a benched cut).
  // A card with none of the first three gets no preview affordance.

  // Trash action for a summary card: remove every deck row of that name (a card
  // can hold several printings).
  async function removeCardByName(name) {
    const ids = deckRowsForName(name).map(c => c.id).filter(Boolean)
    if (!ids.length) return
    clearPreviewFor(name)
    await removeDeckRows(ids)
  }

  // Cut helper actions: lock a card off the suggestion list, or apply a batch.
  function toggleCutLock(id) {
    setLockedCutIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }
  async function applyCuts(ids) {
    if (!ids?.length) return
    setApplyingCuts(true)
    try { await removeDeckRows(ids) } finally { setApplyingCuts(false) }
  }

  // One suggested cut. A plain function, not a component: it closes over the
  // handlers rather than plumbing six props, and calling it directly means React
  // sees the rows inline — a component declared in a render body would get a new
  // identity every render and remount the whole list.
  const renderCutRow = c => {
    const img = cardImageUrl(sfMap?.[c.scryfall_id] || null)
    return (
      <div key={c.id} className={styles.cutRow}>
        <button
          type="button"
          className={styles.cutPeek}
          // aria-label, not title: a native tooltip fires on the same hover that
          // opens the card preview, so both appeared at once and the tooltip
          // covered part of the image it was describing. The screen-reader name
          // is still worth having.
          aria-label={c.benched ? `Compare ${c.name} with ${c.benched.name}` : `View ${c.name}`}
          {...previewHandlers({ name: c.name, scryfall_id: c.scryfall_id, compare: c.benched || null })}
        >
          <span className={styles.cutThumb} aria-hidden="true">
            {img
              // Through CardImg, not a raw <img>: this box is 32px, and the
              // URLs reaching it carry whatever tier their source happened to
              // store — measured in the wild as a 488px render crushed into 34
              // device px, a 14:1 reduction. `small` is pinned rather than
              // derived because 146 is the smallest render Scryfall publishes,
              // so it is the right answer at any thumbnail size, and this is
              // exactly the icon-sized case pickImageTier's comment says should
              // ask for it explicitly.
              ? <CardImg url={img} forceTier="small" alt="" loading="lazy" className={styles.cutThumbImg} />
              : <span className={styles.cutThumbFallback} />}
          </span>
          <span className={styles.cutInfo}>
            {/* No title here either — it sits inside the preview button, so a
                truncated name would have popped its own tooltip on top of the
                image. The preview shows the full card anyway. */}
            <span className={styles.cutName}>{c.name}</span>
            <span className={styles.cutSub}>
              {/* Protection outranks the reason: a protected card only reaches
                  this list when the deck is so far over that nothing unprotected
                  is left, and the user needs to know the assistant flinched. A
                  benched card's reason is only useful with the card that beats
                  it, so name that. */}
              <span className={`${styles.cutReason}${c.protectedAs ? ' ' + styles.cutReasonProtected : ''}`}>
                {c.protectedAs
                  ? `${c.protectedAs} — cut only if you must`
                  : c.benched
                    ? <>better available: <span className={styles.cutReasonCard}>{c.benched.name}</span></>
                    : c.reason}
              </span>
              <span className={styles.cutMeta}>{c.hasData ? `${c.inclusion}%` : '—'} · {c.cmc} CMC</span>
            </span>
          </span>
        </button>
        <button
          className={styles.cutKeep}
          onClick={() => toggleCutLock(c.id)}
          title="Keep this card (lock it out of cut suggestions)"
        >
          Keep
        </button>
        <button
          className={`${styles.miniBtn} ${styles.cutBtn}`}
          onClick={() => handleRemove(c.id)}
          title={`Remove ${c.name}`}
        >
          <DeleteIcon size={11} /> Cut
        </button>
      </div>
    )
  }

  // Finish: optionally top the manabase up with pip-weighted basics (the last
  // build step), then close. Additive + idempotent, so finishing twice is safe.
  // The basics top-up is opt-out: it fills to the land target, which would push
  // a low-land deck over 100, so the summary lets you finish without it.
  const [finishing, setFinishing] = useState(false)
  const [addBasics, setAddBasics] = useState(true)
  const willAddBasics = addBasics && plannedBasics.total > 0
  async function handleFinish() {
    if (willAddBasics && typeof onAddBasics === 'function') {
      setFinishing(true)
      try { await onAddBasics(plannedBasics.counts) }
      catch { /* parent surfaces errors */ }
      finally { setFinishing(false) }
    }
    onClose()
  }

  // Inline undo from a card tile: drop the session "added" flag and remove the
  // matching (non-commander) deck row by name so the tile reverts to "+ Deck".
  async function handleUndoAdd(name) {
    const key = name.toLowerCase()
    setAddedNames(prev => { const next = new Set(prev); next.delete(key); return next })
    if (typeof onRemoveCard !== 'function') return
    const dc = (deckCards || []).find(c => !c?.is_commander && cardNameMatchKeys(c?.name).includes(key))
    if (dc?.id) {
      try { await onRemoveCard(dc.id) } catch { /* parent surfaces errors */ }
    }
  }

  // Theme / Bracket / Budget tuning dropdowns — shared between the main controls
  // bar and the "Finish this deck" auto-fill dialog. Both surfaces drive the same
  // state, so a change in either place re-plans/re-filters the picks live.
  const renderThemeMenu = () => themes.length > 0 && (
    <ControlMenu
      label="Theme"
      title="Deck theme"
      hint="Re-weight the role targets and suggestions toward an archetype"
      busy={rebuilding}
      valueLabel={selectedTheme === ''
        ? 'Balanced'
        : (themes.find(t => t.slug === selectedTheme)?.label || 'Balanced')}
    >
      {close => (
        <>
          <MenuOption active={selectedTheme === ''} onClick={() => { onSelectTheme(''); close() }}>
            Balanced
          </MenuOption>
          {themes.slice(0, 8).map(t => (
            <MenuOption
              key={t.slug}
              active={selectedTheme === t.slug}
              onClick={() => { onSelectTheme(t.slug); close() }}
            >
              {t.label}{typeof t.count === 'number' ? ` · ${t.count.toLocaleString()}` : ''}
            </MenuOption>
          ))}
        </>
      )}
    </ControlMenu>
  )

  const renderBracketMenu = () => gameChangers && (
    <ControlMenu
      label="Bracket"
      title="Target bracket"
      hint="Target power level — flags cards that push the deck above it"
      valueLabel={targetBracket == null ? 'Any' : `${targetBracket} · ${BRACKET_LABELS[targetBracket]}`}
    >
      {close => (
        <>
          <MenuOption active={targetBracket == null} onClick={() => { setTargetBracket(null); close() }}
            desc="No power-level target">
            Any
          </MenuOption>
          {[1, 2, 3, 4, 5].map(b => (
            <MenuOption key={b} active={targetBracket === b} onClick={() => { setTargetBracket(b); close() }}
              desc={BRACKET_DESC[b]}>
              {b} · {BRACKET_LABELS[b]}
            </MenuOption>
          ))}
        </>
      )}
    </ControlMenu>
  )

  const renderBudgetMenu = () => (
    <ControlMenu
      label="Budget"
      title="Max price per card"
      hint="A hard limit on the cheapest English printing. Nothing above it is shown or auto-filled — a build will come up short before it goes over"
      valueLabel={maxPrice == null ? 'Any' : `≤ ${formatPrice(maxPrice, price_source)}`}
    >
      {close => (
        <>
          {BUDGET_CHIPS.map(b => (
            <MenuOption key={b ?? 'any'} active={maxPrice === b} onClick={() => { setMaxPrice(b); close() }}>
              {b == null ? 'Any (no limit)' : `≤ ${formatPrice(b, price_source)} per card`}
            </MenuOption>
          ))}
        </>
      )}
    </ControlMenu>
  )

  const renderTotalBudgetMenu = () => (
    <ControlMenu
      tuning={tuneOpen}
      label="Spend"
      title="Total budget"
      hint="Only cards without a free copy in your selected binders count toward the budget. Basic lands are free. With a limit, unpriced cards are left out."
      valueLabel={totalBudget == null ? 'Any' : totalBudget === 0 ? 'Nothing' : `≤ ${formatPrice(totalBudget, price_source)}`}
    >
      {close => (
        <>
          {TOTAL_BUDGET_CHIPS.map(b => (
            <MenuOption key={b ?? 'any'} active={totalBudget === b} onClick={() => { setTotalBudget(b); close() }}
              desc={b === 0 ? 'Only cards free in your binders' : undefined}>
              {b == null ? 'Any (no limit)' : b === 0 ? 'Nothing to buy' : `≤ ${formatPrice(b, price_source)} in total`}
            </MenuOption>
          ))}
        </>
      )}
    </ControlMenu>
  )

  const toggleSkipBinder = id => {
    setSkipBinderIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      writeSkippedBinders(userId, next)
      return next
    })
  }
  const skippedLiveCount = binderFolders.filter(b => skipBinderIds.has(b.id)).length
  const renderBinderMenu = () => (
    <ControlMenu
      tuning={tuneOpen}
      label="Binders"
      title="Binders to build from"
      hint="Untick a binder (a trade binder, cards set aside to sell) to keep its cards out of building. Remembered on this device"
      valueLabel={!binderFolders.length ? 'None' : skippedLiveCount === 0 ? 'All' : `${binderFolders.length - skippedLiveCount} of ${binderFolders.length}`}
      disabled={!binderFolders.length}
      busy={loading}
      onOpenChange={open => { if (!open) setAppliedSkipKey([...skipBinderIds].sort().join(',')) }}
    >
      {() => (
        <>
          {binderFolders.map(b => (
            <MenuOption key={b.id} active={!skipBinderIds.has(b.id)} onClick={() => toggleSkipBinder(b.id)}>
              {b.name}
            </MenuOption>
          ))}
        </>
      )}
    </ControlMenu>
  )

  if (!hasCommander) {
    return (
      <Modal onClose={onClose} className={styles.modal}>
        <div className={styles.body}>
          <div className={styles.title}>Build Assistant</div>
          <div className={styles.empty}>
            {fmt.id === 'oathbreaker'
              ? 'Set an Oathbreaker (planeswalker) first — the assistant uses its color identity to pick legal cards from your collection.'
              : 'Set a commander first — the assistant uses its color identity to pick legal cards from your collection.'}
          </div>
          <div className={styles.footer}>
            <Button onClick={onClose}>Close</Button>
          </div>
        </div>
      </Modal>
    )
  }

  // Both entry points review the same proposal. Wait for the bracket before
  // mounting so the initial goal reflects the deck's actual estimate.
  if (tuneOpen) {
    const dismiss = tuneOnly || initialTune ? onClose : () => setTuneOpen(false)
    // Keep the panel mounted during binder changes so the tuning goal survives.
    // tuneInputs is null until the new pool is ready, disabling save.
    if (error || !plan || !gameChangers || !deckBracket || !tuneStock) {
      const problem = error || (!loading && (!tuneStock
        ? 'Couldn’t load your binder placements. Close Tune deck and try again.'
        : 'Couldn’t load the bracket data. Close Tune deck and try again.'))
      return (
        <Modal ariaLabel="Tune deck" onClose={dismiss} className={styles.tuneModal} autoHeight={false}>
          <div className={styles.empty} role={problem ? 'alert' : 'status'}>
            {problem || `Checking ${commander.name} against your collection…`}
          </div>
          <div className={styles.footer}><Button onClick={dismiss}>Close</Button></div>
        </Modal>
      )
    }
    const missing = plan.deckSize - totalCards
    const count = Math.abs(missing)
    const fix = `${missing > 0 ? 'Add' : 'Cut'} ${count} card${count === 1 ? '' : 's'}`
    return (
      <TuneDeckPanel
        commanderName={commander.name}
        ownerLabel={ownerLabel}
        estimate={deckBracket.bracket}
        declared={declaredBracket}
        combosChecked={!!deckBracket.combosChecked}
        combosLoading={combos.loading}
        onCheckCombos={() => combos.fetchCombos()}
        inputs={tuneInputs}
        blockedReason={tuneComplete ? null : tuneOnly
          ? `This list has ${totalCards} cards. Tuning requires a full ${plan.deckSize}-card deck.`
          : `${fix} to reach ${plan.deckSize} before tuning this deck.`}
        source={tuneSource}
        onSourceChange={setTuneSource}
        estimateFor={tuneEstimateFor}
        printingFor={tunePrintingFor}
        requestPrintings={requestTunePrintings}
        priceLabelFor={tunePriceLabel}
        costOf={tuneCostOf}
        spendLimit={totalBudget}
        binderKey={appliedSkipKey}
        candidatePrice={tuneCandidatePrice}
        pricing={budgetPricing}
        extraControls={<>{renderTotalBudgetMenu()}{renderBinderMenu()}</>}
        formatCost={tuneFormatCost}
        verifyCombos={verifyTuneCombos}
        onSave={handleTuneSave}
        onClose={dismiss}
        unofficial={bracketUnofficial}
      />
    )
  }

  const current = liveCounts.get(currentRoleName) || 0
  const target = roleData?.target || 0
  const pct = target > 0 ? Math.min(100, Math.round((current / target) * 100)) : 0
  const gap = Math.max(0, target - current)
  const assistantBusy = !!autoFilling || undoing || finishing || applyingCuts

  return (
    <Modal
      onClose={() => (assistantBusy ? setConfirmClose(true) : onClose?.())}
      className={styles.modal}
      contentClassName={styles.modalContent}
    >
      <div className={styles.body}>
        <div className={styles.header}>
          <span className={styles.title}>Build Assistant</span>
          <span className={styles.commander}>{commander.name}</span>
          {!loading && !error && (
            <div className={styles.controlsReadouts}>
              {gameChangers && deckBracket && (
                <button
                  type="button"
                  className={`${styles.bracketNow} ${styles.bracketBtn}${overTarget ? ' ' + styles.bracketOver : ''}`}
                  onClick={() => setShowBracketReasons(v => !v)}
                  aria-expanded={showBracketReasons}
                  title={`Estimated Commander Bracket: ${deckBracket.bracket} (${BRACKET_LABELS[deckBracket.bracket]})`
                    + (deckBracket.combosChecked ? '' : ' — combos not checked yet, may rise')
                    + (bracketUnofficial ? `. ${UNOFFICIAL_BRACKET_NOTE}` : '')
                    + '. Tap to see what drives it.'}
                >
                  B{deckBracket.bracket} · {BRACKET_LABELS[deckBracket.bracket]}{bracketUnofficial ? ' · Unofficial' : ''}
                  {!deckBracket.combosChecked && <WarningIcon size={11} />}
                  <ChevronDownIcon
                    size={10}
                    className={`${styles.bracketCaret}${showBracketReasons ? ' ' + styles.bracketCaretOpen : ''}`}
                  />
                </button>
              )}
              <span className={styles.deckValue} title="Estimated value of the current deck">
                {formatPrice(deckValue, price_source)}
              </span>
            </div>
          )}
        </div>

        {/* Bracket "why" disclosure — near the estimate badge. */}
        {!loading && !error && gameChangers && deckBracket && showBracketReasons && (
          <div className={styles.bracketReasons}>
            {deckBracket.reasons.length ? (
              deckBracket.reasons.map((r, i) => (
                <span
                  key={i}
                  className={`${styles.bracketReason}${targetBracket != null && r.level > targetBracket ? ' ' + styles.bracketReasonOver : ''}`}
                >
                  {r.reason}
                </span>
              ))
            ) : (
              <span className={styles.bracketReasonNone}>No bracket-raising cards detected yet.</span>
            )}
          </div>
        )}

        {/* Connected node stepper — click through categories. A nav, not a
            tablist: the nodes are step links (aria-current="step"), and a
            tablist with no role="tab" children reads as empty to AT. */}
        <nav className={styles.stepper} ref={stepperRef} aria-label="Build steps">
          {steps.map((role, i) => {
            const isSummary = role === SUMMARY_STEP
            const c = liveCounts.get(role) || 0
            const t = plan?.roles?.find(r => r.role === role)?.target || 0
            const done = !isSummary && t > 0 && c >= t
            const active = i === stepIndex
            // A connector before step i is "filled" once the prior step is met
            // or we've already moved past it — so the track shows progress.
            const passed = idx => {
              const r = steps[idx]
              if (r === SUMMARY_STEP) return idx < stepIndex
              const cc = liveCounts.get(r) || 0
              const tt = plan?.roles?.find(x => x.role === r)?.target || 0
              return (tt > 0 && cc >= tt) || idx < stepIndex
            }
            return (
              <button
                key={role}
                ref={active ? activeStepRef : null}
                type="button"
                className={`${styles.node}${active ? ' ' + styles.nodeActive : ''}${done ? ' ' + styles.nodeDone : ''}`}
                onClick={() => setStepIndex(i)}
                aria-current={active ? 'step' : undefined}
                title={isSummary ? 'Summary' : `${role}: ${c}/${t}`}
              >
                <span className={styles.nodeRow}>
                  <span className={`${styles.connector}${i === 0 ? ' ' + styles.connectorHidden : ''}${i > 0 && passed(i - 1) ? ' ' + styles.connectorFill : ''}`} />
                  <span className={styles.dot}>
                    {done ? <CheckIcon size={12} /> : <span className={styles.dotNum}>{isSummary ? '★' : i + 1}</span>}
                  </span>
                  <span className={`${styles.connector}${i === steps.length - 1 ? ' ' + styles.connectorHidden : ''}${passed(i) ? ' ' + styles.connectorFill : ''}`} />
                </span>
                <span className={styles.nodeLabel}>{isSummary ? 'Summary' : (STEP_SHORT[role] || role)}</span>
              </button>
            )
          })}
        </nav>

        {/* Controls: Theme / Bracket / Budget-per-card dropdowns + live readouts */}
        {!loading && !error && (
          <div className={styles.controls}>
            <div className={styles.controlsGroup}>
            {renderThemeMenu()}
            {renderBracketMenu()}
            {renderBudgetMenu()}
            {renderTotalBudgetMenu()}
            {renderBinderMenu()}

            {/* Suggestion source — only when recommander returned picks */}
            {hasRecommender && (
              <ControlMenu
                label="Suggestions"
                title="Suggestion source"
                hint="Where the 'don't own' picks come from"
                valueLabel={SUGGESTION_SOURCES.find(s => s.id === suggestionSource)?.label || 'EDHREC + Recommander'}
              >
                {close => (
                  <>
                    {SUGGESTION_SOURCES.map(s => (
                      <MenuOption
                        key={s.id}
                        active={suggestionSource === s.id}
                        onClick={() => { setSuggestionSource(s.id); close() }}
                        desc={s.desc}
                      >
                        {s.label}
                      </MenuOption>
                    ))}
                  </>
                )}
              </ControlMenu>
            )}
            </div>
          </div>
        )}

        {/* Experimental signal tuning — lab mode only. Each switch isolates one
            signal so a build can be attributed to a specific change rather than
            judged as one blob. */}
        {experimental && !loading && !error && (
          <details className={styles.labPanel}>
            <summary className={styles.labSummary}>
              Experimental signals
              <span className={styles.labSummaryHint}>
                {[
                  expCfg.multiRole && 'multi-role',
                  expCfg.commanderKw && 'keywords',
                  expCfg.topEndCap && 'top-end',
                  expCfg.drawQuality && 'draw quality',
                ].filter(Boolean).join(' · ') || 'all off'}
              </span>
            </summary>
            <div className={styles.labBody}>
              {/* Toggles only. Every number that used to live here is now either
                  derived per commander from EDHREC (top-end allowance, draw
                  sub-curve share, enabler targets, type floors) or calibrated
                  once against goldfish outcomes and frozen in the config. There
                  is nothing left for anyone to guess at. */}
              <LabToggle
                on={expCfg.multiRole} onChange={v => setExpField('multiRole', v)}
                label="Multi-role bonus"
                desc={`Rank a card that does two or three jobs above one that does one (+${expCfg.multiRoleWeight} per extra role).`}
              />

              <LabToggle
                on={expCfg.commanderKw} onChange={v => setExpField('commanderKw', v)}
                label="Commander keyword overlap"
                desc={scoringCtx?.keywords?.size
                  ? `Hooks read off your commander: ${[...scoringCtx.keywords].join(', ')}`
                  : 'No commander rules text resolved yet — this signal is inert.'}
              />

              <LabToggle
                on={expCfg.deckAffinity} onChange={v => setExpField('deckAffinity', v)}
                label="Deck theme affinity"
                desc={scoringCtx?.profile?.size
                  ? 'Extra weight for cards reinforcing what the list already does.'
                  : 'Inert on an empty deck — there is no theme to reinforce yet.'}
              />

              <LabToggle
                on={expCfg.topEndCap} onChange={v => setExpField('topEndCap', v)}
                label="Top-end cap"
                desc={`Ceiling on expensive cards: ${plan?.topEndAllowance ?? expCfg.topEndMax} at ${expCfg.topEndThreshold}+ MV for this commander, ${deckTopEnd} in the deck now.`}
              />

              <LabToggle
                on={expCfg.drawQuality} onChange={v => setExpField('drawQuality', v)}
                label="Draw must net cards"
                desc="Loot, rummage and cantrips are card selection — they stop filling the Draw quota."
              />

              <LabToggle
                on={expCfg.enginePass} onChange={v => setExpField('enginePass', v)}
                label="Engine pass"
                desc={engineNeeds.length
                  ? `This commander needs: ${engineNeeds.map(n => n.label).join(', ')}.`
                  : 'This commander has no detectable engine requirement — the pass is inert here.'}
              />
            </div>
          </details>
        )}

        {/* Over-target warning */}
        {overTarget && deckBracket && (
          <div className={styles.bracketWarn}>
            <WarningIcon size={13} /> Deck is at Bracket {deckBracket.bracket} ({BRACKET_LABELS[deckBracket.bracket]}), above your
            target of {targetBracket}. {deckBracket.reasons.filter(r => r.level > targetBracket).map(r => r.reason).join(' · ')}
          </div>
        )}

        {/* Persistent manual-add search — above the per-step content, so it's
            reachable on every step (role steps + summary). */}
        {!loading && !error && (
          <SpecificCardSearch
            search={cardSearch}
            priceSource={price_source}
            onAdd={addSpecificCard}
            isAdded={isAdded}
            categoryOf={card => searchRoleOf(card)}
            commanderColorIdentity={commander?.color_identity || []}
            rulebreakers={rulebreakers}
            makePreview={previewHandlers}
            imageOf={getCardImageUri}
          />
        )}

        <div className={styles.main}>
          {loading && (
            <div className={styles.analyzing}>
              <div className={`${styles.afMana}${reduce_motion ? ' ' + styles.afManaStill : ''}`}>
                {AUTOFILL_MANA.map((c, i) => (
                  <span
                    key={c}
                    className={styles.afManaPip}
                    style={{ background: MANA_HEX[c], animationDelay: `${i * 0.13}s` }}
                  />
                ))}
              </div>
              <div className={styles.analyzingLabel}>Analyzing your collection…</div>
            </div>
          )}
          {error && <div className={styles.error}>{error}</div>}

          {!loading && !error && roleData && (
            <>
              {/* Pinned so the target + progress stay visible while the card
                  list scrolls. */}
              <div className={styles.roleHead}>
                <div className={styles.roleHeadTop}>
                  <div className={styles.roleName} title={ROLE_INFO[currentRoleName]}>{currentRoleName}</div>
                  <div className={styles.roleCount}>
                    {current} / {target}
                    {gap > 0 ? <span className={styles.gap}> · {gap} to go</span>
                             : <span className={styles.met}> · target met</span>}
                  </div>
                </div>
                <ProgressBar value={pct} />
              </div>
              <div className={styles.roleDesc}>{ROLE_INFO[currentRoleName]}</div>

              {/* Manabase: colored sources vs Karsten targets (Lands step only).
                  Each color's target comes from the deck's most demanding spell
                  of that color (Karsten 2022, 99-card column); no spells of a
                  color → no target, plain count with the old soft floor. */}
              {onLands && cmdColors.length > 0 && (
                <div className={styles.sources}>
                  <span
                    className={styles.sourcesLabel}
                    title="Colored sources (lands, rocks, dorks) vs the count Frank Karsten's math says your most demanding spell of each color wants"
                  >
                    Mana sources
                  </span>
                  {cmdColors.map(c => {
                    const n = manaSources[c] || 0
                    const req = karstenReqs[c]
                    const thin = req ? n < req.needed : n < THIN_SOURCE_FLOOR
                    // The target belongs to ONE greedy spell, so say which, and
                    // say what falling short actually costs — you cast that card
                    // late, you don't have a broken manabase. "Consider more
                    // fixing" was misleading advice at 24 sources in five colors,
                    // where a {U}{U} two-drop is simply an expensive ask.
                    const title = req
                      ? `${c}: ${n} of ${req.needed} sources — set by ${req.card} (${c.repeat(req.pips)} at ${req.cmc} mana)`
                        + (thin
                          ? `. Below ${req.needed} you'll often cast it later than turn ${req.cmc} — either add ${c} fixing or accept it as a late-game card.`
                          : '')
                      : `${c}: ${n} sources${thin ? ' — consider more fixing' : ''}`
                    return (
                      <span key={c} className={`${styles.sourceItem}${thin ? ' ' + styles.sourceThin : ''}`} title={title}>
                        <span className={styles.pip} style={{ background: MANA_HEX[c] }} />
                        {n}
                        {req && <span className={styles.sourceTarget}>/{req.needed}</span>}
                        {thin && <span className={styles.sourceThinTag}>low</span>}
                      </span>
                    )
                  })}
                  <span className={styles.sourcesTotal}>{manaSources.lands} lands</span>
                </div>
              )}

              {/* Basic/nonbasic split note (Lands step). Encourages leaving room
                  for basics, which are auto-added (pip-weighted) on finish. */}
              {onLands && cmdColors.length > 0 && (
                <div className={styles.basicsNote}>
                  <span>
                    Aim for about <strong>{nonbasicTarget}</strong> nonbasic / utility lands — the rest
                    fill with basics automatically when you finish.
                  </span>
                  {plannedBasics.total > 0 && (
                    <span className={styles.basicsPlan}>
                      <span className={styles.basicsPlanLabel}>+{plannedBasics.total} basics</span>
                      <BasicsBreakdown counts={plannedBasics.counts} />
                    </span>
                  )}
                </div>
              )}

              {/* Owned candidates (collapsible) */}
              <button
                type="button"
                className={styles.sectionHead}
                onClick={() => toggleCollapsed('owned')}
                aria-expanded={!collapsed.owned}
              >
                <ChevronDownIcon
                  size={12}
                  className={`${styles.sectionCaret}${collapsed.owned ? ' ' + styles.sectionCaretClosed : ''}`}
                />
                <span
                  className={styles.sectionHeadLabel}
                  title="Only binder copies are offered — cards in other decks or skipped binders show under suggestions with an 'Owned elsewhere' note"
                >
                  From your binders · {onLands ? landCandidates.length : roleData.ownedCandidates.length}
                  {onLands && <span className={styles.sectionHint}> · nonbasic, needed colors first</span>}
                </span>
              </button>
              {!collapsed.owned && (!gridSettled ? <TileSkeletonGrid /> : (() => {
                // Budget filter. Hard: an unpriced card is hidden, not shown —
                // the tiles must offer exactly what auto-fill would pick.
                const shown = onLands
                  ? landCandidates.filter(({ cand }) => passesBudget(cand.name, cand.sfCard))
                  : roleData.ownedCandidates.filter(c => passesBudget(c.name, c.sfCard))
                const baseCount = onLands ? landCandidates.length : roleData.ownedCandidates.length
                if (baseCount === 0) {
                  return <div className={styles.emptySmall}>
                    {onLands
                      ? 'No nonbasic lands available in your binders — basics will be added automatically on finish.'
                      : 'Nothing in your binders matches this role in your colors. Copies already allocated to other decks aren’t offered.'}
                  </div>
                }
                if (shown.length === 0) {
                  return <div className={styles.emptySmall}>No {currentRoleName.toLowerCase()} cards in your binders under your budget.</div>
                }
                return (
                  <>
                    <div className={styles.grid}>
                      {shown.slice(0, MAX_TILES).map(item => {
                        const cand = onLands ? item.cand : item
                        // Lands are flagged too: Ancient Tomb, Gaea's Cradle and
                        // the rest of Permanent Fast Mana are lands.
                        const flag = bracketFlagFor(cand.name, cand.sfCard, gameChangers)
                        // Everything in this section is a binder copy, so it
                        // shows that copy's art and price throughout.
                        const art = tileArt({
                          displayImg: imageEnFor(cand.name),
                          sfCard: cand.sfCard,
                          resolved: artResolved(cand.name),
                          preferOwned: true,
                        })
                        return (
                          <CardTile
                            key={cand.card?.id || cand.name}
                            name={cand.name}
                            img={art.url}
                            imgPending={art.state === 'pending'}
                            pips={onLands ? item.colors : undefined}
                            reservePipsLine={onLands}
                            inclusion={onLands ? 0 : cand.edhrecInclusion}
                            labScore={expScore(cand)}
                            price={ownedPriceLabelFor(cand) ?? priceLabelFor(cand.name)}
                            finish={ownedFinishFor(cand)}
                            priceNote="Your copy"
                            flag={flag}
                            overTarget={targetBracket != null && flag && flag.level > targetBracket}
                            added={isAdded(cand.name)}
                            previewProps={previewHandlers({
                              name: cand.name,
                              scryfall_id: cand.sfCard?.id || cand.card?.scryfall_id || null,
                              img: art.url,
                            })}
                            onAdd={() => handleAdd(cand, cand.name)}
                            onUndo={() => handleUndoAdd(cand.name)}
                          />
                        )
                      })}
                    </div>
                    {shown.length > MAX_TILES && (
                      <div className={styles.moreNote}>+{shown.length - MAX_TILES} more in your binders</div>
                    )}
                  </>
                )
              })())}

              {/* Best overall cards (source per the Suggestions toggle). This
                  deliberately repeats strong binder cards from the first list. */}
              {!gridSettled ? <TileSkeletonGrid /> : (() => {
                // Budget per card applies to both owned and unowned choices.
                // Filter the DEEP pool first, then take the display cap, so a
                // tight budget doesn't blank the section when cheaper picks
                // exist further down the ranking.
                const gap = roleData.gap || 0
                const upgrades = selectUpgrades(roleData, hasRecommender ? suggestionSource : 'edhrec', upgradePoolDepth(gap))
                const ownedCandidates = onLands
                  ? landCandidates.map(({ cand }) => cand)
                  : roleData.ownedCandidates
                const overall = rankOverallRecommendations({
                  ownedCandidates,
                  upgrades,
                  targetCmc: curveTarget,
                  curveStatus: curveStatus.status,
                  // Keep the visible ordering identical to what auto-fill would
                  // pick — the two must never disagree about what's best.
                  comparator: makeExperimentalComparator({
                    ctx: scoringCtx, cfg: activeCfg,
                    targetCmc: curveTarget, curveStatus: curveStatus.status,
                  }),
                })
                  .filter(({ cand }) => (!onLands || !isBasicLandName(cand.name)) && passesBudget(cand.name, cand.sfCard))
                  .slice(0, upgradeDisplayLimit(gap))
                if (!overall.length) return null
                const label = !hasRecommender || suggestionSource === 'edhrec'
                  ? 'Popular picks overall'
                  : suggestionSource === 'recommander'
                    ? 'Deck-aware picks overall'
                    : 'Best overall picks'
                return (
                  <>
                    <button
                      type="button"
                      className={styles.sectionHead}
                      onClick={() => toggleCollapsed('upgrades')}
                      aria-expanded={!collapsed.upgrades}
                    >
                      <ChevronDownIcon
                        size={12}
                        className={`${styles.sectionCaret}${collapsed.upgrades ? ' ' + styles.sectionCaretClosed : ''}`}
                      />
                      <span className={styles.sectionHeadLabel}>{label} · {overall.length}</span>
                    </button>
                    {!collapsed.upgrades && (
                      <div className={styles.grid}>
                        {overall.map(({ cand, owned }) => {
                          // Feed the resolved oracle text (from the upgrade meta
                          // cache) so mass-land-denial / extra-turn bracket flags
                          // fire on unowned suggestions too, not just Game Changers.
                          const meta = UPGRADE_META_CACHE.get(cand.name.toLowerCase())
                          const flagCard = owned
                            ? cand.sfCard
                            : (meta?.oracle_text ? { oracle_text: meta.oracle_text } : null)
                          const flag = bracketFlagFor(cand.name, flagCard, gameChangers)
                          const landInfo = onLands && owned
                            ? landCandidates.find(item => item.cand === cand)
                            : null
                          const inAnotherDeck = !owned && cardNameMatchKeys(cand.name).some(k => inOtherDeckNames.has(k))
                          const art = tileArt({
                            displayImg: imageEnFor(cand.name),
                            sfCard: owned ? cand.sfCard : null,
                            fallbackImg: cand.image,
                            resolved: artResolved(cand.name),
                            // Owned entries show the copy in the binder — the
                            // one Add uses. Unowned ones keep the cheapest
                            // printing, which is what you'd be buying.
                            preferOwned: owned,
                          })
                          return (
                            // showWishlist is offered on owned cards too: a copy
                            // in a binder doesn't mean you don't want another —
                            // a second for another deck, or a nicer printing.
                            <CardTile
                              key={`${owned ? 'owned' : 'suggested'}:${cand.slug || cand.name}`}
                              name={cand.name}
                              img={art.url}
                              imgPending={art.state === 'pending'}
                              pips={landInfo?.colors}
                              reservePipsLine={onLands}
                              inclusion={cand.edhrecInclusion}
                              labScore={expScore(cand)}
                              price={owned
                                ? (ownedPriceLabelFor(cand) ?? priceLabelFor(cand.name))
                                : priceLabelFor(cand.name)}
                              finish={owned ? ownedFinishFor(cand) : finishFor(cand.name)}
                              priceNote={owned ? 'Your copy' : 'Lowest English price'}
                              tag={!owned && cand.source === 'recommander' ? 'rec' : undefined}
                              flag={flag}
                              overTarget={targetBracket != null && flag && flag.level > targetBracket}
                              ownershipNote={owned ? 'In your binders' : (inAnotherDeck ? 'Owned elsewhere' : null)}
                              reserveNoteLine
                              added={isAdded(cand.name)}
                              wished={isWishlisted(cand.name)}
                              showWishlist={typeof onAddToWishlist === 'function'}
                              previewProps={previewHandlers({
                                name: cand.name,
                                scryfall_id: owned ? (cand.sfCard?.id || cand.card?.scryfall_id || null) : null,
                                // Whatever tier this URL carries, CardImg re-tiers
                                // it to the preview's painted width. EDHREC
                                // fallback URLs aren't cards.scryfall.io, so they
                                // pass through untouched.
                                img: art.url,
                              })}
                              onAdd={() => handleAdd(cand, cand.name)}
                              onUndo={() => handleUndoAdd(cand.name)}
                              onWishlist={() => handleWishlist(cand.name)}
                            />
                          )
                        })}
                      </div>
                    )}
                  </>
                )
              })()}
            </>
          )}

          {/* Summary step */}
          {!loading && !error && onSummary && plan && (
            <>
              {/* Cut to deck size — surfaced first when the deck is over size so
                  trimming is the primary action before reviewing the rest. */}
              {cutAnalysis && cutAnalysis.over > 0 && (
                <>
                  <div className={styles.sectionLabel}>
                    Trim to {plan.deckSize}
                    <span className={styles.sectionHint}> · {cutAnalysis.over} to cut</span>
                  </div>

                  <div className={styles.cutControls}>
                    <div className={styles.cutModeHint}>
                      Cards you have something better for come first, then the weakest
                      of any overfilled category. Keep a card to take it off the list.
                    </div>
                    {cutAnalysis.recommended.length > 0 && (
                      <button
                        className={styles.cutApplyBtn}
                        onClick={() => applyCuts(cutAnalysis.recommended.map(c => c.id))}
                        disabled={applyingCuts}
                      >
                        {applyingCuts ? 'Cutting…' : `Cut all ${cutAnalysis.recommended.length}`}
                      </button>
                    )}
                  </div>

                  {/* Only locking can empty this list. Protection sorts a card
                      last, it never removes it — so the old "locked or protected"
                      wording described a state that can't happen. */}
                  {cutAnalysis.recommended.length === 0 ? (
                    <div className={styles.emptySmall}>Every card is kept — unlock one below to get suggestions.</div>
                  ) : (() => {
                    // The lands column only exists when the manabase is actually
                    // over — a deck at its land target should not be shown an
                    // empty box implying it has lands to lose.
                    const cols = [
                      { key: 'spells', title: 'Spells', rows: cutColumns.spells },
                      { key: 'lands', title: 'Lands', rows: cutColumns.lands },
                    ].filter(col => col.rows.length > 0)
                    return (
                      <div className={`${styles.cutColumns}${cols.length < 2 ? ' ' + styles.cutColumnsSingle : ''}`}>
                        {cols.map(col => (
                          <div key={col.key} className={styles.cutColumn}>
                            <div className={styles.cutColumnHead}>
                              <span className={styles.cutColumnTitle}>{col.title}</span>
                              <span className={styles.cutColumnCount}>{col.rows.length}</span>
                              {/* Per-column apply only earns its space when there
                                  are two columns to choose between; with one it
                                  just restates the Cut all above. */}
                              {cols.length > 1 && (
                                <button
                                  className={styles.cutColumnApply}
                                  onClick={() => applyCuts(col.rows.map(c => c.id))}
                                  disabled={applyingCuts}
                                >
                                  Cut these
                                </button>
                              )}
                            </div>
                            <div className={styles.cutList}>{col.rows.map(renderCutRow)}</div>
                          </div>
                        ))}
                      </div>
                    )
                  })()}

                  {cutAnalysis.extra.length > 0 && (
                    <div className={styles.cutExtraNote}>
                      {/* Protected cards can surface here once the unprotected
                          ones are used up, and suggesting a mana rock with no
                          hint of why it was held back is worse than not
                          suggesting it. */}
                      Also consider: {cutAnalysis.extra.map(c =>
                        c.protectedAs ? `${c.name} (${c.protectedAs})` : c.name).join(', ')}
                    </div>
                  )}

                  {(() => {
                    const locked = (deckCards || []).filter(dc => lockedCutIds.has(dc.id))
                    if (!locked.length) return null
                    return (
                      <div className={styles.cutLockedStrip}>
                        <span className={styles.cutLockedLabel}>Kept:</span>
                        {locked.map(dc => (
                          <button
                            key={dc.id}
                            className={styles.cutLockedChip}
                            onClick={() => toggleCutLock(dc.id)}
                            title="Kept — tap to unlock (allow as a cut suggestion)"
                          >
                            <CheckIcon size={10} /> {dc.name}
                          </button>
                        ))}
                      </div>
                    )
                  })()}
                </>
              )}

              <div className={styles.sectionLabel}>Deck composition</div>
              <div className={styles.summaryGrid}>
                {plan.roles.map(r => {
                  const c = liveCounts.get(r.role) || 0
                  const met = c >= r.target
                  return (
                    <div key={r.role} className={styles.summaryRow}>
                      <span className={styles.summaryRole}>{r.role}</span>
                      <span className={`${styles.summaryCount}${met ? ' ' + styles.summaryMet : ' ' + styles.summaryUnder}`}>
                        {c} / {r.target}
                      </span>
                    </div>
                  )
                })}
              </div>
              <div className={styles.summaryTotals}>
                <span><strong>{totalCards}</strong> / {plan.deckSize} cards</span>
                <span>{Math.max(0, plan.deckSize - totalCards)} slots left</span>
                <span>Value: <strong>{formatPrice(deckValue, price_source)}</strong></span>
              </div>
              {plannedBasics.total > 0 && (
                <label className={styles.basicsNote} style={{ cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    className={styles.basicsCheck}
                    checked={addBasics}
                    onChange={e => setAddBasics(e.target.checked)}
                  />
                  {addBasics ? (
                    <span>
                      Add <strong>{plannedBasics.total}</strong> basic land{plannedBasics.total > 1 ? 's' : ''} on finish,
                      split by color demand:
                    </span>
                  ) : (
                    <span>Basics won’t be added — finish leaves the manabase as-is.</span>
                  )}
                  {addBasics && <BasicsBreakdown counts={plannedBasics.counts} />}
                </label>
              )}

              {/* Buy the gap — every deck copy, counted per copy */}
              <div className={styles.sectionLabel}>
                Cards in your binders
                {buyGap.totals.need > 0 && (
                  <span className={styles.sectionHint}>
                    {' '}· {buyGap.totals.free} free · {buyGap.totals.elsewhere} in other decks or skipped binders · {buyGap.totals.missing} to buy
                    {buyGapPrice.total > 0 && ` · ~${formatPrice(buyGapPrice.total, price_source)}`}
                    {buyGapPrice.unpriced > 0 && ` (${buyGapPrice.unpriced} unpriced)`}
                  </span>
                )}
              </div>
              {basicsMissing > 0 && (
                <div className={styles.emptySmall}>
                  Basic lands: {buyGap.basics.map(r => `${r.name} ${r.free + r.elsewhere}/${r.need}`).join(' · ')} owned.
                  {' '}The other {basicsMissing} aren’t in the buy list below.
                </div>
              )}
              {buyGap.toBuy.length === 0 && buyGap.elsewhere.length === 0 ? (
                <div className={styles.emptySmall}>Every nonbasic card is free in your binders.</div>
              ) : (
                <>
                  {buyGap.toBuy.length > 0 && (
                    <div className={styles.gapActions}>
                      <button className={`${styles.themeChip}${copiedGap ? ` ${uiStyles.btnConfirmed}` : ''}`} onClick={handleCopyBuyList}>
                        {copiedGap
                          ? <span className={`${uiStyles.btnSwap} ${uiStyles.btnSwapIn}`}>Copied!</span>
                          : `Copy buy list (${buyGap.toBuy.reduce((n, m) => n + m.qty, 0)})`}
                      </button>
                      <a
                        className={`${styles.themeChip} ${styles.chipLink}`}
                        href={tcgplayerMassEntryUrl(buyGap.toBuy)}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Open the buy list in TCGplayer Mass Entry"
                      >
                        TCGplayer <ExternalLinkIcon size={11} />
                      </a>
                    </div>
                  )}
                  <div className={styles.gapList}>
                    {[
                      ...buyGap.toBuy.map(m => ({ ...m, elsewhere: false })),
                      ...buyGap.elsewhere.map(m => ({ ...m, elsewhere: true })),
                    ].map(m => {
                      const v = cheapestOf(m.name)
                      const sid = deckRowsForName(m.name)[0]?.scryfall_id || null
                      return (
                        <div key={`${m.name}|${m.elsewhere}`} className={styles.gapRow}>
                          <span className={styles.gapQty}>{m.qty}×</span>
                          <span
                            className={styles.gapName}
                            // Same reason as the cut rows: this element opens the
                            // card preview on hover, so a tooltip on it fires at
                            // the same moment and lands on top of the image.
                            {...previewHandlers({
                              name: m.name,
                              scryfall_id: sid,
                              // These cards ARE in the deck (just not in the
                              // binders), so the deck row's printing is the one
                              // to enlarge; the enriched cheapest-English art is
                              // only a fallback for cache entries lacking art.
                              fallbackImg: imageEnFor(m.name),
                            })}
                          >
                            {m.name}
                          </span>
                          {m.elsewhere && (
                            <span
                              className={styles.gapElsewhere}
                              title="You own these copies, but they're in another deck or a binder you skip"
                            >
                              owned elsewhere
                            </span>
                          )}
                          <span className={styles.gapPrice}>
                            {v != null ? formatPrice(v, price_source) : '—'}
                          </span>
                          {typeof onRemoveCard === 'function' && (
                            <button
                              type="button"
                              className={styles.gapTrash}
                              onClick={() => removeCardByName(m.name)}
                              title={`Remove ${m.name} from the deck`}
                              aria-label={`Remove ${m.name} from the deck`}
                            >
                              <DeleteIcon size={13} />
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </>
              )}

              {/* Engine coverage — whether the deck can actually DO what the
                  commander is built to do, which no popularity ranking checks. */}
              {engineCoverage.length > 0 && (
                <>
                  <div className={styles.sectionLabel}>
                    Deck check
                    <span className={styles.sectionHint}>
                      {engineCoverage.some(c => c.severe)
                        ? ' · measured against real decks for this commander'
                        : ' · this deck has the pieces it needs'}
                    </span>
                  </div>
                  <div className={styles.engineList}>
                    {engineCoverage.map(cov => (
                      <div
                        key={cov.enabler}
                        className={`${styles.engineRow}${cov.severe ? ' ' + styles.engineRowShort : ''}`}
                      >
                        <div className={styles.engineHead}>
                          {cov.severe && <WarningIcon size={12} />}
                          <span className={styles.engineLabel}>{cov.label}</span>
                          <span className={styles.engineCount}>
                            {cov.have}<span className={styles.engineTarget}>/{cov.target}</span>
                          </span>
                        </div>
                        <div className={styles.engineBarTrack}>
                          <div
                            className={styles.engineBar}
                            style={{ width: `${Math.min(100, (cov.have / (cov.target || 1)) * 100)}%` }}
                          />
                        </div>
                        {/* The reason only makes sense as a warning. Showing
                            "well below that and the deck stops functioning" next
                            to a count three times OVER target read as nonsense. */}
                        {cov.severe && <div className={styles.engineWhy}>{cov.why}</div>}
                        {cov.providers.length > 0 && (
                          <div className={styles.engineProviders} title={cov.providers.join(', ')}>
                            {cov.providers.slice(0, 4).join(' · ')}
                            {cov.providers.length > 4 ? ` +${cov.providers.length - 4}` : ''}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}

              <div className={styles.sectionLabel}>
                Mana curve (nonland)
                {avgCmc != null && (
                  <span className={styles.sectionHint}>
                    {' · avg '}{avgCmc.toFixed(2)}
                    {curveTarget != null && (
                      <>
                        {' · target ~'}{curveTarget.toFixed(1)}
                        {curveStatus.status !== 'on' && (
                          <span
                            className={`${styles.curveVerdict} ${curveStatus.status === 'high' ? styles.curveHigh : styles.curveLow}`}
                            title={curveStatus.status === 'high'
                              ? 'Your curve runs higher than a typical deck for this commander — consider cheaper cards or more ramp.'
                              : 'Your curve runs lower than a typical deck for this commander — you have room for pricier bombs.'}
                          >
                            {curveStatus.status === 'high' ? 'a bit high' : 'a bit low'}
                          </span>
                        )}
                      </>
                    )}
                  </span>
                )}
              </div>
              <div className={styles.curve}>
                {(() => {
                  const max = Math.max(1, ...curve)
                  return CURVE_BUCKETS.map((b, i) => (
                    <div key={b} className={styles.curveCol}>
                      <div className={styles.curveBarWrap}>
                        <div className={styles.curveBar} style={{ height: `${Math.max(2, Math.round((curve[i] / max) * CURVE_BAR_MAX_PX))}px` }} />
                      </div>
                      <div className={styles.curveCount}>{curve[i]}</div>
                      <div className={styles.curveLabel}>{curveLabel(b)}</div>
                    </div>
                  ))
                })()}
              </div>

              {/* Combos */}
              <div className={styles.sectionLabel}>
                Combos
                {combos.fetched && <span className={styles.sectionHint}> · {(combos.included || []).length} complete in deck{targetBracket != null ? ` · Bracket ${targetBracket} filter` : ''}</span>}
              </div>
              {!combos.fetched ? (
                <div>
                  <button className={styles.themeChip} onClick={combos.fetchCombos} disabled={combos.loading}>
                    {combos.loading ? 'Checking combos…' : 'Check combos'}
                  </button>
                </div>
              ) : combosHiddenByBracket ? (
                <div className={styles.emptySmall}>
                  {targetBracket <= 2
                    ? `Combos are discouraged at Bracket ${targetBracket} — none suggested. Raise the target bracket to see combo options.`
                    : `Near-complete combos found, but all are 2-card (fast) combos — raise the target bracket to Bracket 4 to include them.`}
                </div>
              ) : suggestedCombos.length === 0 ? (
                <div className={styles.emptySmall}>No near-complete combos found from your current list.</div>
              ) : (
                <div className={styles.comboList}>
                  {suggestedCombos.map(combo => {
                    const allOwned = combo.missing.every(m => m.owned)
                    return (
                      <div key={combo.id} className={styles.comboRow}>
                        <div className={styles.comboInfo}>
                          <div className={styles.comboProduces}>
                            {combo.produces.slice(0, 2).join(', ') || 'Combo'}
                            <span className={styles.comboPieces}>{combo.uses.length}-card</span>
                            {allOwned && <span className={styles.comboOwnedTag}>you own the missing piece{combo.missing.length > 1 ? 's' : ''}</span>}
                          </div>
                          <div className={styles.comboUses}>{combo.uses.join(' + ')}</div>
                        </div>
                        <div className={styles.comboMissing}>
                          {combo.missing.map(m => (
                            m.owned ? (
                              <button
                                key={m.name}
                                className={`${styles.miniBtn}${isAdded(m.name) ? ' ' + styles.miniBtnDone : ''}`}
                                onClick={() => handleAdd({ name: m.name }, m.name)}
                                disabled={isAdded(m.name)}
                                title="Add this owned piece to the deck"
                              >
                                {isAdded(m.name) ? <CheckIcon size={11} /> : '+ '}{m.name}
                              </button>
                            ) : (
                              <span key={m.name} className={styles.comboNeed} title="Not available — unowned, or every copy is in another deck">{m.name}</span>
                            )
                          ))}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          )}
        </div>

        <div className={styles.footer}>
          <Button
            variant="ghost"
            disabled={stepIndex === 0 || loading}
            onClick={() => setStepIndex(i => Math.max(0, i - 1))}
          >
            Back
          </Button>
          <div className={styles.footerSpacer} />
          {/* Auto-fill sits with the forward actions, not beside Back: it builds
              the deck, and a button on the "retreat" side reads as one. */}
          {/* Kept mounted (disabled) while the deck is still short of its target
              but nothing can be picked. It used to unmount, so a build that ran
              out of candidates part-way — binders exhausted and no
              recommendations for the commander — simply lost its Auto-fill
              button mid-build, with no way to tell that apart from a bug. */}
          {!loading && !error && plan && (autoFilling || autoFillHasPicks || autoFillDeckShort) && (
            <Button
              variant="ghost"
              className={styles.autoFillBtn}
              onClick={() => { setAutoFillResult(null); setAutoFillOpen(true) }}
              disabled={!!autoFilling || !autoFillHasPicks}
              title={autoFillHasPicks
                ? 'Fill every remaining role automatically — from your binders only, or topped up with suggestions'
                : 'Nothing left to add: no owned card or suggestion fits the remaining slots for this commander'}
            >
              <LightningIcon size={13} />
              {autoFilling
                ? (autoFilling.bulk ? ' Adding…' : ` Adding ${autoFilling.done}/${autoFilling.total}…`)
                : ' Auto-fill'}
            </Button>
          )}
          {stepIndex < steps.length - 1 ? (
            <Button variant="primary" disabled={loading} onClick={() => setStepIndex(i => Math.min(steps.length - 1, i + 1))}>
              Next: {steps[stepIndex + 1] === SUMMARY_STEP ? 'Summary' : steps[stepIndex + 1]}
            </Button>
          ) : (
            <>
              {typeof onSaveTunedCopy === 'function' && hasCommander && (
                <Button
                  variant="ghost"
                  onClick={() => setTuneOpen(true)}
                  disabled={finishing || loading}
                  title="Review swaps and save a new private builder deck."
                >
                  Tune deck
                </Button>
              )}
              {typeof onPlaytest === 'function' && totalCards > 1 && (
                <Button variant="ghost" onClick={onPlaytest} disabled={finishing || loading}>
                  Playtest
                </Button>
              )}
              <Button variant="primary" onClick={handleFinish} disabled={finishing || loading}>
                {willAddBasics
                  ? (finishing ? 'Adding basics…' : `Add ${plannedBasics.total} basics & finish`)
                  : 'Finish'}
              </Button>
            </>
          )}
        </div>

        {/* Auto-fill dialog — an in-panel overlay scoped to the assistant's
            panel (a nested Modal would dim the whole viewport). Keyboard-wise
            it still acts as a stacked dialog via useModalKeys above. */}
        {autoFillOpen && (
          <div
            className={styles.afOverlay}
            role="dialog"
            aria-modal="true"
            aria-label="Auto-fill deck"
          >
            <div
              className={styles.afCard}
              ref={afCardRef}
              tabIndex={-1}
            >
              <div className={styles.afHead}>
                <span className={styles.afHeadIcon}><LightningIcon size={16} /></span>
                <div>
                  <div className={styles.afTitle}>{autoFillResult ? 'Deck built' : 'Finishing deck'}</div>
                  {!autoFillResult && (
                    <div className={styles.afSubtitle}>
                      Fills every empty slot and fills your deck to {afTarget} cards.
                    </div>
                  )}
                </div>
              </div>
              {!autoFilling && !autoFillResult && (
                <>
                  <div className={styles.afMeter}>
                    <div className={styles.afMeterHead}>
                      <span>Deck size</span>
                      <span className={styles.afMeterNums}>
                        <b>{totalCards}</b>
                        <span className={styles.afMeterArrow}>→</span>
                        <b className={styles.afMeterGoal}>{afTarget}</b>
                      </span>
                    </div>
                    <div className={styles.afMeterTrack}>
                      <div
                        className={styles.afMeterProjected}
                        style={{ width: `${Math.min(100, ((totalCards + autoFillSelected.length) / afTarget) * 100)}%` }}
                      />
                      <div
                        className={styles.afMeterFill}
                        style={{ width: `${Math.min(100, (totalCards / afTarget) * 100)}%` }}
                      />
                    </div>
                    <div className={styles.afMeterLegend}>
                      <span><i className={styles.afSwatchNow} /> In deck now</span>
                      <span><i className={styles.afSwatchAdd} /> +{autoFillSelected.length} from auto-fill</span>
                      {/* Only promised when it is true. Basics fill toward the
                          land target, so they finish the deck only when the
                          candidate pool covers the spell slots. */}
                      <span>
                        <i className={styles.afSwatchBasics} />
                        {autoFillShortfall
                          ? `+${autoFillShortfall.basics} basics`
                          : `basics finish to ${afTarget}`}
                      </span>
                    </div>
                  </div>
                  {/* The build will not reach the target. Said before the click,
                      not after: the projection is already known here, and the
                      fixes (widen a filter, switch source, pick another
                      commander) are all things the user can still do. */}
                  {autoFillShortfall && (
                    <div className={`${styles.afNote} ${styles.afNoteWarn}`} role="status">
                      <strong>
                        This will stop at {autoFillShortfall.projected} of {afTarget} cards.
                      </strong>{' '}
                      {autoFillShortfall.cause}
                    </div>
                  )}
                  {/* Tune the build — same theme / bracket / budget knobs as the
                      main controls bar; changing them re-plans the picks live. */}
                  <div className={styles.afTune}>
                    <span className={styles.afTuneLabel}>Tune the build</span>
                    <div className={styles.afTuneRow}>
                      {renderThemeMenu()}
                      {renderBracketMenu()}
                      {renderBudgetMenu()}
                      {renderTotalBudgetMenu()}
                    </div>
                  </div>
                  <label className={`${styles.afOption}${autoFillSource === 'owned' ? ' ' + styles.afOptionActive : ''}`}>
                    <input
                      type="radio"
                      name="af-source"
                      className={styles.afRadio}
                      checked={autoFillSource === 'owned'}
                      onChange={() => setAutoFillSource('owned')}
                    />
                    <span className={styles.afOptionBody}>
                      <span className={styles.afOptionLabel}>Complete it from your binders</span>
                      <span className={styles.afOptionDesc}>
                        {autoFillPicksOwned.length
                          ? `Fills the deck to ${afTarget} using only cards you can pull right now — adds ${autoFillPicksOwned.length}, then basic lands.`
                          : 'Nothing left to add from your binders.'}
                      </span>
                    </span>
                  </label>
                  <label className={`${styles.afOption}${autoFillSource === 'recommended' ? ' ' + styles.afOptionActive : ''}`}>
                    <input
                      type="radio"
                      name="af-source"
                      className={styles.afRadio}
                      checked={autoFillSource === 'recommended'}
                      onChange={() => setAutoFillSource('recommended')}
                    />
                    <span className={styles.afOptionBody}>
                      <span className={styles.afOptionLabel}>Complete it with the best cards</span>
                      <span className={styles.afOptionDesc}>
                        {(() => {
                          const sugg = autoFillPicksRec.filter(p => !p.owned).length
                          return autoFillPicksRec.length
                            ? `Fills the deck to ${afTarget} with the top cards for this commander, whatever you own — the ${sugg} you’re missing go to the summary’s buy list.`
                            : 'No fitting recommendations left.'
                        })()}
                      </span>
                    </span>
                  </label>
                  {comboPassTarget > 0 && (
                    <div className={styles.afNote}>
                      <LightningIcon size={12} /> After filling, up to {comboPassTarget} bracket-appropriate combo{comboPassTarget === 1 ? '' : 's'}
                      {targetBracket != null ? ` (Bracket ${targetBracket})` : ' (aiming low — Bracket 2/3)'} in {commander?.name ? `${commander.name}’s` : 'your commander’s'} colors will be completed automatically, adding the missing {autoFillSource === 'owned' ? 'owned ' : ''}piece{comboPassTarget === 1 ? '' : 's'} and cutting the weakest just-filled cards to make room.
                    </div>
                  )}
                  <div className={styles.afNote}>
                    {maxPrice != null
                      ? `Your ≤ ${formatPrice(maxPrice, price_source)} per-card budget is a hard limit — nothing above it is added, and a card whose price can’t be resolved is left out rather than slipped in. Your bracket filter applies too. `
                      : 'Your budget and bracket filters apply. '}
                    Basic lands will top up the rest of the deck, then you will be able to review your new deck.
                  </div>
                  {(totalBudget != null || autoFillSpend.total > 0) && (
                    <div className={styles.afNote}>
                      {totalBudget === 0
                        ? 'Nothing to buy: only cards free in your binders are added.'
                        : totalBudget != null
                        ? `Cards not free in your binders will cost about ${formatPrice(autoFillSpend.total, price_source)} of your ${formatPrice(totalBudget, price_source)} limit. The limit is hard: a card that would go over it, or has no price, is left out. Basic lands aren’t counted.`
                        : `Cards not free in your binders will cost about ${formatPrice(autoFillSpend.total, price_source)}${autoFillSpend.unpriced ? ` (${autoFillSpend.unpriced} without a price)` : ''}.`}
                    </div>
                  )}
                  {budgetPricing && (
                    <div className={styles.afNote}>
                      Checking prices for {budgetUnpricedCount} more card{budgetUnpricedCount === 1 ? '' : 's'} so the
                      budget can be applied to every candidate, not just the ones on screen…
                    </div>
                  )}
                  <div className={styles.afActions}>
                    <Button variant="ghost" onClick={() => setAutoFillOpen(false)}>Cancel</Button>
                    <Button
                      variant="primary"
                      disabled={budgetPricing || autoFillSelected.length === 0}
                      onClick={startAutoFill}
                    >
                      {budgetPricing ? 'Checking prices…' : 'Auto build deck'}
                    </Button>
                  </div>
                </>
              )}
              {autoFilling && (
                <AutoFillLoader
                  reduceMotion={reduce_motion}
                  progress={autoFilling.bulk ? null : autoFilling}
                  work={autoFillProgress}
                />
              )}
              {!autoFilling && autoFillResult && (
                <>
                  <div className={styles.afResult}>
                    Added {autoFillResult.added} card{autoFillResult.added === 1 ? '' : 's'}
                    {autoFillResult.basics ? ` and ${autoFillResult.basics} basic land${autoFillResult.basics === 1 ? '' : 's'}` : ''}.
                  </div>
                  {/* The combo pass cuts just-filled cards to make room — say so,
                      or the run silently deletes cards it just added. */}
                  {(autoFillResult.combosCompleted > 0 || autoFillResult.cutCount > 0) && (
                    <div className={styles.afResultDetail}>
                      Completed {autoFillResult.combosCompleted} combo{autoFillResult.combosCompleted === 1 ? '' : 's'}
                      {autoFillResult.comboAdded > 0 && ` — added ${autoFillResult.comboAdded} missing piece${autoFillResult.comboAdded === 1 ? '' : 's'}`}
                      {autoFillResult.cutCount > 0 && `, cut ${autoFillResult.cutCount} just-filled card${autoFillResult.cutCount === 1 ? '' : 's'} to make room`}.
                    </div>
                  )}
                  {autoFillResult.spent != null && (
                    <div className={styles.afResultDetail}>
                      {totalBudget === 0
                        ? 'Every card added was free in your binders, as your nothing-to-buy limit asked.'
                        : `Spent about ${formatPrice(autoFillResult.spent, price_source)} of your ${formatPrice(totalBudget ?? 0, price_source)} limit on cards not free in your binders.`}
                    </div>
                  )}
                  {autoFillResult.engineAdded > 0 && (
                    <div className={styles.afResultDetail}>
                      Added {autoFillResult.engineAdded} card{autoFillResult.engineAdded === 1 ? '' : 's'} your
                      commander needs to function — see Deck check below.
                    </div>
                  )}

                  {autoFillResult.comboDropped?.length > 0 && (
                    <div className={styles.afResultDetail}>
                      Removed {autoFillResult.comboDropped.join(', ')}: with another card in the deck
                      {autoFillResult.comboDropped.length === 1 ? ' it made' : ' they made'} a two-card combo, which
                      Bracket {targetBracket} doesn’t allow.
                      {autoFillResult.comboDropped.length === 1 ? ' A basic land took its place.' : ' Basic lands took their places.'}
                    </div>
                  )}
                  {autoFillResult.comboCheck === 'failed' && (
                    <div className={styles.afShortfall}>
                      <WarningIcon size={12} /> Couldn’t check the finished deck for two-card combos
                      (Commander Spellbook didn’t answer). Open the Combos tab to check it.
                    </div>
                  )}
                  {/* Cards the run couldn't resolve a printing for. Without this
                      they only showed up as unexplained empty slots below. */}
                  {autoFillResult.skippedNames?.length > 0 && (
                    <div className={styles.afShortfall}>
                      <WarningIcon size={12} /> Couldn’t add {autoFillResult.skippedNames.length} card
                      {autoFillResult.skippedNames.length === 1 ? '' : 's'}: {autoFillResult.skippedNames.slice(0, 5).join(', ')}
                      {autoFillResult.skippedNames.length > 5 && ` and ${autoFillResult.skippedNames.length - 5} more`}.
                    </div>
                  )}
                  {autoFillResult.left > 0 && (
                    <div className={styles.afShortfall}>
                      <WarningIcon size={12} /> The deck is still {autoFillResult.left} card{autoFillResult.left === 1 ? '' : 's'} short —
                      {autoFillSource === 'owned'
                        ? ' your binders ran out of fitting cards. Re-run with “Top recommendations”, or add from the suggestion tiles.'
                        : ' not enough fitting recommendations were found. Add the rest from the role steps.'}
                    </div>
                  )}
                  {/* The cap is never violated to reach 100, so when it costs
                      slots the run has to say so — and say how much it cost.
                      Shown whenever the cap removed anything, not only on a
                      shortfall: a build that landed at 100 anyway still passed
                      over cards, and that's the thing the user wants to know. */}
                  {maxPrice != null && (budgetExcluded.overCap > 0 || budgetExcluded.unpriced > 0) && (
                    <div className={styles.afShortfall}>
                      <WarningIcon size={12} />
                      {/* One flex child, so the relax button flows inline with
                          the sentence instead of becoming its own column. */}
                      <span>
                        Your ≤ {formatPrice(maxPrice, price_source)} per-card budget held back{' '}
                        {budgetExcluded.overCap} card{budgetExcluded.overCap === 1 ? '' : 's'} that cost more
                        {budgetExcluded.unpriced > 0 && `, plus ${budgetExcluded.unpriced} with no price data (excluded rather than risk going over)`}.
                        {nextBudgetTier !== undefined && (
                          <>
                            {' '}
                            <button
                              type="button"
                              className={styles.miniBtn}
                              onClick={() => { setMaxPrice(nextBudgetTier); setAutoFillResult(null) }}
                            >
                              {nextBudgetTier == null
                                ? 'Remove the limit and fill again'
                                : `Raise to ≤ ${formatPrice(nextBudgetTier, price_source)} and fill again`}
                            </button>
                          </>
                        )}
                      </span>
                    </div>
                  )}
                  <div className={styles.afActions}>
                    {canUndo && (
                      <Button variant="ghost" onClick={handleAutoFillUndo} disabled={undoing}>
                        {undoing ? 'Undoing…' : 'Undo'}
                      </Button>
                    )}
                    {typeof onPlaytest === 'function' && autoFillResult.added > 0 && (
                      <Button
                        variant="ghost"
                        onClick={() => { setAutoFillResult(null); setAutoFillOpen(false); onPlaytest() }}
                        disabled={undoing}
                      >
                        Playtest
                      </Button>
                    )}
                    <Button variant="primary" onClick={() => { setAutoFillResult(null); setAutoFillOpen(false) }} disabled={undoing}>
                      Done
                    </Button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

      </div>

      {/* Large-image card preview — portaled to <body> so it floats above the
          modal at viewport coordinates. Hover-follows the cursor on pointer
          devices; a centered tap-to-dismiss lightbox on touch. */}
      {preview && (() => {
        // `preview.img` is the exact URL the tile painted (the resolved display
        // printing), so it wins over the sfMap lookup — otherwise an owned card
        // whose cheapest English printing differs from the copy in the
        // collection enlarged into a *different* printing than the grid showed.
        // Whatever tier it carries, CardImg re-tiers it to the painted width.
        // Callers without an explicit img (the summary lists) still fall through
        // to sfMap, which is the printing those rows render from.
        const sf = sfMap?.[preview.scryfall_id] || null
        const img = preview.img
          || getCardImageUri(sf, 'normal')
          || cardImageUrl(sf)
          || preview.fallbackImg
          || null
        if (!img) return null
        // A benched cut is a claim about two cards, so show both — reading
        // "better available: Kodama's Reach" and having to trust it is worse
        // than seeing them next to each other. Falls back to the single card
        // whenever the replacement has no art resolved.
        const cmp = preview.compare || null
        const cmpSf = cmp ? (sfMap?.[cmp.scryfall_id] || null) : null
        const cmpImg = cmp
          ? (getCardImageUri(cmpSf, 'normal') || cardImageUrl(cmpSf) || cmp.image || null)
          : null
        // Two elements, not one. The outer anchor carries the cursor-follow
        // transform (written directly to the DOM, never through React); the
        // inner card carries the entry animation. They cannot share a node
        // because `hoverPreviewIn` animates `transform`, and an animation
        // overrides an inline transform for its whole duration — sharing one
        // node flashed the card at the top-left corner for 120ms before it
        // snapped to the cursor.
        const node = hoverCapable ? (
          <div className={styles.hoverPreviewAnchor} {...anchorProps(cmpImg ? 2 : 1)}>
            <div className={`${styles.hoverPreview}${cmpImg ? ' ' + styles.hoverPreviewPair : ''}`}>
              {cmpImg ? (
                <>
                  <div className={styles.comparePane}>
                    <span className={styles.compareLabel}>In deck</span>
                    <CardImg url={img} width={HOVER_PREVIEW_W} alt={preview.name} className={styles.hoverPreviewImg} />
                  </div>
                  <div className={styles.comparePane}>
                    <span className={styles.compareLabel}>Better available</span>
                    <CardImg url={cmpImg} width={HOVER_PREVIEW_W} alt={cmp.name} className={styles.hoverPreviewImg} />
                  </div>
                </>
              ) : (
                <CardImg url={img} width={HOVER_PREVIEW_W} alt={preview.name} className={styles.hoverPreviewImg} />
              )}
            </div>
          </div>
        ) : (
          <div className={styles.previewLightbox} onClick={clearPreview} role="dialog" aria-modal="true" aria-label={`${preview.name} enlarged`}>
            {/* Stop taps on the card itself from closing — only the backdrop and
                the Close button dismiss it. The Close button sits above the card
                (never over the art); the image is capped to the viewport so a tall
                card never overflows the screen. */}
            <div className={styles.previewLightboxInner} onClick={e => e.stopPropagation()}>
              <div className={styles.previewLightboxBar}>
                <Button variant="secondary" size="sm" onClick={clearPreview} aria-label="Close preview">
                  <CloseIcon size={14} /> Close
                </Button>
              </div>
              <CardImg url={img} width={LIGHTBOX_PREVIEW_W} alt={preview.name} className={styles.previewLightboxImg} />
            </div>
          </div>
        )
        return createPortal(node, document.body)
      })()}

      {confirmClose && (
        <ConfirmModal
          title="Leave while the assistant is working?"
          message="An operation is still running — leaving now can leave the deck partially updated. It's safer to let it finish first."
          confirmLabel="Leave anyway"
          cancelLabel="Keep building"
          variant="primary"
          onConfirm={() => { setConfirmClose(false); onClose?.() }}
          onClose={() => setConfirmClose(false)}
        />
      )}
    </Modal>
  )
}

