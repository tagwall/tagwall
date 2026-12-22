import { decodeFunctionData, encodeFunctionData, type Hex } from 'viem'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { canvasAbi } from '../src/contracts/canvas'
import { SLIPPAGE_BPS } from '../src/lib/chunkFunding'
import { settleCalls, settleTransaction } from '../src/lib/settlePaint'

/**
 * Drives the real usePaintSubmitBatch against a small model of the wall, to
 * check what somebody ends up paying when a paint is interrupted.
 */
const t = vi.hoisted(() => ({ slots: [] as unknown[], i: 0, wagmi: {} as Record<string, unknown>, atomic: false }))
vi.mock('react', () => ({
  useState: (init: unknown) => {
    const k = t.i++
    if (!(k in t.slots)) t.slots[k] = init
    return [t.slots[k], (v: unknown) => { t.slots[k] = typeof v === 'function' ? v(t.slots[k]) : v }]
  },
  useRef: (init: unknown) => (t.slots[t.i++] ??= { current: init }),
  useCallback: (f: unknown) => f,
}))
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: () => {} }) }))
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: '0x1111111111111111111111111111111111111111', chainId: 1 }),
  useConfig: () => ({}),
  usePublicClient: () => t.wagmi.client,
  useCapabilities: () => ({ data: t.atomic ? { 1: { atomic: { status: 'supported' } } } : undefined }),
  useWriteContract: () => ({ writeContractAsync: t.wagmi.write }),
  useSendCalls: () => ({ sendCallsAsync: t.wagmi.sendCalls }),
}))
vi.mock('wagmi/actions', () => ({ waitForCallsStatus: () => (t.wagmi.callsStatus as () => unknown)() }))
vi.mock('../src/lib/viewerChain', () => ({ useViewerChainId: () => 1 }))
vi.mock('../src/hooks/useTilePixels', () => ({ TILE_SIZE: 128 }))

import { usePaintSubmitBatch } from '../src/hooks/usePaintSubmitBatch'

const FLOOR = 1_000_000n
const COLOR = 0x123456
interface Paint { x: number; y: number; w: number; h: number; colors: readonly number[]; max: bigint; value: bigint }

let price: Map<string, bigint>
let sent: Paint[]
let paid: bigint
/** What the wallet does with prompt n: sign, or refuse. */
let wallet: (n: number) => void
/** Lets transaction n be mined; none is before this is called. */
let mine: ((ok?: boolean) => void)[]
let readsFail: boolean

const quoteOf = (x: number, y: number) => ((price.get(`${x},${y}`) ?? 0n) * 11n) / 10n || FLOOR
function* cells(p: Paint) {
  for (let i = 0; i < p.colors.length; i++) if (p.colors[i] !== 0xffffffff) yield [p.x + (i % p.w), p.y + Math.floor(i / p.w)]
}
/** Canvas.paint: charges each pixel's price, or reverts above the cap. */
function land(p: Paint): boolean {
  let cost = 0n
  for (const [x, y] of cells(p)) cost += quoteOf(x, y)
  if (cost > p.max || cost > p.value) return false
  for (const [x, y] of cells(p)) price.set(`${x},${y}`, quoteOf(x, y))
  paid += cost
  return true
}
function toPaint(args: readonly unknown[], value: bigint): Paint {
  const [x, y, w, h, colors, , , , max] = args as [number, number, number, number, number[], string, string, string, bigint]
  return { x, y, w, h, colors, max, value }
}

beforeEach(() => {
  vi.useRealTimers()
  vi.stubGlobal('window', { setTimeout: () => 0 })
  Object.assign(t, { slots: [], i: 0, atomic: false })
  price = new Map(); sent = []; paid = 0n; mine = []; readsFail = false
  wallet = () => {}
  const outcome: Promise<boolean>[] = []
  const send = (p: Paint): Hex => {
    wallet(sent.length + 1)
    sent.push(p)
    outcome.push(new Promise((resolve) => mine.push((ok = true) => resolve(ok && land(p)))))
    return `0x${String(sent.length - 1).padStart(64, '0')}`
  }
  t.wagmi = {
    write: async ({ args, value }: { args: unknown[]; value: bigint }) => send(toPaint(args, value)),
    sendCalls: async ({ calls }: { calls: { data: Hex; value: bigint }[] }) => {
      wallet(1)
      for (const c of calls) sent.push(toPaint(decodeFunctionData({ abi: canvasAbi, data: c.data }).args!, c.value))
      return { id: 'batch' }
    },
    client: {
      waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => ({
        status: (await outcome[Number(hash)]) ? 'success' : 'reverted',
        transactionHash: hash,
      }),
      multicall: async ({ contracts }: { contracts: { functionName: string; args: number[] }[] }) =>
        contracts.map(({ functionName, args: [x, y, w, h] }) => {
          if (readsFail) return { status: 'failure' }
          if (functionName === 'pixelAt') return { status: 'success', result: [price.has(`${x},${y}`) ? COLOR : 0, price.get(`${x},${y}`) ?? 0n, 0] }
          let sum = 0n
          for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) sum += quoteOf(x + dx, y + dy)
          return { status: 'success', result: [sum, w * h] }
        }),
    },
  }
})

const useHook = () => {
  t.i = 0
  return usePaintSubmitBatch()
}
const tick = () => new Promise((r) => setTimeout(r, 5))
const SIDE = 30
const COST = FLOOR * BigInt(SIDE * SIDE)
const max = (COST * (10_000n + SLIPPAGE_BPS)) / 10_000n
const args = {
  draft: { x: 0, y: 0, w: SIDE, h: SIDE, colors: Array(SIDE * SIDE).fill(COLOR) } as never,
  link: '', maxTotalCost: max, value: max, maxPixelsPerTx: 552,
}

describe('a paint in several parts', () => {
  it('is only a success once every part is confirmed', async () => {
    const done = useHook().submit(args)
    await tick()
    expect(sent).toHaveLength(2)
    expect(useHook().status).toBe('confirming')
    mine[0]()
    await tick()
    expect(useHook().status).toBe('confirming')
    mine[1]()
    await done
    expect(useHook().status).toBe('success')
    expect(paid).toBe(COST)
  })

  it('can be finished after a refused prompt without paying for anything twice', async () => {
    wallet = (n) => { if (n === 2) throw new Error('User rejected the request.') }
    const done = useHook().submit(args)
    await tick()
    // The first part is still on its way: no second payment on offer yet.
    expect(useHook().status).toBe('confirming')
    void useHook().submit(args)
    await tick()
    expect(sent).toHaveLength(1)
    mine[0]()
    await done
    expect(useHook().status).toBe('error')
    expect(useHook().decodedError?.friendly).toContain('1 of 2 parts')

    // The plain button, not "Finish paint".
    wallet = () => {}
    const again = useHook().submit(args)
    await tick()
    for (const m of mine) m()
    await again
    expect(useHook().status).toBe('success')
    expect(paid).toBe(COST)
    // And the rest was capped near its own price, not at the whole tag's.
    expect(sent[1].max).toBeLessThan(COST / 2n)
  })

  it('says so when a part fails', async () => {
    const done = useHook().submit(args)
    await tick()
    mine[0]()
    mine[1](false)
    await done
    expect(useHook().status).toBe('error')
    expect(useHook().hash).toBeNull()
  })

  it('sends nothing when it cannot tell what is already painted', async () => {
    readsFail = true
    await useHook().submit({ ...args, skipUnchanged: true })
    expect(sent).toHaveLength(0)
    expect(useHook().status).toBe('error')
  })

  it('stops asking for signatures once the draft is gone', async () => {
    wallet = () => useHook().reset()
    const done = useHook().submit(args)
    await tick()
    expect(sent).toHaveLength(1)
    mine[0]()
    await done
    expect(useHook().status).toBe('idle')
  })
})

describe('the same paint sent twice', () => {
  it('is over its cap the second time', () => {
    const p: Paint = { x: 0, y: 0, w: SIDE, h: SIDE, colors: args.draft['colors'], max, value: max }
    expect([land(p), land(p)]).toEqual([true, false])
    expect(paid).toBe(COST)
  })
})

describe('a one-signature batch', () => {
  it('stays pending through timeouts and ends with a transaction to show', async () => {
    t.atomic = true
    let n = 0
    t.wagmi.callsStatus = async () => {
      if (++n === 1) return { status: 'success', receipts: [{ transactionHash: '0xabc' }] }
    }
    await useHook().submit(args)
    expect(sent).toHaveLength(2)
    expect(useHook().status).toBe('success')
    expect(useHook().hash).toBe('0xabc')
  })
  it('never takes a timeout for an answer', async () => {
    const slow = vi.fn()
    const answers = [new Error('timed out'), { status: 'pending' }, { status: 'failure' }]
    const read = async () => {
      const a = answers.shift()!
      if (a instanceof Error) throw a
      return a
    }
    expect(await settleCalls(read, slow, 1)).toEqual({ painted: false, hash: null })
    expect(slow).toHaveBeenCalledTimes(2)
  })
})

describe('settleTransaction', () => {
  const receipt = { status: 'success' as const, transactionHash: '0x2' as Hex }
  it('keeps waiting when the network fails', async () => {
    let n = 0
    const slow = vi.fn()
    const client = { waitForTransactionReceipt: async () => { if (++n < 3) throw new Error('timeout'); return receipt } }
    expect(await settleTransaction(client, '0x1', slow, 1)).toEqual({ painted: true, hash: '0x2' })
    expect(slow).toHaveBeenCalledTimes(2)
  })
  it.each([['repriced', true], ['cancelled', false], ['replaced', false]] as const)('a paint that was %s: painted %s', async (reason, painted) => {
    const client = {
      waitForTransactionReceipt: async (a: { onReplaced: (r: { reason: typeof reason }) => void }) => { a.onReplaced({ reason }); return receipt },
    }
    expect((await settleTransaction(client, '0x1', () => {}, 1)).painted).toBe(painted)
  })
})

// encodeFunctionData is what the hook uses for batches; keep the model honest.
it('the model reads a paint back as it was encoded', () => {
  const zero = `0x${'0'.repeat(40)}` as Hex
  const data = encodeFunctionData({ abi: canvasAbi, functionName: 'paint', args: [1, 2, 1, 1, [COLOR], '', zero, `0x${'0'.repeat(64)}`, 9n, 10_000n] })
  expect(toPaint(decodeFunctionData({ abi: canvasAbi, data }).args!, 9n)).toEqual({ x: 1, y: 2, w: 1, h: 1, colors: [COLOR], max: 9n, value: 9n })
})
