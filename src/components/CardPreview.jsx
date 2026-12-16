import { useState } from 'react'
import { CardDetail } from './CardComponents'
import CardLightbox, { CardOverlay } from './CardLightbox'
import { useSettings } from './SettingsContext'

// Some suggestions only carry a front image. Preserve the displayed printing
// when the URL identifies it, falling back to an exact name lookup otherwise.
function previewCard(card) {
  const image = card.image || card.image_uri
  const imageId = image?.match(/^https:\/\/cards\.scryfall\.io\/[^/]+\/(?:front|back)\/\w\/\w\/([a-f0-9-]{36})\./i)?.[1]
  return {
    ...card,
    scryfall_id: imageId || card.scryfall_id,
    image_uris: card.image_uris || (image ? { normal: image } : undefined),
  }
}

export function PreviewDetails({ card, onClose, ...navigation }) {
  const { price_source } = useSettings()
  const printing = previewCard(card)
  return (
    <CardOverlay>
      <CardDetail card={printing} sfCard={printing} readOnly priceSource={price_source}
        onClose={onClose} {...navigation} />
    </CardOverlay>
  )
}

export default function CardPreview({ card, onClose }) {
  const [details, setDetails] = useState(false)
  if (details) return <PreviewDetails card={card} onClose={() => setDetails(false)} />
  return (
    <CardLightbox image={card.image} name={card.name} onClose={onClose}
      onDetails={card.name || card.scryfall_id ? () => setDetails(true) : undefined} />
  )
}
