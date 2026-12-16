// Tune deck's only write: a new private builder deck made of the source list
// with the reviewed swaps applied. Shared by the builder (tuning your own deck)
// and the shared deck page /d/<id> (tuning someone else's), so both save the
// same way. The source deck is never written.
import { sb } from './supabase'
import { serializeDeckMeta } from './deckMeta'
import { normalizeCardName } from './deckBuilderHelpers'
import { toDeckCardRow, requireCardPrintIds } from './deckBuilderWrites'
import { toAutomaticDeckPrintingRequests } from './deckPrintingResolution'
import { getCardCategoryFromCard, isTypeFallbackCategory } from './cardCategory'
import { getNextCopyDeckName, makeTunedCopyMeta } from './deckDuplicate'
import { logDeckChange } from './deckHistory'
import { planCopyRows, tuneSummary } from './deckTuning'
import { prepareAutomaticDeckRows } from './deckAutomaticRows'

/**
 * Categories a copy should carry, from deck rows that name theirs.
 * DeckView's rows carry `category_id` + `category_name` + `category_sort_order`
 * instead of a separate categories list; the builder passes its own list.
 */
export function categoriesFromRows(rows = []) {
  const byId = new Map()
  for (const r of rows) {
    if (!r?.category_name) continue
    const id = r.category_id || `name:${r.category_name.toLowerCase()}`
    if (!byId.has(id)) byId.set(id, { id, name: r.category_name, sort_order: r.category_sort_order ?? 0 })
  }
  return [...byId.values()]
}

/**
 * Save a tuned copy. Every incoming printing is resolved before anything is
 * created; a failure after the folder exists removes what was written.
 *
 * @param {object} p
 * @param {string} p.userId the signed-in user, who owns the copy
 * @param {string} p.priceSource
 * @param {object[]} p.sourceRows every row of the source deck, all boards
 * @param {{id,name,sort_order}[]} p.sourceCategories; a row's category_id points into it
 * @param {string} p.sourceName
 * @param {object} p.sourceMeta parsed description of the source deck
 * @param {object[]} p.swaps the reviewed swaps (planDeckTuning)
 * @param {string} p.goal
 * @param {number|null} p.target
 * @param {string|null} [p.copiedFrom] the source deck's id when it isn't yours
 * @returns {Promise<{ id: string, name: string }>}
 */
export async function saveTunedDeckCopy({
  userId, priceSource, sourceRows = [], sourceCategories = [], sourceName, sourceMeta = {},
  swaps = [], goal, target = null, copiedFrom = null,
}) {
  if (!userId) throw new Error('Sign in to save a copy.')
  const { kept, incoming: incomingCards, incomingNames } = planCopyRows(sourceRows, swaps)
  let incoming = []
  if (incomingNames.length) {
    // The automatic resolver normally prefers any owned printing, even one
    // in another deck. Offer only the single binder copy reviewed for a swap.
    // Everything priced as a purchase uses the resolver's market printing.
    const binderPicks = new Map()
    for (const { in: pick } of swaps) {
      const card = pick.cand?.card
      if (!pick.owned || !card?.scryfall_id) continue
      binderPicks.set(normalizeCardName(card.name || pick.name), [{ ...card, binderQty: 1 }])
    }
    const { prepared, skippedNames } = await prepareAutomaticDeckRows(
      toAutomaticDeckPrintingRequests(incomingNames),
      { userId, priceSource, targetDeckId: null, ownedLookup: () => binderPicks },
    )
    if (skippedNames.length || prepared.length !== incomingNames.length) {
      throw new Error(`Couldn’t find a printing for ${(skippedNames.length ? skippedNames : incomingNames).join(', ')}. Nothing was saved.`)
    }
    // One row per name, in request order; two basic fillers of the same land
    // arrive as one entry with qty 2 (a second row would break the unique
    // print index).
    prepared.forEach((p, i) => { p.row.qty = incomingCards[i]?.qty || 1 })
    const rows = await requireCardPrintIds(prepared.map(p => p.row), 'Deck card printing')
    const sfByRowId = new Map(prepared.map(p => [p.row.id, p.sfCard]))
    incoming = rows.map(row => ({ row, category: getCardCategoryFromCard({ type_line: row.type_line }, sfByRowId.get(row.id)) }))
  }

  let createdDeckId = null
  try {
    const now = new Date().toISOString()
    const copyName = await getNextCopyDeckName(userId, sourceName, 'tuned')
    const meta = makeTunedCopyMeta(copiedFrom ? { ...sourceMeta, copiedFrom } : sourceMeta)
    const { data: newDeck, error: deckError } = await sb.from('folders').insert({
      user_id: userId,
      type: 'builder_deck',
      name: copyName,
      description: serializeDeckMeta(meta),
    }).select().single()
    if (deckError) throw deckError
    createdDeckId = newDeck.id

    // Source categories carry over; an incoming card joins the copy's
    // category of the same name, created if the source had none.
    const categoryInserts = (sourceCategories || []).map(cat => ({
      id: crypto.randomUUID(), deck_id: newDeck.id, user_id: userId,
      name: cat.name, sort_order: cat.sort_order ?? 0, created_at: now, _from: cat.id,
    }))
    const categoryIdMap = new Map(categoryInserts.map(c => [c._from, c.id]))
    const categoryByName = new Map(categoryInserts.map(c => [c.name.toLowerCase(), c.id]))
    for (const { category } of incoming) {
      if (!category || category === 'Other' || isTypeFallbackCategory(category) || categoryByName.has(category.toLowerCase())) continue
      const id = crypto.randomUUID()
      categoryInserts.push({ id, deck_id: newDeck.id, user_id: userId, name: category, sort_order: categoryInserts.length, created_at: now })
      categoryByName.set(category.toLowerCase(), id)
    }
    if (categoryInserts.length) {
      const { error: catError } = await sb.from('deck_categories').insert(categoryInserts.map(({ _from, ...c }) => c))
      if (catError) throw catError
    }

    const rows = [
      ...kept.map(card => toDeckCardRow({
        ...card,
        id: crypto.randomUUID(),
        deck_id: newDeck.id,
        user_id: userId,
        category_id: card.category_id ? (categoryIdMap.get(card.category_id) || null) : null,
        created_at: now,
        updated_at: now,
      })),
      ...incoming.map(({ row, category }) => toDeckCardRow({
        ...row,
        id: crypto.randomUUID(),
        deck_id: newDeck.id,
        user_id: userId,
        category_id: category ? (categoryByName.get(category.toLowerCase()) || null) : null,
        created_at: now,
        updated_at: now,
      })),
    ]
    if (rows.length) {
      const { error: cardsError } = await sb.from('deck_cards').insert(rows)
      if (cardsError) throw cardsError
    }
    logDeckChange(newDeck.id, userId, 'Tune', `${tuneSummary({ goal, target, swaps })} from ${sourceName}`)
    return { id: newDeck.id, name: copyName }
  } catch (error) {
    console.error('[tunedDeckCopy] save failed:', error)
    if (createdDeckId) {
      try {
        await sb.from('deck_cards').delete().eq('deck_id', createdDeckId)
        await sb.from('deck_categories').delete().eq('deck_id', createdDeckId)
        await sb.from('folders').delete().eq('id', createdDeckId).eq('user_id', userId)
      } catch { /* best effort, as in handleCopyDeck */ }
    }
    throw new Error('Saving the copy failed. The original deck is unchanged.')
  }
}
