import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { CommunityDeckTile } from './Builder'

function renderTile(officialLabel) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <CommunityDeckTile
        deck={{ id: 'deck-1', name: 'Forces of the Imperium', type: 'builder_deck', user_id: 'u1' }}
        meta={{ format: 'commander' }}
        fmt={{ id: 'commander', label: 'Commander', isEDH: true }}
        isOwn={false}
        creatorNick="Deckloom"
        officialLabel={officialLabel}
        navigate={() => {}}
      />
    </MemoryRouter>,
  )
}

describe('CommunityDeckTile official badge', () => {
  it('labels a deck from an official account', () => {
    const html = renderTile('Deckloom')
    expect(html).toContain('Official Deckloom account')
    expect(html).toContain('official Deckloom deck')
  })

  it('shows no badge for everyone else', () => {
    expect(renderTile(null)).not.toContain('Official')
  })
})
