import { useLocation, useNavigate } from 'react-router-dom'
import { Button, Modal } from '../UI'
import ui from '../UI.module.css'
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
    <Modal ariaLabel="Private builder deck saved" onClose={dismiss} className={ui.confirmModal} showClose={false}>
      <h3 className={ui.confirmTitle}>Private builder deck saved</h3>
      <div className={ui.confirmMessage}>
        <p>Your swaps are in <strong className={styles.name}>{deck.name}</strong>. The original deck and your collection are unchanged.</p>
        <p>Want to sleeve it up? Choose Make Collection Deck to review which copies to move. Nothing moves until you confirm.</p>
      </div>
      <div className={styles.actions}>
        <Button variant="primary" onClick={dismiss}>View deck</Button>
        <Button variant="secondary" onClick={() => { dismiss(); onReview() }}>Make Collection Deck</Button>
      </div>
    </Modal>
  )
}
