import { DatabaseSync } from 'node:sqlite'

import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { parseSiweMessage } from 'viem/siwe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error plain JS, no types
import worker, { DraftRoom } from '../worker/index.js'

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
    if (method === 'eth_blockNumber' && answers.bscHead && /bsc/.test(url)) return Response.json({ jsonrpc: '2.0', id: 1, result: answers.bscHead })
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

describe('snapshot upkeep', () => {
  const straight = { to: CANVAS, input: paintInput(5, 6, 3, 3, new Array(9).fill(RED)) }
  const run = async () => {
    await worker.scheduled({}, env, ctx)
    await Promise.all(waits.splice(0))
  }
  const start = (id: string, state: object = {}) =>
    kv.set(`snapshot:${id}`, JSON.stringify({ regions: [], cursor: HEAD - 500, snapshotBlock: HEAD - 501, head: HEAD - 500, complete: true, ...state }))
  const pulse = () => JSON.parse(kv.get('snapshot:369')!)

  it('leaves colours to the chain when one paint ran inside another', async () => {
    start('369')
    answers.eth_getLogs = [paintedLog(5, 6, 3, 3, 9), { ...paintedLog(5, 6, 3, 3, 9), logIndex: '0x1' }]
    answers.eth_getTransactionByHash = straight
    await run()
    expect(pulse().regions).toHaveLength(2)
    for (const r of pulse().regions) expect(r).toMatchObject({ pixels: null, pixelsUnavailable: true })
  })
  it("keeps one chain's failure from stopping the others", async () => {
    start('1')
    start('369')
    answers.eth_getLogs = [paintedLog(5, 6, 3, 3, 9)]
    answers.eth_getTransactionByHash = straight
    const put = vi.spyOn(env.SNAPSHOTS, 'put').mockImplementation(async (k, v) => {
      if (k === 'snapshot:1' || k === 'snapshot:56') throw new Error('value too large')
      kv.set(k, v)
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await run()
    expect(log).toHaveBeenCalled()
    expect(pulse().regions).toHaveLength(1)
    put.mockRestore()
    log.mockRestore()
  })
  it('drops a paint the chain took back, once its count agrees', async () => {
    start('369')
    answers.eth_getLogs = [paintedLog(5, 6, 3, 3, 9)]
    answers.eth_getTransactionByHash = straight
    await run()
    expect(pulse().regions).toHaveLength(1)
    // A node that merely leaves it out changes nothing.
    answers.eth_getLogs = []
    answers.eth_call = '0x1'
    await run()
    expect(pulse().regions).toHaveLength(1)
    answers.eth_call = '0x0'
    await run()
    expect(pulse().regions).toHaveLength(0)
  })
  it('goes back over recent blocks from where it got to, and stops short of the head', async () => {
    kv.clear()
    // 3,000 blocks behind, as Robinhood is every run.
    start('369', { cursor: HEAD - 3000, snapshotBlock: HEAD - 3001 })
    await run()
    const scan = sent.map((b) => JSON.parse(b) as Rpc).find((b) => b.method === 'eth_getLogs')!.params[0] as { fromBlock: string; toBlock: string }
    expect([Number(scan.fromBlock), Number(scan.toBlock)]).toEqual([HEAD - 3001 - 512, HEAD - 6])
    expect(pulse()).toMatchObject({ complete: true, snapshotBlock: HEAD - 6 })
  })
  it("resumes near the head on BSC once the gap is older than its servers' logs, if nobody painted", async () => {
    // Past BSC's deploy block, and later than the Worker's memo of the head.
    const H = 140_000_000
    answers.bscHead = hex(H)
    vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ['Date'] })
    const behind = { cursor: H - 11_000, snapshotBlock: H - 11_001, head: H - 11_000 }
    const from = async (count: string) => {
      sent.length = 0
      start('56', behind)
      answers.eth_call = count
      vi.setSystemTime(Date.now() + 60_000)
      await run()
      return sent.map((b) => JSON.parse(b) as Rpc).filter((b) => b.method === 'eth_getLogs').map((b) => Number((b.params[0] as { fromBlock: string }).fromBlock))
    }
    expect(await from('0x0')).toContain(H - 130 - 4999)
    expect(JSON.parse(kv.get('snapshot:56')!)).toMatchObject({ complete: true, snapshotBlock: H - 130 })
    // Somebody did paint: walk the gap, don't jump over it.
    expect(await from('0x1')).toContain(H - 11_001 - 512)
    vi.useRealTimers()
  })
  it('keeps nearly empty stamps from filling the snapshot', async () => {
    const other = (i: number) => ({ x: 0, y: 0, w: 1, h: 1, pixelsPainted: 1, blockNumber: HEAD - 9000, blockTimestamp: 1, logIndex: i, txHash: '0x' + pad(i) })
    start('369', { regions: [{ ...other(1), pixels: 'A'.repeat(3 * 1024 * 1024) }] })
    answers.eth_getLogs = [paintedLog(5, 6, 30, 30, 1)]
    answers.eth_getTransactionByHash = { to: CANVAS, input: paintInput(5, 6, 30, 30, [RED, ...new Array(899).fill(T)]) }
    await run()
    expect(pulse().regions[1]).toMatchObject({ pixels: null, pixelsUnavailable: true })
    // A normal one still gets its colours.
    kv.delete('snapshot:369')
    start('369', { regions: [{ ...other(1), pixels: 'A'.repeat(3 * 1024 * 1024) }] })
    answers.eth_getLogs = [paintedLog(5, 6, 3, 3, 9)]
    answers.eth_getTransactionByHash = straight
    await run()
    expect(pulse().regions[1].pixels).toBeTypeOf('string')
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
  it('takes no state overrides, and keeps no reply that is not a list of logs', async () => {
    for (const method of ['eth_call', 'eth_estimateGas']) {
      const res = await post(JSON.stringify({ id: 1, method, params: [{}, 'latest', {}] }))
      expect((await res.json()).error.code).toBe(-32602)
    }
    answers.eth_getLogs = 'nonsense'
    await post(logs({ ...filter, fromBlock: hex(HEAD - 4500) }))
    answers.eth_getLogs = []
    expect((await post(logs({ ...filter, fromBlock: hex(HEAD - 4500) }))).headers.get('x-tagwall-cache')).toBe('MISS')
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

/** As much of the D1 interface as the Worker uses, over an in-memory SQLite. */
function d1() {
  const db = new DatabaseSync(':memory:')
  const statement = (sql: string, args: (string | number)[] = []) => {
    const run = () => ({ results: db.prepare(sql).all(...args) as Record<string, unknown>[] })
    return {
      bind: (...a: (string | number)[]) => statement(sql, a),
      run: async () => run(),
      all: async () => run(),
      first: async (column?: string) => {
        const row = run().results[0] ?? null
        return column ? (row?.[column] ?? null) : row
      },
    }
  }
  return {
    prepare: (sql: string) => statement(sql),
    batch: (all: { run: () => Promise<unknown> }[]) => Promise.all(all.map((x) => x.run())),
    exec: (sql: string) => db.prepare(sql).all() as Record<string, unknown>[],
  }
}
// One database for the file: the Worker creates each table once per isolate.
const db = d1()

describe('/api/click', () => {
  const REAL = 'https://plstart.me'
  const link = '0x' + pad(32) + pad(REAL.length) + Buffer.from(REAL).toString('hex').padEnd(64, '0')
  const click = (chain: string, url: string): Promise<Response> =>
    worker.fetch(new Request('https://tagwall.io/api/click', { method: 'POST', body: JSON.stringify({ chain, url }) }), { ...env, CLICKS: db }, ctx)

  it('counts links the canvas has registered and stores no others', async () => {
    kv.set('snapshot:369', JSON.stringify({ regions: [{ linkId: 0 }, { linkId: 4 }] }))
    answers.eth_call = link
    for (const [chain, url] of [['369', 'https://made.up/1'], ['369', REAL], ['369', REAL], ['369', 'https://made.up/2'], ['solana', REAL], ['constructor', REAL]]) {
      expect((await click(chain, url)).status).toBe(204)
    }
    expect(db.exec('SELECT chain, url, n FROM clicks')).toEqual([{ chain: '369', url: REAL, n: 2 }])
    // The link was read from the chain once, whatever was asked afterwards.
    expect(sent.filter((b) => b.includes('eth_call'))).toHaveLength(1)
  })
})

describe('operator sign-in', () => {
  const operator = privateKeyToAccount(generatePrivateKey())
  const stranger = privateKeyToAccount(generatePrivateKey())
  const opsEnv = { ...env, CLICKS: db, OPS_TOKEN: 'script-token', OPS_ADDRESSES: operator.address, ASSETS: { fetch: async () => new Response('the app') } }
  const call = (path: string, init?: RequestInit, host = 'tagwall.io'): Promise<Response> =>
    worker.fetch(new Request(`https://${host}${path}`, init), opsEnv, ctx)
  const ask = async (address: string) => (await (await call(`/api/ops/nonce?address=${address}&chain=369`)).json()).message as string
  const login = (message: string, signature: string, host?: string) =>
    call('/api/ops/login', { method: 'POST', body: JSON.stringify({ message, signature }) }, host)

  it('hands out a standard message, and a session for signing it', async () => {
    const message = await ask(operator.address.toLowerCase())
    expect(parseSiweMessage(message)).toMatchObject({
      domain: 'tagwall.io', address: operator.address, uri: 'https://tagwall.io/ops', version: '1', chainId: 369,
      nonce: expect.stringMatching(/^[a-z0-9]{66}$/), issuedAt: expect.any(Date), expirationTime: expect.any(Date),
    })
    const res = await login(message, await operator.signMessage({ message }))
    expect(res.status).toBe(204)
    const cookie = res.headers.get('set-cookie')!.split(';')[0]
    expect(await (await call('/ops', { headers: { cookie } })).text()).toBe('the app')
    // The page asks who signed in, to compare with the connected wallet.
    expect(await (await call('/api/ops/session', { headers: { cookie } })).json()).toEqual({ address: operator.address.toLowerCase() })
    expect((await call('/api/ops/session')).status).toBe(401)
    // Dropping the key ends the session.
    db.exec('DELETE FROM ops_keys')
    expect((await call('/ops', { headers: { cookie } })).status).toBe(401)
  })
  it('refuses a stranger, an altered message, another host and an old one', async () => {
    const theirs = await ask(stranger.address)
    expect((await login(theirs, await stranger.signMessage({ message: theirs }))).status).toBe(403)
    const message = await ask(operator.address)
    expect((await login(message, await stranger.signMessage({ message }))).status).toBe(401)
    const altered = message.replace('Chain ID: 369', 'Chain ID: 1')
    expect((await login(altered, await operator.signMessage({ message: altered }))).status).toBe(401)
    const signature = await operator.signMessage({ message })
    expect((await login(message, signature, 'evil.example')).status).toBe(401)
    vi.useFakeTimers({ now: Date.now() + 301_000 })
    expect((await login(message, signature)).status).toBe(401)
    vi.useRealTimers()
  })
  it("doesn't accept a session signed with the script token", async () => {
    const exp = Math.floor(Date.now() / 1000) + 1000
    const { createHmac } = await import('node:crypto')
    const addr = operator.address.toLowerCase()
    const mac = createHmac('sha256', 'script-token').update(`session|${addr}|${exp}`).digest('hex')
    expect((await call('/ops', { headers: { cookie: `tw_ops=${addr}.${exp}.${mac}` } })).status).toBe(401)
  })
})

describe('shared drawing limits', () => {
  /** A room over `store`. Building a second one is the room waking up. */
  const wake = async (store: Map<string, unknown>) => {
    let ready: Promise<unknown> | undefined
    const storage = { get: async (k: string) => structuredClone(store.get(k)), put: async (k: string, v: unknown) => void store.set(k, structuredClone(v)) }
    const r = new DraftRoom({ storage, blockConcurrencyWhile: (f: () => Promise<unknown>) => (ready = f()) }, {})
    await ready
    return r
  }
  const newStore = () => new Map<string, unknown>([['room', { chain: '369', px: '', active: 0, day: 0, msgs: 0 }]])
  const as = (who: string) => ({ deserializeAttachment: () => ({ who }) })
  const send = (r: { allow: (ws: object, id: string) => string }, who: string, n: number) => {
    let ok = 0
    for (let i = 0; i < n; i++) {
      vi.advanceTimersByTime(200)
      if (r.allow(as(who), who) === 'ok') ok++
    }
    return ok
  }
  beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000 }))
  afterEach(() => void vi.useRealTimers())

  it("doesn't count refused messages toward the room's day", async () => {
    const r = await wake(newStore())
    let ok = 0
    const verdicts = Array.from({ length: 1000 }, () => r.allow(as('a'), 'me'))
    for (const v of verdicts) if (v === 'ok') ok++
    expect([ok, r.room.msgs]).toEqual([30, 30])
    expect([verdicts[30], verdicts[229], verdicts[230]]).toEqual(['slow', 'slow', 'flood'])
    // Slipping one through now and then doesn't start it over.
    vi.advanceTimersByTime(200)
    expect([r.allow(as('a'), 'me'), r.allow(as('a'), 'me')]).toEqual(['ok', 'flood'])
  })
  it('leaves part of the day for others, also after the room has slept', async () => {
    const store = newStore()
    const before = await wake(store)
    expect(send(before, 'a', 2000)).toBe(2000)
    await before.save()
    const after = await wake(store)
    expect(send(after, 'a', 5000)).toBe(1000)
    expect(send(after, 'b', 5000)).toBe(1000)
    vi.advanceTimersByTime(86_400_000)
    expect(send(after, 'a', 10)).toBe(10)
  })
  it('keys an address the same way each time, without saving it', async () => {
    const store = newStore()
    const r = await wake(store)
    const key = await r.addressKey('203.0.113.9')
    const v6 = await r.addressKey('2001:db8:0:12::1')
    expect(await r.addressKey('2001:0db8:0000:0012:ffff:1:2:3')).toBe(v6)
    expect(await r.addressKey('2001:db8:0:13::1')).not.toBe(v6)
    // Without a message or a save in between: the room may sleep right away.
    expect(await (await wake(store)).addressKey('203.0.113.9')).toBe(key)
    expect(JSON.stringify([...store])).not.toContain('203.0.113.9')
    expect(await (await wake(newStore())).addressKey('203.0.113.9')).not.toBe(key)
  })
})

describe('starting shared drawings', () => {
  it('gives one address, or one IPv6 network, a share of the day', async () => {
    vi.useFakeTimers({ now: 1_900_000_000_000 })
    const roomEnv = { ...env, DRAFTS: db, ROOMS: { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response('ok', { status: 201 }) }) } }
    const start = async (ip: string): Promise<number> => {
      vi.advanceTimersByTime(200_000) // slow enough for the hourly limit
      const body = JSON.stringify({ chain: '369', x: 1, y: 1, w: 1, h: 1, px: Buffer.from([0, 1, 2, 3]).toString('base64') })
      const res: Response = await worker.fetch(
        new Request('https://tagwall.io/api/room', { method: 'POST', body, headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip } }), roomEnv, ctx)
      return res.status
    }
    const got = []
    for (let i = 0; i < 45; i++) got.push(await start(`2001:db8:0:12::${i.toString(16)}`))
    expect(got.filter((s) => s === 201)).toHaveLength(40)
    expect(got.at(-1)).toBe(429)
    expect(await start('2001:db8:0:13::1')).toBe(201)
    expect(JSON.stringify(db.exec('SELECT * FROM room_makers'))).not.toContain('2001')
    vi.useRealTimers()
  })
})
