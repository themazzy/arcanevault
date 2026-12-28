/**
 * CardScanner — full-screen MTG card scanner
 *
 * Native: snapshot preview or admin CameraX behind the transparent WebView.
 * CameraX supplies a tracked quad and a lazy, already rectified card crop.
 * Web:    getUserMedia() feeds a <video> element
 *
 * Scanned cards accumulate in a pending basket. User can adjust foil,
 * change printing, add manually, then save all at once to a chosen folder.
 *
 * ── Scan pipeline ─────────────────────────────────────────────────────────
 * captureFrame() → { getFullImageData, w, h, smallImageData, sw, sh }
 *   getFullImageData() — fresh full-res ImageData per call (buffers are
 *                        transferred to the vision worker and neutered)
 *   smallImageData     — half-res (GPU-downscaled via drawImage), for detection
 *
 * For snapshot/video, vision work (corner detection, warp, art crops, hashing) runs in
 * visionWorker via visionClient; matching runs in hashMatchWorker via
 * databaseService. The main thread only captures frames and orchestrates.
 * visionClient.detect() returns coords in small-image space — scale by
 * w/sw, h/sh before loadWarped().
 *
 * ── Auto-scan ─────────────────────────────────────────────────────────────
 * Toggle in gear menu; persisted to localStorage 'arcanevault_scanner_autoscan'.
 * Continuous cheap corner probe (~10 Hz, detection pass 1 only) fires a full
 * scan only once a card-like quad holds still for consecutive probes — an
 * empty table costs one quick worker probe per tick, not a full multi-pass scan.
 * Pauses automatically when any overlay is open (basket, add-flow, settings).
 */

import { useState, useEffect, useRef, useCallback } from 'react'
import { CheckIcon, CloseIcon } from '../icons'
import CardPreview from '../components/CardPreview'
import { Capacitor } from '@capacitor/core'
import { createCameraX, cropCorners, checkCameraX, cameraXMessage, setCameraXTorch, queueCamera } from './cameraX'
import { locateWithJs, shouldTryJsFallback } from './cameraXFallback'
import { CameraPreview } from '@capacitor-community/camera-preview'
import { Haptics, ImpactStyle } from '@capacitor/haptics'
import { databaseService } from './DatabaseService'
import { visionClient } from './visionClient'
import { canCheckReader, checkCollectorReader, createLocalReader, readCollector } from './collectorReader'
import { focusCollector, normalizeStrip } from './collectorStrip'
import { decideDual, parseCollector, textShape, titleMatches, visuallySupported } from './collectorMatch'
import { fuseFrameHashes } from './hashFusion'
import { activeMode, scannerModes, quickProbe, sameArtwork, chooseCapture, needsConfirmation } from './scannerModes'
import { pushScanLog, getScanLog, clearScanLog, subscribeScanLog, formatScanLog, SCAN_LOG_LIMIT } from './scanLog'
import { isCurrentUserAdmin } from '../lib/admin'
import { useAuth } from '../components/Auth'
import { useToast } from '../components/ToastContext'
import { useBottomBarClearance, SCANNER_BAR_HEIGHT } from '../components/bottomBarClearance'
import { SearchInput } from '../components/UI'
import { queryClient } from '../lib/queryClient'
import { invalidateOwnedCollectionQueries, invalidateWishlistQueries } from '../lib/queryInvalidation'
import { enrichCards, formatPriceMeta, getPriceWithMeta, sfGet } from '../lib/scryfall'
import { putCards, putFolderCards, putDeckAllocations } from '../lib/db'
import { searchCardNames, fetchPrintingsByName, MIN_NAME_SEARCH_LENGTH } from '../lib/cardSearch'
import { filterPrintings } from '../lib/printingFilter'
import { isCurrentManualSearchRequest } from './manualSearchRequest'
import {
  getAutoScanCardSignature, isAutoScanDuplicate, nextRememberedSignature, shouldReleaseGuard,
} from './autoScanGuard'
import { sb } from '../lib/supabase'
import { ensureCardPrints, getCardPrint, withCardPrint } from '../lib/cardPrints'
import { toOwnedCardRow, additiveSaveWishlistItems } from '../lib/deckBuilderWrites'
import { chunkIds } from '../lib/deckBuilderHelpers'
import { pruneUnplacedCards } from '../lib/collectionOwnership'
import {
  aggregateOwnedRows,
  aggregateListItems,
  planOwnedCardWrites,
  planPlacementLinks,
  newlyInsertedIds,
  totalPendingQty,
} from './saveBatch'
import {
  destinationNoun,
  destinationNounTitle,
  filterDestinationFolders,
  hasDestinationNamed,
  isSaveDestinationFolder,
  isSaveDestinationType,
} from './saveDestinations'
import { useSettings } from '../components/SettingsContext'
import { withNewDeckVisibility } from '../lib/newDeckVisibility'
import styles from './CardScanner.module.css'
import { playMatchSound, shouldPlayScanSound } from './scanSounds'
import { formatAttractionLights } from '../lib/attractions'

const MATCH_THRESHOLD        = 122
const MATCH_MIN_GAP          = 8
const MATCH_STRONG_THRESHOLD = 134
const MATCH_STRONG_SINGLE    = 108
// Hard ceiling on ANY acceptance path. Two independent sources put real
// matches well below this and garbage above it:
//   - scripts/scanner-gate-harness.js: correct matches p95 distance 62.3,
//     while cards deliberately held OUT of the pack bottomed out at 92.0.
//   - A real device log (2026-08-08): five true hits at 57/71/72/79/86, three
//     misses at 103-107, and one FALSE ACCEPT of a card that does not exist in
//     that collection at 104.
// The false accept got in via a sameNameCluster branch, which requires no gap
// at all and reached MATCH_STRONG_THRESHOLD (134). Those branches are still
// needed — same-art reprints legitimately sit at gap ~0 — so rather than
// removing them, every path is now subordinate to this ceiling.
// Refined against a second device session (white background, 4 cards, 8 scans)
// which produced four more wrong matches at 97/99/103/105. Combined real data:
//   correct (n=9): 51 52 57 67 68 71 72 79 86   → max 86
//   wrong   (n=5): 97 99 103 104 105            → min 97
// A clean corridor at 86–97, and the gate harness agrees independently
// (correct p95 62.3, held-out cards min 92.0). 100 was too generous — it caught
// 103/104/105 but let two "Blood Sun" false accepts through at 97 and 99.
// A third session (white background, poor light) showed 90 was too tight in
// practice: "Mayhem Devil" (SLP 0028) was correctly identified at distance
// exactly 90 — one point from rejection — after two attempts at 95 were
// refused. So real cards genuinely reach 90, and the observed corridor is now
// correct ≤ 90 / wrong ≥ 97. 93 sits mid-corridor: three points of headroom
// above the worst true hit, four below the best false one.
// The trade-off direction still stands — a wrong card written into a collection
// is worse than a re-scan — but 90 was buying safety that the data does not
// show is needed. Misses now log the rejected candidate's name, so the next
// session can attribute a ceiling rejection instead of guessing at it.
const MATCH_ACCEPT_CEILING   = 93
// Dual AI: a collector reading that contradicts the artwork is dropped as a
// misread only when the art match is this clear and the verifier scores the
// photo against the read card below the floor. Simulator art-wrong conflicts
// all sat at 87-92 with gaps of 9-16, far from these limits.
const CONFLICT_ART_DISTANCE  = 75
const CONFLICT_ART_GAP       = 25
const CONFLICT_VISUAL_FLOOR  = 0.5
// Full-pool re-ranks allowed per scan attempt. `broadFallbackOnWeak` re-ranks
// all ~111k rows when the LSH-indexed candidates look weak, and it was running
// per hash query × per crop variant × per frame — about 90 full scans, which
// the device log showed costing 2.6-4.1s (69% of a failing scan). The rescue is
// real (it saved one scan in that log), but repeating it across ten nearly
// identical crops of the same image is not: if the index missed the true row on
// the primary crop, an 8px-shifted crop will not change that.
// Cut 3 -> 1 on device evidence. Across every logged session, the broad
// re-rank has NEVER produced a correct winning match:
//   - when `src` ended `:indexed+broad`, the result was a false accept
//     ("Sentinel's Eyes" at distance 104, "Blood Sun" at 97/99)
//   - on the three slow scans of the latest session (1620/2840/1386ms) it
//     consumed its full budget for 724/1392/748ms of matching, and `src` was
//     plain `:indexed` every time — the winning match came from the LSH index
//     on a LATER FRAME, not from the re-rank
// That is what a full-pool re-rank does when the indexed candidates are weak:
// with 111k rows something lands closer by chance, which is a false-positive
// generator rather than a rescue. Kept at 1 rather than 0 so the mechanism
// still exists for the case it was written for (the index genuinely missing a
// true row), but it can no longer dominate a scan.
const BROAD_BUDGET_PER_SCAN  = 1
// Continuous auto-scan: cheap corner probes at this cadence gate full scans.
const AUTOSCAN_PROBE_INTERVAL_MS  = 60
// Consecutive stable probes before scanning. Was 2, which measurement showed
// was the binding constraint rather than a safety net: with a card in frame the
// probe finds a quad on only ~40-60% of attempts, so two CONSECUTIVE hits are
// rare, and `stable-max` never got past 1/2 across a whole session. Meanwhile
// `drift` read 0-5px whenever it could be measured, against a 10px limit — the
// quad is not moving between probes, it is simply not being FOUND every probe.
// So the second probe was not confirming stability, it was just costing another
// ~600-700ms round trip.
// Safe to drop now that a wrong scan is cheap and non-destructive: misses run
// 57-260ms, and MATCH_ACCEPT_CEILING stops a bad frame being accepted.
const AUTOSCAN_PROBE_STABLE       = 1
const AUTOSCAN_PROBE_EPS_PX       = 10    // max centroid drift between probes (small-frame px)
const AUTOSCAN_PROBE_AREA_TOL     = 0.2   // max relative bbox-area change between probes
// After this many consecutive quick-probe misses, every Nth probe escalates to
// the full multi-pass detection — pass 1 alone misses dark/low-contrast cards that
// manual scanning (all passes + reticle) still finds.
// Escalate to full multi-pass detection after a SINGLE miss, on every probe until a
// quad is found again. Was 3/3, which was economising on the wrong thing: a
// device log measured probe capture at ~430-660ms against detection at only
// ~50-105ms, so detection is 5-10x cheaper than the frame it is given. Being
// stingy with it produced quad rates of 0-2 out of 5 probes in poor light on a
// textured mat, and since two CONSECUTIVE detections are required before a scan
// can fire, a ~30% per-probe rate is ~9% per pair — the loop flashes the
// tracking frame for many seconds without ever scanning.
// Tracking stays cheap while it is working (missStreak resets to 0 on any
// detection, so the next probe is quick again) and only pays for the full
// ladder once it has actually lost the card.
const AUTOSCAN_ESCALATE_AFTER     = 1
const AUTOSCAN_ESCALATE_EVERY     = 1
// ...but stop escalating once the miss streak says the scene is simply EMPTY.
// A device log showed 13 consecutive [probe] lines of `quad 0/4 (full 4)` while
// nothing was in frame — 35 seconds of running the full detection ladder to
// confirm an empty table, which pushed probe cost from ~525ms to ~700ms for no
// benefit. Escalation should buy responsiveness when a card is present, not
// pay a premium to keep discovering there is nothing there.
const AUTOSCAN_ESCALATE_MAX_MISSES = 6
// Pause after a full scan attempt before probing resumes. Kept short — the
// name+foil signature guard already suppresses re-adding the card left in
// frame, so this only needs to cover the beep/haptic moment, not the swap.
const AUTOSCAN_AFTER_SCAN_MS      = 250
// When a scan re-matches the card already accepted (same name+foil, still
// sitting in frame), pace the pointless re-checks down to this interval. A
// swapped card re-arms instantly via the signature comparison itself, so this
// only throttles true no-ops.
const AUTOSCAN_DUPLICATE_COOLDOWN_MS = 1500
// How long the probe loop must find NO quad before the duplicate guard forgets
// the card it accepted and the same name may be added again. Generous on
// purpose: the quick probe drops the quad on ~40-60% of attempts with a card
// still sitting in frame, so anything short of ~4 quad-less probes in a row is
// noise rather than "the card was picked up". Lifting one card and laying the
// next one down comfortably exceeds this; "Next Card" skips the wait outright.
const AUTOSCAN_GUARD_RELEASE_MS   = 2000
const PRIMARY_CROP_VARIANTS = [
  { xOffset: 0, yOffset: 0 },
  { xOffset: 0, yOffset: -10 },
  { xOffset: 0, yOffset: 10 },
  { xOffset: 0, yOffset: 0, inset: 6 },
]
const MARGINAL_CROP_VARIANTS = [
  { xOffset: -8, yOffset: 0 },
  { xOffset: 8, yOffset: 0 },
  { xOffset: -8, yOffset: -8 },
  { xOffset: 8, yOffset: -8 },
  { xOffset: -8, yOffset: 8 },
  { xOffset: 8, yOffset: 8 },
]
const FAST_PRIMARY_VARIANTS = [PRIMARY_CROP_VARIANTS[0]]
const STABILITY_SAMPLES   = 3
const STABILITY_REQUIRED  = 2
const SAMPLE_DELAY_MS     = 20
const DEBUG               = false
// Short settle between captureSample calls (autofocus/exposure). Was 120 ms —
// the continuous probe loop keeps the preview warm, so a token pause suffices.
// If Android frames come back stale/duplicated, raise this first.
const NATIVE_CAPTURE_SETTLE_MS = 40
const NATIVE_CAPTURE_QUALITY = 80
// The auto-scan probe loop calls captureFrame() on EVERY iteration, and on
// native that is CameraPreview.captureSample() — measured at ~390-535 ms per
// call in a real device log. So the loop the comments describe as a "~10 Hz
// cheap probe" actually runs at roughly 1.5 Hz on Android, which is why picking
// up a new card and painting the tracking quad both feel sluggish: the overlay
// can only update once per probe.
// Probes were briefly captured at quality 50 on the theory that corner
// detection on a half-res frame does not need scan-grade JPEG. REVERTED: on
// device the tracking frame started flashing green then red with no scan at
// all, i.e. detection became INTERMITTENT — weaker JPEG edges make findBestQuad
// fail on some probes, and two consecutive detections are required before
// stability can even begin to accumulate. Cheaper probes are worthless if they
// stop the loop ever reaching a scan.
const NATIVE_PROBE_QUALITY   = NATIVE_CAPTURE_QUALITY
// How often the probe loop reports itself, when no scan is firing. Without
// this, a loop that never reaches a scan produces NO log at all — which is
// exactly the state that needs diagnosing.
const PROBE_LOG_INTERVAL_MS  = 2500
const PENDING_KEY         = 'arcanevault_scan_basket'
const SET_ICON_CACHE_KEY  = 'arcanevault_scan_set_icons'
const CARD_LANGUAGES = [
  ['en', 'EN'],
  ['de', 'DE'],
  ['fr', 'FR'],
  ['it', 'IT'],
  ['es', 'ES'],
  ['pt', 'PT'],
  ['ja', 'JA'],
  ['ko', 'KO'],
  ['ru', 'RU'],
  ['zht', 'TC'],
  ['zhs', 'SC'],
]

// ── Module-level scratch canvas for pre-downscaled corner detection frames ───
let _smallFrameCanvas = null
let _smallFrameCtx   = null

function getSmallFrameCanvas(w, h) {
  if (!_smallFrameCanvas) {
    _smallFrameCanvas = document.createElement('canvas')
    _smallFrameCtx    = _smallFrameCanvas.getContext('2d', { willReadFrequently: true })
  }
  if (_smallFrameCanvas.width  !== w) _smallFrameCanvas.width  = w
  if (_smallFrameCanvas.height !== h) _smallFrameCanvas.height = h
  return { canvas: _smallFrameCanvas, ctx: _smallFrameCtx }
}

// ── Pending basket helpers ────────────────────────────────────────────────────

function loadPending() {
  try {
    const raw = localStorage.getItem(PENDING_KEY)
    return raw ? JSON.parse(raw) : []
  } catch { return [] }
}

function savePending(cards) {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(cards)) } catch {}
}

function loadSetIconCache() {
  try {
    const raw = localStorage.getItem(SET_ICON_CACHE_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch { return {} }
}

function saveSetIconCache(cache) {
  try { localStorage.setItem(SET_ICON_CACHE_KEY, JSON.stringify(cache)) } catch {}
}

// Cache entries are { icon: string, name: string } — handle legacy string-only values
function getSetIcon(setIcons, code) {
  const v = setIcons[code]
  return typeof v === 'string' ? v : v?.icon ?? null
}

let _uidCounter = Date.now()
function nextUid() { return String(++_uidCounter) }

// Map detection-frame coordinates to viewport CSS pixels — inverse of the
// object-fit: cover placement the video/preview uses (same geometry as
// cropCardFromReticle, in the other direction).
function mapQuadToViewport(corners, frameW, frameH) {
  const vw = window.innerWidth, vh = window.innerHeight
  const scale = Math.max(vw / frameW, vh / frameH)
  const ox = (frameW * scale - vw) / 2
  const oy = (frameH * scale - vh) / 2
  return corners.map(p => ({ x: p.x * scale - ox, y: p.y * scale - oy }))
}

// Cheap position/size fingerprint for a detected quad — used by the probe
// loop's frame-to-frame stability check (has the card held still long
// enough to fire a scan?).
function quadSig(corners) {
  const cx = corners.reduce((s, p) => s + p.x, 0) / 4
  const cy = corners.reduce((s, p) => s + p.y, 0) / 4
  const xs = corners.map(p => p.x), ys = corners.map(p => p.y)
  const area = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys))
  return { cx, cy, area }
}

function quadSigRoughlyEqual(a, b, epsPx, areaTol) {
  if (!a || !b) return false
  return Math.hypot(a.cx - b.cx, a.cy - b.cy) < epsPx &&
    Math.abs(a.area - b.area) < b.area * areaTol
}

const DETECT_FRAME_RADIUS = 18 // px — rounding applied to the live tracking-frame quad
// Tracking-frame display smoothing: the drawn quad eases toward the latest
// probe detection every animation frame (exponential smoothing, time constant
// below), so the overlay moves at display refresh rate even though detections
// only arrive at probe cadence.
const TRACK_SMOOTH_TAU_MS = 70
// Keep the frame on screen through brief detection dropouts — a single missed
// probe must not blank the overlay (detection flickers frame to frame).
const TRACK_GRACE_MS = 450

// Builds an SVG path for a quadrilateral with rounded corners: each vertex is
// replaced with a short quadratic curve toward its neighbors (radius clamped
// to half the shorter adjacent edge so tiny/skewed quads don't self-intersect).
function roundedQuadPath(points, radius) {
  const n = points.length
  const parts = []
  for (let i = 0; i < n; i++) {
    const curr = points[i]
    const prev = points[(i - 1 + n) % n]
    const next = points[(i + 1) % n]
    const toPrev = { x: prev.x - curr.x, y: prev.y - curr.y }
    const toNext = { x: next.x - curr.x, y: next.y - curr.y }
    const prevLen = Math.hypot(toPrev.x, toPrev.y) || 1
    const nextLen = Math.hypot(toNext.x, toNext.y) || 1
    const r = Math.min(radius, prevLen / 2, nextLen / 2)
    const p1 = { x: curr.x + (toPrev.x / prevLen) * r, y: curr.y + (toPrev.y / prevLen) * r }
    const p2 = { x: curr.x + (toNext.x / nextLen) * r, y: curr.y + (toNext.y / nextLen) * r }
    parts.push(`${i === 0 ? 'M' : 'L'} ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`)
    parts.push(`Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`)
  }
  parts.push('Z')
  return parts.join(' ')
}

const CONDITIONS = ['NM', 'LP', 'MP', 'HP', 'DMG']
function cycleCondition(current) {
  const idx = CONDITIONS.indexOf(current)
  return CONDITIONS[(idx + 1) % CONDITIONS.length]
}

async function batchSaveCards({ userId, cards, folderId, folderType }) {
  if (!cards.length || !folderId) return
  // See saveDestinations.js — the picker never offers anything else, so this is
  // a guard against a bad folder row rather than a reachable UI state.
  if (!isSaveDestinationType(folderType)) {
    throw new Error('Cards can only be saved to a binder, collection deck, or wishlist.')
  }
  const destinationType = folderType

  let aggregatedOwned = aggregateOwnedRows(cards, userId)

  const printByScryfallId = await ensureCardPrints(cards)
  aggregatedOwned = aggregatedOwned.map(row => withCardPrint(row, getCardPrint(printByScryfallId, row)))

  if (destinationType === 'list') {
    // Additive, like the binder/deck path below. A bare upsert on
    // (folder_id, card_print_id, foil) writes the payload's qty over whatever
    // the wishlist already held, so scanning a card you had already wished for
    // *replaced* the count instead of adding to it — wanting a second copy of
    // something you already wanted 3 of left you wanting 1.
    // Hydrating card_print_id here from the print map we already fetched keeps
    // requireCardPrintIds inside the helper from re-resolving every printing.
    const items = aggregateListItems(cards, { folderId, userId })
      .map(row => withCardPrint(row, getCardPrint(printByScryfallId, row)))
    await additiveSaveWishlistItems(folderId, userId, items, 'Scanned card')
    // Wishlists have no IDB mirror — Lists reads list_items over the network.
    return { folderType: destinationType, cards: [], placements: [] }
  }

  // Binder or deck — upsert owned cards first
  const owned = aggregatedOwned

  // cards.card_print_id is NOT NULL, so a row that never resolved a printing
  // cannot be written at all. Fail before touching the DB rather than emitting
  // a batch Postgres will reject halfway through.
  const unresolved = owned.find(row => !row.card_print_id)
  if (unresolved) {
    throw new Error(`Could not resolve a printing for ${unresolved.name || 'a scanned card'}. Please re-pick its printing and retry.`)
  }
  const cardPrintIds = [...new Set(owned.map(c => c.card_print_id))]

  // Look the existing copies up by card_print_id ONLY, straight off `cards`.
  //
  // This used to read owned_cards_view under `or(set_code.in.(…),
  // card_print_id.in.(…))`, which was both slow and wrong. Slow: the OR spans
  // two tables (set_code lives on card_prints), so no index applies and the
  // planner seq-scans all ~120k card_prints and hash-joins every row the user
  // owns — measured at 4.0 s for a 12k-card collection against 14 ms for the
  // print-id filter alone, which is what pushed bigger sessions past the 8 s
  // statement timeout. Wrong: the result was unbounded, so PostgREST truncated
  // it at 1000 rows and existing copies went unseen, making the write below
  // collide with cards_unique_owned_print_idx.
  // The set_code branch never added anything anyway — card_print_id is NOT NULL
  // and the view joins through it, so every owned row is reachable by print id.
  const existing = []
  for (const batch of chunkIds(cardPrintIds)) {
    const { data, error: existErr } = await sb.from('cards')
      .select('id,foil,language,condition,qty,card_print_id')
      .eq('user_id', userId)
      .in('card_print_id', batch)
    if (existErr) throw new Error(existErr.message)
    if (data?.length) existing.push(...data)
  }

  const { upsertRows, existingIds } = planOwnedCardWrites({ owned, existing })

  // One batched upsert, not an UPDATE per already-owned row: a 29-card session
  // was 29 sequential round trips before the placement writes even started.
  const { data: saved, error: saveErr } = await sb.from('cards')
    .upsert(upsertRows.map(toOwnedCardRow), { onConflict: 'user_id,card_print_id,foil,language,condition' })
    .select('id,foil,language,condition,qty,card_print_id')
  if (saveErr) throw new Error(saveErr.message)

  const savedRows = saved || []
  const insertedCardIds = newlyInsertedIds(savedRows, existingIds)

  const table = destinationType === 'deck' ? 'deck_allocations' : 'folder_cards'
  const fk    = destinationType === 'deck' ? 'deck_id' : 'folder_id'

  // Only the placements for the cards being saved. Fetching the whole folder
  // was capped at 1000 rows, so saving into a large binder (three exist above
  // that today) read back no existing qty and the additive upsert below
  // *replaced* it with the scanned count instead of adding to it.
  const savedIds = savedRows.map(row => row.id).filter(Boolean)
  const existLinkQty = new Map()
  for (const batch of chunkIds(savedIds)) {
    const { data: existLinks, error: linksErr } = await sb.from(table)
      .select('card_id,qty')
      .eq(fk, folderId)
      .in('card_id', batch)
    if (linksErr) throw new Error(linksErr.message)
    for (const link of existLinks || []) existLinkQty.set(link.card_id, link.qty || 1)
  }

  const { links, complete } = planPlacementLinks({
    owned, savedRows, existingLinkQty: existLinkQty, destinationType, folderId, userId,
  })

  if (!complete) {
    if (insertedCardIds.length) await pruneUnplacedCards(insertedCardIds)
    throw new Error('Card was saved, but its destination placement could not be matched. Please retry the save.')
  }

  let savedLinks = []
  if (links.length) {
    const { data: linkRows, error: linkErr } = await sb.from(table)
      .upsert(links, { onConflict: `${fk},card_id` })
      .select(destinationType === 'deck'
        ? 'id,deck_id,user_id,card_id,qty'
        : 'id,folder_id,card_id,qty,updated_at')
    if (linkErr) {
      if (insertedCardIds.length) await pruneUnplacedCards(insertedCardIds)
      throw new Error(linkErr.message)
    }
    savedLinks = linkRows || []
  }

  // Read the saved rows back through owned_cards_view rather than reshaping the
  // upsert's return: the IDB `cards` store holds view rows (name, set_code,
  // image_uri … sourced from card_prints), and hand-building that shape here
  // would drift from syncOwnedCards the next time the view changes.
  const ownedRows = []
  for (const batch of chunkIds(savedIds)) {
    const { data, error: viewErr } = await sb.from('owned_cards_view')
      .select('*')
      .in('id', batch)
    if (viewErr) throw new Error(viewErr.message)
    if (data?.length) ownedRows.push(...data)
  }

  return { folderType: destinationType, cards: ownedRows, placements: savedLinks }
}

// ── Detection helpers ─────────────────────────────────────────────────────────

const normalizeName = (value = '') =>
  value.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()

export function shouldAcceptMatch({ best, gap, stableCount, sameNameCluster = false, collectorConfirmed = false }) {
  if (!best) return { accepted: false, reason: 'no best candidate' }
  // Ceiling first: above it there is no evidence any acceptance path is
  // reporting a real card, so no combination of votes or name clustering
  // should be able to talk its way past.
  if (best.distance > MATCH_ACCEPT_CEILING)
    return { accepted: false, reason: `distance above ceiling (${best.distance} > ${MATCH_ACCEPT_CEILING})` }
  if (stableCount >= 1 && collectorConfirmed)
    return { accepted: true, reason: 'collector-confirmed frame' }
  if (stableCount >= STABILITY_REQUIRED && best.distance <= MATCH_THRESHOLD && gap >= MATCH_MIN_GAP)
    return { accepted: true, reason: 'stable threshold match' }
  if (stableCount >= STABILITY_REQUIRED && sameNameCluster && best.distance <= MATCH_THRESHOLD)
    return { accepted: true, reason: 'stable same-name printing cluster' }
  if (stableCount >= STABILITY_REQUIRED && best.distance <= MATCH_STRONG_THRESHOLD && gap >= MATCH_MIN_GAP)
    return { accepted: true, reason: 'stable relaxed match' }
  if (stableCount >= 1 && sameNameCluster && best.distance <= MATCH_STRONG_THRESHOLD)
    return { accepted: true, reason: 'same-name printing cluster' }
  if (stableCount >= 1 && best.distance <= MATCH_STRONG_SINGLE && gap >= MATCH_MIN_GAP)
    return { accepted: true, reason: 'single strong frame' }
  if (stableCount < STABILITY_REQUIRED) return { accepted: false, reason: 'insufficient stable votes' }
  if (best.distance > MATCH_STRONG_THRESHOLD) return { accepted: false, reason: `distance too high (${best.distance})` }
  if (gap < MATCH_MIN_GAP) return { accepted: false, reason: `gap too small (${gap})` }
  return { accepted: false, reason: 'best candidate not confident enough' }
}

// "Decisive" has to mean ACCEPTABLE, or the scan stops looking at a candidate
// the gate is certain to refuse. MATCH_STRONG_SINGLE (108) sits above
// MATCH_ACCEPT_CEILING (93), so on its own it called a guaranteed rejection
// decisive: the variant ladder returned early and the stability loop broke,
// both on a distance that could never be accepted. Math.min keeps the two
// constants honest if either is retuned later.
const DECISIVE_DISTANCE = Math.min(MATCH_STRONG_SINGLE, MATCH_ACCEPT_CEILING)

// Dual AI only: the frame's own collector reading names the artwork's best
// card and the verifier backs it (see scanSingleFrame). Never an art miss.
export function isCollectorConfirmed(best, reading) {
  return !!(best && reading?.card && best.distance <= MATCH_ACCEPT_CEILING &&
    reading.card.name === best.name && visuallySupported(reading))
}

export function isDecisiveCandidate(best, gap) {
  if (!best) return false
  return best.distance <= DECISIVE_DISTANCE && gap >= MATCH_MIN_GAP
}


/**
 * First-run "no scan limit" note.
 *
 * The startup modal is the obvious home for this and the wrong one:
 * `startupCanContinue` flips as soon as the FIRST pack chunk lands, and a
 * 400 ms timer dismisses the modal after that — on a warm IDB cache it is gone
 * before anyone has read a word. The note therefore lives in the live overlay,
 * where the camera is already up and the user is looking at the screen.
 *
 * It stands down for anything that has a better claim on the same space: the
 * startup gate while it is still up, an error, and the first scanned card —
 * the message is about scanning freely, so once they are scanning it has
 * served its purpose whether or not it was explicitly dismissed.
 */
export function shouldShowScannerIntro({ introSeen, startupVisible, errorMsg, pendingCount }) {
  if (introSeen || startupVisible || errorMsg) return false
  return (pendingCount ?? 0) === 0
}

export function getStableVote(votes) {
  return [...votes.values()].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count
    return a.best.distance - b.best.distance
  })[0] ?? null
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function getCardImg(sf) {
  if (!sf) return null
  if (sf.image_uris?.normal) return sf.image_uris.normal
  if (sf.card_faces?.[0]?.image_uris?.normal) return sf.card_faces[0].image_uris.normal
  return null
}

// ── Animated toggle hook (open + close animations for overlay panels) ─────────

function useAnimatedToggle(duration = 180) {
  const [on, setOn] = useState(false)
  const [animClosing, setAnimClosing] = useState(false)
  const timerRef = useRef(null)

  const show = useCallback(() => {
    clearTimeout(timerRef.current)
    timerRef.current = null
    setAnimClosing(false)
    setOn(true)
  }, [])

  const hide = useCallback(() => {
    if (timerRef.current) return
    setAnimClosing(true)
    timerRef.current = setTimeout(() => {
      setOn(false)
      setAnimClosing(false)
      timerRef.current = null
    }, duration)
  }, [duration])

  const toggle = useCallback(() => {
    if (on && !animClosing) hide(); else if (!on && !animClosing) show()
  }, [on, animClosing, hide, show])

  useEffect(() => () => clearTimeout(timerRef.current), [])
  return { on, closing: animClosing, show, hide, toggle }
}

// ── Component ─────────────────────────────────────────────────────────────────

export default function CardScanner({ onMatch, onClose }) {
  const { user } = useAuth()
  const { price_source, new_decks_public } = useSettings()
  const toast = useToast()
  // Keep all snapshot engines on the same native preview.
  // Choosing getUserMedia from a saved mode changed Android's low-light
  // image processing on the next launch, even with the same rear camera.
  const isNative = Capacitor.isNativePlatform()

  // No width query: the scanner is full-screen on every coarse-pointer device,
  // so its bar is bottom-pinned on a landscape tablet too. The clearance also
  // covers the add-flow panel's "Save to X" button, which sits lower than the
  // bar it replaces.
  useBottomBarClearance({ height: SCANNER_BAR_HEIGHT })

  // Admin-only scan-log panel. The buffer always fills (it is a few KB of
  // strings); only the surface for reading it is gated.
  const [adminId, setAdminId] = useState(null)
  const isAdmin = !!user?.id && user.id === adminId
  const [selection, setSelection] = useState(null)
  const [readerStatus, setReaderStatus] = useState(null)
  const canCheck = isAdmin && canCheckReader()
  const readerReady = readerStatus === 'ready' || readerStatus === 'local'
  const readerFailed = readerStatus === 'error' || readerStatus === 'timeout'
  const [cameraCheck, setCameraCheck] = useState(null)
  const [apkInfo, setApkInfo] = useState(null)
  const [cameraRetry, setCameraRetry] = useState(0)
  const hasCameraX = cameraCheck?.status === 'ready'
  const [waitingForCameraX, setWaitingForCameraX] = useState(() => {
    try { return isNative && !!user?.id && localStorage.getItem('scanner-mode:' + user.id) === 'camerax' }
    catch { return false }
  })
  const liveCamera = useRef(null)
  const mode = activeMode(user?.id, adminId, selection, canCheck, hasCameraX)
  const cameraX = mode === 'camerax'
  const dual = mode === 'dual' || cameraX
  const experimental = mode !== 'original'
  const engine = cameraX ? 'dual/camerax' : mode + (isNative ? '/snapshot' : '/video')
  // Copy: getScanLog() hands back the live ring buffer, which pushScanLog
  // mutates in place — holding that array as state means rendering whatever it
  // happens to contain, with no re-render to say so.
  const [scanLogEntries, setScanLogEntries] = useState(() => [...getScanLog()])
  const [scanLogCopied, setScanLogCopied] = useState(false)

  useEffect(() => {
    let cancelled = false
    setAdminId(null)
    setSelection(null)
    setReaderStatus(null)
    setCameraCheck(null)
    setApkInfo(null)
    setCameraRetry(0)
    if (!user?.id) {
      setWaitingForCameraX(false)
      return undefined
    }
    isCurrentUserAdmin(user.id)
      .then(async ok => {
        if (cancelled || !ok) return
        const check = await checkCameraX()
        if (cancelled) return
        setCameraCheck(check)
        setAdminId(user.id)
        try {
          setSelection({ owner: user.id, mode: localStorage.getItem('scanner-mode:' + user.id) })
        } catch { /* session-only selection */ }
      })
      .catch(() => { /* Keep Original when admin status is unavailable. */ })
      .finally(() => { if (!cancelled) setWaitingForCameraX(false) })
    return () => { cancelled = true }
  }, [user?.id])

  // Android's installed versionCode is independent of the live site's SHA.
  // Show its literal value, even on older apps that all used versionCode 1.
  useEffect(() => {
    if (!isAdmin || Capacitor.getPlatform?.() !== 'android') return
    let cancelled = false
    import('@capacitor/app').then(({ App }) => App.getInfo()).then(({ id, version, build }) => {
      if (cancelled) return
      setApkInfo({ id, version, build })
      pushScanLog(`[android] ${id} version=${version} build=${build}`)
    }).catch(() => {
      if (!cancelled) pushScanLog('[android] build unavailable')
    })
    return () => { cancelled = true }
  }, [isAdmin])

  useEffect(() => {
    if (!isAdmin || !cameraRetry) return
    let cancelled = false
    checkCameraX().then(check => { if (!cancelled) setCameraCheck(check) })
    return () => { cancelled = true }
  }, [isAdmin, cameraRetry])

  useEffect(() => {
    if (!cameraCheck || cameraCheck.status === 'checking') return
    const { advertised, status, ms } = cameraCheck
    pushScanLog(`[cameraX] advertised=${advertised} test=${status} ${ms}ms`)
  }, [cameraCheck])

  // The installed APK and the live web bundle can have different capabilities.
  // Keep the worker bound to this Dual session, including during cold startup.
  const localReader = useRef(null)
  useEffect(() => {
    if (!dual) return undefined
    let cancelled = false
    setReaderStatus(null)
    checkCollectorReader().then(async ({ status, log }) => {
      if (cancelled) return
      pushScanLog(log)
      if (status === 'ready') {
        setReaderStatus('ready')
        return
      }
      setReaderStatus('loading')
      const reader = createLocalReader()
      localReader.current = reader
      const trial = await reader.readGray(new Uint8Array(480 * 192).fill(255), 30000)
      if (cancelled) return
      const ready = trial.status === 'empty' || trial.status === 'read'
      pushScanLog(`[reader] local test=${ready ? 'ready' : trial.status} ${trial.ms}ms`)
      if (ready) {
        setReaderStatus('local')
        return
      }
      setReaderStatus(trial.status === 'timeout' ? 'timeout' : 'error')
      setSelection({ owner: adminId, mode: 'original' })
      try { localStorage.setItem('scanner-mode:' + adminId, 'original') } catch { /* session only */ }
      toast.error('Dual AI could not load either reader. Original is active.')
    })
    return () => {
      cancelled = true
      localReader.current?.close()
      localReader.current = null
    }
  }, [dual, adminId, toast])

  // Subscribe only while the panel can actually show the log — a scan pushes a
  // line on every attempt and re-rendering the scanner for each one during
  // auto-scan would be a real cost for a hidden panel.
  useEffect(() => {
    if (!isAdmin) return undefined
    setScanLogEntries([...getScanLog()])
    return subscribeScanLog(list => setScanLogEntries([...list]))
  }, [isAdmin])

  const scanLogCopiedTimerRef = useRef(null)
  const copyScanLog = useCallback(async () => {
    const text = formatScanLog()
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setScanLogCopied(true)
      clearTimeout(scanLogCopiedTimerRef.current)
      scanLogCopiedTimerRef.current = setTimeout(() => setScanLogCopied(false), 2000)
    } catch {
      // Clipboard is permission-gated in some WebViews; the <pre> below stays
      // selectable so the log is never unreachable.
      setScanLogCopied(false)
    }
  }, [])

  const videoRef          = useRef(null)
  const cameraStreamRef   = useRef(null)
  const canvasRef         = useRef(null)
  const mountedRef        = useRef(true)
  const autoScanRef = useRef(false)
  // Probe-loop diagnostics accumulated since the last drain. Drained by the
  // [scan] line when a scan fires, and by the periodic [probe] line when one
  // does not — the "flashes green then red, never scans" state produces no
  // scan, so it would otherwise be invisible.
  const probeStatsRef = useRef({
    count: 0, capMs: 0, detMs: 0,
    quads: 0,        // probes that found a quad at all
    fulls: 0,        // probes that escalated to full multi-pass detection
    maxStable: 0,    // best consecutive-stable run reached
    maxDcx: 0,       // largest centroid move between consecutive probes (px)
    maxDarea: 0,     // largest area change between consecutive probes (fraction)
    lastEmit: 0,
  })
  const scanningRef = useRef(false)
  const lastAutoScanSignatureRef = useRef(null)
  // While an unmoved card keeps re-matching as a duplicate, probing (and the
  // tracking frame) continue but scans are held off until this timestamp.
  // Quad movement, detection loss, and "Next Card" all clear the hold, so a
  // swapped card or a deliberate rescan scans immediately.
  const duplicateHoldUntilRef = useRef(0)
  const lastSoundCardUidRef = useRef(null)
  const sessionStatsRef = useRef({ attempts: 0, hits: 0, totalMs: 0, hitMs: 0, missMs: 0 })
  const [sessionStatsDisplay, setSessionStatsDisplay] = useState({ attempts: 0, hits: 0, totalMs: 0, hitMs: 0, missMs: 0 })
  const manualSearchRequestRef = useRef(0)
  const setIconFetchesRef = useRef(new Set())   // set codes currently being fetched
  const setIconMissesRef  = useRef(new Set())   // set codes Scryfall has no icon for

  // ── Scanner state ──────────────────────────────────────────────────────────
  const [dbReady, setDbReady]     = useState(false)
  const [preparing, setPreparing] = useState(true)
  const [startupDismissed, setStartupDismissed] = useState(false)
  // One-time "no scan limit" note — see shouldShowScannerIntro for why it is
  // not on the startup gate.
  const [introSeen, setIntroSeen] = useState(() => {
    try { return localStorage.getItem('arcanevault_scanner_intro_seen') === '1' } catch { return true }
  })
  const [errorMsg, setErrorMsg]   = useState(null)
  const [scanning, setScanning]   = useState(false)
  const [cardCount, setCardCount] = useState(0)
  const [debugInfo, setDebugInfo] = useState(null)
  const [hashLoadInfo, setHashLoadInfo] = useState(databaseService.status)
  const [flashModes, setFlashModes] = useState([])
  const [flashMode, setFlashMode]   = useState('off')
  const [cameraStarted, setCameraStarted] = useState(false)
  const selectScanner = next => {
    if (!isAdmin || scanningRef.current || next === mode || (next === 'dual' && !canCheck)) return
    if (next === 'camerax' && (!hasCameraX || !canCheck)) return
    if (!dual || (next !== 'dual' && next !== 'camerax')) setReaderStatus(null)
    setSelection({ owner: user.id, mode: next })
    try { localStorage.setItem('scanner-mode:' + user.id, next) } catch { /* optional */ }
    duplicateHoldUntilRef.current = 0
    sessionStatsRef.current = { attempts: 0, hits: 0, totalMs: 0, hitMs: 0, missMs: 0 }
    setSessionStatsDisplay({ ...sessionStatsRef.current })
  }

  useEffect(() => {
    if (!isAdmin) return
    pushScanLog('[engine] ' + engine + ' · v6' + (canCheck ? '' : ' reader unavailable'))
    probeStatsRef.current = {
      count: 0, capMs: 0, detMs: 0, quads: 0, fulls: 0, maxStable: 0,
      maxDcx: 0, maxDarea: 0, lastEmit: performance.now(),
    }
  }, [engine, isAdmin, canCheck])

  const [setIcons, setSetIcons] = useState(() => loadSetIconCache())
  // Live lock-on overlay. Detections land in probeTargetRef (viewport CSS
  // coords); a rAF loop eases displayQuadRef toward the target and writes the
  // SVG path imperatively — React state only tracks the locked/idle mode.
  const [trackLocked, setTrackLocked] = useState(false)
  const probeTargetRef = useRef(null)   // { quad|null, lastSeenTs }
  const displayQuadRef = useRef(null)   // interpolated quad currently drawn
  const trackPathRef   = useRef(null)   // <path> element of the tracking frame
  const [latestPrintingData, setLatestPrintingData] = useState(null)
  const [latestLanguageOptions, setLatestLanguageOptions] = useState([['en', 'EN']])
  const [printingDataById, setPrintingDataById] = useState({})
  const [languageOptionsByOracleId, setLanguageOptionsByOracleId] = useState({})

  // ── Pending basket ─────────────────────────────────────────────────────────
  const [pendingCards, setPendingCards] = useState(() => loadPending())

  // ── Animated overlay toggles ───────────────────────────────────────────────
  const basketTgl     = useAnimatedToggle(180)
  const basketExpanded = basketTgl.on
  const basketClosing  = basketTgl.closing

  const manualTgl       = useAnimatedToggle(180)
  const manualSearchOpen    = manualTgl.on
  const manualSearchClosing = manualTgl.closing

  const addFlowTgl    = useAnimatedToggle(180)
  const addFlowOpen    = addFlowTgl.on
  const addFlowClosing = addFlowTgl.closing

  const settingsTgl   = useAnimatedToggle(180)
  const settingsOpen    = settingsTgl.on
  const settingsClosing = settingsTgl.closing

  const setPickerTgl  = useAnimatedToggle(180)
  const setPickerOpen    = setPickerTgl.on
  const setPickerClosing = setPickerTgl.closing

  // ── Image preview (tap a basket thumbnail to view it full-size) ────────────
  const [previewImage, setPreviewImage] = useState(null)

  // ── Printing picker ────────────────────────────────────────────────────────
  const [printingPickerFor, setPrintingPickerFor]         = useState(null)   // uid
  const [printingPickerResults, setPrintingPickerResults] = useState([])
  const [printingPickerLoading, setPrintingPickerLoading] = useState(false)
  const [printingPickerSearch, setPrintingPickerSearch]   = useState('')
  const [printingPickerClosing, setPrintingPickerClosing] = useState(false)
  const printingPickerTimerRef = useRef(null)
  const printingPickerRequestRef = useRef(0)

  // ── Manual search ──────────────────────────────────────────────────────────
  const [manualSearchQuery, setManualSearchQuery]   = useState('')
  const [manualSearchResults, setManualSearchResults] = useState([])
  const [manualSearchLoading, setManualSearchLoading] = useState(false)

  // ── Add flow (folder picker + save) ───────────────────────────────────────
  const [addFlowFolderType, setAddFlowFolderType] = useState('binder')
  const [addFlowFolders, setAddFlowFolders]       = useState([])
  const [addFlowFolderSearch, setAddFlowFolderSearch] = useState('')
  const [addFlowSelectedFolder, setAddFlowSelectedFolder] = useState(null)
  const [addFlowSaving, setAddFlowSaving]         = useState(false)
  const [addFlowError, setAddFlowError]           = useState(null)
  const [addFlowFoldersLoading, setAddFlowFoldersLoading] = useState(false)
  const [addFlowCreatingFolder, setAddFlowCreatingFolder] = useState(false)
  const [closing, setClosing] = useState(false)
  const latestPending = pendingCards[0] || null

  // ── Scanner settings ───────────────────────────────────────────────────────
  const [autoScan, setAutoScan] = useState(() => {
    try {
      const saved = localStorage.getItem('arcanevault_scanner_autoscan')
      return saved == null ? true : saved === '1'
    } catch { return true }
  })
  const [autoScanPaused, setAutoScanPaused] = useState(false)
  const [preferFoil, setPreferFoil] = useState(() => {
    try { return localStorage.getItem('arcanevault_scanner_prefer_foil') === '1' } catch { return false }
  })
  const [lockSet, setLockSet] = useState(() => {
    try { return localStorage.getItem('arcanevault_scanner_lock_set') === '1' } catch { return false }
  })
  const [scanSounds, setScanSounds] = useState(() => {
    try { return localStorage.getItem('arcanevault_scanner_sounds') !== '0' } catch { return true }
  })
  const [minPriceThreshold, setMinPriceThreshold] = useState(() => {
    try { return parseFloat(localStorage.getItem('arcanevault_scanner_min_price') || '0') || 0 } catch { return 0 }
  })
  const [lockedSets, setLockedSets] = useState(() => {
    try {
      const raw = localStorage.getItem('arcanevault_scanner_locked_sets')
      return raw ? new Set(JSON.parse(raw)) : new Set()
    } catch { return new Set() }
  })
  const [setPickerSets, setSetPickerSets] = useState([])   // [{ code, name, icon_svg_uri }]
  const [setPickerLoading, setSetPickerLoading] = useState(false)
  const [setPickerSearch, setSetPickerSearch] = useState('')

  const isReady = dbReady && cameraStarted && (!dual || readerReady)
  const availableFlashModes = flashModes.includes('torch')
    ? flashModes.filter(m => m === 'off' || m === 'torch')
    : flashModes
  const flashSupported = availableFlashModes.includes('torch') || availableFlashModes.includes('on')
  const flashEnabled = flashMode === 'torch' || flashMode === 'on'
  const hashProgressVisible = !!hashLoadInfo && hashLoadInfo.phase !== 'idle' && hashLoadInfo.phase !== 'ready'
  // First pack chunk in (newest sets) — scanning can start while the rest of
  // the database streams in the background.
  const hashesReady = cardCount > 0
  const startupCanContinue = hashesReady && cameraStarted && !errorMsg
  // Overall startup progress (0–100). The fingerprint-DB load (step 2) reports a
  // 0–100 of its own; we compress it into the first 90% so the bar doesn't sit
  // pinned at 100% during the camera-start tail (no numeric signal there — it
  // falls back to an indeterminate sweep, alongside the early cache check).
  const hashPct = Math.max(0, Math.min(100, hashLoadInfo?.progress ?? 0))
  const startupProgress = startupCanContinue
    ? 100
    : hashesReady
      ? 92
      : Math.round(hashPct * 0.9)  // step 2 occupies the first 90%
  const startupIndeterminate = !errorMsg && !startupCanContinue &&
    (hashesReady || !hashLoadInfo?.totalCount)
  const showStartupModal = !startupDismissed

  // Auto-continue past the startup gate once everything is ready — the modal
  // is informative during loading, not a required click on every open.
  useEffect(() => {
    if (startupDismissed || !startupCanContinue) return undefined
    const timer = setTimeout(() => setStartupDismissed(true), 400)
    return () => clearTimeout(timer)
  }, [startupDismissed, startupCanContinue])

  const dismissIntro = useCallback(() => {
    setIntroSeen(true)
    try { localStorage.setItem('arcanevault_scanner_intro_seen', '1') } catch {}
  }, [])

  // Persist basket to localStorage whenever it changes
  useEffect(() => { savePending(pendingCards) }, [pendingCards])
  useEffect(() => { saveSetIconCache(setIcons) }, [setIcons])
  useEffect(() => {
    autoScanRef.current = autoScan
    try { localStorage.setItem('arcanevault_scanner_autoscan', autoScan ? '1' : '0') } catch {}
    if (!autoScan) setAutoScanPaused(false)
  }, [autoScan])
  // NOTE: scanningRef is owned by handleScan, which sets it synchronously on
  // entry and clears it in `finally`. It is deliberately NOT mirrored from the
  // `scanning` state here: an effect writing it lands a render late, so it can
  // re-assert `true` after the scan already finished, and it made the ref the
  // less trustworthy of the two. The state exists only to render the UI.
  useEffect(() => {
    try { localStorage.setItem('arcanevault_scanner_prefer_foil', preferFoil ? '1' : '0') } catch {}
  }, [preferFoil])
  useEffect(() => {
    try { localStorage.setItem('arcanevault_scanner_lock_set', lockSet ? '1' : '0') } catch {}
    if (!lockSet) setLockedSets(new Set())
  }, [lockSet])
  useEffect(() => {
    try { localStorage.setItem('arcanevault_scanner_sounds', scanSounds ? '1' : '0') } catch {}
  }, [scanSounds])
  useEffect(() => {
    try { localStorage.setItem('arcanevault_scanner_min_price', String(minPriceThreshold)) } catch {}
  }, [minPriceThreshold])
  useEffect(() => {
    try { localStorage.setItem('arcanevault_scanner_locked_sets', JSON.stringify([...lockedSets])) } catch {}
  }, [lockedSets])
  // ── Scan sound — plays when price data arrives for a newly scanned card ─────
  useEffect(() => {
    if (!scanSounds) return
    // Guards on the printing data belonging to THIS card, not merely existing —
    // see shouldPlayScanSound. Clearing the row above is what makes the pairing
    // possible; this is the check that enforces it.
    if (!shouldPlayScanSound({
      card: latestPending,
      printingData: latestPrintingData,
      lastSoundedUid: lastSoundCardUidRef.current,
    })) return
    lastSoundCardUidRef.current = latestPending.uid
    const priceMeta = getPriceWithMeta(latestPrintingData, latestPending.foil, { price_source })
    playMatchSound(priceMeta?.value ?? 0)
  }, [scanSounds, latestPending, latestPrintingData, price_source])

  // ── Set picker — fetch all sets from Scryfall when picker opens ──────────────
  useEffect(() => {
    if (!setPickerOpen || setPickerSets.length > 0) return
    let cancelled = false
    setSetPickerLoading(true)
    ;(async () => {
      try {
        const data = await sfGet('/sets')
        if (cancelled) return
        const sets = (data?.data || [])
          .filter(s => s.set_type !== 'token' && s.set_type !== 'memorabilia' && s.card_count > 0)
          .map(s => ({ code: s.code, name: s.name, icon: s.icon_svg_uri, released: s.released_at }))
          .sort((a, b) => (b.released || '').localeCompare(a.released || ''))
        if (!cancelled) setSetPickerSets(sets)
        // Also seed our setIcons cache with names from the full list
        if (!cancelled) setSetIcons(prev => {
          const next = { ...prev }
          for (const s of sets) {
            if (!next[s.code] && s.icon) next[s.code] = { icon: s.icon, name: s.name }
          }
          return next
        })
      } catch { /* non-critical */ } finally {
        if (!cancelled) setSetPickerLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [setPickerOpen, setPickerSets.length])

  // ── Init DB ────────────────────────────────────────────────────────────────
  useEffect(() => {
    mountedRef.current = true
    // Marks this device as a scanner user so the app shell prefetches the
    // hash pack on idle next session (see src/scanner/prefetch.js).
    try { localStorage.setItem('arcanevault_scanner_used', '1') } catch {}
    ;(async () => {
      try {
        const onDbStatus = status => {
          if (!mountedRef.current) return
          setHashLoadInfo(status)
          setCardCount(status.loadedCount ?? 0)
          if ((status.loadedCount ?? 0) > 0) setDbReady(true)
        }
        // init() resolves once the FIRST pack chunk is loaded (newest sets);
        // the rest streams in the background — scanning starts immediately.
        await databaseService.init(onDbStatus)
        if (!mountedRef.current) return
        setCardCount(databaseService.cardCount)
        setHashLoadInfo(databaseService.status)
        if (databaseService.cardCount > 0) setDbReady(true)
        setPreparing(false)

        // When the background load finishes with nothing (e.g. first run with
        // a transient network failure), retry once via a forced sync.
        databaseService.waitUntilFullyLoaded().then(async () => {
          if (!mountedRef.current || databaseService.cardCount > 0) {
            if (mountedRef.current) {
              setCardCount(databaseService.cardCount)
              setHashLoadInfo(databaseService.status)
            }
            return
          }
          await databaseService.sync(onDbStatus).catch(() => {})
          if (!mountedRef.current) return
          setCardCount(databaseService.cardCount)
          setHashLoadInfo(databaseService.status)
          if (databaseService.cardCount > 0) setDbReady(true)
        }).catch(() => {})
      } catch (e) {
        if (mountedRef.current) setErrorMsg(e.message)
      }
    })()
    return () => { mountedRef.current = false }
  }, [])

  // Timers that outlive their own state: both fire a setState on a component
  // that may already be gone (closing the scanner mid-animation, or right
  // after copying the log).
  useEffect(() => () => {
    clearTimeout(scanLogCopiedTimerRef.current)
    clearTimeout(printingPickerTimerRef.current)
  }, [])

  const fallbackCamera = useCallback(reason => {
    pushScanLog('[cameraX] ' + reason + ' — restoring Original')
    setSelection(previous => {
      if (previous?.mode !== 'camerax') return previous
      return { ...previous, mode: 'original' }
    })
    toast.error('CameraX unavailable. Restoring Original.')
  }, [toast])

  // ── Camera start/stop ──────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false
    if (waitingForCameraX) return undefined
    let nativeStarted = false
    let live = null
    let localStream = null
    // The four snapshot engines share one owner. Only CameraX swaps cameras.
    setCameraStarted(false)
    setFlashModes([])
    queueCamera(async () => {
      if (cancelled) return
      try {
        setErrorMsg(null)
        if (cameraX) {
          live = createCameraX()
          liveCamera.current = live
          const { torch } = await live.start()
          if (cancelled || !mountedRef.current) return
          setFlashModes(torch ? ['off', 'torch'] : [])
          setFlashMode('off')
          setCameraStarted(true)
          pushScanLog('[cameraX] analysis ready')
        } else if (isNative) {
          const openPreview = () => CameraPreview.start({
            position: 'rear', toBack: true,
            width: window.screen.width, height: window.screen.height,
            disableAudio: true, enableHighResolution: true,
            enableZoom: true, tapFocus: true,
          })
          for (let attempt = 0; ; attempt++) {
            try {
              await openPreview()
              break
            } catch (e) {
              if (e.code !== 'CAMERA_BUSY') throw e
              await CameraPreview.stop().catch(() => {})
              if (cancelled || attempt >= 1) throw e
              pushScanLog('[camera] rear camera busy, retrying')
              await sleep(350)
              if (cancelled) return
            }
          }
          nativeStarted = true
          if (cancelled) return
          const startedState = await CameraPreview.isCameraStarted().catch(() => ({ value: true }))
          if (!mountedRef.current || cancelled) return
          setCameraStarted(!!startedState?.value)
          const supported = await CameraPreview.getSupportedFlashModes().catch(() => ({ result: [] }))
          if (!mountedRef.current || cancelled) return
          setFlashModes(Array.isArray(supported?.result) ? supported.result : [])
          setFlashMode(current => supported?.result?.includes(current) ? current : 'off')
        } else {
          const stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
          })
          localStream = stream
          if (videoRef.current && mountedRef.current && !cancelled) {
            if (cameraStreamRef.current && cameraStreamRef.current !== stream) {
              cameraStreamRef.current.getTracks().forEach(t => t.stop())
            }
            cameraStreamRef.current = stream
            const video = videoRef.current
            video.srcObject = stream
            try {
              await video.play()
            } catch (playError) {
              if (cancelled || cameraStreamRef.current !== stream) return
              throw playError
            }
            if (!mountedRef.current || cancelled || cameraStreamRef.current !== stream) return
            const track = stream.getVideoTracks()[0]
            if (track) {
              const caps = track.getCapabilities?.() ?? {}
              if (caps.torch) setFlashModes(['off', 'torch'])
              const advanced = {}
              if (caps.focusMode?.includes('continuous')) advanced.focusMode = 'continuous'
              if (caps.exposureMode?.includes('continuous')) advanced.exposureMode = 'continuous'
              if (caps.whiteBalanceMode?.includes('continuous')) advanced.whiteBalanceMode = 'continuous'
              if (Object.keys(advanced).length) track.applyConstraints({ advanced: [advanced] }).catch(() => {})
            }
            setCameraStarted(true)
          } else {
            stream.getTracks().forEach(t => t.stop())
            return
          }
        }
      } catch (e) {
        if (!mountedRef.current || cancelled) return
        if (cameraX) {
          fallbackCamera(e.message)
          return
        }
        setErrorMsg('Camera: ' + e.message)
        setCameraStarted(false)
      }
    })
    return () => {
      cancelled = true
      if (isNative) {
        queueCamera(async () => {
          if (live) {
            liveCamera.current = null
            await live.stop().catch(() => pushScanLog('[cameraX] stop failed'))
          }
          if (nativeStarted) await CameraPreview.stop().catch(() => {})
        })
        return
      }
      const stream = localStream || cameraStreamRef.current
      if (stream) stream.getTracks().forEach(t => t.stop())
      if (cameraStreamRef.current === stream) cameraStreamRef.current = null
      // Deliberately reads videoRef at teardown rather than capturing it when the
      // effect ran: the element may not be mounted yet at that point (camera start
      // is async), and the `srcObject === stream` guard means a swapped-in node is
      // correctly left alone. Capturing early would detach the wrong element.
      // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional, see above
      const video = videoRef.current
      if (video?.srcObject === stream) {
        video.pause()
        video.srcObject = null
      }
    }
  }, [isNative, cameraX, waitingForCameraX, fallbackCamera])

  useEffect(() => {
    if (!cameraStarted) return
    if (cameraX) {
      if (flashModes.includes(flashMode)) setCameraXTorch(flashMode === 'torch').catch(() => {})
      return
    }
    if (isNative) {
      if (flashModes.includes(flashMode)) CameraPreview.setFlashMode({ flashMode }).catch(() => {})
      return
    }
    const track = videoRef.current?.srcObject?.getVideoTracks?.()?.[0]
    if (track) track.applyConstraints({ advanced: [{ torch: flashMode === 'torch' || flashMode === 'on' }] }).catch(() => {})
  }, [cameraStarted, flashMode, flashModes, isNative, cameraX])

  // Fetch icons for set codes we don't have yet. Skips codes already in
  // flight, and codes Scryfall has already answered without an icon — only a
  // SUCCESS lands in setIcons, so without the miss set those were re-requested
  // every time the basket or the printing picker changed.
  const fetchMissingSetIcons = useCallback((codes) => {
    const missing = [...new Set(codes.filter(Boolean))].filter(code =>
      !setIcons[code] &&
      !setIconFetchesRef.current.has(code) &&
      !setIconMissesRef.current.has(code))
    if (!missing.length) return undefined
    let cancelled = false
    ;(async () => {
      for (const setCode of missing) {
        setIconFetchesRef.current.add(setCode)
        try {
          const data = await sfGet(`/sets/${setCode}`)
          if (cancelled) return
          if (data?.icon_svg_uri) {
            setSetIcons(prev => (prev[setCode] ? prev : { ...prev, [setCode]: { icon: data.icon_svg_uri, name: data.name || setCode } }))
          } else {
            setIconMissesRef.current.add(setCode)
          }
        } finally {
          setIconFetchesRef.current.delete(setCode)
        }
      }
    })()
    return () => { cancelled = true }
  }, [setIcons])

  useEffect(
    () => fetchMissingSetIcons(pendingCards.map(card => card?.setCode)),
    [pendingCards, fetchMissingSetIcons],
  )

  useEffect(
    () => fetchMissingSetIcons((printingPickerResults || []).map(card => card?.set)),
    [printingPickerResults, fetchMissingSetIcons],
  )

  useEffect(() => {
    const cardId = latestPending?.id
    if (!cardId) { setLatestPrintingData(null); return }
    let cancelled = false
    // Drop the previous card's row before fetching this one's. Until the fetch
    // lands, latestPrintingData describes a DIFFERENT card while every consumer
    // reads it as the current one's: the bottom bar showed the last card's
    // price, the foil toggle read the wrong printing's finishes, and the
    // printing search ran on a stale oracle_id.
    setLatestPrintingData(null)
    ;(async () => {
      const data = await sfGet(`/cards/${cardId}`)
      if (!cancelled) setLatestPrintingData(data || null)
    })()
    return () => { cancelled = true }
  }, [latestPending?.id])

  useEffect(() => {
    const missingIds = [...new Set(pendingCards.map(card => card?.id).filter(Boolean))]
      .filter(cardId => !printingDataById[cardId])
    if (!missingIds.length) return
    let cancelled = false
    ;(async () => {
      for (const cardId of missingIds) {
        const data = await sfGet(`/cards/${cardId}`)
        if (cancelled) return
        if (data) {
          setPrintingDataById(prev => (prev[cardId] ? prev : { ...prev, [cardId]: data }))
        }
      }
    })()
    return () => { cancelled = true }
  }, [pendingCards, printingDataById])

  useEffect(() => {
    if (!latestPending) {
      setLatestLanguageOptions([['en', 'EN']])
      return
    }

    let cancelled = false
    ;(async () => {
      const fallbackValue = latestPending.language || 'en'
      const fallback = CARD_LANGUAGES.filter(([value]) => value === fallbackValue)
      const defaultOptions = fallback.length ? fallback : [['en', 'EN']]

      if (!latestPrintingData?.oracle_id) {
        setLatestLanguageOptions(defaultOptions)
        return
      }

      try {
        const q = `oracleid:${latestPrintingData.oracle_id} unique:prints not:digital`
        const data = await sfGet(`/cards/search?q=${encodeURIComponent(q)}&order=released&dir=desc`)
        if (cancelled) return

        const available = new Set((data?.data || []).map(card => card?.lang).filter(Boolean))
        available.add(fallbackValue)

        const options = CARD_LANGUAGES.filter(([value]) => available.has(value))
        setLatestLanguageOptions(options.length ? options : defaultOptions)
      } catch {
        if (!cancelled) setLatestLanguageOptions(defaultOptions)
      }
    })()

    return () => { cancelled = true }
  }, [latestPending, latestPrintingData])

  useEffect(() => {
    const missingOracleIds = [...new Set(
      pendingCards
        .map(card => printingDataById[card.id]?.oracle_id)
        .filter(Boolean)
    )].filter(oracleId => !languageOptionsByOracleId[oracleId])
    if (!missingOracleIds.length) return
    let cancelled = false
    ;(async () => {
      for (const oracleId of missingOracleIds) {
        try {
          const q = `oracleid:${oracleId} unique:prints not:digital`
          const data = await sfGet(`/cards/search?q=${encodeURIComponent(q)}&order=released&dir=desc`)
          if (cancelled) return
          const available = new Set((data?.data || []).map(card => card?.lang).filter(Boolean))
          const options = CARD_LANGUAGES.filter(([value]) => available.has(value))
          setLanguageOptionsByOracleId(prev => (prev[oracleId]
            ? prev
            : { ...prev, [oracleId]: options.length ? options : [['en', 'EN']] }))
        } catch {
          if (cancelled) return
          setLanguageOptionsByOracleId(prev => (prev[oracleId] ? prev : { ...prev, [oracleId]: [['en', 'EN']] }))
        }
      }
    })()
    return () => { cancelled = true }
  }, [pendingCards, printingDataById, languageOptionsByOracleId])

  // ── Basket operations ──────────────────────────────────────────────────────

  const addToPending = useCallback((match, { foil = false } = {}) => {
    const entry = {
      uid:       nextUid(),
      id:        match.id,
      name:      match.name,
      setCode:   match.setCode,
      collNum:   match.collNum,
      imageUri:  match.imageUri,
      foil,
      qty:       1,
      language:  'en',
      condition: 'NM',
    }
    setPendingCards(prev => {
      // Deduplicate: if same card+foil+condition already in basket, increment qty
      const idx = prev.findIndex(c =>
        c.id === entry.id && c.foil === entry.foil &&
        (c.language || 'en') === entry.language &&
        (c.condition || 'NM') === entry.condition
      )
      if (idx !== -1) {
        const existing = prev[idx]
        const next = prev.filter((_, i) => i !== idx)
        next.unshift({ ...existing, qty: existing.qty + 1 })
        return next
      }
      return [entry, ...prev]
    })
  }, [])

  const removePending = useCallback((uid) => {
    setPendingCards(prev => prev.filter(c => c.uid !== uid))
  }, [])

  const updatePending = useCallback((uid, patch) => {
    setPendingCards(prev => prev.map(c => c.uid === uid ? { ...c, ...patch } : c))
  }, [])

  const adjustPendingQty = useCallback((uid, delta) => {
    setPendingCards(prev => prev.flatMap(card => {
      if (card.uid !== uid) return [card]
      const nextQty = (card.qty || 1) + delta
      return nextQty > 0 ? [{ ...card, qty: nextQty }] : []
    }))
  }, [])

  // ── Printing picker ────────────────────────────────────────────────────────

  const openPrintingPicker = useCallback(async (uid) => {
    const card = pendingCards.find(c => c.uid === uid)
    if (!card) return
    clearTimeout(printingPickerTimerRef.current)
    printingPickerTimerRef.current = null
    setPrintingPickerClosing(false)
    setPrintingPickerFor(uid)
    setPrintingPickerLoading(true)
    setPrintingPickerResults([])
    setPrintingPickerSearch('')
    const requestId = printingPickerRequestRef.current + 1
    printingPickerRequestRef.current = requestId
    const isStale = () => !mountedRef.current || printingPickerRequestRef.current !== requestId
    try {
      // card_prints first (single query, newest-first, shared prices attached
      // — the picker rows render getPriceWithMeta); the helper's Scryfall
      // fallback paginates so basic lands' older sets stay findable.
      const prints = await fetchPrintingsByName(card.name, {
        onPartial: partial => { if (!isStale()) setPrintingPickerResults(partial) },
      })
      if (!isStale()) setPrintingPickerResults(prints)
    } catch { /* ignore */ }
    if (!isStale()) setPrintingPickerLoading(false)
  }, [pendingCards])

  const closePrintingPicker = useCallback(() => {
    if (printingPickerTimerRef.current) return
    setPrintingPickerClosing(true)
    printingPickerTimerRef.current = setTimeout(() => {
      setPrintingPickerFor(null)
      setPrintingPickerResults([])
      setPrintingPickerSearch('')
      setPrintingPickerClosing(false)
      printingPickerTimerRef.current = null
    }, 180)
  }, [])

  const selectPrinting = useCallback((uid, sf) => {
    const imgUri = getCardImg(sf)
    updatePending(uid, {
      id:       sf.id,
      name:     sf.name,
      setCode:  sf.set,
      collNum:  sf.collector_number,
      imageUri: imgUri,
    })
    closePrintingPicker()
  }, [updatePending, closePrintingPicker])

  // ── Manual search ──────────────────────────────────────────────────────────

  useEffect(() => {
    if (!manualSearchOpen) return

    const q = manualSearchQuery.trim()
    if (q.length < MIN_NAME_SEARCH_LENGTH) {
      manualSearchRequestRef.current += 1
      setManualSearchLoading(false)
      setManualSearchResults([])
      return
    }

    const requestId = manualSearchRequestRef.current + 1
    manualSearchRequestRef.current = requestId

    const timer = setTimeout(async () => {
      if (!mountedRef.current || manualSearchRequestRef.current !== requestId) return
      setManualSearchLoading(true)
      try {
        // Served from oracle_cards (ranked exact → prefix → fuzzy) with a
        // Scryfall fallback inside the helper — both paths keep the
        // exact-match-first ordering that used to need sortByNameRelevance.
        const cards = await searchCardNames(q, { limit: 20 })
        if (!isCurrentManualSearchRequest({
          mounted: mountedRef.current,
          activeRequestId: manualSearchRequestRef.current,
          requestId,
        })) return
        setManualSearchResults(cards)
      } catch {
        if (!isCurrentManualSearchRequest({
          mounted: mountedRef.current,
          activeRequestId: manualSearchRequestRef.current,
          requestId,
        })) return
        setManualSearchResults([])
      } finally {
        if (isCurrentManualSearchRequest({
          mounted: mountedRef.current,
          activeRequestId: manualSearchRequestRef.current,
          requestId,
        })) setManualSearchLoading(false)
      }
    }, 250)

    return () => clearTimeout(timer)
  }, [manualSearchOpen, manualSearchQuery])

  const addManualCard = useCallback((sf) => {
    addToPending({
      id:       sf.id,
      name:     sf.name,
      setCode:  sf.set,
      collNum:  sf.collector_number,
      imageUri: getCardImg(sf),
    })
    if (printingPickerFor) closePrintingPicker()
    addFlowTgl.hide()
    manualTgl.hide()
    manualSearchRequestRef.current += 1
    setManualSearchQuery('')
    setManualSearchResults([])
    setManualSearchLoading(false)
    basketTgl.hide()
  }, [addToPending, printingPickerFor, closePrintingPicker, addFlowTgl.hide, manualTgl.hide, basketTgl.hide])

  // ── Add flow ───────────────────────────────────────────────────────────────

  const openAddFlow = useCallback(async () => {
    addFlowTgl.show()
    setAddFlowSelectedFolder(null)
    setAddFlowError(null)
    setAddFlowFolderSearch('')
    setAddFlowCreatingFolder(false)
    setAddFlowFoldersLoading(true)
    try {
      const { data, error } = await sb.from('folders')
        .select('id,name,type,description')
        .eq('user_id', user?.id)
        .order('name')
      if (error) throw new Error(error.message)
      setAddFlowFolders((data ?? []).filter(isSaveDestinationFolder))
    } catch (e) {
      setAddFlowError(e.message)
    }
    setAddFlowFoldersLoading(false)
  }, [user, addFlowTgl.show])

  const createAddFlowFolder = useCallback(async () => {
    const rawName = addFlowFolderSearch.trim()
    if (!rawName || !user?.id || addFlowCreatingFolder) return

    const normalizedName = rawName.toLowerCase()
    const folderType = addFlowFolderType
    const existing = addFlowFolders.find(f =>
      isSaveDestinationFolder(f) &&
      f.type === folderType &&
      String(f.name || '').trim().toLowerCase() === normalizedName
    )
    if (existing) {
      setAddFlowSelectedFolder(existing.id)
      setAddFlowError(null)
      return
    }

    setAddFlowCreatingFolder(true)
    setAddFlowError(null)
    try {
      const { data, error } = await sb.from('folders')
        .insert(withNewDeckVisibility({ user_id: user.id, type: folderType, name: rawName }, new_decks_public))
        .select('id,name,type')
        .single()
      if (error) throw new Error(error.message)
      if (!data) throw new Error('Failed to create folder')
      setAddFlowFolders(prev => [...prev, data].sort((a, b) => a.name.localeCompare(b.name)))
      setAddFlowSelectedFolder(data.id)
      toast.success(`${destinationNounTitle(folderType)} "${data.name}" created.`)
    } catch (e) {
      setAddFlowError(e.message)
    } finally {
      setAddFlowCreatingFolder(false)
    }
  }, [addFlowCreatingFolder, addFlowFolderSearch, addFlowFolderType, addFlowFolders, user, toast, new_decks_public])

  const saveAllPending = useCallback(async () => {
    if (!addFlowSelectedFolder || !pendingCards.length || !user?.id) return
    const folder = addFlowFolders.find(f => f.id === addFlowSelectedFolder)
    if (!folder) return
    setAddFlowSaving(true)
    setAddFlowError(null)
    try {
      const savedQty = totalPendingQty(pendingCards)
      const saved = await batchSaveCards({
        userId: user.id,
        cards: pendingCards,
        folderId: addFlowSelectedFolder,
        folderType: folder.type,
      })

      // Write through to IDB before leaving the scanner.
      //
      // IDB is the first-paint cache for every collection surface, and the
      // scanner is a full-screen route: Collection and Folders are not mounted,
      // so invalidating the queries only marks them stale — nothing refetches
      // until one of those pages is opened. Folders resolves a binder's cards
      // from IDB alone and silently drops placements it cannot resolve, so a
      // freshly scanned binder rendered EMPTY until the user happened to visit
      // Collection and trigger syncOwnedCards. Every other save path in the app
      // already writes through; this one did not.
      if (saved?.cards?.length) {
        await putCards(saved.cards).catch(() => {})
        if (saved.placements.length) {
          const writePlacements = saved.folderType === 'deck' ? putDeckAllocations : putFolderCards
          await writePlacements(saved.placements).catch(() => {})
        }
        // Warm the metadata cache too, or the cards land with a name and a
        // location but no art and no price until something else enriches them.
        // ensureCardPrints has already inserted every scanned printing, so this
        // resolves from card_prints without touching Scryfall.
        await enrichCards(saved.cards).catch(() => {})
      }

      if (folder.type === 'list') {
        await invalidateWishlistQueries(queryClient, user.id, { includeFolders: true }).catch(() => {})
      } else {
        await invalidateOwnedCollectionQueries(queryClient, user.id, {
          includeFolders: true,
          includeCards: true,
        }).catch(() => {})
      }
      setPendingCards([])
      addFlowTgl.hide()
      setAddFlowSelectedFolder(null)
      // Toast rather than an in-scanner notice: the save is often the last thing
      // a session does, and the app-level toast outlives the scanner unmounting.
      toast.success(`Saved ${savedQty} card${savedQty !== 1 ? 's' : ''} to ${folder.name}.`)
    } catch (e) {
      setAddFlowError(e.message)
    }
    setAddFlowSaving(false)
  }, [addFlowSelectedFolder, pendingCards, addFlowFolders, user, addFlowTgl.hide, toast])

  // ── Capture + scan logic ───────────────────────────────────────────────────

  const previewBuffers = useRef([])
  useEffect(() => { if (!experimental) previewBuffers.current = [] }, [experimental])
  const nextCanvas = useCallback(() => {
    const pool = previewBuffers.current
    if (pool.length < 2) pool.push(document.createElement('canvas'))
    pool.reverse()
    return pool[0]
  }, [])

  const captureFrame = useCallback(async ({ quality = NATIVE_CAPTURE_QUALITY, warmProbe = false } = {}) => {
    if (cameraX) return liveCamera.current?.next()
    if (isNative) {
      if (!warmProbe) await sleep(NATIVE_CAPTURE_SETTLE_MS)
      const { value } = await CameraPreview.captureSample({ quality })
      // base64 → Blob → ImageBitmap: async decode off the main thread. Falls
      // back to the data-URL <img> path on WebViews without createImageBitmap.
      let source
      try {
        const bin = atob(value)
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        source = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }))
      } catch {
        source = await new Promise((resolve, reject) => {
          const image = new Image()
          image.onload = () => resolve(image)
          image.onerror = reject
          image.src = 'data:image/jpeg;base64,' + value
        })
      }
      const w = source.width, h = source.height
      const canvas = document.createElement('canvas')
      canvas.width = w; canvas.height = h
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      ctx.drawImage(source, 0, 0)
      // Small frame for corner detection (GPU-downscaled)
      const sw = Math.round(w / 2), sh = Math.round(h / 2)
      const { ctx: smallCtx } = getSmallFrameCanvas(sw, sh)
      smallCtx.drawImage(source, 0, 0, sw, sh)
      const smallImageData = smallCtx.getImageData(0, 0, sw, sh)
      source.close?.()
      const getFullImageData = () => ctx.getImageData(0, 0, w, h)
      return { getFullImageData, w, h, smallImageData, sw, sh, frameId: performance.now() }
    } else {
      const vid = videoRef.current
      if (!vid?.videoWidth) return null
      const w = vid.videoWidth, h = vid.videoHeight
      // Keep the previous candidate's pixels immutable while evaluating
      // the next frame. The two canvases alternate, bounding retained memory.
      const canvas = experimental ? nextCanvas() : canvasRef.current
      if (canvas.width !== w) canvas.width = w
      if (canvas.height !== h) canvas.height = h
      const ctx2d = canvas.getContext('2d', { willReadFrequently: true })
      const frameId = vid.currentTime
      ctx2d.drawImage(vid, 0, 0)
      // Small frame for corner detection — GPU-accelerated drawImage to 50% size.
      const sw = Math.round(w / 2), sh = Math.round(h / 2)
      const { ctx: smallCtx } = getSmallFrameCanvas(sw, sh)
      smallCtx.drawImage(vid, 0, 0, sw, sh)
      const smallImageData = smallCtx.getImageData(0, 0, sw, sh)
      const getFullImageData = () => ctx2d.getImageData(0, 0, w, h)
      return { getFullImageData, w, h, smallImageData, sw, sh, frameId }
    }
  }, [isNative, experimental, nextCanvas, cameraX])

  const scanSingleFrame = useCallback(async ({ cornersOnly = false, allowedSets = null, prefetched = null, broadBudget = null, contourRetry = false, previousRead = null } = {}) => {
    // The auto-scan probe hands over its frame + detected corners so the
    // first sample skips a capture (native captureSample costs ~250 ms) and
    // a detection pass.
    // Per-stage wall-clock times (ms) — surfaced in the per-scan console
    // line so slow sessions can be attributed to a stage, not guessed at.
    // `rounds` counts crop variants actually taken to the matcher — the depth
    // the escalation ladder reached. Without it a slow scan cannot be split
    // into "one slow round" and "twenty rounds", which is exactly the question
    // the ceiling-bound shouldExpand() above raises.
    const timing = { capture: 0, detect: 0, warp: 0, hash: 0, match: 0, rounds: 0 }
    let getFullImageData, w, h, sw, sh, cornersSmall, frameId
    if (prefetched) {
      ({ getFullImageData, w, h, sw, sh, frameId } = prefetched)
      cornersSmall = prefetched.corners
    } else {
      let t0 = performance.now()
      const frame = await captureFrame()
      timing.capture = performance.now() - t0
      if (!frame) return { status: 'error', stage: 'no frame', best: null, second: null, candidateCount: 0, totalCount: 0, timing }
      ;({ getFullImageData, w, h, sw, sh, frameId } = frame)
      // Corner detection runs in the vision worker on the pre-downscaled
      // (sw×sh) frame. Scale corners back to full-res coords for the warp.
      t0 = performance.now()
      if (cameraX) {
        cornersSmall = frame.detection.corners
        timing.method = frame.detection.method
        if (!cornersSmall) {
          const found = await locateWithJs(frame, image => visionClient.inspect(image, { mode: 'dual' }))
          if (found?.detection) {
            cornersSmall = found.detection.corners
            getFullImageData = found.getFullImageData
            frameId = found.frameId
            timing.method = found.detection.method
          } else if (found) timing.method += ` js-fallback miss js=${found.ms}ms`
        }
      } else if (experimental && !contourRetry) {
        const detection = await visionClient.inspect(frame.smallImageData, { mode })
        cornersSmall = detection.corners
        timing.method = detection.method + (detection.corners ? ` q=${detection.quality} clipped=${detection.clipped}% ${w}x${h}` : '')
      } else {
        cornersSmall = await visionClient.detect(frame.smallImageData)
        if (contourRetry) timing.method = cornersSmall ? 'contour-retry' : 'contour-miss'
      }
      timing.detect = performance.now() - t0
    }
    const scaleX = w / sw, scaleY = h / sh
    const corners = cornersSmall?.map(p => ({ x: p.x * scaleX, y: p.y * scaleY })) ?? null

    let best = null, second = null
    let bestStats = { candidateCount: 0, totalCount: databaseService.cardCount }
    let bestVariant = null, bestSource = corners ? 'corners' : 'no corners'
    let bestGap = 0
    // First usable upright hash set of this frame — the multi-frame fusion
    // input. First-variant-first keeps the crop consistent across frames.
    let primaryHashes = null

    // `diffGap` (distance to the first DIFFERENT-NAME candidate) is the
    // confidence gap — the raw runner-up is usually a same-art reprint of the
    // same card at gap ~0, which must not block early exit.
    const updateBest = (candidate, runnerUp, diffGap, candidateCount, totalCount, variant, sourceLabel, fallback) => {
      if (!candidate) return false
      const gap = diffGap ?? (runnerUp ? runnerUp.distance - candidate.distance : 256)
      if (!best || candidate.distance < best.distance) {
        best = candidate; second = runnerUp
        bestStats = { candidateCount, totalCount }
        bestVariant = variant; bestSource = fallback ? `${sourceLabel}:${fallback}` : sourceLabel; bestGap = gap
      }
      return isDecisiveCandidate(best, bestGap)
    }

    // Keep escalating while what we have cannot be accepted. This used to
    // compare against MATCH_THRESHOLD (122), which was never retuned when
    // MATCH_ACCEPT_CEILING dropped to 93: a candidate at 99 with a clean gap
    // stopped the ladder dead — no further crop variants, no 180° pass, no
    // reticle — and was then rejected by the ceiling. The scan was declining
    // to look any further at a guaranteed miss. Device log 2026-08-08 shows
    // six of them on one stationary card, each a single frame at `1:9x/8+`.
    // Hits are unaffected: a candidate at or under the ceiling with a real gap
    // exits exactly as early as before.
    const shouldExpand = () => !best || best.distance > MATCH_ACCEPT_CEILING || bestGap < MATCH_MIN_GAP
    // The 6 marginal crops are the expensive tier and stay on the old, looser
    // threshold on purpose: widening this one too would put a true miss back
    // near the ~1.6 s worst case that the device tuning bought down. Revisit
    // only with a device log that shows the cheap tier above still missing.
    const shouldTryMarginalVariants = () => !best || best.distance > MATCH_STRONG_THRESHOLD || bestGap < MATCH_MIN_GAP
    const matchOpts = {
      allowedSets,
      allowSetFallback: !!allowedSets?.size,
      broadFallbackOnWeak: true,
      weakDistance: MATCH_THRESHOLD,
      // Do not skip the foil query on a score the final gate will reject.
      // Keep the expensive full-pack fallback on its separate budget.
      variantExitDistance: experimental ? MATCH_ACCEPT_CEILING : MATCH_THRESHOLD,
      weakGap: MATCH_MIN_GAP,
    }
    // Spend from the per-attempt budget. Consumed on every call that is ALLOWED
    // a broad re-rank, not only ones where it fires — the point is to bound the
    // worst case, and a call that stayed cheap exits the ladder early anyway.
    const takeBroad = () => {
      if (!broadBudget) return true            // no budget passed → previous behaviour
      if (broadBudget.remaining <= 0) return false
      broadBudget.remaining--
      return true
    }

    // Hash a batch of crop variants in the vision worker, then rank each
    // against the match worker, stopping early on a decisive match. The
    // whole-card hash (one per orientation) and the v8 tile hashes ride along
    // as extra signals — matchCore ignores whichever the loaded pack lacks.
    const packTileGrid = databaseService.tileGrid
    const tryMatch = async (rot180, sourceLabel, variants) => {
      let t0 = performance.now()
      const { results: hashSets, fullHash } = await visionClient.hashVariants(variants, {
        rot180, tileGrid: packTileGrid, sleeve: experimental && variants === FAST_PRIMARY_VARIANTS,
      })
      timing.hash += performance.now() - t0
      // The closest candidate this batch saw: the orientation choice below
      // compares one crop each way.
      let closest = Infinity
      for (let i = 0; i < variants.length && i < hashSets.length; i++) {
        const hs = hashSets[i]
        if (!hs?.hash) continue
        if (!rot180 && !primaryHashes) {
          primaryHashes = {
            hash: hs.hash,
            colorHash: hs.colorHash ?? null,
            fullHash: fullHash ?? null,
            tileHashes: hs.tileHashes ?? null,
          }
        }
        // Batch standard + foil + dark into one match-worker round-trip.
        const queries = [
          { hash: hs.hash, label: 'standard' },
          ...(hs.sleeveHash ? [{ hash: hs.sleeveHash, label: 'sleeve' }] : []),
          ...(hs.foilHash ? [{ hash: hs.foilHash, label: 'foil' }] : []),
          ...(hs.darkHash ? [{ hash: hs.darkHash, label: 'dark' }] : []),
        ]
        const opts = {
          ...matchOpts,
          broadFallbackOnWeak: takeBroad(),
          ...(hs.tileHashes ? { tileQuery: hs.tileHashes } : {}),
        }
        t0 = performance.now()
        const { best: c, second: r, diffGap, candidateCount, totalCount, fallback, bestLabel } =
          await databaseService.findBestTwoWithStatsAsyncAll(queries, hs.colorHash ?? null, fullHash, opts)
        timing.match += performance.now() - t0
        timing.rounds++
        if (c) closest = Math.min(closest, c.distance)
        const label = bestLabel && bestLabel !== 'standard' ? `${sourceLabel}+${bestLabel}` : sourceLabel
        if (updateBest(c, r, diffGap, candidateCount, totalCount, variants[i], label, fallback)) return closest
      }
      return closest
    }

    // Run the standard variant-expansion ladder against the worker's current
    // card (set by loadWarped / loadReticle below).
    const runLadder = async (sourceLabel, afterFirst) => {
      const upright = await tryMatch(false, sourceLabel, FAST_PRIMARY_VARIANTS)
      afterFirst?.()
      // Experimental engines: one crop each way up, then the main crops of
      // the closer orientation, then of the other, and the six marginal crops
      // only for whichever came closer. A miss used to spend all ten crops
      // upright and all ten again upside down (60 rounds over three frames,
      // ~2 s on APK 897); this spends at most fourteen a frame. Both main
      // sets stay: with a dark mat or a steep tilt the right orientation's
      // first crop is not always the closer one.
      if (experimental) {
        if (!shouldExpand()) return
        const flipped = await tryMatch(true, `${sourceLabel}+rot180`, FAST_PRIMARY_VARIANTS)
        if (!shouldExpand()) return
        const label = rot180 => rot180 ? `${sourceLabel}+rot180` : sourceLabel
        const first = flipped < upright
        const near = await tryMatch(first, label(first), PRIMARY_CROP_VARIANTS.slice(1))
        if (!shouldExpand()) return
        const far = await tryMatch(!first, label(!first), PRIMARY_CROP_VARIANTS.slice(1))
        const uprightBest = Math.min(upright, first ? far : near)
        const flippedBest = Math.min(flipped, first ? near : far)
        const closer = flippedBest < uprightBest
        if (shouldTryMarginalVariants()) await tryMatch(closer, label(closer), MARGINAL_CROP_VARIANTS)
        return
      }
      if (shouldExpand()) await tryMatch(false, sourceLabel, PRIMARY_CROP_VARIANTS.slice(1))
      if (shouldTryMarginalVariants()) await tryMatch(false, sourceLabel, MARGINAL_CROP_VARIANTS)
      // 180° rotation fallback — cards held upside-down on a table are common.
      // Only runs when the upright pass didn't produce a decisive match.
      if (shouldExpand()) {
        await tryMatch(true, `${sourceLabel}+rot180`, FAST_PRIMARY_VARIANTS)
        if (shouldExpand()) await tryMatch(true, `${sourceLabel}+rot180`, PRIMARY_CROP_VARIANTS.slice(1))
        if (shouldTryMarginalVariants()) await tryMatch(true, `${sourceLabel}+rot180`, MARGINAL_CROP_VARIANTS)
      }
    }

    const reader = localReader.current
    const readStrip = gray => reader ? reader.readGray(gray) : readCollector(gray)
    let collectorTask = null, titleCrop = null, collectorCrop = null, stripSource = ''
    let cardLoaded = false
    if (corners) {
      const tw = performance.now()
      const image = await getFullImageData()
      if (!image) return { status: 'notfound', stage: 'expired', timing }
      if (cameraX) timing.capture += performance.now() - tw
      const warpStart = performance.now()
      // CameraX on APK 900+ also hands over the collector strip cut from the
      // full analysis frame, resampled once instead of after the 640x896
      // crop and its JPEG. Prefer it; the crop's strip stays the fallback.
      const nativeStrip = cameraX && dual ? normalizeStrip(image.nativeStrip) : null
      if (cameraX && image.nativeTiming) timing.method = [timing.method, image.nativeTiming].filter(Boolean).join(' ')
      const { ok, strip: cropStrip, title } = await visionClient.loadWarped(image, cameraX ? cropCorners(image) : corners, dual, !!previousRead)
      titleCrop = title
      timing.warp += performance.now() - (cameraX ? warpStart : tw)
      // Run text recognition concurrently with the match worker. No
      // photo or text is kept between attempts or put into the scan log.
      // It starts after the first crop: when that crop already decides the
      // card and no other printing shares its illustration, the collector
      // number has no printing left to choose, so it is not read at all.
      const strip = nativeStrip ?? cropStrip
      const startRead = () => {
        if (!strip || collectorTask) return
        if (isDecisiveCandidate(best, bestGap) && !databaseService.hasReprints(best)) {
          collectorTask = Promise.resolve({ status: 'skipped', ms: 0 })
          return
        }
        collectorCrop = strip
        // APK 905+: Android started reading this strip when it cut the crop,
        // so the answer is usually ready by now. A failed early read falls
        // back to sending the strip as before.
        const early = nativeStrip && !reader ? image.earlyRead : null
        collectorTask = early
          ? early().then(r => r.status === 'read' || r.status === 'empty' ? r : readStrip(strip))
          : readStrip(strip)
        stripSource = early ? 'native-early ' : nativeStrip ? 'native-strip ' : cameraX ? 'crop-strip ' : ''
      }
      if (ok) { cardLoaded = true; await runLadder('corners', dual ? startRead : null) }
      if (dual) startRead()
    }
    // Never verify text with an unrelated reticle crop.
    const warpHashes = primaryHashes
    // Reticle fallback: blind-crop the center of the frame. Useful for manual scan
    // when edge detection misses the card, but disabled in auto-scan (cornersOnly) to
    // prevent false positives from incidental objects in the reticle zone.
    if (!cameraX && !cornersOnly && shouldExpand()) {
      const tw = performance.now()
      const loaded = await visionClient.loadReticle(getFullImageData(), window.innerWidth, window.innerHeight)
      timing.warp += performance.now() - tw
      if (loaded) { cardLoaded = true; await runLadder('reticle') }
    }

    let reading = null
    if (dual) {
      let ocr = await collectorTask
      let key = parseCollector(ocr?.text)
      let retryMs = null
      // A focused crop is a replacement reading of this same frame. Never
      // count it as another vote or delay a decisive artwork result.
      if (!key && (ocr?.status === 'read' || ocr?.status === 'empty') && !isDecisiveCandidate(best, bestGap)) {
        const focused = focusCollector(collectorCrop)
        if (focused) {
          retryMs = ocr.ms
          ocr = await readStrip(focused)
          key = parseCollector(ocr.text)
        }
      }
      const found = key && databaseService.lookupCollector(key, warpHashes)
      const status = !key ? (ocr?.status === 'read' ? 'unparsed' : ocr?.status ?? 'no-strip') :
        !databaseService.isFullyLoaded ? 'pack-loading' :
        !found ? 'unknown' : key.set + '/' + key.number + ' visual=' + found.score.toFixed(3)
      const attempt = retryMs === null ? '' : 'focus+' + retryMs + 'ms '
      timing.ocr = (reader ? 'local ' : 'native ') + stripSource + attempt + status + '@' + (ocr?.ms ?? 0) + 'ms' +
        (ocr?.ml != null ? ' ml=' + ocr.ml + 'ms' : '')
      // A reading that did not parse or resolve: log its masked layout only.
      if ((!key && ocr?.status === 'read') || (key && databaseService.isFullyLoaded && !found)) {
        timing.ocr += ' shape="' + textShape(ocr.text) + '"'
      }
      if (found && retryMs !== null && !visuallySupported(found)) timing.ocr += ' ignored'
      // A reading that names a different card than a clear artwork match, and
      // whose own verifier score says the photo does not look like that card,
      // is a misread digit, not a competing printing (APK 904: Currency
      // Converter frc/55 read as frc/56 at visual 0.000, against art 45/54).
      // Letting it stand turned a sure hit into a "name conflict" miss. A
      // conflict with a borderline art match, or a reading that does look
      // like the photo, still abstains as before.
      else if (found && best && found.card.name !== best.name && found.score < CONFLICT_VISUAL_FLOOR &&
          best.distance <= CONFLICT_ART_DISTANCE && bestGap >= CONFLICT_ART_GAP) timing.ocr += ' ignored'
      else if (found) {
        reading = { ...found, frameId }
        if (titleCrop && previousRead?.card.id === found.card.id && previousRead.frameId !== frameId &&
            !(best?.id === found.card.id && isDecisiveCandidate(best, bestGap)) &&
            (!visuallySupported(previousRead) || !visuallySupported(found)) && !previousRead.titleConfirmed) {
          const title = await readStrip(titleCrop)
          reading.titleConfirmed = titleMatches(title.text, found.card)
          timing.ocr += ' title=' + (reading.titleConfirmed ? 'yes' : 'no') + '@' + title.ms + 'ms'
        }
      }
    }

    if (!best) return { reading, status: 'notfound', stage: 'no candidate', best: null, second: null, candidateCount: bestStats.candidateCount, totalCount: bestStats.totalCount, source: bestSource, cardLoaded, primaryHashes, timing }

    const gap = bestGap   // different-name gap, maintained by updateBest
    const sameNameCluster = !!(best?.name && second?.name && normalizeName(best.name) === normalizeName(second.name))
    // A collector reading of this same frame that the verifier backs and that
    // names the artwork's own best card settles a small different-name gap:
    // a lookalike would need the misread number to land on exactly that card.
    // APK 904 spent three frames and 29 crops on Prairie Stream at 40/7 with
    // frc/79 already read at visual 1.000 on the first frame.
    const collectorConfirmed = isCollectorConfirmed(best, reading)
    return {
      status: best.distance <= (experimental ? MATCH_ACCEPT_CEILING : MATCH_THRESHOLD) &&
        (gap >= MATCH_MIN_GAP || sameNameCluster || collectorConfirmed) ? 'found' : 'notfound',
      stage: `dist ${best.distance}, gap ${gap}`,
      best, second, gap, sameNameCluster, collectorConfirmed, reading,
      candidateCount: bestStats.candidateCount, totalCount: bestStats.totalCount,
      variant: bestVariant, source: bestSource, cardLoaded, primaryHashes, timing,
    }
  }, [captureFrame, experimental, mode, dual, cameraX])


  // `options.prefetched` comes from the auto-scan probe (frame + corners for
  // the first sample). The manual button passes a click event — ignored.
  const handleScan = useCallback(async (options) => {
    // scanningRef, never the `scanning` state: the ref is set synchronously
    // below, while the state only lands after React flushes. A manual tap in
    // that window would otherwise start a SECOND scan concurrently with the
    // auto-scan one — and both drive the vision worker's single current-card
    // slot, so one frame's hashes would be matched against the other's warp.
    // Keeping `scanning` out of this callback's deps also keeps its identity
    // stable across a scan; see the auto-scan effect for why that matters.
    if (!isReady || scanningRef.current || !mountedRef.current) return
    const prefetched = options?.prefetched ?? null
    scanningRef.current = true  // block detection loop before any async work
    setScanning(true)
    const scanStart = Date.now()
    try {
      const newestPrinting = (art, sets) => databaseService.newestPrinting(art, sets)
      const votes = new Map()
      const reads = []
      let bestObserved = null, bestObservedGap = null
      let bestObservedCandidates = null, bestObservedVariant = null
      let bestObservedSource = null, bestObservedSameNameCluster = false
      let anyCardLoaded = false
      const fusionFrames = []
      const frameSummaries = []
      const frameTimings = []
      let fusionMs = 0
      const isAutoScan = autoScanRef.current
      const allowedSets = lockSet && lockedSets.size > 0
        ? new Set([...lockedSets].map(code => String(code).toLowerCase()))
        : null

      // One budget for the whole attempt, shared across all stability samples —
      // three frames of the same card produce near-identical hashes, so a broad
      // re-rank that failed on frame 1 has no new information on frame 3.
      const broadBudget = { remaining: BROAD_BUDGET_PER_SCAN }

      for (let i = 0; i < STABILITY_SAMPLES; i++) {
        const result = await scanSingleFrame({
          cornersOnly: isAutoScan,
          allowedSets,
          prefetched: i === 0 ? prefetched : null,
          // An edge fit can be plausible but biased (e.g. the sleeve rim).
          // Give the original contour pipeline an independent second look.
          previousRead: reads.at(-1),
          contourRetry: experimental && i === 1,
          broadBudget,
        })
        if (result.reading) reads.push(result.reading)
        anyCardLoaded ||= !!result.cardLoaded
        if (result.timing) frameTimings.push(result.timing)
        if (result.primaryHashes) fusionFrames.push(result.primaryHashes)
        // Experimental engines also log each frame's crop rounds, time and
        // winning crop source, so a log shows whether a fresh frame did
        // better than spending more crops and rotations on the previous one.
        const t = result.timing
        const spent = experimental && t
          ? `(r${t.rounds},${Math.round(t.capture + t.detect + t.warp + t.hash + t.match)}ms${result.source ? ',' + result.source : ''})`
          : ''
        frameSummaries.push((result.best ? `${i+1}:${result.best.distance}/${result.gap??'?'}` : `${i+1}:${result.stage}`) + spent)
        if (result.best && (!bestObserved || result.best.distance < bestObserved.distance)) {
          bestObserved = result.best
          // The DIFFERENT-NAME gap the pipeline already computed, not the raw
          // runner-up distance. matchCore returns diffGap precisely because a
          // same-art reprint sits at raw gap ~0, and recomputing it from
          // `second` here handed the acceptance gate a gap of roughly zero on
          // every reprinted card — which forced acceptance down the no-gap
          // sameNameCluster branch, the one that let "Sentinel's Eyes" in at
          // distance 104.
          bestObservedGap = result.gap ?? 0
          bestObservedCandidates = result.candidateCount
          bestObservedVariant = result.variant
          bestObservedSource = result.source
          bestObservedSameNameCluster = !!result.sameNameCluster
        }
        if (result.status === 'found' && result.best) {
          // Gap and cluster travel WITH the candidate. They used to be read off
          // bestObserved while `best` came from the vote, so the gate could
          // judge one card using another card's evidence whenever the most-voted
          // and the lowest-distance candidates differed.
          const prev = votes.get(result.best.id)
          const closer = !prev || result.best.distance < prev.best.distance
          votes.set(result.best.id, {
            count: (prev?.count ?? 0) + 1,
            best: closer ? result.best : prev.best,
            gap: closer ? (result.gap ?? 0) : prev.gap,
            sameNameCluster: closer ? !!result.sameNameCluster : prev.sameNameCluster,
            collectorConfirmed: !!prev?.collectorConfirmed || !!result.collectorConfirmed,
          })
        }
        const stableVote = getStableVote(votes)
        // Two independent, corroborated collector reads can end a miss
        // without running the remaining frames. Do not ignore a competing vote.
        if (dual && !stableVote && reads.length >= 2 && decideDual(null, reads, allowedSets).match) break
        const decisive = isDecisiveCandidate(result.best, result.gap ?? 0) || !!result.collectorConfirmed
        if (stableVote?.count >= STABILITY_REQUIRED || decisive) {
          const needsRead = dual && reads.length &&
            decideDual(stableVote?.best ?? result.best, reads, allowedSets, newestPrinting).reason === 'unconfirmed collector'
          if (!needsRead) break
        }
        if (i < STABILITY_SAMPLES - 1) await sleep(SAMPLE_DELAY_MS)
      }

      const stableVote = getStableVote(votes)
      // One candidate, judged on its own evidence. The voted candidate carries
      // the gap and cluster flag of the frame that produced it; only when no
      // frame reached "found" does the gate fall back to the best observed.
      const candidate = stableVote ?? {
        best: bestObserved,
        gap: bestObservedGap ?? 0,
        sameNameCluster: bestObservedSameNameCluster,
      }
      const acceptance = shouldAcceptMatch({
        best: candidate.best,
        gap: candidate.gap ?? 0,
        stableCount: stableVote?.count ?? 0,
        sameNameCluster: !!candidate.sameNameCluster,
        collectorConfirmed: !!candidate.collectorConfirmed,
      })
      let match = acceptance.accepted ? candidate.best : null

      // Multi-frame fusion rescue: no single frame passed the gates, but a
      // per-bit majority vote across the sampled frames often reconstructs a
      // clean hash out of glare-corrupted captures. One extra match, judged
      // by the same distance/gap/cluster gates as a normal frame.
      if (!match && fusionFrames.length >= 2) {
        const fusionStart = performance.now()
        const fused = fuseFrameHashes(fusionFrames)
        if (fused) {
          const fusedOpts = {
            allowedSets,
            allowSetFallback: !!allowedSets?.size,
            broadFallbackOnWeak: true,
            weakDistance: MATCH_THRESHOLD,
            weakGap: MATCH_MIN_GAP,
            ...(fused.tileHashes ? { tileQuery: fused.tileHashes } : {}),
          }
          const fusedResult = await databaseService.findBestTwoWithStatsAsyncAll(
            [{ hash: fused.hash, label: 'fused' }], fused.colorHash, fused.fullHash, fusedOpts,
          ).catch(() => null)
          if (fusedResult?.best) {
            const fusedGap = fusedResult.diffGap ?? 0
            const fusedCluster = !!(fusedResult.second?.name &&
              normalizeName(fusedResult.best.name) === normalizeName(fusedResult.second.name))
            // Judged by the SAME gate as a normal frame — MATCH_ACCEPT_CEILING
            // included. This used to inline the distance/gap/cluster test and
            // so let the rescue accept anything up to MATCH_THRESHOLD (122),
            // straight through the 97-105 band where every match ever logged
            // was wrong. The fused hash is a majority vote over the sampled
            // frames, so it votes with their count.
            const fusedAcceptance = shouldAcceptMatch({
              best: fusedResult.best,
              gap: fusedGap,
              stableCount: fusionFrames.length,
              sameNameCluster: fusedCluster,
            })
            if (fusedAcceptance.accepted) {
              match = fusedResult.best
              bestObservedSource = `fused×${fusionFrames.length}`
              if (!bestObserved || fusedResult.best.distance < bestObserved.distance) {
                bestObserved = fusedResult.best
                bestObservedGap = fusedGap
              }
            }
          }
        }
        fusionMs = performance.now() - fusionStart
      }

      const decision = dual ? decideDual(match, reads, allowedSets, newestPrinting) : null
      if (decision) {
        match = decision.match
        if (match && decision.reason !== 'art' && decision.reason !== 'agreement') {
          bestObservedSource = decision.reason
        }
      }
      if (!mountedRef.current) return

      if (DEBUG && mountedRef.current) {
        setDebugInfo({
          dist: bestObserved?.distance ?? '-',
          gap:  bestObservedGap ?? '-',
          src:  bestObservedSource ?? '-',
          variant: bestObservedVariant ?? '-',
          votes: stableVote?.count ?? 0,
          cands: bestObservedCandidates ?? '-',
          total: databaseService.cardCount,
          decision: acceptance.reason,
          name: match?.name ?? bestObserved?.name ?? '',
        })
      }

      const elapsed = Date.now() - scanStart

      // Same name+foil as the last accepted scan means the card is still
      // sitting in frame — a silent no-op, not a new match. See autoScanGuard.js
      // for why the signature is name-only and why a MISS must not re-arm it.
      // The probe loop (card gone) and "Next Card" are what release the guard.
      const autoScanSignature = match ? getAutoScanCardSignature(match, preferFoil) : null
      const isDuplicate = isAutoScanDuplicate({
        isAutoScan, signature: autoScanSignature, remembered: lastAutoScanSignatureRef.current,
      })
      lastAutoScanSignatureRef.current = nextRememberedSignature({
        isAutoScan, signature: autoScanSignature, remembered: lastAutoScanSignatureRef.current,
      })

      // One compact line per scan attempt, always on: per-stage wall-clock
      // breakdown. This is what "scans got slow" reports are diagnosed from —
      // stage sums < elapsed means worker queueing / inter-frame delays.
      {
        const stage = frameTimings.reduce(
          (acc, t) => { for (const k in acc) acc[k] += t[k] || 0; return acc },
          { capture: 0, detect: 0, warp: 0, hash: 0, match: 0, rounds: 0 },
        )
        const r = Math.round
        // Drain the probe accumulator: these are the probes that led up to THIS
        // scan, and the next scan should start from zero.
        const probeStats = { ...probeStatsRef.current }
        probeStatsRef.current = {
          count: 0, capMs: 0, detMs: 0, quads: 0, fulls: 0, maxStable: 0,
          maxDcx: 0, maxDarea: 0, lastEmit: performance.now(),
        }
        const line =
          // On a miss, name the candidate that was refused. Without it a ceiling
          // rejection is unattributable: "95 > 90" cannot distinguish the gate
          // correctly blocking a wrong card from it squeezing out a real one,
          // which is exactly the evidence needed to tune MATCH_ACCEPT_CEILING.
          `[scan] ${engine} ${elapsed}ms ${match
            ? `hit "${match.name}"${isDuplicate ? ' (dup)' : ''}`
            : `miss (${decision?.reason ?? acceptance.reason})${bestObserved ? ` rejected "${bestObserved.name}"` : ''}`}` +
          (prefetched?.firstSeen ? ` | first probe to decision ${r(performance.now() - prefetched.firstSeen)}ms` : '') +
          (match ? ` | print ${match.setCode}/${match.collNum}` : '') +
          ` | frames ${frameSummaries.join(' ')}` +
          (experimental ? ` | detector ${[prefetched?.detail, ...frameTimings.map(t => t.method)].filter(Boolean).join(',')}` : '') +
          ` | cap ${r(stage.capture)} det ${r(stage.detect)} warp ${r(stage.warp)} hash ${r(stage.hash)} match ${r(stage.match)}` +
          (dual ? ` | OCR ${frameTimings.map(t => t.ocr ?? '-').join(',')} | dual ${decision.reason}` : '') +
          ` | ladder ${stage.rounds}` +
          (fusionMs ? ` | fusion ${r(fusionMs)}` : '') +
          ` | src ${bestObservedSource ?? '-'}` +
          ` | broad ${BROAD_BUDGET_PER_SCAN - broadBudget.remaining}/${BROAD_BUDGET_PER_SCAN}` +
          (probeStats.count
            ? ` | probe ×${probeStats.count} cap ${r(probeStats.capMs)} det ${r(probeStats.detMs)}` +
              ` drift ${r(probeStats.maxDcx)}px` + (probeStats.deferred ? ` deferred ${probeStats.deferred}` : '')
            : '') +
          ` | mode ${isAutoScan ? 'auto' : 'manual'} | pack ${databaseService.cardCount}`
        console.info(line)
        // Same string into the in-app buffer so the copied log and the console
        // can never disagree. Admin-only surface; see the settings panel.
        pushScanLog(line)
      }

      if (!match) {
        sessionStatsRef.current.attempts++
        sessionStatsRef.current.totalMs += elapsed
        sessionStatsRef.current.missMs += elapsed
        setSessionStatsDisplay({ ...sessionStatsRef.current })
        return 'miss'
      }

      // Unmoved card re-matched: no stats, no haptic, no callback — the probe
      // loop just slows its re-checks until the card changes.
      if (isDuplicate) return 'duplicate'

      sessionStatsRef.current.attempts++
      sessionStatsRef.current.hits++
      sessionStatsRef.current.totalMs += elapsed
      sessionStatsRef.current.hitMs += elapsed
      setSessionStatsDisplay({ ...sessionStatsRef.current })
      addToPending(match, { foil: preferFoil })
      // In manual mode, close any open overlay — result shows in the bottom bar only
      if (!isAutoScan && basketTgl.on) basketTgl.hide()
      try { await Haptics.impact({ style: ImpactStyle.Medium }) } catch {}
      onMatch?.(match)
      return 'added'
    } catch (e) {
      pushScanLog('[scan] ' + engine + ' error ' + e.name)
      if (DEBUG && mountedRef.current) setDebugInfo(d => ({ ...(d||{}), decision: `error: ${e.message}` }))
    } finally {
      scanningRef.current = false
      if (mountedRef.current) setScanning(false)
    }
  }, [isReady, scanSingleFrame, addToPending, onMatch, lockSet, lockedSets, preferFoil, engine, experimental, dual])

  // Manual override for the auto-scan duplicate guard: clears the remembered
  // name+foil so the next match is never treated as a repeat, even if it's the
  // same name as what was just scanned (e.g. moving on to a different-set
  // basic land instead of rescanning the one still in frame).
  const resetAutoScanGuard = useCallback(() => {
    lastAutoScanSignatureRef.current = null
    duplicateHoldUntilRef.current = 0
    Haptics.impact({ style: ImpactStyle.Light }).catch(() => {})
  }, [])

  // ── Auto-scan loop ────────────────────────────────────────────────────────
  // Continuous cheap corner probe: a single-pass detection on the half-res
  // frame (~10 Hz, in the vision worker) that fires a full multi-pass scan
  // only once a card-like quad holds still for AUTOSCAN_PROBE_STABLE probes.
  // An empty table costs one quick probe per tick — no full-ladder scans, no fixed
  // miss cooldowns. Pauses automatically when any overlay is open.
  // Must be defined after handleScan (useCallback const — TDZ applies).
  //
  // handleScan is a dependency, so anything that changes ITS identity restarts
  // this whole effect: the probe timer, the rAF tracking loop, and every local
  // below. While `scanning` was one of its deps that happened TWICE PER SCAN —
  // the cleanup nulls probeTargetRef/displayQuadRef and drops trackLocked, so
  // the lock-on frame was being destroyed and rebuilt around every scan (the
  // "flashes green then red" report), and lastSig/stableCount/missStreak reset
  // each time, which is why probe stability could never accumulate. Keep
  // handleScan stable, and keep the props from Scanner.jsx stable with it.
  useEffect(() => {
    if (!autoScan || autoScanPaused || !isReady) return undefined
    if (addFlowOpen || basketExpanded || manualSearchOpen || settingsOpen || setPickerOpen || printingPickerFor !== null) return undefined

    let cancelled = false
    let timer = null
    let lastSig = null
    let stableCount = 0
    let missStreak = 0
    let tracked = null
    let pending = null
    let firstSeen = 0
    let lastThumb = null
    let probeThumb = null
    let lastVideoTime = -1
    let lastDetection = null
    // CameraX's JS fallback (cameraXFallback.js): native misses in a row,
    // JS misses in a row, and whether the JS finder holds the card now.
    const js = { nativeMisses: 0, jsMisses: 0, jsActive: false }
    // When the current run of quad-less probes began (0 = a quad is showing).
    let quadLostSince = 0

    // Publish the probe's latest sighting; the rAF loop below does the drawing.
    const showQuad = (quad) => {
      probeTargetRef.current = quad
        ? { quad, lastSeenTs: performance.now() }
        : { quad: null, lastSeenTs: probeTargetRef.current?.lastSeenTs ?? 0 }
    }

    // Tracking-frame animator: every display frame, ease the drawn quad toward
    // the latest detection (exponential smoothing) and write the SVG path
    // directly — no React re-render. The frame survives detection dropouts for
    // TRACK_GRACE_MS and holds steady while a scan is in flight (probing is
    // paused then, so the target can't refresh).
    let raf = 0
    let lastRafTs = 0
    const stepTrack = (ts) => {
      if (cancelled) return
      const dt = lastRafTs ? Math.min(ts - lastRafTs, 100) : 16
      lastRafTs = ts
      const target = probeTargetRef.current
      const disp = displayQuadRef.current
      if (target?.quad) {
        let next
        if (!disp) {
          next = target.quad.map(p => ({ ...p }))
          setTrackLocked(true)
        } else {
          const k = 1 - Math.exp(-dt / TRACK_SMOOTH_TAU_MS)
          next = disp.map((p, i) => ({
            x: p.x + (target.quad[i].x - p.x) * k,
            y: p.y + (target.quad[i].y - p.y) * k,
          }))
        }
        displayQuadRef.current = next
        trackPathRef.current?.setAttribute('d', roundedQuadPath(next, DETECT_FRAME_RADIUS))
      } else if (disp && !scanningRef.current &&
                 performance.now() - (target?.lastSeenTs ?? 0) > TRACK_GRACE_MS) {
        displayQuadRef.current = null
        setTrackLocked(false)
      }
      raf = requestAnimationFrame(stepTrack)
    }
    raf = requestAnimationFrame(stepTrack)

    const loop = async () => {
      if (cancelled) return
      let delay = cameraX || (experimental && !isNative) ? 16 : AUTOSCAN_PROBE_INTERVAL_MS
      if (scanningRef.current) pending = null
      if (!scanningRef.current) {
        try {
          // Process the latest video frame only. No queue of stale snapshots.
          if (experimental && !isNative) {
            const time = videoRef.current?.currentTime
            if (time === lastVideoTime) {
              timer = setTimeout(loop, delay)
              return
            }
            lastVideoTime = time
          }
          const probeT0 = performance.now()
          // Subsequent Dual probes already wait between captures. Keep the
          // settle delay for startup, manual scans and burst retries.
          let frame = await captureFrame({ quality: NATIVE_PROBE_QUALITY, warmProbe: mode === 'dual' && !!lastDetection })
          const probeCapMs = performance.now() - probeT0
          // Quick probe = detection pass 1 only. Once it has missed a few
          // times in a row, periodically escalate to the full multi-pass
          // detection so dark/low-contrast cards still trigger auto-scan
          // (costs ~one old-style full detection every ~270 ms while idle).
          // Full detection while we have plausibly just lost a card; back to
          // the cheap pass once the streak says the frame is simply empty.
          const quick = experimental ? cameraX || quickProbe(missStreak) : !(missStreak >= AUTOSCAN_ESCALATE_AFTER &&
                          missStreak <= AUTOSCAN_ESCALATE_MAX_MISSES &&
                          missStreak % AUTOSCAN_ESCALATE_EVERY === 0)
          const detT0 = performance.now()
          if (cancelled) return
          let detection = cameraX ? frame?.detection : experimental && frame
            ? await visionClient.inspect(frame.smallImageData, { mode, quick, previous: tracked })
            : null
          if (cameraX && frame) {
            if (detection.corners) Object.assign(js, { nativeMisses: 0, jsMisses: 0, jsActive: false })
            else js.nativeMisses++
            if (!detection.corners && shouldTryJsFallback(js)) {
              const found = await locateWithJs(frame, image => visionClient.inspect(image, { mode: 'dual' }))
              if (cancelled) return
              const ps = probeStatsRef.current
              if (found) ps.js = (ps.js ?? 0) + 1
              if (found?.detection) {
                ps.jsHits = (ps.jsHits ?? 0) + 1
                Object.assign(js, { jsMisses: 0, jsActive: true })
                detection = found.detection
                frame = { ...frame, frameId: found.frameId, getFullImageData: found.getFullImageData }
              } else if (found) Object.assign(js, { jsMisses: js.jsMisses + 1, jsActive: false })
            }
          }
          const corners = detection ? detection.corners :
            frame ? await visionClient.detect(frame.smallImageData, { quick }) : null
          if (cancelled) return
          if (scanningRef.current) {
            pending = null
            timer = setTimeout(loop, delay)
            return
          }
          tracked = corners
          lastDetection = detection?.method
          // Accumulated until the next scan consumes it, so the [scan] line can
          // attribute time spent waiting for the probe loop rather than scanning.
          probeStatsRef.current.count++
          probeStatsRef.current.capMs += probeCapMs
          probeStatsRef.current.detMs += performance.now() - detT0
          if (corners) probeStatsRef.current.quads++
          if (!quick) probeStatsRef.current.fulls++
          if (corners) {
            missStreak = 0
            quadLostSince = 0
            const sig = quadSig(corners)
            const stable = quadSigRoughlyEqual(sig, lastSig, AUTOSCAN_PROBE_EPS_PX, AUTOSCAN_PROBE_AREA_TOL)
            // Record WHY stability failed: a quad found on every probe but
            // moving >AUTOSCAN_PROBE_EPS_PX between them can never trigger a
            // scan, and that is indistinguishable from "no quad" without this.
            if (lastSig) {
              const ps = probeStatsRef.current
              ps.maxDcx = Math.max(ps.maxDcx, Math.hypot(sig.cx - lastSig.cx, sig.cy - lastSig.cy))
              ps.maxDarea = Math.max(ps.maxDarea, Math.abs(sig.area - lastSig.area) / Math.max(1, lastSig.area))
            }
            const defer = mode === 'dual' && needsConfirmation(detection, probeThumb, stable)
            probeThumb = detection?.thumb
            if (defer) {
              pending = null
              const ps = probeStatsRef.current
              ps.deferred = (ps.deferred ?? 0) + 1
              showQuad(null)
            } else {
              showQuad(mapQuadToViewport(corners, frame.sw, frame.sh))
            }
            stableCount = defer ? 0 : stable ? stableCount + 1 : 1
            probeStatsRef.current.maxStable = Math.max(probeStatsRef.current.maxStable, stableCount)
            const changed = experimental && !sameArtwork(lastThumb, detection.thumb)
            if (changed || (!stable && !dual)) duplicateHoldUntilRef.current = 0
            lastSig = sig
            if (stableCount >= AUTOSCAN_PROBE_STABLE) {
              if (Date.now() < duplicateHoldUntilRef.current) {
                // Same card still sitting there — keep tracking, don't re-scan.
                stableCount = AUTOSCAN_PROBE_STABLE
              } else {
                const candidate = {
                  getFullImageData: frame.getFullImageData,
                  w: frame.w, h: frame.h, sw: frame.sw, sh: frame.sh, frameId: frame.frameId, corners,
                  detail: detection && `${detection.method} support=${detection.support}% quality=${detection.quality} clipped=${detection.clipped}% ${frame.w}x${frame.h}`,
                  quality: detection?.quality, thumb: detection?.thumb, captured: probeT0,
                }
                // Compare two consecutive views of the same card. A new
                // position or artwork invalidates the earlier capture.
                if (!pending) firstSeen = probeT0
                const chosen = cameraX || (experimental && !isNative)
                  ? chooseCapture(pending, candidate, stable, firstSeen)
                  : candidate
                if (!chosen) {
                  pending = candidate
                } else {
                  if (cameraX) chosen.firstSeen = firstSeen
                  if (experimental) chosen.detail += ' acquisition=' + Math.round(performance.now() - firstSeen) + 'ms'
                  pending = null
                  stableCount = 0
                  if (!experimental) lastSig = null
                  lastThumb = chosen.thumb
                  const outcome = await handleScan({ prefetched: chosen })
                  if (outcome === 'duplicate' || (experimental && outcome === 'added')) {
                    duplicateHoldUntilRef.current = Date.now() + AUTOSCAN_DUPLICATE_COOLDOWN_MS
                  }
                  delay = experimental ? 40 : AUTOSCAN_AFTER_SCAN_MS
                }
              }
            }
          } else {
            pending = null
            probeThumb = null
            missStreak++
            stableCount = 0
            lastSig = null
            duplicateHoldUntilRef.current = 0
            // Losing the quad for long enough is the ONE signal that the card
            // was picked up, so it is the one thing that re-arms the duplicate
            // guard. A failed scan says nothing about the card still being there.
            const now = Date.now()
            if (!quadLostSince) quadLostSince = now
            if (shouldReleaseGuard({ quadLostSince, now, graceMs: AUTOSCAN_GUARD_RELEASE_MS })) {
              lastAutoScanSignatureRef.current = null
            }
            showQuad(null)
          }
        } catch (e) {
          pending = null
          if (cameraX && !cancelled) {
            fallbackCamera(e.message)
            return
          }
          pushScanLog('[probe] ' + engine + ' error ' + e.name)
        }

        // Periodic probe report. Only fires when a scan has NOT drained the
        // accumulator, so a healthy scanning session stays quiet and a loop
        // that is spinning without ever scanning becomes visible.
        const ps = probeStatsRef.current
        const now = performance.now()
        if (!ps.lastEmit) ps.lastEmit = now
        if (ps.count > 0 && now - ps.lastEmit >= PROBE_LOG_INTERVAL_MS) {
          const r = Math.round
          const per = r((now - ps.lastEmit) / ps.count)
          pushScanLog(
            `[probe] ${engine} ×${ps.count} over ${r(now - ps.lastEmit)}ms (${per}ms/probe)` +
            ` | quad ${ps.quads}/${ps.count} (full ${ps.fulls}) stable-max ${ps.maxStable}/${AUTOSCAN_PROBE_STABLE}` +
            ` | drift ${r(ps.maxDcx)}px (limit ${AUTOSCAN_PROBE_EPS_PX})` +
            ` darea ${r(ps.maxDarea * 100)}% (limit ${r(AUTOSCAN_PROBE_AREA_TOL * 100)})` +
            (ps.deferred ? ` | deferred ${ps.deferred}` : '') +
            (ps.js ? ` | js-fallback ${ps.jsHits ?? 0}/${ps.js}` : '') +
            (lastDetection ? ` | detector ${lastDetection}` : '') +
            ` | cap ${r(ps.capMs)} det ${r(ps.detMs)}`,
          )
          probeStatsRef.current = {
            count: 0, capMs: 0, detMs: 0, quads: 0, fulls: 0, maxStable: 0,
            maxDcx: 0, maxDarea: 0, lastEmit: now,
          }
        }
      }
      if (cancelled) return
      timer = setTimeout(loop, delay)
    }

    timer = setTimeout(loop, 60)
    return () => {
      cancelled = true
      clearTimeout(timer)
      cancelAnimationFrame(raf)
      probeTargetRef.current = null
      displayQuadRef.current = null
      setTrackLocked(false)
    }
  }, [autoScan, autoScanPaused, isReady, addFlowOpen, basketExpanded, manualSearchOpen, settingsOpen, setPickerOpen, printingPickerFor, handleScan, captureFrame, experimental, mode, engine, isNative, cameraX, dual, fallbackCamera])

  // ── Derived ────────────────────────────────────────────────────────────────

  const handleFlashToggle = useCallback(() => {
    if (!flashSupported) return
    setFlashMode(current => ((current === 'torch' || current === 'on') ? 'off' : (availableFlashModes.includes('torch') ? 'torch' : 'on')))
  }, [availableFlashModes, flashSupported])

  const filteredFolders = filterDestinationFolders(addFlowFolders, {
    type: addFlowFolderType,
    search: addFlowFolderSearch,
  })
  const createFolderLabel = destinationNoun(addFlowFolderType)
  const canCreateAddFlowFolder = !!addFlowFolderSearch.trim() && !addFlowCreatingFolder
  const hasExactAddFlowMatch = hasDestinationNamed(addFlowFolders, {
    type: addFlowFolderType,
    name: addFlowFolderSearch,
  })
  const latestSetIcon = latestPending?.setCode ? getSetIcon(setIcons, latestPending.setCode) : null
  const pendingTotalQty = totalPendingQty(pendingCards)
  const showManualSearchEmpty = manualSearchOpen &&
    manualSearchQuery.trim().length >= MIN_NAME_SEARCH_LENGTH &&
    !manualSearchLoading &&
    manualSearchResults.length === 0
  const hasFoilVersion = !latestPending ? false : (
    latestPending.foil ||
    !latestPrintingData ||
    latestPrintingData?.finishes?.includes('foil') ||
    latestPrintingData?.prices?.eur_foil != null ||
    latestPrintingData?.prices?.usd_foil != null
  )
  const latestPriceMeta = latestPending && latestPrintingData
    ? getPriceWithMeta(latestPrintingData, latestPending.foil, { price_source })
    : null
  const scannedValueMeta = pendingCards.reduce((acc, card) => {
    const priceMeta = printingDataById[card.id]
      ? getPriceWithMeta(printingDataById[card.id], card.foil, { price_source })
      : null
    if (!priceMeta) return acc
    if (!acc) {
      return {
        symbol: priceMeta.symbol,
        value: priceMeta.value * (card.qty || 1),
      }
    }
    return {
      ...acc,
      value: acc.value + (priceMeta.value * (card.qty || 1)),
    }
  }, null)

  const handleClose = useCallback(() => {
    if (closing) return
    setClosing(true)
    setTimeout(() => {
      onClose?.()
    }, 220)
  }, [closing, onClose])

  const startupPhaseTitle = errorMsg
    ? 'Scanner startup failed'
    : ({
        connecting: 'Checking for the card database',
        'checking cache': 'Checking local cache',
        'downloading hashes': 'Downloading card fingerprints',
        'loading hashes': 'Loading card fingerprints',
        'network retry needed': 'Card database incomplete',
        ready: !cameraStarted ? 'Starting camera' : 'Scanner ready',
      }[hashLoadInfo?.phase] ?? (preparing ? 'Preparing scanner' : 'Scanner ready'))

  const startupPhaseBody = errorMsg
    ? errorMsg
    : ({
        connecting: 'DeckLoom is checking which card fingerprint data this device already has.',
        'checking cache': 'DeckLoom is checking whether this device already has the card fingerprint database cached locally.',
        'downloading hashes': 'First load on a device downloads the card fingerprint database. Scanning unlocks as soon as the first part arrives — the rest continues in the background.',
        'loading hashes': 'DeckLoom is loading the cached fingerprint database into memory so scans stay fast.',
        'network retry needed': 'Part of the card database could not be downloaded. You can scan with what is loaded; the missing part is retried the next time the scanner opens.',
        ready: !cameraStarted
          ? 'The card database is ready. The scanner is starting the camera feed.'
          : 'Everything is ready. Continue to open the live scanner.',
      }[hashLoadInfo?.phase] ?? 'Preparing the scanner environment.')

  // ── Render ─────────────────────────────────────────────────────────────────

  return (
    <div className={`${styles.root} ${isNative ? styles.rootNative : ''} ${closing ? styles.rootClosing : styles.rootEntering}`}>
      {!isNative && (
        <>
          <video ref={videoRef} className={styles.video} playsInline muted />
          <canvas ref={canvasRef} className={styles.hiddenCanvas} />
        </>
      )}

      <div className={`${styles.overlay} ${isNative ? styles.overlayNative : ''} ${closing ? styles.overlayClosing : styles.overlayEntering}`}>
        {/* Top bar */}
        <div className={styles.topBar}>
          <div className={styles.statusRow}>
            {errorMsg && (
              <div className={styles.statusPill}>Error: {errorMsg}</div>
            )}
            {!errorMsg && !showStartupModal && hashProgressVisible && (
              <div className={styles.statusPill}>
                {hashLoadInfo?.phase === 'network retry needed'
                  ? `Card DB partial — ${cardCount.toLocaleString()} cards`
                  : `Card DB ${hashLoadInfo?.progress ?? 0}%`}
              </div>
            )}
          </div>
          <div className={styles.controlMenu}>
            <button
              className={`${styles.menuIconBtn} ${styles.menuCloseBtn}`}
              onClick={handleClose}
              title="Close"
              aria-label="Close"
            >
              <CloseIcon size={15} />
            </button>
            <button
              className={`${styles.menuIconBtn} ${basketExpanded ? styles.menuIconBtnActive : ''}`}
              onClick={() => basketTgl.toggle()}
              title="Scanned cards"
              aria-label="Scanned cards"
            >
              <svg viewBox="0 0 24 24" className={styles.menuIcon} aria-hidden="true">
                <path d="M6 5h12M6 12h12M6 19h12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
              {pendingTotalQty > 0 && <span className={styles.menuCount}>{pendingTotalQty}</span>}
            </button>
            <button
              className={styles.menuIconBtn}
              onClick={() => {
                manualSearchRequestRef.current += 1
                setManualSearchQuery('')
                setManualSearchResults([])
                setManualSearchLoading(false)
                manualTgl.show()
              }}
              title="Manual add"
              aria-label="Manual add"
            >
              <svg viewBox="0 0 24 24" className={styles.menuIcon} aria-hidden="true">
                <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
            </button>
            <button
              className={`${styles.menuIconBtn} ${flashEnabled ? styles.menuIconBtnActive : ''}`}
              onClick={handleFlashToggle}
              title={flashSupported ? (flashEnabled ? 'Flash on' : 'Flash off') : 'Flash unavailable'}
              aria-label={flashSupported ? (flashEnabled ? 'Flash on' : 'Flash off') : 'Flash unavailable'}
              disabled={!flashSupported}
            >
              <svg viewBox="0 0 24 24" className={styles.menuIcon} aria-hidden="true">
                <path d="M13 2L6 13h5l-1 9 8-12h-5l0-8z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
              </svg>
            </button>
            <button
              className={`${styles.menuIconBtn} ${settingsOpen ? styles.menuIconBtnActive : ''}`}
              onClick={() => settingsTgl.toggle()}
              title="Scanner settings"
              aria-label="Scanner settings"
            >
              <svg viewBox="0 0 24 24" className={styles.menuIcon} aria-hidden="true">
                <path d="M12 15.5A3.5 3.5 0 0 1 8.5 12 3.5 3.5 0 0 1 12 8.5a3.5 3.5 0 0 1 3.5 3.5 3.5 3.5 0 0 1-3.5 3.5m7.43-2.92c.04-.36.07-.72.07-1.08s-.03-.73-.07-1.08l2.32-1.82c.21-.16.27-.46.13-.7l-2.2-3.81c-.13-.24-.42-.32-.66-.24l-2.74 1.1c-.57-.44-1.18-.81-1.85-1.09L14.05 2.1A.54.54 0 0 0 13.5 1.6h-3c-.27 0-.5.19-.54.46l-.41 2.89c-.67.28-1.29.65-1.85 1.09L5 4.94c-.25-.09-.53 0-.66.24L2.14 9c-.14.23-.08.53.13.7l2.32 1.82C4.53 11.27 4.5 11.63 4.5 12s.03.73.07 1.08L2.27 14.9c-.21.17-.27.47-.13.7l2.2 3.81c.13.24.41.32.66.24l2.74-1.1c.57.44 1.18.81 1.85 1.09l.41 2.9c.04.26.27.46.54.46h3c.27 0 .5-.2.54-.46l.41-2.9c.67-.28 1.28-.65 1.85-1.09l2.74 1.1c.25.08.53 0 .66-.24l2.2-3.81c.14-.23.08-.53-.13-.7l-2.32-1.82z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>
        </div>

        {showStartupModal && (
          <div className={styles.startupModal} role="dialog" aria-modal="true" aria-label="Preparing the scanner">
            <div className={styles.startupCard}>
              <div className={styles.startupEyebrow}>Card Scanner Setup</div>
              <p className={styles.startupIntro}>
                First load on a device can take a while because DeckLoom downloads and caches the card fingerprint database before scanning begins.
              </p>

              <div className={styles.startupProgressBlock}>
                <div className={styles.startupProgressHeader}>
                  <span className={styles.startupProgressTitle}>{startupPhaseTitle}</span>
                  <span className={styles.startupProgressMeta}>
                    {startupCanContinue
                      ? 'Ready'
                      : hashesReady
                        ? 'Starting camera…'
                        : (hashLoadInfo?.totalCount
                            ? `${(hashLoadInfo.loadedCount ?? 0).toLocaleString()} / ${hashLoadInfo.totalCount.toLocaleString()}`
                            : 'Preparing…')}
                  </span>
                </div>
                <div className={`${styles.startupProgressBar} ${startupIndeterminate ? styles.startupProgressBarBusy : ''}`}>
                  <div className={styles.startupProgressFill} style={{ width: `${startupProgress}%` }} />
                </div>
                <p className={styles.startupPhaseBody}>{startupPhaseBody}</p>
              </div>

              <div className={styles.startupChecklist}>
                <div className={styles.startupStep}>
                  <span className={`${styles.startupStepDot} ${(['connecting', 'checking cache'].includes(hashLoadInfo?.phase) || hashProgressVisible || hashesReady) ? styles.startupStepDotDone : ''}`}>1</span>
                  <div>
                    <div className={styles.startupStepTitle}>Check local cache</div>
                    <div className={styles.startupStepBody}>Reuse any hashes already stored on this device before downloading more.</div>
                  </div>
                </div>
                <div className={styles.startupStep}>
                  <span className={`${styles.startupStepDot} ${(hashProgressVisible || hashesReady) ? styles.startupStepDotDone : ''}`}>2</span>
                  <div>
                    <div className={styles.startupStepTitle}>Load card fingerprints</div>
                    <div className={styles.startupStepBody}>Download and prepare the card fingerprint database used for card matching.</div>
                  </div>
                </div>
                <div className={styles.startupStep}>
                  <span className={`${styles.startupStepDot} ${cameraStarted ? styles.startupStepDotDone : ''}`}>3</span>
                  <div>
                    <div className={styles.startupStepTitle}>Start camera</div>
                    <div className={styles.startupStepBody}>Start the live camera feed for scanning.</div>
                  </div>
                </div>
              </div>

              <div className={styles.startupActions}>
                <button
                  className={styles.startupContinueBtn}
                  onClick={() => setStartupDismissed(true)}
                  disabled={!startupCanContinue}
                >
                  {startupCanContinue ? 'Continue to scanner' : 'Preparing scanner...'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Tracking frame: follows the detected card quad in green with rounded
            corners; falls back to a centered red placeholder while no card
            is being tracked. The path's `d` is animated imperatively by the
            probe effect's rAF loop — only the locked/idle switch re-renders. */}
        {trackLocked ? (
          <svg className={styles.detectOverlay} aria-hidden="true">
            <path
              ref={trackPathRef}
              className={`${styles.detectPoly} ${styles.detectPolyFound}`}
              d={displayQuadRef.current ? roundedQuadPath(displayQuadRef.current, DETECT_FRAME_RADIUS) : undefined}
            />
          </svg>
        ) : (
          <div className={styles.trackFrameIdle} aria-hidden="true" />
        )}

        {pendingCards.length > 0 && (
          <div className={styles.scannedValueBadge}>
            <span className={styles.scannedValueBadgeLabel}>Scanned Value</span>
            <span className={styles.scannedValueBadgeAmount}>
              {scannedValueMeta ? `${scannedValueMeta.symbol}${scannedValueMeta.value.toFixed(2)}` : '—'}
            </span>
          </div>
        )}

        {/* Status elements fixed at frame center — spinner, set lock badge */}
        <div className={styles.frameCenterContent}>
          {preparing && !errorMsg && !hashProgressVisible && !showStartupModal && <div className={styles.preparingSpinner}>+</div>}
          {lockSet && lockedSets.size > 0 && (
            <div className={styles.lockedSetBadge}>
              <span className={styles.lockedSetIcon}>⬡</span>
              {lockedSets.size === 1
                ? [...lockedSets][0].toUpperCase()
                : `${lockedSets.size} sets`}
              <button className={styles.lockedSetClear} onClick={() => setLockedSets(new Set())} title="Clear locked sets"><CloseIcon size={13} /></button>
            </div>
          )}
          {lockSet && lockedSets.size === 0 && (
            <div className={styles.lockedSetBadge} style={{ opacity: 0.45 }}>
              <span className={styles.lockedSetIcon}>⬡</span>
              Scan to lock set
            </div>
          )}
        </div>

        {/* Debug strip */}
        {DEBUG && debugInfo && (
          <div className={styles.debugStrip}>
            {debugInfo.dist}d {debugInfo.gap}g {debugInfo.votes}v {debugInfo.cands}/{debugInfo.total}c | {debugInfo.src} | {debugInfo.decision}{debugInfo.name ? ` — ${debugInfo.name}` : ''}
          </div>
        )}
        {DEBUG && !debugInfo && (
          <div className={styles.debugStrip}>
            hashes: {cardCount.toLocaleString()} {databaseService.isFullyLoaded ? '✓' : '...'} | DB: {dbReady ? '✓' : '...'}
          </div>
        )}

        {/* First-run note: no scan limit. Self-hides on the first scanned card. */}
        {shouldShowScannerIntro({
          introSeen,
          startupVisible: showStartupModal,
          errorMsg,
          pendingCount: pendingCards.length,
        }) && (
          <div className={styles.introNote} role="note">
            <div className={styles.introNoteBody}>
              <strong>Scan as many cards as you like.</strong> The card database lives on this
              device, so matching never touches a server — there is no scan limit and nothing to
              pay for.
            </div>
            <button
              type="button"
              className={styles.introNoteClose}
              onClick={dismissIntro}
              aria-label="Dismiss"
            >
              <CloseIcon size={13} />
            </button>
          </div>
        )}

        {/* Bottom bar */}
        <div className={styles.bottomBar}>
          {latestPending && (
            <div className={styles.latestCardBar}>
              <div className={styles.latestCardMain}>
                {latestPending.imageUri
                  ? <img src={latestPending.imageUri} className={styles.latestCardImg} alt={latestPending.name} />
                  : <div className={styles.latestCardImgPlaceholder}>{latestPending.name[0]}</div>
                }
                <div className={styles.latestCardInfo}>
                  <div className={styles.latestCardName} title={latestPending.name}>{latestPending.name}</div>
                  <div className={styles.latestCardMeta}>
                    {latestPending.setCode?.toUpperCase() || '—'}
                    {latestPending.collNum ? ` #${latestPending.collNum}` : ''}
                  </div>
                  <div className={styles.latestCardPrice}>
                    {latestPriceMeta && latestPriceMeta.value >= minPriceThreshold ? formatPriceMeta(latestPriceMeta) : '—'}
                  </div>
                </div>
              </div>
              <div className={styles.latestCardActions}>
                <div className={styles.latestQtyControls}>
                  <button
                    className={styles.latestQtyBtn}
                    onClick={() => adjustPendingQty(latestPending.uid, -1)}
                    title="Decrease quantity"
                    aria-label="Decrease quantity"
                  >
                    -
                  </button>
                  <div className={styles.latestQtyValue}>{latestPending.qty || 1}</div>
                  <button
                    className={styles.latestQtyBtn}
                    onClick={() => adjustPendingQty(latestPending.uid, 1)}
                    title="Increase quantity"
                    aria-label="Increase quantity"
                  >
                    +
                  </button>
                </div>
                <button
                  className={styles.latestActionIconBtn}
                  onClick={() => openPrintingPicker(latestPending.uid)}
                  title="Change printing"
                  aria-label="Change printing"
                >
                  {latestSetIcon
                    ? <img src={latestSetIcon} alt="" className={styles.latestSetIcon} />
                    : (
                      <svg viewBox="0 0 24 24" className={styles.latestActionIcon} aria-hidden="true">
                        <path d="M6 4h9l3 3v13H6z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
                        <path d="M15 4v4h4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
                      </svg>
                    )}
                </button>
                <select
                  className={styles.latestLanguageSelect}
                  value={latestPending.language || 'en'}
                  onChange={e => updatePending(latestPending.uid, { language: e.target.value })}
                  title="Card language"
                  aria-label="Card language"
                  disabled={latestLanguageOptions.length <= 1}
                >
                  {latestLanguageOptions.map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
                <button
                  className={`${styles.latestActionIconBtn} ${latestPending.foil ? styles.latestActionBtnActive : ''}`}
                  onClick={() => updatePending(latestPending.uid, { foil: !latestPending.foil })}
                  title={hasFoilVersion ? (latestPending.foil ? 'Foil on' : 'Foil off') : 'No foil version'}
                  aria-label={hasFoilVersion ? (latestPending.foil ? 'Foil on' : 'Foil off') : 'No foil version'}
                  disabled={!hasFoilVersion}
                >
                  <span className={styles.latestFoilIcon} aria-hidden="true">✦</span>
                </button>
                <button
                  className={`${styles.latestActionIconBtn} ${styles.conditionBtn} ${(latestPending.condition || 'NM') !== 'NM' ? styles.latestActionBtnActive : ''}`}
                  onClick={() => updatePending(latestPending.uid, { condition: cycleCondition(latestPending.condition || 'NM') })}
                  title={`Condition: ${latestPending.condition || 'NM'} — tap to cycle`}
                  aria-label={`Condition: ${latestPending.condition || 'NM'}`}
                >
                  {latestPending.condition || 'NM'}
                </button>
                <button
                  className={`${styles.latestActionIconBtn} ${styles.latestActionDanger}`}
                  onClick={() => removePending(latestPending.uid)}
                  title="Remove"
                  aria-label="Remove"
                >
                  <span className={styles.latestActionX} aria-hidden="true"><CloseIcon size={11} /></span>
                </button>
              </div>
            </div>
          )}

          {/* Scan button / auto-scan pause-resume */}
          <div className={styles.btnRow}>
            {isReady && !autoScan && (
              <button className={styles.primaryBtn} onClick={handleScan} disabled={scanning}>
                Scan
              </button>
            )}
            {isReady && autoScan && (
              <button
                className={`${styles.autoScanPauseBtn} ${autoScanPaused ? styles.autoScanPauseBtnPaused : ''}`}
                onClick={() => setAutoScanPaused(v => !v)}
              >
                <span className={styles.autoScanDot} />
                {autoScanPaused ? 'Resume' : 'Pause'}
              </button>
            )}
            {isReady && autoScan && (
              <button
                className={styles.nextCardBtn}
                onClick={resetAutoScanGuard}
                title="Scanning a different card with the same name (e.g. another basic land)? Tap this first."
              >
                Next Card
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Basket overlay */}
      {(basketExpanded || basketClosing) && pendingCards.length > 0 && (
        <div className={`${styles.overlayPanel}${basketClosing ? ` ${styles.overlayPanelClosing}` : ''}`}>
          <div className={styles.overlayPanelHeader}>
            <span className={styles.overlayPanelTitle}>
              Scanned Cards
              <span className={styles.overlayPanelTitleValue}>
                {scannedValueMeta ? `${scannedValueMeta.symbol}${scannedValueMeta.value.toFixed(2)}` : '—'}
              </span>
            </span>
            <span className={styles.overlayPanelCount}>{pendingTotalQty}</span>
            <button className={styles.closeBtn} onClick={() => basketTgl.hide()}><CloseIcon size={13} /></button>
          </div>
          <div className={styles.historyList}>
            {pendingCards.map(card => {
              const historyPrintingData = printingDataById[card.id] || null
              const historySetIcon = card.setCode ? getSetIcon(setIcons, card.setCode) : null
              const historyOracleId = historyPrintingData?.oracle_id || null
              const fallbackLanguageValue = card.language || 'en'
              const fallbackLanguage = CARD_LANGUAGES.find(([value]) => value === fallbackLanguageValue)
              const historyLanguageOptions = historyOracleId
                ? (languageOptionsByOracleId[historyOracleId] || (fallbackLanguage ? [fallbackLanguage] : [['en', 'EN']]))
                : (fallbackLanguage ? [fallbackLanguage] : [['en', 'EN']])
              const historyHasFoilVersion = (
                card.foil ||
                !historyPrintingData ||
                historyPrintingData?.finishes?.includes('foil') ||
                historyPrintingData?.prices?.eur_foil != null ||
                historyPrintingData?.prices?.usd_foil != null
              )
              const historyPriceMeta = historyPrintingData
                ? getPriceWithMeta(historyPrintingData, card.foil, { price_source })
                : null

              return (
                <div key={card.uid} className={styles.historyItem}>
                  {card.imageUri
                    ? (
                      <button
                        type="button"
                        className={styles.historyItemImgBtn}
                        onClick={() => setPreviewImage({ image: card.imageUri, name: card.name, scryfall_id: card.id })}
                        title="View card image"
                        aria-label="View card image"
                      >
                        <img src={card.imageUri} className={styles.historyItemImg} alt={card.name} />
                      </button>
                    )
                    : <div className={styles.historyItemImgPlaceholder}>{card.name[0]}</div>
                  }
                  <div className={styles.historyItemBody}>
                    <div className={styles.historyItemInfo}>
                      <div className={styles.historyItemName}>{card.name}</div>
                      <div className={styles.historyItemMeta}>
                        {card.setCode?.toUpperCase()}
                        {card.collNum ? ` #${card.collNum}` : ''}
                        {card.language && card.language !== 'en' ? ` - ${card.language.toUpperCase()}` : ''}
                        {card.foil ? ' - Foil' : ''}
                      </div>
                      <div className={styles.historyItemPrice}>
                        {historyPriceMeta ? formatPriceMeta(historyPriceMeta) : '—'}
                      </div>
                    </div>
                    <div className={styles.historyItemActions}>
                      <div className={styles.historyQtyControls}>
                        <button
                          className={styles.historyQtyBtn}
                          onClick={() => adjustPendingQty(card.uid, -1)}
                          title="Decrease quantity"
                          aria-label="Decrease quantity"
                        >
                          -
                        </button>
                        <div className={styles.historyQtyValue}>{card.qty || 1}</div>
                        <button
                          className={styles.historyQtyBtn}
                          onClick={() => adjustPendingQty(card.uid, 1)}
                          title="Increase quantity"
                          aria-label="Increase quantity"
                        >
                          +
                        </button>
                      </div>
                      <button
                        className={styles.historyActionIconBtn}
                        onClick={() => openPrintingPicker(card.uid)}
                        title="Change printing"
                        aria-label="Change printing"
                      >
                        {historySetIcon
                          ? <img src={historySetIcon} alt="" className={styles.historySetIcon} />
                          : (
                            <svg viewBox="0 0 24 24" className={styles.historyActionIcon} aria-hidden="true">
                              <path d="M6 4h9l3 3v13H6z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
                              <path d="M15 4v4h4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
                            </svg>
                          )}
                      </button>
                      <select
                        className={styles.historyLanguageSelect}
                        value={card.language || 'en'}
                        onChange={e => updatePending(card.uid, { language: e.target.value })}
                        title="Card language"
                        aria-label="Card language"
                        disabled={historyLanguageOptions.length <= 1}
                      >
                        {historyLanguageOptions.map(([value, label]) => (
                          <option key={value} value={value}>{label}</option>
                        ))}
                      </select>
                      <button
                        className={`${styles.historyActionIconBtn} ${card.foil ? styles.latestActionBtnActive : ''}`}
                        onClick={() => updatePending(card.uid, { foil: !card.foil })}
                        title={historyHasFoilVersion ? (card.foil ? 'Foil on' : 'Foil off') : 'No foil version'}
                        aria-label={historyHasFoilVersion ? (card.foil ? 'Foil on' : 'Foil off') : 'No foil version'}
                        disabled={!historyHasFoilVersion}
                      >
                        <span className={styles.historyFoilIcon} aria-hidden="true">✦</span>
                      </button>
                      <button
                        className={`${styles.historyActionIconBtn} ${styles.conditionBtn} ${(card.condition || 'NM') !== 'NM' ? styles.latestActionBtnActive : ''}`}
                        onClick={() => updatePending(card.uid, { condition: cycleCondition(card.condition || 'NM') })}
                        title={`Condition: ${card.condition || 'NM'} — tap to cycle`}
                        aria-label={`Condition: ${card.condition || 'NM'}`}
                      >
                        {card.condition || 'NM'}
                      </button>
                      <button
                        className={`${styles.historyActionIconBtn} ${styles.latestActionDanger}`}
                        onClick={() => removePending(card.uid)}
                        title="Remove"
                        aria-label="Remove"
                      >
                        <span className={styles.historyActionX} aria-hidden="true"><CloseIcon size={11} /></span>
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
          <div className={styles.historyFooter}>
            <button className={styles.historyAddBtn} onClick={openAddFlow}>
              Add {pendingTotalQty}
            </button>
          </div>
        </div>
      )}

      {/* Full-size image preview — tap a basket thumbnail to open */}
      {previewImage && <CardPreview card={previewImage} onClose={() => setPreviewImage(null)} />}
      {/* Printing picker overlay */}
      {(printingPickerFor || printingPickerClosing) && (
        <div className={`${styles.overlayPanel}${printingPickerClosing ? ` ${styles.overlayPanelClosing}` : ''}`}>
          <div className={styles.overlayPanelHeader}>
            <span className={styles.overlayPanelTitle}>Choose Printing</span>
            <button className={styles.closeBtn} onClick={closePrintingPicker}><CloseIcon size={13} /></button>
          </div>
          <div className={styles.searchInputRow}>
            <SearchInput
              className={styles.searchInput}
              placeholder="Filter by set, year, or #number…"
              value={printingPickerSearch}
              onChange={e => setPrintingPickerSearch(e.target.value)}
              onClear={() => setPrintingPickerSearch('')}
              autoFocus
            />
          </div>
          {printingPickerLoading && <div className={styles.overlayPanelState}>Loading…</div>}
          <div className={styles.printingGrid}>
            {filterPrintings(printingPickerResults, printingPickerSearch).map(sf => {
              const img = getCardImg(sf)
              const pickerCard = pendingCards.find(c => c.uid === printingPickerFor)
              const isActive = pickerCard?.id === sf.id
              const setIcon = sf.set ? getSetIcon(setIcons, sf.set) : null
              const regularPriceMeta = getPriceWithMeta(sf, false, { price_source })
              const foilPriceMeta = getPriceWithMeta(sf, true, { price_source })
              const activePriceMeta = getPriceWithMeta(sf, pickerCard?.foil, { price_source })
              return (
                <div
                  key={sf.id}
                  className={`${styles.printingCard} ${isActive ? styles.printingCardActive : ''}`}
                  onClick={() => selectPrinting(printingPickerFor, sf)}
                >
                  {img && <img src={img} className={styles.printingCardImg} alt={sf.name} />}
                  <div className={styles.printingCardLabel}>
                    {setIcon && <img src={setIcon} alt="" className={styles.printingCardSetIcon} />}
                    <span>{sf.set?.toUpperCase()} #{sf.collector_number}{formatAttractionLights(sf) ? ` · Lights ${formatAttractionLights(sf)}` : ''}{sf.released_at ? ` · ${sf.released_at.slice(0, 4)}` : ''}</span>
                  </div>
                  <div className={styles.printingCardPrice}>
                    {activePriceMeta ? formatPriceMeta(activePriceMeta) : '—'}
                  </div>
                  <div className={styles.printingCardPriceMeta}>
                    <span>R {regularPriceMeta ? formatPriceMeta(regularPriceMeta) : '—'}</span>
                    <span>F {foilPriceMeta ? formatPriceMeta(foilPriceMeta) : '—'}</span>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Manual search overlay */}
      {(manualSearchOpen || manualSearchClosing) && (
        <div className={`${styles.overlayPanel}${manualSearchClosing ? ` ${styles.overlayPanelClosing}` : ''}`}>
          <div className={styles.overlayPanelHeader}>
            <span className={styles.overlayPanelTitle}>Add Card Manually</span>
            <button className={styles.closeBtn} onClick={() => { manualSearchRequestRef.current += 1; manualTgl.hide(); setManualSearchQuery(''); setManualSearchResults([]); setManualSearchLoading(false) }}><CloseIcon size={13} /></button>
          </div>
          <div className={styles.searchInputRow}>
            <SearchInput
              className={styles.searchInput}
              placeholder="Search card name…"
              value={manualSearchQuery}
              onChange={e => setManualSearchQuery(e.target.value)}
              onClear={() => setManualSearchQuery('')}
              autoFocus
            />
          </div>
          {manualSearchLoading && <div className={styles.overlayPanelState}>Searching…</div>}
          <div className={styles.searchResultList}>
            {manualSearchResults.map(sf => {
              const img = getCardImg(sf)
              return (
                <div key={sf.id} className={styles.searchResultItem} onClick={() => addManualCard(sf)}>
                  {img && <img src={img} className={styles.searchResultImg} alt={sf.name} />}
                  <div className={styles.searchResultInfo}>
                    <div className={styles.searchResultName}>{sf.name}</div>
                    <div className={styles.searchResultMeta}>{sf.set?.toUpperCase()} · {sf.type_line}</div>
                  </div>
                </div>
              )
            })}
            {showManualSearchEmpty && (
              <div className={styles.overlayPanelEmpty}>No cards found</div>
            )}
          </div>
        </div>
      )}

      {/* Add flow overlay */}
      {(addFlowOpen || addFlowClosing) && (
        <div className={`${styles.overlayPanel}${addFlowClosing ? ` ${styles.overlayPanelClosing}` : ''}`}>
          <div className={styles.overlayPanelHeader}>
            <span className={styles.overlayPanelTitle}>
              Add {pendingTotalQty} Card{pendingTotalQty !== 1 ? 's' : ''}
              <span className={styles.overlayPanelTitleValue}>
                {scannedValueMeta ? `${scannedValueMeta.symbol}${scannedValueMeta.value.toFixed(2)}` : '—'}
              </span>
            </span>
            <button className={styles.closeBtn} onClick={() => addFlowTgl.hide()}><CloseIcon size={13} /></button>
          </div>

          {/* Review list */}
          <div className={styles.reviewList}>
            {pendingCards.map(c => {
              const reviewPriceMeta = printingDataById[c.id]
                ? getPriceWithMeta(printingDataById[c.id], c.foil, { price_source })
                : null
              return (
              <div key={c.uid} className={styles.reviewItem}>
                {c.imageUri && <img src={c.imageUri} className={styles.reviewItemImg} alt={c.name} />}
                <div className={styles.reviewItemInfo}>
                  <span className={styles.reviewItemName}>{c.name}</span>
                  <span className={styles.reviewItemMeta}>{c.setCode?.toUpperCase()}{c.foil ? ' · Foil' : ''}{c.qty > 1 ? ` ×${c.qty}` : ''}</span>
                </div>
                <span className={styles.reviewItemPrice}>
                  {reviewPriceMeta ? formatPriceMeta(reviewPriceMeta) : '—'}
                </span>
              </div>
              )
            })}
          </div>

          {/* Folder type tabs */}
          <div className={styles.folderTypeTabs}>
            {[['binder', 'Binder'], ['deck', 'Deck'], ['list', 'Wishlist']].map(([t, label]) => (
              <button
                key={t}
                className={`${styles.folderTypeTab} ${addFlowFolderType === t ? styles.folderTypeTabActive : ''}`}
                onClick={() => { setAddFlowFolderType(t); setAddFlowSelectedFolder(null) }}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Folder search */}
          <input
            className={styles.searchInput}
            placeholder={`Search ${addFlowFolderType}s…`}
            value={addFlowFolderSearch}
            onChange={e => setAddFlowFolderSearch(e.target.value)}
            maxLength={100}
          />
          <button
            className={styles.inlineCreateBtn}
            onClick={createAddFlowFolder}
            disabled={!canCreateAddFlowFolder || hasExactAddFlowMatch}
          >
            {addFlowCreatingFolder ? `Creating ${createFolderLabel}…` : `+ Create new ${createFolderLabel}`}
          </button>

          {/* Folder list */}
          {addFlowFoldersLoading
            ? <div className={styles.overlayPanelState}>Loading…</div>
            : (
              <div className={styles.folderList}>
                {filteredFolders.map(f => (
                  <div
                    key={f.id}
                    className={`${styles.folderItem} ${addFlowSelectedFolder === f.id ? styles.folderItemActive : ''}`}
                    onClick={() => setAddFlowSelectedFolder(f.id)}
                  >
                    <span className={styles.folderItemName}>{f.name}</span>
                    {addFlowSelectedFolder === f.id && <span className={styles.folderItemCheck}><CheckIcon size={12} /></span>}
                  </div>
                ))}
                {filteredFolders.length === 0 && (
                  <div className={styles.overlayPanelEmpty}>No {addFlowFolderType}s found</div>
                )}
              </div>
            )
          }

          {addFlowError && <div className={styles.addFlowError}>{addFlowError}</div>}

          <button
            className={styles.primaryBtn}
            disabled={!addFlowSelectedFolder || addFlowSaving}
            onClick={saveAllPending}
          >
            {addFlowSaving ? 'Saving…' : `Save to ${addFlowFolders.find(f => f.id === addFlowSelectedFolder)?.name ?? '…'}`}
          </button>
        </div>
      )}

      {/* Scanner settings overlay */}
      {(settingsOpen || settingsClosing) && (
        <div className={`${styles.overlayPanel}${settingsClosing ? ` ${styles.overlayPanelClosing}` : ''}`}>
          <div className={styles.overlayPanelHeader}>
            <span className={styles.overlayPanelTitle}>Scanner Settings</span>
            <button className={styles.closeBtn} onClick={() => settingsTgl.hide()}><CloseIcon size={13} /></button>
          </div>

          <div className={styles.settingsRow}>
            <div className={styles.settingsRowLabel}>
              <span className={styles.settingsRowTitle}>Auto-scan</span>
              <span className={styles.settingsRowDesc}>Scan continuously without pressing the button</span>
            </div>
            <button role="switch" aria-checked={autoScan}
              className={`${styles.toggle} ${autoScan ? styles.toggleOn : ''}`}
              onClick={() => setAutoScan(v => !v)}>
              <span className={styles.toggleThumb} />
            </button>
          </div>

          <div className={styles.settingsRow}>
            <div className={styles.settingsRowLabel}>
              <span className={styles.settingsRowTitle}>Prefer foils</span>
              <span className={styles.settingsRowDesc}>Scanned cards are pre-selected as foil when available</span>
            </div>
            <button role="switch" aria-checked={preferFoil}
              className={`${styles.toggle} ${preferFoil ? styles.toggleOn : ''}`}
              onClick={() => setPreferFoil(v => !v)}>
              <span className={styles.toggleThumb} />
            </button>
          </div>

          <div className={styles.settingsRow}>
            <div className={styles.settingsRowLabel}>
              <span className={styles.settingsRowTitle}>Scan sounds</span>
              <span className={styles.settingsRowDesc}>Play a tone when a card is matched — pitch varies by card value</span>
            </div>
            <button role="switch" aria-checked={scanSounds}
              className={`${styles.toggle} ${scanSounds ? styles.toggleOn : ''}`}
              onClick={() => setScanSounds(v => !v)}>
              <span className={styles.toggleThumb} />
            </button>
          </div>

          <div className={styles.settingsRow}>
            <div className={styles.settingsRowLabel}>
              <span className={styles.settingsRowTitle}>Min. price display</span>
              <span className={styles.settingsRowDesc}>Hide price on cards worth less than this amount (0 = always show)</span>
            </div>
            <div className={styles.settingsNumericInput}>
              <button className={styles.settingsNumericBtn} onClick={() => setMinPriceThreshold(v => Math.max(0, +(v - 0.5).toFixed(2)))}>−</button>
              <span className={styles.settingsNumericValue}>{minPriceThreshold === 0 ? 'Off' : `${minPriceThreshold.toFixed(2)}`}</span>
              <button className={styles.settingsNumericBtn} onClick={() => setMinPriceThreshold(v => +(v + 0.5).toFixed(2))}>+</button>
            </div>
          </div>

          <div className={styles.settingsRow}>
            <div className={styles.settingsRowLabel}>
              <span className={styles.settingsRowTitle}>Lock set</span>
              <span className={styles.settingsRowDesc}>
                Only cards from selected sets are accepted.
                {lockSet && (
                  <div className={styles.setChipRow}>
                    <button
                      className={styles.settingsInlineBtn}
                      onClick={() => { setPickerTgl.show(); settingsTgl.hide() }}
                    >
                      {lockedSets.size === 0 ? 'Choose sets…' : 'Edit sets…'}
                    </button>
                    {lockedSets.size > 0 && (
                      <>
                        {[...lockedSets].map(code => (
                          <span key={code} className={styles.setChip}>
                            {getSetIcon(setIcons, code) && <img src={getSetIcon(setIcons, code)} alt="" className={styles.setChipIcon} />}
                            {code.toUpperCase()}
                            <button className={styles.setChipRemove} onClick={() => setLockedSets(prev => { const next = new Set(prev); next.delete(code); return next })} title={`Remove ${code.toUpperCase()}`}><CloseIcon size={13} /></button>
                          </span>
                        ))}
                        <button className={styles.settingsInlineBtn} onClick={() => setLockedSets(new Set())}>Clear all</button>
                      </>
                    )}
                  </div>
                )}
              </span>
            </div>
            <button role="switch" aria-checked={lockSet}
              className={`${styles.toggle} ${lockSet ? styles.toggleOn : ''}`}
              onClick={() => setLockSet(v => !v)}>
              <span className={styles.toggleThumb} />
            </button>
          </div>

          {sessionStatsDisplay.attempts > 0 && (
            <div className={styles.sessionStats}>
              <span className={styles.sessionStatsSectionLabel}>Session</span>
              <div className={styles.sessionStatsRow}>
                <span>{sessionStatsDisplay.hits} / {sessionStatsDisplay.attempts} matched</span>
                <span>{Math.round(sessionStatsDisplay.hits / sessionStatsDisplay.attempts * 100)}%</span>
              </div>
              {sessionStatsDisplay.hits > 0 && (
                <div className={styles.sessionStatsRow}>
                  <span>Avg match time</span>
                  <span>{Math.round(sessionStatsDisplay.hitMs / sessionStatsDisplay.hits)}ms</span>
                </div>
              )}
              {sessionStatsDisplay.attempts > sessionStatsDisplay.hits && (
                <div className={styles.sessionStatsRow}>
                  <span>Avg miss time</span>
                  <span>{Math.round(sessionStatsDisplay.missMs / (sessionStatsDisplay.attempts - sessionStatsDisplay.hits))}ms</span>
                </div>
              )}
              <button
                className={styles.settingsInlineBtn}
                onClick={() => { sessionStatsRef.current = { attempts: 0, hits: 0, totalMs: 0, hitMs: 0, missMs: 0 }; setSessionStatsDisplay({ attempts: 0, hits: 0, totalMs: 0, hitMs: 0, missMs: 0 }) }}
                style={{ marginTop: 4 }}
              >
                Reset stats
              </button>
            </div>
          )}

          {isAdmin && (
            <fieldset className={styles.enginePicker} disabled={scanning}>
              <legend>Scanner engine (admin)</legend>
              {Object.entries(scannerModes).map(([key, label]) => (
                <label key={key}>
                  <input type="radio" name="scanner-engine" value={key}
                    disabled={(key === 'dual' && !canCheck) || (key === 'camerax' && (!canCheck || !hasCameraX))}
                    checked={mode === key} onChange={() => selectScanner(key)} />
                  {label}
                </label>
              ))}
              {scanning && <span role="status">Finishing the current scan…</span>}
              {!canCheck && <span role="status">Dual AI needs the Android app.</span>}
              {cameraCheck && <span role="status">
                {apkInfo?.build ? `Android build ${apkInfo.build} · ` : ''}
                {cameraXMessage(apkInfo?.build, cameraCheck.status)}
                {!hasCameraX && cameraCheck.status !== 'checking' && (
                  <button type="button" className={styles.cameraRetry} onClick={() => {
                    setCameraCheck({ status: 'checking' })
                    setCameraRetry(n => n + 1)
                  }}>Check again</button>
                )}
              </span>}
              {dual && <span role="status">
                {readerStatus === 'local' ? 'Local reader ready' :
                  readerStatus === 'ready' ? 'Collector reader ready' :
                  readerStatus === 'loading' ? 'Loading the local reader (about 6 MB the first time)…' :
                  'Checking the collector reader…'}
              </span>}
              {readerFailed && <span role="alert">
                The local reader could not load ({readerStatus}). Original is active.
                {' '}Check your connection and tap Dual AI to retry.
              </span>}
              <span className={styles.settingsRowDesc}>
                {cameraX ? 'Live Android card detection + artwork and collector number' : dual ? 'Artwork + on-device set and collector number reader' : mode === 'original' ? 'Current scanner' : mode === 'hybrid' ? 'Independent edges + contours' : 'Trained border detector + contours'}
                {' · '}{isNative ? 'Native camera preview' : 'Browser video'}. Switching keeps the log and resets stats. CameraX restarts the camera.
              </span>
            </fieldset>
          )}

          {/* Admin-only: the per-scan stage breakdown that otherwise needs USB
              debugging to read. This is what slow-scan reports are diagnosed
              from — cap/det/warp/hash/match plus per-frame distances. */}
          {isAdmin && (
            <div className={styles.sessionStats}>
              <span className={styles.sessionStatsSectionLabel}>Scan log (admin)</span>
              {scanLogEntries.length === 0 ? (
                <div className={styles.sessionStatsRow}>
                  <span>No scans recorded yet</span>
                </div>
              ) : (
                <>
                  <div className={styles.sessionStatsRow}>
                    <span>{scanLogEntries.length} entries (last {SCAN_LOG_LIMIT})</span>
                  </div>
                  <pre className={styles.scanLogBox}>
                    {scanLogEntries.map(e => e.line).join('\n')}
                  </pre>
                  <div className={styles.scanLogActions}>
                    <button className={styles.settingsInlineBtn} onClick={copyScanLog}>
                      {scanLogCopied ? 'Copied' : 'Copy log'}
                    </button>
                    <button className={styles.settingsInlineBtn} onClick={() => clearScanLog()}>
                      Clear
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Set picker overlay */}
      {(setPickerOpen || setPickerClosing) && (
        <div className={`${styles.overlayPanel}${setPickerClosing ? ` ${styles.overlayPanelClosing}` : ''}`}>
          <div className={styles.overlayPanelHeader}>
            <span className={styles.overlayPanelTitle}>Lock Sets</span>
            <button className={styles.closeBtn} onClick={() => setPickerTgl.hide()}><CloseIcon size={13} /></button>
          </div>
          <div className={styles.setPickerSearch}>
            <SearchInput
              className={styles.setPickerInput}
              type="text"
              placeholder="Search by name or set code…"
              value={setPickerSearch}
              onChange={e => setSetPickerSearch(e.target.value)}
              onClear={() => setSetPickerSearch('')}
              autoFocus
            />
          </div>
          {lockedSets.size > 0 && (
            <div className={styles.setPickerSelected}>
              {[...lockedSets].map(code => (
                <span key={code} className={styles.setChip}>
                  {getSetIcon(setIcons, code) && <img src={getSetIcon(setIcons, code)} alt="" className={styles.setChipIcon} />}
                  {code.toUpperCase()}
                  <button className={styles.setChipRemove} onClick={() => setLockedSets(prev => { const next = new Set(prev); next.delete(code); return next })}><CloseIcon size={13} /></button>
                </span>
              ))}
              <button className={styles.settingsInlineBtn} onClick={() => setLockedSets(new Set())}>Clear all</button>
            </div>
          )}
          {setPickerLoading && <div className={styles.overlayPanelState}>Loading sets…</div>}
          <div className={styles.setPickerList}>
            {setPickerSets
              .filter(s => {
                const q = setPickerSearch.toLowerCase().trim()
                if (!q) return true
                return s.name.toLowerCase().includes(q) || s.code.toLowerCase().includes(q)
              })
              .map(s => {
                const isLocked = lockedSets.has(s.code)
                const icon = getSetIcon(setIcons, s.code) || s.icon
                return (
                  <button
                    key={s.code}
                    className={`${styles.setPickerRow} ${isLocked ? styles.setPickerRowLocked : ''}`}
                    onClick={() => setLockedSets(prev => {
                      const next = new Set(prev)
                      if (next.has(s.code)) next.delete(s.code)
                      else next.add(s.code)
                      return next
                    })}
                  >
                    {icon && <img src={icon} alt="" className={styles.setPickerRowIcon} />}
                    <span className={styles.setPickerRowName}>{s.name}</span>
                    <span className={styles.setPickerRowCode}>{s.code.toUpperCase()}</span>
                    {isLocked && <span className={styles.setPickerRowCheck}><CheckIcon size={12} /></span>}
                  </button>
                )
              })
            }
          </div>
          <div className={styles.historyFooter}>
            <button className={styles.historyAddBtn} onClick={() => setPickerTgl.hide()}>
              Done {lockedSets.size > 0 ? `(${lockedSets.size} set${lockedSets.size !== 1 ? 's' : ''} locked)` : ''}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

