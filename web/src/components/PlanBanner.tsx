import { useState } from 'react'

import { CHAIN_COLORS } from '../lib/chainColor'
import type { RoomStatus } from '../hooks/useDraftRoom'

/**
 * Bar across the top of the wall on a shared drawing (/d/<id>): who else
 * is drawing it, and anything that stops this visitor from drawing.
 */
interface Props {
  status: RoomStatus
  /** The drawing is on another chain's wall. */
  otherChain: { name: string; onSwitch: () => void } | null
  people: number
  lockedByOther: boolean
  busy: boolean
  /** Every pixel of the drawing is on the wall already. */
  finished: boolean
  /** Leave the drawing and show the plain wall. */
  onClose: () => void
}

export function PlanBanner({ status, otherChain, people, lockedByOther, busy, finished, onClose }: Props) {
  const [copied, setCopied] = useState(false)
  const copy = {
    label: copied ? 'copied ✓' : 'copy link',
    onClick: () => {
      void navigator.clipboard
        ?.writeText(window.location.href)
        .then(() => {
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1500)
        })
        .catch(() => {})
    },
  }

  let text: string
  let cta: { label: string; onClick: () => void } | null = copy
  if (status === 'missing') {
    text = "this link doesn't lead to a drawing any more. the wall is still here, though"
    cta = { label: 'see the wall →', onClick: onClose }
  } else if (status === 'unavailable') {
    text = "shared drawings aren't available on this copy of the site"
    cta = { label: 'see the wall →', onClick: onClose }
  } else if (status === 'full') {
    text = 'this drawing is full right now. try again in a bit'
    cta = null
  } else if (otherChain) {
    text = `this drawing is on the ${otherChain.name} wall`
    cta = { label: `go to ${otherChain.name} →`, onClick: otherChain.onSwitch }
  } else if (status === 'connecting') {
    text = 'opening the drawing…'
  } else if (lockedByOther) {
    text = 'someone is painting this right now. drawing is paused until they finish'
  } else if (busy) {
    text = "this drawing has had a busy day. it's read only until tomorrow"
  } else if (finished) {
    text = "every pixel of this drawing is on the wall. keep drawing to add more"
  } else if (people > 1) {
    text = `drawing together. ${people} people here, and whoever paints it pays for all of it`
  } else {
    text = "you're the only one here. send the link to a friend and draw it together"
  }

  return (
    <div
      className="launch-banner plan-banner"
      style={{ ['--tw-launch' as string]: CHAIN_COLORS.anvil }}
      role="region"
      aria-label="Shared drawing"
    >
      <div className="launch-banner-main">
        <span className="launch-banner-tag">shared drawing</span>
        <span className="launch-banner-text" aria-live="polite">{text}</span>
        {cta && (
          <button type="button" className="launch-banner-cta plan-banner-cta" onClick={cta.onClick}>
            {cta.label}
          </button>
        )}
      </div>
      <button type="button" className="launch-banner-close" onClick={onClose} aria-label="Leave this drawing">
        ✕
      </button>
    </div>
  )
}
