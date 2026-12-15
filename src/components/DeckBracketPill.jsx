import { deckBracketSummary, deckBracketTitle } from '../lib/commanderBracket'

// The bracket pill on deck tiles and headers. Reads only the description
// mirror, and shows nothing for a deck not yet checked under the current
// rules (an older number meant something else; see deckBracketSummary).
// `prefix` is the text before the number ("B" on tiles, "Bracket " on wider
// rows); `showLabel` adds " · High-Power". Oathbreaker and both Brawl formats
// add " · Unofficial": brackets are only defined for Commander.
export default function DeckBracketPill({ meta, className, prefix = 'B', showLabel = true, tinted = true }) {
  const summary = deckBracketSummary(meta)
  if (!summary) return null
  const title = deckBracketTitle(summary)
  return (
    <span
      className={className}
      style={tinted ? { borderColor: `${summary.color}55`, color: summary.color } : { color: summary.color }}
      title={title}
      aria-label={title}
    >
      {prefix}{summary.bracket}{showLabel ? ` · ${summary.label}` : ''}{summary.unofficial ? ' · Unofficial' : ''}
    </span>
  )
}
