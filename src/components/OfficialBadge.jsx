import { CheckIcon } from '../icons'
import styles from './OfficialBadge.module.css'

/**
 * The "Deckloom" badge for accounts run by Deckloom itself (official_accounts).
 * Renders nothing for anyone else, so callers can pass any user's label.
 */
export default function OfficialBadge({ label, className = '' }) {
  if (!label) return null
  return (
    <span
      className={`${styles.badge}${className ? ` ${className}` : ''}`}
      title={`Official ${label} account`}
      aria-label={`Official ${label} account`}
    >
      <CheckIcon size={10} />
      {label}
    </span>
  )
}
