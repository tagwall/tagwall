import type { Address, PublicClient } from 'viem'

import { canvasAbi } from '../contracts/canvas'
import { isTransparent, opaqueRuns, type PaintChunk } from './chunkDraft'

/**
 * Per-chunk funding logic for multi-transaction paints.
 *
 * Split out of usePaintSubmitBatch so it can be exercised without a React
 * render: `chunkCostWeights` is an integration-testable on-chain read and
 * `allocateChunkFunding` is a pure function with no wagmi/React dependency.
 * The hook is a thin orchestration layer over these two.
 */

/**
 * How far above its quote a paint may end up costing, in basis points. Below
 * the 10% that painting over a fresh paint adds, on purpose: if the same
 * paint is ever sent twice, the second one is over its cap and reverts
 * instead of charging again. The price of that is a revert, too, when a
 * stranger has just painted the whole of the same area.
 */
export const SLIPPAGE_BPS = 900n

/** Per-chunk msg.value + maxTotalCost allocation, in native wei. */
export interface ChunkFunding {
  value: bigint
  maxTotalCost: bigint
}

/**
 * Per-chunk cost weights for proportional value/maxTotalCost allocation.
 *
 * The contract charges each chunk the SUM of its pixels' individual quotes,
 * which varies across an overwrite region: a fresh pixel costs startingPrice
 * while a recently-painted one costs lastPrice * 1.10. Weighting the caller's
 * total by pixel COUNT (the previous strategy) starves any band that happens
 * to cover pricier pixels, reverting PriceAboveMax even when the aggregate
 * funding is more than enough. We weight by each chunk's live on-chain quote
 * instead, fetched in a single multicall.
 *
 * `quote(x,y,w,h)` is additive over the disjoint bands chunkDraft produces, so
 * the weights sum to (approximately) the whole-rect quote the caller already
 * priced against; allocating `total * weight[i] / sum(weight)` keeps the user's
 * approved total intact while giving each chunk a share that matches its real
 * cost at submit time.
 *
 * Falls back to opaque-pixel-count weights (correct on a uniformly-priced or
 * fresh region) when there's no public client, only one chunk, or the
 * multicall doesn't fully succeed, never mixing the two scales, which would
 * mis-weight.
 */
export async function chunkCostWeights(
  publicClient: PublicClient | undefined,
  chunks: PaintChunk[],
  canvasAddr: Address,
): Promise<bigint[]> {
  // Fallback weight: the opaque pixels each chunk will actually be charged
  // for. Equal to `pixels` for a fully opaque chunk.
  const fallback = chunks.map((c) => BigInt(opaqueCount(c.colors)))
  if (!publicClient || chunks.length <= 1) return fallback
  return (await chunkQuotes(publicClient, chunks, canvasAddr)) ?? fallback
}

/**
 * What each chunk costs right now, in wei, or null if that can't be read in
 * full.
 */
export async function chunkQuotes(
  publicClient: PublicClient,
  chunks: PaintChunk[],
  canvasAddr: Address,
): Promise<bigint[] | null> {
  try {
    // A chunk with transparent pixels is priced run by run (only what the
    // contract charges); a fully opaque one by its whole rectangle. A
    // hand-drawn tag is mostly transparent, so a rectangle quote would
    // weight its bands by empty space rather than by what's drawn in them.
    const rects: { chunk: number; x: number; y: number; w: number; h: number }[] = []
    chunks.forEach((c, i) => {
      if (opaqueCount(c.colors) === c.pixels) rects.push({ chunk: i, x: c.x, y: c.y, w: c.w, h: c.h })
      else for (const r of opaqueRuns(c)) rects.push({ chunk: i, x: r.x, y: r.y, w: r.w, h: 1 })
    })
    if (rects.length > MAX_QUOTE_RECTS) return null
    const results = (await publicClient.multicall({
      contracts: rects.map((r) => ({
        address: canvasAddr,
        abi: canvasAbi,
        functionName: 'quote' as const,
        args: [r.x, r.y, r.w, r.h] as const,
      })),
      allowFailure: true,
      batchSize: QUOTE_BATCH_BYTES,
    })) as ReadonlyArray<{ status: 'success' | 'failure'; result?: unknown }>
    // All-or-nothing: a partial result would mix quote-scale weights (~1e13
    // wei) with pixel-count weights (~1e3), collapsing the count-weighted
    // chunks to a near-zero share. If any quote failed, use the uniform
    // pixel-count fallback for every chunk.
    if (!results.every((r) => r && r.status === 'success')) return null
    const weights = chunks.map(() => 0n)
    results.forEach((r, i) => {
      weights[rects[i].chunk] += (r.result as readonly [bigint, number])[0]
    })
    // quote() returns >= startingPrice * pixels (always > 0) for a valid
    // rect; the guard is pure defense against an unexpected 0.
    return weights.every((w) => w > 0n) ? weights : null
  } catch {
    return null
  }
}

/**
 * Upper bound on quote() calls for one weighting pass. A hand-drawn tag is
 * at most 100 × 100, so real drawings sit far below this; a noisy
 * transparent photo could exceed it and falls back to pixel counts.
 */
const MAX_QUOTE_RECTS = 2_000

/**
 * viem splits a multicall into eth_calls of this many calldata BYTES
 * (default 1,024, about 7 quote() calls). 32 KB keeps a few hundred quote
 * calls in one request.
 */
export const QUOTE_BATCH_BYTES = 32_768

function opaqueCount(colors: number[]): number {
  let n = 0
  for (const c of colors) if (!isTransparent(c)) n++
  return n
}

/**
 * Allocate a slippage-capped total `value`/`maxTotalCost` across chunks in
 * proportion to `weights`. Pure: same inputs always yield the same split.
 *
 * The split is against the CONSTANT total weight (not a running remainder) so
 * the per-chunk shares sum to the caller-supplied total within floor rounding;
 * the LAST chunk is handed whatever's left so the few-wei floor-division
 * residue is never stranded (sum of allocations === input total, exactly).
 *
 * Throws if any allocation goes negative — that can only happen if a caller
 * passes a malformed weights array, and silently forwarding a negative bigint
 * would underflow to a huge uint256 in the wallet. Fail loud instead.
 */
export function allocateChunkFunding(params: {
  chunks: PaintChunk[]
  weights: bigint[]
  value: bigint
  maxTotalCost: bigint
}): ChunkFunding[] {
  const { chunks, weights, value, maxTotalCost } = params
  const totalWeight = weights.reduce((s, w) => s + w, 0n)
  let remainingValue = value
  let remainingMax = maxTotalCost

  return chunks.map((_, i) => {
    const isLast = i === chunks.length - 1
    // totalWeight is > 0 whenever chunks is non-empty (pixel-count fallback is
    // always >= 1 per chunk, live quotes are always > 0), so the non-last
    // branch never divides by zero. The isLast branch sidesteps it regardless.
    const chunkValue = isLast ? remainingValue : (value * weights[i]) / totalWeight
    const chunkMax = isLast ? remainingMax : (maxTotalCost * weights[i]) / totalWeight
    if (chunkValue < 0n || chunkMax < 0n) {
      throw new Error(
        `Internal: chunk ${i} value allocation negative (value=${chunkValue}, max=${chunkMax}). ` +
          'This should not happen; please re-quote and retry.',
      )
    }
    remainingValue -= chunkValue
    remainingMax -= chunkMax
    return { value: chunkValue, maxTotalCost: chunkMax }
  })
}
