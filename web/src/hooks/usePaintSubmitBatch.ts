import { useCallback, useRef, useState } from 'react'
import { encodeFunctionData, type Address, type Hex } from 'viem'
import { useQueryClient } from '@tanstack/react-query'
import { useAccount, useCapabilities, useConfig, usePublicClient, useSendCalls, useWriteContract } from 'wagmi'
import { waitForCallsStatus } from 'wagmi/actions'

import { canvasAddress, canvasAbi } from '../contracts/canvas'
import { chainNeedsExplicitGas } from '../lib/chainCaps'
import { chunkDraft, isTransparent, TRANSPARENT, type PaintChunk } from '../lib/chunkDraft'
import { allocateChunkFunding, chunkCostWeights, chunkQuotes, QUOTE_BATCH_BYTES, SLIPPAGE_BPS } from '../lib/chunkFunding'
import { decodeCanvasError, type DecodedCanvasError } from '../lib/decodeCanvasError'
import { settleCalls, settleTransaction, type ReceiptClient, type Settled } from '../lib/settlePaint'
import { useViewerChainId } from '../lib/viewerChain'
import type { PaintDraft } from './usePaintDraft'
import { TILE_SIZE } from './useTilePixels'

// Matches Canvas.sol's BPS = 10_000.
const BPS = 10_000n

export interface PaintSubmitBatchArgs {
  draft: PaintDraft
  link: string
  referrer?: Address
  /**
   * Slippage-capped max TOTAL cost across every chunk, in native wei. The
   * hook divides this proportionally by pixel count to cap each chunk's
   * msg.value and maxTotalCost.
   */
  maxTotalCost: bigint
  /** Must equal `maxTotalCost`; total sent across all chunks. */
  value: bigint
  reserveMultiplierBps?: bigint
  /**
   * Hard chunk cap. Mirrored from Canvas.maxPixelsPerTx. Passed in rather
   * than hardcoded so raising the on-chain cap is a one-liner here.
   */
  maxPixelsPerTx: number
  /**
   * When true, pre-flight reads pixelAt for every pixel in the draft and
   * masks any pixel whose current on-chain color matches the draft as
   * transparent (0xFFFFFFFF). The contract skips transparent pixels
   * with no charge, so a retry after a partial paint pays only for the
   * pixels that actually changed. Worth the multicall round-trip when
   * the user is intentionally retrying; default off for fresh paints
   * where every pixel is dirty by definition. Done regardless after a
   * paint that only partly went through.
   */
  skipUnchanged?: boolean
}

/**
 * Paint submission that handles both single-chunk and multi-chunk stamps.
 *
 *   - Stamp fits in one tx → useWriteContract path (one signature, one tx).
 *   - Stamp needs chunking → wallet capability check:
 *       - EIP-5792 `atomic: 'supported'` on this chain → useSendCalls (one
 *         signature, N txs broadcast as an atomic batch where the chain
 *         allows it).
 *       - Otherwise → sequential useWriteContract loop (N signatures).
 *
 * Progress is exposed so the UI can show "submitting chunk 3 of 7" for the
 * sequential path; the atomic path lands in one observable step.
 */
/**
 * Pre-flight: read pixelAt for every pixel in the draft and return a
 * new colors array where any pixel whose current on-chain color matches
 * the draft is masked transparent (0xFFFFFFFF). The contract skips
 * those pixels with no charge, making retries after partial paints
 * pay only for actually-dirty pixels.
 *
 * Cost: one multicall of pixelAt reads over the draft's opaque pixels,
 * sent about 480 to a request. viem's default request is 1 KB of calldata,
 * which would be some 15 reads each and hundreds of requests for a large
 * stamp, a share of them through our own Worker.
 *
 * Note: this checks color match only. URL match would require resolving
 * the chain's linkId for our retry URL, which the registry doesn't
 * expose as a public view. If the user changed the URL between
 * attempts the unchanged-color pixels will still be masked transparent
 * — the chain's existing linkId stays attached, which is correct
 * (those pixels aren't being repainted, so their link is whatever was
 * already there). The masked pixels get NO link change. Pixels that
 * DO get repainted use the user's new link as part of the paint call.
 *
 * `justPainted` ("x,y" to colour) is what our own receipts already prove, for
 * the public RPCs that lag a few blocks behind them. Throws if any pixel
 * can't be read: guessing would mean paying for it again.
 */
async function maskUnchangedPixels(
  publicClient: NonNullable<ReturnType<typeof usePublicClient>>,
  draft: PaintDraft,
  canvasAddr: Address,
  justPainted: ReadonlyMap<string, number>,
): Promise<{ colors: number[]; skipped: number }> {
  const { x, y, w, h, colors } = draft
  const reads = []
  const readIndex: number[] = []
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      if (isTransparent(colors[dy * w + dx])) continue
      readIndex.push(dy * w + dx)
      reads.push({
        address: canvasAddr,
        abi: canvasAbi,
        functionName: 'pixelAt' as const,
        args: [x + dx, y + dy] as const,
      })
    }
  }

  // multicall returns Result<T>[] where each entry is a status + value.
  // viem's wagmi-bundled multicall handles batching against Multicall3
  // automatically when the chain has it.
  const results = await publicClient.multicall({
    contracts: reads,
    allowFailure: true,
    batchSize: QUOTE_BATCH_BYTES,
  })

  const masked = colors.slice()
  let skipped = 0
  for (let k = 0; k < readIndex.length; k++) {
    const i = readIndex[k]
    const r = results[k]
    if (!r || r.status !== 'success') throw new Error('pixelAt read failed')
    if (justPainted.get(`${x + (i % w)},${y + Math.floor(i / w)}`) === (masked[i] & 0x00ffffff)) {
      masked[i] = TRANSPARENT
      skipped++
      continue
    }
    // pixelAt returns (uint24 color, uint256 lastPrice, uint32 linkId).
    // An earlier version of this code assumed a fourth `lastPaintedAt`
    // field and read tuple[2] as if it were a timestamp — that's actually
    // linkId, so pixels with no link looked unpainted and pixels with a
    // link looked painted regardless of state. The right "is unpainted"
    // signal is lastPrice === 0n: the contract only stores a non-zero
    // lastPrice when a pixel has been written.
    const tuple = r.result as readonly [number, bigint, number]
    const currentColor = tuple[0]
    const lastPrice = tuple[1]
    if (lastPrice === 0n) continue // unpainted; must repaint
    // Compare 24-bit RGB only; high byte is the contract's transparency
    // marker and not stored.
    if ((currentColor & 0x00ffffff) === (masked[i] & 0x00ffffff)) {
      // Exactly 0xFFFFFFFF: the contract skips only that value and reverts
      // InvalidColor on any other colour with high bits set.
      masked[i] = TRANSPARENT
      skipped++
    }
  }
  return { colors: masked, skipped }
}

interface PaintState {
  /** pending: a wallet prompt is open. confirming: sent, no receipt yet. */
  status: 'idle' | 'pending' | 'confirming' | 'success' | 'error'
  progress: { done: number; total: number } | null
  hash: Hex | null
  decodedError: DecodedCanvasError | null
  note: string | null
}
const IDLE: PaintState = { status: 'idle', progress: null, hash: null, decodedError: null, note: null }

/** How long our own receipts are trusted over what an RPC says. */
const RECENT_MS = 120_000

export function usePaintSubmitBatch() {
  // Intended chain = the viewer chain (what the user is looking at and was
  // quoted on). The wallet's actual chain (`useAccount().chainId`, NOT
  // wagmi's clamped useChainId) must match at submit time, and every tx is
  // pinned to the intended chain explicitly, so a wallet sitting on an
  // unsupported network can never fire a value transfer at a codeless
  // address.
  const { address, chainId: walletChainId } = useAccount()
  const chainId = useViewerChainId()
  // Canvas contract address for the chain we're painting on (v1 chains share
  // one address; HyperEVM is a distinct v1.1 address). See canvas.ts.
  // Undefined when the chain has no canvas deployment.
  const canvasAddr = canvasAddress(chainId)
  const queryClient = useQueryClient()
  const publicClient = usePublicClient({ chainId })

  const config = useConfig()
  const { writeContractAsync } = useWriteContract()
  // EIP-5792, one signature for several transactions.
  const { sendCallsAsync } = useSendCalls()

  // Feature-detect EIP-5792 + atomic support for the connected chain.
  // wagmi types `useCapabilities` as `{[chainId: string]: Capabilities}` or
  // (in some paths) per-chain; index by chainId after casting to a string.
  const { data: capabilities } = useCapabilities({
    account: address,
    chainId,
    query: { enabled: !!address && !!chainId },
  })
  const canAtomicBatch =
    chainId !== undefined &&
    (capabilities as Record<string | number, { atomic?: { status?: string } }> | undefined)?.[chainId]
      ?.atomic?.status === 'supported'

  const [state, setState] = useState<PaintState>(IDLE)

  // One paint at a time. `run` is the number of the paint whose progress is on
  // screen; reset() moves it on, and what's left of the old one then finishes
  // quietly, without prompting for its remaining parts.
  const run = useRef(0)
  const busy = useRef(false)

  // What went through of a paint that didn't go through in full. Until a paint
  // completes, the next one on this chain checks the wall first and leaves out
  // what is already there.
  const partial = useRef<{ chainId: number; at: number; pixels: Map<string, number> } | null>(null)

  /**
   * Refetch the wall where this paint touched it. Only those tiles: refetching
   * all 70 on a loaded canvas drove the tab past 4 GB. Now, and again a few
   * times, because the block that was just mined is often not yet queryable
   * on the load-balanced public RPCs.
   */
  const refreshWall = useCallback(
    (rect: { x: number; y: number; w: number; h: number }) => {
      const tx0 = Math.floor(rect.x / TILE_SIZE)
      const ty0 = Math.floor(rect.y / TILE_SIZE)
      const tx1 = Math.ceil((rect.x + rect.w) / TILE_SIZE)
      const ty1 = Math.ceil((rect.y + rect.h) / TILE_SIZE)
      const refresh = () => {
        queryClient.invalidateQueries({ queryKey: ['painted-regions'] })
        queryClient.invalidateQueries({ queryKey: ['leaderboard-pixels'] })
        queryClient.invalidateQueries({
          predicate: ({ queryKey: k }) =>
            Array.isArray(k) &&
            k[0] === 'tile-pixels' &&
            typeof k[3] === 'number' &&
            typeof k[4] === 'number' &&
            k[3] >= tx0 &&
            k[3] < tx1 &&
            k[4] >= ty0 &&
            k[4] < ty1,
        })
      }
      refresh()
      for (const ms of [2500, 6000, 12000]) window.setTimeout(refresh, ms)
    },
    [queryClient],
  )

  const submit = useCallback(
    async (args: PaintSubmitBatchArgs) => {
      if (!address) throw new Error('Wallet not connected')
      if (busy.current) return
      busy.current = true
      const mine = ++run.current
      const onScreen = () => run.current === mine
      const show = (next: Partial<PaintState>) => {
        if (onScreen()) setState((s) => ({ ...s, ...next }))
      }
      const fail = (friendly: string, raw: string, progress: PaintState['progress'] = null) =>
        show({ status: 'error', progress, hash: null, note: null, decodedError: { friendly, raw } })
      try {
        await paint()
      } finally {
        if (onScreen()) busy.current = false
      }

      async function paint() {
        // Hard pre-send guards. Both `writeContractAsync` and
        // `sendCallsAsync` below also pin the chain, but the wallet's REAL
        // chain (useAccount().chainId) can sit on a network wagmi never
        // configured; abort with a clear error instead of letting any
        // wallet-side fallback broadcast on the wrong chain.
        if (!canvasAddr || chainId === undefined || !publicClient) {
          fail('tagwall has no canvas deployment on this chain. Switch chains to paint.', `no canvas address for chain ${chainId}`)
          return
        }
        if (walletChainId !== chainId) {
          fail(
            `Your wallet is on chain ${walletChainId ?? 'unknown'} but this canvas is on chain ${chainId}. ` +
              'Switch your wallet to the matching chain and re-quote.',
            `wallet chain ${walletChainId} != viewer chain ${chainId}`,
          )
          return
        }
        setState({ ...IDLE, status: 'pending' })

        // Leave out what's already on the wall: when asked to, and always when
        // the last paint only partly went through. The contract skips
        // transparent pixels and charges nothing for them.
        const before = partial.current?.chainId === chainId ? partial.current : null
        let workingDraft = args.draft
        let skipped = 0
        if (args.skipUnchanged || before) {
          const recent = before && Date.now() - before.at < RECENT_MS ? before.pixels : new Map<string, number>()
          try {
            const masked = await maskUnchangedPixels(publicClient, args.draft, canvasAddr, recent)
            workingDraft = { ...args.draft, colors: masked.colors }
            skipped = masked.skipped
          } catch (e) {
            fail(
              "Couldn't check which pixels are already on the wall, so nothing was sent. Try again in a moment.",
              String(e),
            )
            return
          }
        }

        const chunks = chunkDraft(workingDraft, args.maxPixelsPerTx)
        if (chunks.length === 0) {
          // Every pixel is transparent, or already on the wall in the right
          // colour. The contract would revert EmptyStamp, so say so instead of
          // opening the wallet.
          fail(
            skipped > 0
              ? 'Every pixel of this tag is already on the wall. Nothing left to pay for.'
              : 'There are no visible pixels to paint.',
            'no opaque pixels after chunking',
          )
          return
        }
        const reserveBps = args.reserveMultiplierBps ?? BPS

        // Proportional allocation of max cost + msg.value per chunk, weighted by
        // each chunk's LIVE on-chain quote rather than its pixel count. Pixel-
        // count weighting under-funds bands that cover pricier (recently-painted)
        // pixels and reverts PriceAboveMax even when the aggregate is sufficient;
        // see chunkCostWeights for the full rationale. We split against the
        // CONSTANT total weight (not a running remainder) so the per-chunk shares
        // sum to the caller-supplied total within floor rounding; the last chunk
        // gets whatever's left to absorb the few-wei rounding residue.
        // wagmi bundles its own copy of viem, so its PublicClient is nominally a
        // distinct type from the top-level viem one chunkCostWeights is typed
        // against (identical shape, different module identity). Cast across that
        // boundary; the runtime object is the same multicall-capable client.
        const quoteClient = publicClient as unknown as NonNullable<Parameters<typeof chunkCostWeights>[0]>
        let weights: bigint[]
        let { value, maxTotalCost } = args
        if (skipped > 0) {
          // The caller's total is for the whole tag. Spread over what's left of
          // it, it would lift every cap far above the real price.
          const quotes = await chunkQuotes(quoteClient, chunks, canvasAddr)
          if (!quotes) {
            fail("Couldn't get a price for the rest of this tag, so nothing was sent. Try again in a moment.", 'quote read failed')
            return
          }
          weights = quotes
          const cost = (quotes.reduce((sum, q) => sum + q, 0n) * reserveBps) / BPS
          const cap = (cost * (BPS + SLIPPAGE_BPS)) / BPS
          if (cap < maxTotalCost) value = maxTotalCost = cap
        } else {
          weights = await chunkCostWeights(quoteClient, chunks, canvasAddr)
        }
        const funding = allocateChunkFunding({ chunks, weights, value, maxTotalCost })

        const chunkCalls = chunks.map((chunk, i) => {
          const { value: chunkValue, maxTotalCost: chunkMax } = funding[i]

          const data = encodeFunctionData({
            abi: canvasAbi,
            functionName: 'paint',
            args: [
              chunk.x,
              chunk.y,
              chunk.w,
              chunk.h,
              chunk.colors as readonly number[],
              args.link,
              args.referrer ?? ('0x0000000000000000000000000000000000000000' as Address),
              '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex,
              chunkMax,
              reserveBps,
            ],
          })

          return {
            chunk,
            data,
            value: chunkValue,
            maxTotalCost: chunkMax,
          }
        })

        const total = chunkCalls.length
        show({ progress: { done: 0, total } })

        const slow = () =>
          show({
            note:
              'Still waiting for the network. Your payment may yet go through, so there is nothing to do here. ' +
              'If your wallet shows it as failed or dropped, reload this page before trying again.',
          })

        /** Record and report what became of the parts that were sent. */
        const finish = (sent: PaintChunk[], results: Settled[], stopped: DecodedCanvasError | null) => {
          const painted = sent.filter((_, i) => results[i].painted)
          if (painted.length > 0) refreshWall(args.draft)
          if (painted.length === total) {
            if (onScreen()) partial.current = null
            show({ status: 'success', note: null, hash: results.at(-1)?.hash ?? null })
            return
          }
          if (painted.length > 0 || before) {
            const pixels = new Map(before?.pixels)
            for (const c of painted) {
              c.colors.forEach((color, i) => {
                if (!isTransparent(color)) pixels.set(`${c.x + (i % c.w)},${c.y + Math.floor(i / c.w)}`, color & 0x00ffffff)
              })
            }
            partial.current = { chainId, at: Date.now(), pixels }
          }
          if (stopped && sent.length === 0) {
            show({ status: 'error', progress: null, hash: null, note: null, decodedError: stopped })
          } else if (total === 1) {
            fail('The transaction did not go through, so you paid only its network fee. The price may have changed: check it and try again.', 'reverted, cancelled or replaced')
          } else {
            fail(
              (painted.length > 0
                ? `${painted.length} of ${total} parts of this tag are on the wall. `
                : 'This tag did not go through in full. ') +
                'Try again to finish it: the wall is checked first, and you pay only for what is missing.',
              stopped?.raw ?? 'some parts reverted, or were cancelled or replaced',
              { done: painted.length, total },
            )
          }
        }

        // Some chains (Arbitrum Orbit, e.g. Robinhood 4663) report a 2^50
        // block gas limit that injected wallets fall back to when they can't
        // self-estimate, so the wallet shows a nonsensical multi-thousand-ETH
        // fee and "network fee unavailable". Pre-estimate via the RPC and hand
        // the wallet an explicit limit so it shows the true fee. Best-effort:
        // on estimate failure, return no override and let the wallet estimate
        // (the working default on every other chain). The +50% headroom
        // absorbs Arbitrum L1-fee variance between estimate and inclusion;
        // unused gas is refunded, so over-estimating only affects the max.
        const gasFor = async (
          data: Hex,
          txValue: bigint,
        ): Promise<{
          gas?: bigint
          maxFeePerGas?: bigint
          maxPriorityFeePerGas?: bigint
        }> => {
          if (!chainNeedsExplicitGas(chainId) || !publicClient || !address || !canvasAddr) {
            return {}
          }
          try {
            const [est, gasPrice] = await Promise.all([
              publicClient.estimateGas({
                account: address,
                to: canvasAddr,
                data,
                value: txValue,
              }),
              publicClient.getGasPrice(),
            ])
            // Pin the fee fields too, not just the gas limit. Arbitrum Orbit
            // has no priority fee (eth_maxPriorityFeePerGas = 0), and the
            // wallet's own attempt to fetch fee data for this unrecognised
            // chain fails, which is what leaves "network fee unavailable".
            // Supplying maxFeePerGas + maxPriorityFeePerGas gives the wallet
            // everything it needs to render the real fee. maxFee at 2x the
            // current price is headroom against base-fee movement; Arbitrum
            // charges the base fee and refunds the rest, so it's not extra cost.
            return {
              gas: (est * 3n) / 2n,
              maxFeePerGas: gasPrice * 2n,
              maxPriorityFeePerGas: 0n,
            }
          } catch {
            return {}
          }
        }

        // Several parts in one signature, where chain and wallet support it.
        if (total > 1 && canAtomicBatch) {
          let id: string
          try {
            id = (
              await sendCallsAsync({
                chainId,
                calls: chunkCalls.map((c) => ({ to: canvasAddr, data: c.data, value: c.value })),
              })
            ).id
          } catch (e) {
            finish([], [], decodeCanvasError(e))
            return
          }
          show({ status: 'confirming', progress: { done: total, total } })
          const result = await settleCalls((timeout) => waitForCallsStatus(config, { id, timeout }), slow)
          // Some wallets report a batch as failed when part of it did land.
          if (!result.painted && !partial.current) partial.current = { chainId, at: Date.now(), pixels: new Map() }
          finish(chunks, chunks.map(() => result), null)
          return
        }

        // One signature per part. Nothing counts as painted before its receipt,
        // and a refused prompt still leaves the earlier parts to wait for.
        const sent: PaintChunk[] = []
        const hashes: Hex[] = []
        let stopped: DecodedCanvasError | null = null
        for (const c of chunkCalls) {
          if (!onScreen()) break
          show({ status: 'pending', progress: { done: sent.length, total } })
          try {
            const hash = await writeContractAsync({
              address: canvasAddr,
              abi: canvasAbi,
              chainId,
              functionName: 'paint',
              args: [
                c.chunk.x,
                c.chunk.y,
                c.chunk.w,
                c.chunk.h,
                c.chunk.colors as readonly number[],
                args.link,
                args.referrer ?? ('0x0000000000000000000000000000000000000000' as Address),
                '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex,
                c.maxTotalCost,
                reserveBps,
              ],
              value: c.value,
              ...(await gasFor(c.data, c.value)),
            })
            sent.push(c.chunk)
            hashes.push(hash)
          } catch (e) {
            stopped = decodeCanvasError(e)
            break
          }
        }
        if (hashes.length > 0) {
          show({
            status: 'confirming',
            hash: hashes[hashes.length - 1],
            progress: { done: sent.length, total },
            note:
              total === 1
                ? null
                : stopped
                  ? `Stopped at part ${sent.length + 1} of ${total}. Waiting for the ${sent.length} already sent…`
                  : `All ${total} parts sent. Waiting for them to be confirmed…`,
          })
        }
        const receipts = publicClient as unknown as ReceiptClient
        finish(sent, await Promise.all(hashes.map((h) => settleTransaction(receipts, h, slow))), stopped)
      }
    },
    [address, walletChainId, chainId, canvasAddr, canAtomicBatch, publicClient, config, refreshWall, writeContractAsync, sendCallsAsync],
  )

  /** Forget the paint on screen, for another draft. One that was already sent
   *  still goes through. */
  const reset = useCallback(() => {
    run.current++
    busy.current = false
    setState(IDLE)
  }, [])

  return {
    submit,
    status: state.status,
    progress: state.progress,
    hash: state.hash,
    decodedError: state.decodedError,
    /** What to tell the visitor while a sent paint is being waited for. */
    note: state.note,
    canAtomicBatch,
    reset,
  }
}

/**
 * Previous single-call API. Kept as a thin wrapper over the batch hook so
 * callers that only submit one paint don't need to pass chunk info.
 */
export type { PaintChunk }
