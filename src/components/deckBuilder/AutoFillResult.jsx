import { Button } from '../UI'
import { formatPrice } from '../../lib/scryfall'
import popup from '../Popup.module.css'
import styles from './AutoFillResult.module.css'

export default function AutoFillResult({
  result, source, targetBracket, priceSource, totalBudget, maxPrice,
  budgetExcluded, nextBudgetTier, onChangeLimit, onUndo, undoing, onPlaytest, onDone,
}) {
  const count = result.added + result.basics
  const heading = !count ? 'No cards added' : result.left > 0 ? 'Deck partially filled' : 'Deck built'
  const skipped = result.skippedNames || []
  const dropped = result.comboDropped || []
  const excluded = maxPrice != null && (budgetExcluded.overCap > 0 || budgetExcluded.unpriced > 0)

  return (
    <>
      <h3 className={popup.title}>{heading}</h3>
      {count > 0 && (
        <dl className={styles.summary}>
          <div><dt>Cards added</dt><dd>{count}</dd></div>
          {result.basics > 0 && <div><dt>Basic lands included</dt><dd>{result.basics}</dd></div>}
          {result.spent != null && totalBudget != null && (
            <div>
              <dt>Estimated cost to buy</dt>
              <dd>{totalBudget === 0 ? 'Nothing to buy' :
                `${formatPrice(result.spent, priceSource)} of ${formatPrice(totalBudget, priceSource)}`}</dd>
            </div>
          )}
        </dl>
      )}
      <div className={`${styles.details} ${popup.body}`}>
        {(result.combosCompleted > 0 || result.cutCount > 0) && (
          <p>
            Completed {result.combosCompleted} combo{result.combosCompleted === 1 ? '' : 's'}.
            {result.comboAdded > 0 && ` Added ${result.comboAdded} missing piece${result.comboAdded === 1 ? '' : 's'}.`}
            {result.cutCount > 0 && ` Cut ${result.cutCount} newly added card${result.cutCount === 1 ? '' : 's'} to make room.`}
          </p>
        )}
        {result.engineAdded > 0 && (
          <p>Added {result.engineAdded} card{result.engineAdded === 1 ? '' : 's'} your commander needs. See Deck check for details.</p>
        )}
        {dropped.length > 0 && (
          <p>
            Replaced {dropped.join(', ')} with {dropped.length === 1 ? 'a basic land' : 'basic lands'} to avoid
            two-card combos outside Bracket {targetBracket}.
          </p>
        )}
        {result.comboCheck === 'failed' && (
          <p className={styles.warning}>Commander Spellbook didn’t respond. Check the Combos tab for two-card combos.</p>
        )}
        {skipped.length > 0 && (
          <p className={styles.warning}>
            Couldn’t add {skipped.slice(0, 5).join(', ')}{skipped.length > 5 && ` and ${skipped.length - 5} more`}.
          </p>
        )}
        {result.left > 0 && (
          <p className={styles.warning}>
            {result.left} {result.left === 1 ? 'slot remains' : 'slots remain'} open. {source === 'owned'
              ? 'No more cards in your binders fit. Try Top recommendations or add cards manually.'
              : 'No more recommendations fit. Add the remaining cards in the role steps.'}
          </p>
        )}
        {excluded && (
          <div className={styles.warning}>
            <p>
              {budgetExcluded.overCap > 0 && `${budgetExcluded.overCap} ${budgetExcluded.overCap === 1 ? 'card exceeded' : 'cards exceeded'} your ${formatPrice(maxPrice, priceSource)} limit per card. `}
              {budgetExcluded.unpriced > 0 && `Skipped ${budgetExcluded.unpriced} ${budgetExcluded.unpriced === 1 ? 'card' : 'cards'} without prices.`}
            </p>
            {nextBudgetTier !== undefined && (
              <button type="button" className={styles.limit} disabled={undoing} onClick={() => onChangeLimit(nextBudgetTier)}>
                {nextBudgetTier == null ? 'Remove the limit and fill again'
                  : `Raise to ${formatPrice(nextBudgetTier, priceSource)} and fill again`}
              </button>
            )}
          </div>
        )}
      </div>
      <div className={`${popup.actions} ${styles.actions}`}>
        {onUndo && (
          <Button className={popup.later} onClick={onUndo} disabled={undoing}>
            {undoing ? 'Undoing…' : 'Undo'}
          </Button>
        )}
        {typeof onPlaytest === 'function' && result.added > 0 && (
          <Button className={popup.secondary} onClick={onPlaytest} disabled={undoing}>Playtest</Button>
        )}
        <Button className={popup.primary} onClick={onDone} disabled={undoing}>Done</Button>
      </div>
    </>
  )
}
