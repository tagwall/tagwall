import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error plain JS, no types
import worker from '../worker/index.js'

/**
 * The Worker against a made-up chain. Covers the December 2026 audit: colours
 * from calldata that isn't the canvas's own (W2), a request that says one
 * thing to the proxy and another to the upstream (W4), tag images (W10) and
 * how long replies are cached (W13).
 */
const CANVAS = '0xd58D54ec0dBa952Efd56cE2a04DCDF1719676415'
const OTHER = '0x' + '66'.repeat(20)
const TOPIC = '0x5d25316e707ac9e251fa4433187862ac94eb0cae501474a1473bee69e546f899'
const HEAD = 26_700_000
const TX = '0x' + 'ab'.repeat(32)
const RED = 0xff0000
const T = 0xffffffff
const pad = (n: number | bigint) => BigInt(n).toString(16).padStart(64, '0')
const hex = (n: number) => '0x' + n.toString(16)

function paintInput(x: number, y: number, w: number, h: number, colors: number[]) {
  const head = [x, y, w, h, 320, 320 + 32 * (1 + colors.length), 0, 0, 0, 10_000]
  return '0x67640514' + [...head, colors.length, ...colors, 0].map(pad).join('')
}
const paintedLog = (x: number, y: number, w: number, h: number, painted: number) => ({
  data: '0x' + [x, y, w, h, painted, 1, 0].map(pad).join(''),
  topics: [TOPIC, ...[1, 0, 0].map((n) => '0x' + pad(n))],
  blockNumber: hex(HEAD - 10),
  logIndex: '0x0',
  transactionHash: TX,
})

type Rpc = { method: string; params: unknown[]; [k: string]: unknown }
let answers: Record<string, unknown>
let sent: string[]
let cached: Map<string, Response>
let kv: Map<string, string>
let waits: Promise<unknown>[]
const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) }
const env = {
  SNAPSHOTS: {
    get: async (k: string) => kv.get(k) ?? null,
    put: async (k: string, v: string) => void kv.set(k, v),
  },
}

beforeEach(() => {
  sent = []
  waits = []
  cached = new Map()
  kv = new Map()
  for (const id of ['1', '56', '8453', '999', '4663']) {
    kv.set(`snapshot:${id}`, JSON.stringify({ regions: [], cursor: HEAD, snapshotBlock: HEAD, head: HEAD, complete: true }))
  }
  answers = { eth_blockNumber: hex(HEAD), eth_getLogs: [], eth_call: '0x1', eth_getBlockByNumber: { timestamp: '0x5' } }
  vi.stubGlobal('caches', {
    default: {
      match: async (r: Request) => cached.get(r.url)?.clone(),
      put: async (r: Request, res: Response) => void cached.set(r.url, res),
    },
  })
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    sent.push(init.body)
    const { method } = JSON.parse(init.body) as Rpc
    const onlyPulse = method === 'eth_getLogs' && !/pulse|liberty/.test(url)
    return Response.json({ jsonrpc: '2.0', id: 1, result: onlyPulse ? [] : (answers[method] ?? null) })
  })
})
afterEach(() => vi.unstubAllGlobals())

async function snapshotAfter(log: object, tx: unknown) {
  if (!kv.has('snapshot:369')) {
    kv.set('snapshot:369', JSON.stringify({ regions: [], cursor: HEAD - 500, snapshotBlock: HEAD - 501, head: HEAD - 500, complete: true }))
  }
  answers.eth_getLogs = [log]
  answers.eth_getTransactionByHash = tx
  await worker.scheduled({}, env, ctx)
  await Promise.all(waits.splice(0))
  return JSON.parse(kv.get('snapshot:369')!).regions[0]
}

describe('snapshot colours', () => {
  const full = new Array(9).fill(RED)

  it('keeps the colours of a paint sent straight to the canvas', async () => {
    const r = await snapshotAfter(paintedLog(5, 6, 3, 3, 8), { to: CANVAS.toLowerCase(), input: paintInput(5, 6, 3, 3, [T, ...full.slice(1)]) })
    const px = Buffer.from(r.pixels, 'base64')
    expect([px.readUInt32BE(0), px.readUInt32BE(4), px.length]).toEqual([T, RED, 36])
  })
  it('refuses calldata sent to another contract', async () => {
    const r = await snapshotAfter(paintedLog(5, 6, 3, 3, 9), { to: OTHER, input: paintInput(5, 6, 3, 3, full) })
    expect(r).toMatchObject({ pixels: null, pixelsUnavailable: true })
  })
  it.each([
    ['more pixels than were paid for', paintedLog(5, 6, 3, 3, 1)],
    ['a different place', paintedLog(500, 6, 3, 3, 9)],
  ])('refuses calldata showing %s', async (_, log) => {
    const r = await snapshotAfter(log, { to: CANVAS, input: paintInput(5, 6, 3, 3, full) })
    expect(r).toMatchObject({ pixels: null, pixelsUnavailable: true })
  })
  it('asks again when the transaction is not found, then takes its colours', async () => {
    const log = paintedLog(5, 6, 3, 3, 9)
    const missing = await snapshotAfter(log, null)
    expect(missing.pixels).toBeNull()
    expect(missing.pixelsUnavailable).toBeUndefined()
    const found = await snapshotAfter(log, { to: CANVAS, input: paintInput(5, 6, 3, 3, full) })
    expect(found.pixels).toBeTypeOf('string')
  })
})

describe('/api/rpc', () => {
  const post = async (body: string, headers: Record<string, string> = { 'content-type': 'application/json' }) => {
    const res: Response = await worker.fetch(new Request('https://tagwall.io/api/rpc/369', { method: 'POST', body, headers }), env, ctx)
    await Promise.all(waits.splice(0))
    return res
  }
  const filter = { address: CANVAS, topics: [TOPIC], fromBlock: hex(HEAD - 5000), toBlock: hex(HEAD - 4000) }
  const logs = (f: object) => JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'eth_getLogs', params: [f] })

  it('forwards only the method and params it checked', async () => {
    await post(`{"jsonrpc":"2.0","id":1,"method":"eth_chainId","Method":"eth_sendRawTransaction","params":[],"Params":["0x00"]}`)
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0])).toEqual({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] })
  })
  it('refuses methods off the list', async () => {
    const res = await post('{"id":1,"method":"eth_sendRawTransaction","params":[]}')
    expect((await res.json()).error.code).toBe(-32601)
    expect(sent).toHaveLength(0)
  })
  it('caches old logs of the canvas and of nothing else', async () => {
    expect((await post(logs(filter))).headers.get('x-tagwall-cache')).toBe('MISS')
    expect((await post(logs(filter))).headers.get('x-tagwall-cache')).toBe('HIT')
    expect((await post(logs({ ...filter, address: OTHER }))).headers.get('x-tagwall-cache')).toBe('BYPASS')
    expect((await post(logs({ ...filter, toBlock: hex(HEAD) }))).headers.get('x-tagwall-cache')).toBe('BYPASS')
  })
  it('is for this site only, and caps the body', async () => {
    const ok = await post('{"id":1,"method":"eth_chainId","params":[]}')
    expect(ok.headers.get('access-control-allow-origin')).toBeNull()
    expect((await post('{}', { 'content-type': 'text/plain' })).status).toBe(415)
    expect((await post(' '.repeat(2 * 1024 * 1024 + 1))).status).toBe(413)
  })
})

describe('/api/tag-image', () => {
  const get = (q: string): Promise<Response> => worker.fetch(new Request(`https://tagwall.io/api/tag-image?${q}`), env, ctx)
  const input = paintInput(5, 6, 3, 3, new Array(9).fill(RED))

  it('draws a paint that landed on the canvas', async () => {
    Object.assign(answers, { eth_getTransactionByHash: { to: CANVAS, input }, eth_getTransactionReceipt: { status: '0x1' } })
    const res = await get(`chain=369&tx=${TX}`)
    expect([res.status, res.headers.get('content-type')]).toEqual([200, 'image/png'])
  })
  it('draws nothing for a failed paint or another contract', async () => {
    Object.assign(answers, { eth_getTransactionByHash: { to: CANVAS, input }, eth_getTransactionReceipt: { status: '0x0' } })
    expect((await get(`chain=369&tx=${TX}`)).status).toBe(404)
    Object.assign(answers, { eth_getTransactionByHash: { to: OTHER, input }, eth_getTransactionReceipt: { status: '0x1' } })
    expect((await get(`chain=369&tx=${TX}`)).status).toBe(404)
    expect((await get(`chain=constructor&tx=${TX}`)).status).toBe(400)
  })
})

it('never lets an error or a missing snapshot be cached', async () => {
  const get = async (p: string) => {
    const res: Response = await worker.fetch(new Request(`https://tagwall.io${p}`), env, ctx)
    return res.headers.get('cache-control')
  }
  expect(await get('/api/canvas/12345/snapshot')).toBe('no-store')
  expect(await get('/api/canvas/369/snapshot')).toBe('no-store')
  expect(await get('/api/canvas/status')).toBe('public, max-age=30')
})

describe('security headers', () => {
  const get = (p: string, extra = {}): Promise<Response> => worker.fetch(new Request(`https://tagwall.io${p}`), { ...env, ...extra }, ctx)

  it('go on every reply, without replacing what a page already has', async () => {
    const api = await get('/api/canvas/status')
    expect(api.headers.get('x-content-type-options')).toBe('nosniff')
    const ASSETS = { fetch: async () => new Response('x', { headers: { 'strict-transport-security': 'max-age=1' } }) }
    const page = await get('/', { ASSETS })
    expect(page.headers.get('strict-transport-security')).toBe('max-age=1')
  })
  it('let the operator sign-in run only its own script, in no frame', async () => {
    const res = await get('/ops')
    const csp = res.headers.get('content-security-policy')!
    const nonce = csp.match(/script-src 'nonce-([^']+)'/)![1]
    const html = await res.text()
    expect(html).toContain(`<style nonce="${nonce}">`)
    expect(csp).toContain("frame-ancestors 'none'")
  })
})
