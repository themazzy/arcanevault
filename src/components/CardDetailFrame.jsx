import { CloseIcon, DeckIcon } from '../icons'
import fantasy from '../styles/fantasy.module.css'
import { Modal } from './UI'
import styles from './CardComponents.module.css'

// Keep navigation and actions visible when a long rules box scrolls, including
// on set previews where only partial card data may have been revealed.
export default function CardDetailFrame({
  name, label, artwork, image, onClose, navigation, sideRails, scrollRef, children, footer,
}) {
  return (
    <Modal ariaLabel={name} onClose={onClose} autoHeight={false} showClose={false}
      allowOverflow={false} className={`${fantasy.surface} ${styles.detailModal}`}
      contentClassName={styles.detailFrame} sideRails={sideRails}>
      <div className={styles.detailIllustration} aria-hidden="true">
        {(artwork || image) && (
          <img key={artwork || image} className={artwork ? styles.detailBackdrop : styles.detailFallback}
            src={artwork || image} alt="" />
        )}
        <span className={fantasy.orrery} />
      </div>
      <div className={styles.detailBar}>
        <span><DeckIcon size={16} />{label}</span>
        {navigation}
        <button type="button" className={styles.detailClose} aria-label="Close card details" onClick={onClose}>
          <CloseIcon size={16} />
        </button>
      </div>
      <div className={styles.detailShell} ref={scrollRef}>{children}</div>
      {footer}
    </Modal>
  )
}
