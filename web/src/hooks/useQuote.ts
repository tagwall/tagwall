import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { usePublicClient, useReadContract } from 'wagmi'

import { canvasAddress, canvasAbi } from '../contracts/canvas'
import { opaqueRuns } from '../lib/chunkDraft'
import { QUOTE_BATCH_BYTES } from '../lib/chunkFunding'
import { useViewerChainId } from '../lib/viewerChain'
import { useDebounced } from './useDebounced'
import type { PaintDraft } from './usePaintDraft'

/**
 * Live cost quote for a rectangular region via `canvas.quote()`. Returns the
 * total native-wei cost and pixel count; refetches when the region changes
 * and when any paint lands (TanStack Query invalidates by staleTime).
 *
 * Priced on the viewer chain: usePaintSubmitBatch forces wallet == viewer
 * before any tx goes out, so this is the chain the user will actually pay on.
 *
 * Disabled when no region is provided or the chain has no canvas.
 */
export function useQuote(region: { x: number; y: number; w: number; h: number } | null) {
  const chainId = useViewerChainId()
  const address = canvasAddress(chainId)
  const enabled = !!region && !!address
  const { data, isLoading, error } = useReadContract({
    address,
    abi: canvasAbi,
    chainId,
    functionName: 'quote',
    args: enabled ? [region!.x, region!.y, region!.w, region!.h] : undefined,
    query: {
      enabled,
      // Re-quote every 8s while a draft sits still so a concurrent paint from
      // someone else doesn't leave the user looking at a stale cost.
      refetchInterval: QUOTE_REFRESH_MS,
      staleTime: 4_000,
    },
  })

  const total = (data as readonly [bigint, number] | undefined)?.[0] ?? null
  const pixelsAffected = (data as readonly [bigint, number] | undefined)?.[1] ?? null

  return { total, pixelsAffected, isLoading, error }
}

/** A draft somebody is about to pay for is re-priced this often. */
const QUOTE_REFRESH_MS = 8_000
/**
 * A shared drawing is priced for everyone who opens its link, most of whom
 * are only drawing or looking, and some of these reads go through our own
 * Worker. A change to the drawing re-prices it straight away, and the paint
 * itself re-reads the chain anyway.
 */
const SHARED_QUOTE_REFRESH_MS = 120_000

/** How long a drawing must sit still before it is re-priced. */
const DRAWN_QUOTE_DEBOUNCE_MS = 350

/**
 * Cost quote for whatever draft is on the wall.
 *
 * An uploaded image is priced as its rectangle (PaintControls scales that
 * by the opaque fraction). A hand-drawn tag, shared or not,
 * is mostly transparent and its pixels can sit on tags of any price, so it
 * is priced exactly instead: one
 * quote() per horizontal run of drawn pixels, summed, in one multicall.
 *
 * `isStale` is true while the drawing has changed since the last price
 * landed; the paint button waits for it so a just-added pixel is never
 * left out of the slippage cap. The previous price stays on screen meanwhile
 * so the cost doesn't flicker on every click.
 */
export function useDraftQuote(draft: PaintDraft | null, opts: { shared?: boolean } = {}) {
  const drawn = draft && draft.kind !== 'image' ? draft : null
  const rect = useQuote(drawn ? null : draft)

  const chainId = useViewerChainId()
  const address = canvasAddress(chainId)
  const publicClient = usePublicClient({ chainId })
  const settled = useDebounced(drawn, DRAWN_QUOTE_DEBOUNCE_MS)
  const runs = useMemo(() => (settled ? opaqueRuns(settled) : []), [settled])
  const runsKey = useMemo(() => runs.map((r) => `${r.x},${r.y},${r.w}`).join(';'), [runs])
  const runsQuery = useQuery({
    queryKey: ['quote-runs', chainId, address, runsKey],
    enabled: !!drawn && !!address && !!publicClient && runs.length > 0,
    queryFn: async () => {
      const results = await publicClient!.multicall({
        contracts: runs.map((r) => ({
          address: address!,
          abi: canvasAbi,
          functionName: 'quote' as const,
          args: [r.x, r.y, r.w, 1] as const,
        })),
        allowFailure: false,
        batchSize: QUOTE_BATCH_BYTES,
      })
      return results.reduce((sum, q) => sum + (q as readonly [bigint, number])[0], 0n)
    },
    placeholderData: keepPreviousData,
    refetchInterval: opts.shared ? SHARED_QUOTE_REFRESH_MS : QUOTE_REFRESH_MS,
    staleTime: 4_000,
  })

  if (!drawn) return { total: rect.total, isLoading: rect.isLoading, isStale: false, error: rect.error }
  return {
    total: runsQuery.data ?? null,
    isLoading: runs.length > 0 && runsQuery.data === undefined && !runsQuery.error,
    isStale: settled !== drawn || runsQuery.isPlaceholderData,
    error: runsQuery.error,
  }
}
