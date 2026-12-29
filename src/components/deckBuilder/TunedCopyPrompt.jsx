import { useLocation, useNavigate } from 'react-router-dom'
import { Button, Modal } from '../UI'
import popup from '../Popup.module.css'
import styles from './TunedCopyPrompt.module.css'

export default function TunedCopyPrompt({ deck, onReview }) {
  const location = useLocation()
  const navigate = useNavigate()
  if (!deck?.id || location.state?.tunedCopyId !== deck.id) return null

  function dismiss() {
    // Consume this save once, including when returning from collection review.
    navigate(location.pathname, { replace: true, state: null })
  }

  return (
    <Modal ariaLabel="Private builder deck saved" onClose={dismiss} className={`${popup.surface} ${popup.panel}`} showClose={false}>
      <h3 className={popup.title}>Private deck saved</h3>
      <p className={styles.name}>{deck.name}</p>
      <p className={popup.body}>
        Your swaps are in this copy. Your original deck and your collection are unchanged.
      </p>
      <p className={`${popup.body} ${styles.review}`}>
        Make a collection deck to review which cards to move. Nothing moves until you confirm.
      </p>
      <div className={`${popup.actions} ${styles.actions}`}>
        <Button className={popup.primary} onClick={dismiss}>View deck</Button>
        <Button className={popup.secondary} onClick={() => { dismiss(); onReview() }}>Make Collection Deck</Button>
      </div>
    </Modal>
  )
}
