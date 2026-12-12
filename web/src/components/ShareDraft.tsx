import { useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { getAddress, type Address } from 'viem'

import { chainSlug } from '../lib/viewerChain'
import { startSharedDrawing } from '../lib/sharedDraft'
import type { PaintDraft } from '../hooks/usePaintDraft'

/** Chain a bare /d/<id> link opens on; other chains go in the link. */
const DEFAULT_CHAIN_ID = 369

function roomSearch(chainId: number, address?: Address): string {
  const q = new URLSearchParams()
  if (chainId !== DEFAULT_CHAIN_ID) {
    const slug = chainSlug(chainId)
    if (slug) q.set('chain', slug)
  }
  if (address) q.set('ref', getAddress(address))
  const query = q.toString()
  return query ? `?${query}` : ''
}

interface Props {
  draft: PaintDraft
  chainId: number
  /** Connected wallet. Goes in the link as ?ref= so the sharer earns 5%. */
  address?: Address
  /** The draft is a shared drawing already: hand its link on. */
  inRoom: boolean
}

/**
 * "Draw with friends": turns the image or drawing into a shared drawing
 * behind a short link and moves this page onto it, so everyone who opens
 * the link draws on the same picture. On a shared drawing, it hands the
 * link on, with the first sharer's referral left in place.
 */
export function ShareDraft({ draft, chainId, address, inRoom }: Props) {
  const navigate = useNavigate()
  const location = useLocation()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  async function start() {
    setSaving(true)
    setError(null)
    try {
      const id = await startSharedDrawing(chainId, draft)
      navigate({ pathname: `/d/${id}`, search: roomSearch(chainId, address) })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  if (!inRoom) {
    return (
      <div className="share-draft">
        <button type="button" className="pz-tag-btn pz-tag-btn-secondary" onClick={start} disabled={saving}>
          {saving ? 'Making a link…' : 'Draw with friends'}
        </button>
        <div className="pz-cta-meta-line">
          {error ??
            (address
              ? 'Get a link and draw this together, live. You earn 5% of what anyone else pays through it.'
              : 'Get a link and draw this together, live. Connect your wallet first and you earn 5% of what others pay.')}
        </div>
      </div>
    )
  }

  const url = `${window.location.origin}${location.pathname}${location.search}`
  async function copy() {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // No clipboard here; the link is on screen to select by hand.
    }
  }
  const post = `draw this with me on the tagwall\n\n${url}`
  return (
    <div className="share-draft">
      <div className="share-draft-row">
        <button type="button" className="pz-tag-btn pz-tag-btn-secondary" onClick={copy}>
          {copied ? 'Copied ✓' : 'Copy link'}
        </button>
        <a
          className="pz-tag-btn pz-tag-btn-secondary"
          href={`https://twitter.com/intent/tweet?text=${encodeURIComponent(post)}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          Post on X
        </a>
      </div>
      <input
        className="share-draft-url"
        value={url}
        readOnly
        aria-label="Link to this drawing"
        onFocus={(e) => e.currentTarget.select()}
      />
    </div>
  )
}
