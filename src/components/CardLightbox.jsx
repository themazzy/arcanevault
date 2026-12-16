import { createPortal } from 'react-dom'
import { Modal } from './UI'
import fantasy from '../styles/fantasy.module.css'
import CardImg from './CardImg'
import styles from './CardLightbox.module.css'

// Scanner and picker overlays have their own stacking contexts. Keep taps in
// the portal from also selecting a card in the row that opened it.
export function CardOverlay({ children }) {
  return createPortal(
    <div className={styles.layer} onClick={e => e.stopPropagation()}>
      {children}
    </div>,
    document.body,
  )
}

export default function CardLightbox({ image, name, onClose, onDetails }) {
  return (
    <CardOverlay>
      <Modal ariaLabel={name || 'Card preview'} autoHeight={false} showClose={false}
        onClose={onClose} className={styles.preview}>
        <button type="button" className={styles.image} onClick={onClose} aria-label="Close preview">
          <CardImg url={image} forceTier="large" alt={name || ''} />
        </button>
        <div className={`${fantasy.surface} ${styles.actions}`}>
          <button type="button" className={fantasy.action} onClick={onClose}>Close</button>
          {onDetails && <button type="button" className={fantasy.primary} onClick={onDetails}>Card details</button>}
        </div>
      </Modal>
    </CardOverlay>
  )
}
