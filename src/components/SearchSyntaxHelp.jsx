import { useMemo, useRef, useState } from 'react'
import { Modal, SearchInput } from './UI'
import { HelpIcon, SearchIcon, ExternalLinkIcon } from '../icons'
import {
  SCRYFALL_SYNTAX_URL,
  SYNTAX_BASICS,
  SYNTAX_OPERATORS,
  sectionsForContext,
  filterSections,
} from '../lib/searchSyntaxGuide'
import styles from './SearchSyntaxHelp.module.css'

const INTROS = {
  scryfall: 'Type plain words to search card names, or use keywords to search like Scryfall. Tap any example to try it.',
  collection: 'Plain words filter by name, set code or set name. Keywords filter the cards you own. Only the keywords below work here; Card Lookup on Home understands the full Scryfall list.',
}

/**
 * The small "?" next to a card search box. Opens the syntax reference.
 *
 *   context — 'scryfall' (Card Lookup, deck builder: the query goes to Scryfall)
 *             or 'collection' (owned-card filters: evaluated locally, fewer keywords)
 *   onPick  — called with an example query when the user taps it
 */
export function SearchSyntaxHelp({ context = 'scryfall', onPick, className = '' }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className={`${styles.trigger} ${className}`}
        onClick={() => setOpen(true)}
        aria-label="Search syntax help"
        title="Search syntax help"
      >
        <HelpIcon size={14} />
      </button>
      {open && (
        <SearchSyntaxHelpModal
          context={context}
          onClose={() => setOpen(false)}
          onPick={onPick ? q => { setOpen(false); onPick(q) } : null}
        />
      )}
    </>
  )
}

function Example({ q, d, onPick }) {
  const body = (
    <>
      <code className={styles.exampleCode}>{q}</code>
      <span className={styles.exampleDesc}>{d}</span>
    </>
  )
  if (!onPick) return <div className={styles.example}>{body}</div>
  return (
    <button type="button" className={`${styles.example} ${styles.exampleBtn}`} onClick={() => onPick(q)}>
      {body}
    </button>
  )
}

export function SearchSyntaxHelpModal({ context = 'scryfall', onClose, onPick }) {
  const [filter, setFilter] = useState('')
  const inputRef = useRef(null)
  const sections = useMemo(() => sectionsForContext(context), [context])
  const visible = useMemo(() => filterSections(sections, filter), [sections, filter])
  const filtering = filter.trim().length > 0

  return (
    <Modal onClose={onClose} autoHeight={false} className={styles.modal} contentClassName={styles.body}>
      <h2 className={styles.title}>Search syntax</h2>
      <p className={styles.intro}>{INTROS[context] || INTROS.scryfall}</p>

      <SearchInput
        ref={inputRef}
        className={styles.filterInput}
        wrapClassName={styles.filterWrap}
        leadingIcon={<SearchIcon size={13} />}
        placeholder="Find a keyword…"
        value={filter}
        onChange={e => setFilter(e.target.value)}
        onClear={() => setFilter('')}
      />

      <div className={styles.scroll}>
        {!filtering && (
          <section className={styles.section}>
            <h3 className={styles.sectionTitle}>Basics</h3>
            <div className={styles.examples}>
              {SYNTAX_BASICS.map(ex => <Example key={ex.q} {...ex} onPick={onPick} />)}
            </div>
            <div className={styles.ops}>
              {SYNTAX_OPERATORS.map(o => (
                <div key={o.op} className={styles.opRow}>
                  <code className={styles.opCode}>{o.op}</code>
                  <span>{o.d}</span>
                </div>
              ))}
            </div>
          </section>
        )}

        {visible.map(section => (
          <section key={section.id} className={styles.section}>
            <h3 className={styles.sectionTitle}>{section.title}</h3>
            {section.note && <p className={styles.sectionNote}>{section.note}</p>}
            {section.entries.map(entry => (
              <div key={entry.keys.join('|')} className={styles.entry}>
                <div className={styles.entryHead}>
                  <span className={styles.keys}>
                    {entry.keys.map(k => (
                      <code key={k} className={styles.key}>
                        {k.includes(':') || k === '!' ? k : `${k}:`}
                      </code>
                    ))}
                  </span>
                  <span className={styles.entryDesc}>{entry.desc}</span>
                </div>
                <div className={styles.examples}>
                  {entry.examples.map(ex => <Example key={ex.q} {...ex} onPick={onPick} />)}
                </div>
              </div>
            ))}
          </section>
        ))}

        {filtering && visible.length === 0 && (
          <p className={styles.empty}>No keyword matches "{filter.trim()}".</p>
        )}

        <a className={styles.fullLink} href={SCRYFALL_SYNTAX_URL} target="_blank" rel="noopener noreferrer">
          Scryfall's full syntax guide <ExternalLinkIcon size={12} />
        </a>
      </div>
    </Modal>
  )
}
