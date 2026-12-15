// Resolve name-only automatic printing requests into deck_cards rows without
// writing anything: the cheapest-to-buy printing or the user's own copy, per
// selectPreferredDeckPrinting. Shared by auto-fill (which inserts into the open
// deck) and Tune deck's private copy (which inserts into a new one, from the
// builder or from someone else's shared deck).
import { fetchRecommendationMetadataByNames, fetchCardsByScryfallIds, getDeckBuilderCardMeta } from './deckBuilderApi'
import { fetchDeckBuilderDisplayPrintings, mergeDisplayPrinting, fetchPrintingsByScryfallIds } from './cardSearch'
import { normalizeCardName } from './deckBuilderHelpers'
import { resolveCanonicalDeckCardName, rankOwnedPrintingCandidates, selectPreferredDeckPrinting } from './deckPrintingResolution'
import { fetchRemoteOwnedPrintingCandidates } from './deckPlacementData'
import { boardForCard } from './attractions'

export async function prepareAutomaticDeckRows(list, { userId, priceSource, targetDeckId, ownedLookup = null, step = () => {} } = {}) {
  const requestedNames = [...new Set(list.map(item => item.name).filter(Boolean))]
  // Two bounded lookups, where this used to walk the whole print catalogue.
  //
  // `fetchPrintingsForNames(..., { language: 'all' })` pulled EVERY printing of
  // every requested name to pick one of them: measured at 724 rows / 598 KB /
  // 1.8 s for ten Commander staples (~72 printings each), so a 60-card
  // auto-fill moved ~3.5 MB across five or six serialized 1000-row pages —
  // and `finishAutoFill` re-enters this function once per post-fill pass, so
  // the run paid it two to four times over.
  //
  // `get_deck_builder_display_printings` makes the same choice in SQL and
  // answers one row per name. It also removes a real inconsistency: the
  // assistant already sources its displayed prices from this RPC, so the
  // printing it quoted and the printing the add resolved were computed two
  // different ways and could disagree on which copy was cheapest.
  //
  // Best-effort — `selectPreferredDeckPrinting` treats the oracle metadata as
  // a fallback card, so an RPC failure degrades to a resolvable-but-unpriced
  // add instead of failing the run.
  const [metas, displayPrintings] = await Promise.all([
    fetchRecommendationMetadataByNames(requestedNames).catch(() => []),
    fetchDeckBuilderDisplayPrintings(requestedNames, { priceSource }).catch(() => []),
  ])
  step(1)
  const metaByRequestedName = new Map()
  for (const metadata of metas || []) {
    const key = normalizeCardName(metadata.requested_name || metadata.name)
    if (key) metaByRequestedName.set(key, metadata)
  }
  const displayByRequestedName = new Map()
  for (const printing of displayPrintings || []) {
    const key = normalizeCardName(printing.requested_name || printing.name)
    if (key) displayByRequestedName.set(key, printing)
  }
  const canonicalList = list.map(item => {
    const requestedKey = normalizeCardName(item.name)
    const metadata = metaByRequestedName.get(requestedKey) || null
    const display = displayByRequestedName.get(requestedKey) || null
    return {
      requestedName: item.name,
      // The RPC resolves DFC face names against oracle_cards.face_names and
      // already excludes art-series/token rows, so its name IS the canonical
      // one. resolveCanonicalDeckCardName stays as the fallback for names it
      // didn't answer.
      name: display?.name
        || resolveCanonicalDeckCardName(item.name, { metadata, printings: [] }),
      metadata,
      // Print identity from the chosen printing, oracle fields (type_line,
      // cmc, mana_cost, color_identity) from the metadata row — the RPC
      // returns no oracle columns, and getDeckBuilderCardMeta needs them.
      display: display ? mergeDisplayPrinting(metadata, display) : null,
    }
  })

  const resolvedByName = new Map()
  if (canonicalList.length) {
    const names = [...new Set(canonicalList.map(item => item.name).filter(Boolean))]
    const ownedByName = typeof ownedLookup === 'function'
      ? await ownedLookup(names)
      : await fetchRemoteOwnedPrintingCandidates(userId, names)
    step(2)
    // The cheapest-to-buy printing, keyed the same way the loop below reads
    // it. One row per name now, so there is no alias index to rebuild — the
    // RPC already matched the request to a canonical card server-side.
    const displayByName = new Map()
    for (const item of canonicalList) {
      const key = normalizeCardName(item.name)
      if (key && item.display && !displayByName.has(key)) displayByName.set(key, item.display)
    }

    // One id-keyed query for every printing this batch can possibly resolve
    // to: the RPC's cheapest pick per name, plus every owned copy.
    //
    // Both have to be REAL printing rows, not the RPC's projection. The
    // resolver reads `finishes` to know which finishes a printing has and
    // `prices` to compare them, and the RPC returns neither — so a pool built
    // from its rows alone reports "non-foil only, unpriced" for everything,
    // which silently resolves every unowned card to non-foil and throws away
    // the `selected_foil` the RPC had already worked out.
    //
    // Owned copies used to come from Scryfall's rate-limited /cards/collection
    // (75 per request, 150ms between), but only for ids the catalogue dump had
    // missed — which was almost never, because the dump held every printing of
    // every name. Hydrating by id without that dump would have made that
    // fallback the normal path and put an external throttled API in the middle
    // of every auto-fill. Our own card_prints answers both in one query.
    const hydrateIds = new Set()
    for (const item of canonicalList) {
      if (item.display?.id) hydrateIds.add(item.display.id)
    }
    const ownedIds = new Set()
    for (const name of names) {
      for (const candidate of ownedByName.get(normalizeCardName(name)) || []) {
        if (candidate?.scryfall_id) { ownedIds.add(candidate.scryfall_id); hydrateIds.add(candidate.scryfall_id) }
      }
    }
    const hydratedRows = hydrateIds.size
      ? await fetchPrintingsByScryfallIds([...hydrateIds], { withPrices: true })
      : []
    const hydratedById = new Map(hydratedRows.map(card => [card.id, card]))
    // Last resort for a printing our catalogue doesn't carry (a very new
    // release, an odd language). Bounded to the misses, so it is back to
    // being the rare path it was before.
    const stillMissing = [...ownedIds].filter(id => !hydratedById.has(id))
    if (stillMissing.length) {
      for (const card of await fetchCardsByScryfallIds(stillMissing).catch(() => [])) {
        if (card?.id) hydratedById.set(card.id, card)
      }
    }
    const hydratedOwned = [...ownedIds].map(id => hydratedById.get(id)).filter(Boolean)
    step(3)

    for (const name of names) {
      const key = normalizeCardName(name)
      const ownedCandidates = ownedByName.get(key) || []
      const candidateIds = new Set(ownedCandidates.map(candidate => candidate.scryfall_id).filter(Boolean))
      // Pool = the one cheapest-to-buy printing plus the user's own copies.
      // That is every printing either branch of the resolver can return: the
      // owned branch only ever picks a copy the user holds, and the unowned
      // branch only ever picks the cheapest — which the RPC already chose.
      //
      // The hydrated row is preferred over the RPC's projection because only
      // it carries finishes and prices; the projection stays as the fallback
      // so a catalogue miss still resolves to the right card.
      const display = displayByName.get(key)
      const displayPrinting = (display?.id && hydratedById.get(display.id)) || display
      const printings = [
        ...(displayPrinting ? [displayPrinting] : []),
        ...hydratedOwned.filter(card => candidateIds.has(card.id)),
      ]
      // An owned copy whose print metadata wouldn't hydrate used to throw here
      // — which aborted the WHOLE batch, so one bad row turned a 60-card
      // auto-build into zero cards added. fetchCardsByScryfallIds swallows
      // every failure and just returns fewer rows, so a single Scryfall
      // hiccup was enough to trigger it. Degrade per name instead: the
      // resolver skips the unhydratable entries and falls through to the
      // next-best owned copy, then to the cheapest catalog printing, exactly
      // like the single-card path below.
      if (rankOwnedPrintingCandidates(ownedCandidates, printings).some(entry => !entry.printing)) {
        console.warn('[DeckBuilder] owned printing metadata unavailable for', name)
      }
      const resolved = selectPreferredDeckPrinting({
        printings,
        ownedCandidates,
        fallbackCard: canonicalList.find(item => normalizeCardName(item.name) === key)?.metadata || null,
        priceSource,
      })
      if (resolved) resolvedByName.set(key, resolved)
    }
  }

  const now = new Date().toISOString()
  const prepared = []
  // Names this run could not turn into a deck row. Collision drops (a copy is
  // already in the deck) are counted in `skipped` but deliberately kept out of
  // this list — they're an expected no-op, not something to report as a miss.
  const skippedNames = []
  for (const it of canonicalList) {
    const resolved = resolvedByName.get(normalizeCardName(it.name))
    const src = resolved?.sfCard
    if (!src) { skippedNames.push(it.requestedName || it.name); continue }
    const meta = getDeckBuilderCardMeta(src)
    prepared.push({
      sfCard: src,
      row: {
        id:               crypto.randomUUID(),
        deck_id:          targetDeckId,
        user_id:          userId,
        card_print_id:    resolved?.cardPrintId || null,
        scryfall_id:      meta.scryfall_id,
        name:             src.name || it.name,
        set_code:         meta.set_code,
        collector_number: meta.collector_number,
        type_line:        meta.type_line,
        mana_cost:        meta.mana_cost,
        cmc:              meta.cmc,
        color_identity:   meta.color_identity,
        image_uri:        meta.image_uri,
        qty:              1,
        foil:             !!resolved?.foil,
        is_commander:     false,
        board:            boardForCard({ type_line: meta.type_line }, src, 'main'),
        created_at:       now,
        updated_at:       now,
      },
    })
  }
  return { prepared, skippedNames }
}
