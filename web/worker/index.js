/**
 * Cloudflare Worker entrypoint.
 *
 * Serves the static canvas app through the ASSETS binding (Workers Static
 * Assets), plus two small server-side endpoints:
 *   - /api/app-name   resolves App Store / Play names for the link labels
 *                     ("Example App for iOS"), so the page needs no JSONP.
 *   - /api/tag-image  renders a painted tag (decoded from its paint tx
 *                     calldata) as an upscaled PNG, used to embed the image
 *                     in the paint-alert GitHub Discussions.
 *   - /api/room       shared drawings, drawn on together over a WebSocket
 *                     (see the shared drawings section).
 *   - /api/click      counts a confirmed outbound link click (see the click
 *                     counter section at the end of this file).
 *   - /ops            served only to a signed-in operator wallet (see the
 *                     operator sign-in section at the end of this file).
 */

import { DurableObject } from 'cloudflare:workers'
import { getAddress, recoverMessageAddress } from 'viem'

const CORS_HEADERS = { 'access-control-allow-origin': '*' }
const DAY = 86400

/**
 * Per-chain upstream RPC pools (public endpoints, read-only).
 *
 * Mirrors web/src/lib/rpcPool.ts — keep the two in step. Every URL was probed
 * on 2026-08-01, and the BSC entries again on 2026-09-11, for correct
 * chainId, CORS, and a real `eth_getLogs`. The previous single-URL map here had rotted:
 * eth.llamarpc.com now answers Cloudflare 521, and bsc-dataseed.binance.org
 * prunes logs, so /api/tag-image was already failing on Ethereum and BSC.
 *
 * Maintaining the pool here as well as in the frontend is deliberate: a dead
 * upstream can be swapped by redeploying the Worker alone, with no frontend
 * build, and browsers dialling /api/rpc pick the change up immediately.
 */
const RPC_POOL = {
  '369': ['https://rpc.pulsechain.com', 'https://pulsechain-rpc.publicnode.com', 'https://rpc.libertyswap.finance'],
  // Ethereum and Base re-probed from a Worker 2026-11-19: drpc caps getLogs
  // at 100 blocks, 0xrpc.io is 404, onfinality and publicnode answer 429.
  '1': ['https://rpc.mevblocker.io', 'https://mainnet.gateway.tenderly.co'],
  // Base: both Coinbase endpoints answer 429 to Cloudflare's egress and
  // publicnode is slow and archive-gated (dropped 2026-09-26), so tenderly goes first.
  // It serves eth_getLogs up to 1,000 blocks (the frontend's 2,000 chunk is
  // too wide for it, which is why the frontend pool rejected it). Probed from
  // a Worker 2026-09-26.
  // 2026-11-19: both Coinbase endpoints are dead from a Worker (bad reply /
  // 530). daybreak serves full history at 1,000 blocks. baseazul is left
  // out here: it caps history windows at 50 blocks, which the snapshot
  // catch-up needs.
  '8453': ['https://base.gateway.tenderly.co', 'https://base.daybreak-rpc.network'],
  // BSC re-probed 2026-09-11: bloxroute now times out server-side on
  // eth_getLogs after 30s while serving eth_call fine, so it is out. Neither
  // survivor has archive depth. See the pool comment in rpcPool.ts.
  // publicnode dropped 2026-09-26: it timed out (25s) from a Worker and,
  // because poolFetch rotates its starting upstream, was first on every
  // other call.
  // Re-probed from a Worker 2026-12-23: 48.club serves only the last 250
  // blocks of logs, less than one cron period. fastnode and blockmachine serve
  // ones at 5,000 blocks a query, for about 9,000 blocks back, and say 429
  // when asked a lot.
  '56': ['https://public-bsc-mainnet.fastnode.io', 'https://rpc-bsc.blockmachine.io', 'https://rpc-bsc.48.club'],
  '999': [
    'https://rpc.hypurrscan.io',
    'https://hyperliquid.rpc.blxrbdn.com',
    'https://rpc.purroofgroup.com',
    'https://hyperliquid-json-rpc.stakely.io',
    'https://rpc.hyperlend.finance',
  ],
  // Robinhood: the official RPC rate-limits Cloudflare's shared egress (429 on
  // eth_call, eth_getLogs and often eth_blockNumber from a Worker, fine from a
  // browser). ordofi, the previous primary, no longer resolves (2026-11-22),
  // which left the snapshot logging "no head from 2 upstream(s)". daybreak
  // serves head, stampCount and full-history getLogs up to 2,000 blocks from
  // a Worker (3/3 rounds, 2026-11-24); hence the 1,900 chunk below. Also
  // rejected from a Worker that day: publicnode (archive token), drpc
  // (100-block cap), blockreq (429), blockvectra (invalid_params).
  '4663': ['https://robinhood.daybreak-rpc.network', 'https://rpc.mainnet.chain.robinhood.com'],
  '943': ['https://rpc.v4.testnet.pulsechain.com', 'https://pulsechain-testnet-rpc.publicnode.com'],
}

/**
 * Methods /api/rpc will forward. The proxy is a public endpoint on
 * tagwall.io, so it stays read-only: no `eth_sendRawTransaction`, no
 * `personal_*`, no `debug_*`. Paints are signed and broadcast by the user's
 * own wallet provider, never through this path, so nothing legitimate needs
 * write access here.
 */
const RPC_METHOD_ALLOWLIST = new Set([
  'eth_blockNumber',
  'eth_call',
  'eth_chainId',
  'eth_estimateGas',
  'eth_feeHistory',
  'eth_gasPrice',
  'eth_getBalance',
  'eth_getBlockByNumber',
  'eth_getCode',
  'eth_getLogs',
  'eth_getTransactionByHash',
  'eth_getTransactionCount',
  'eth_getTransactionReceipt',
  'eth_maxPriorityFeePerGas',
  'net_version',
])

/** Body cap. A full tile multicall is ~120 KB of aggregate3 calldata; 2 MB
 *  leaves generous headroom without letting the proxy be used as a pipe. */
const MAX_RPC_BODY = 2 * 1024 * 1024
/** Largest reply taken from an RPC. The biggest honest ones, a tile's worth of
 *  pixelAt reads, are well under 5 MB. */
const MAX_RPC_REPLY = 16 * 1024 * 1024

/** Blocks behind head that we treat as reorg-safe. A getLogs window entirely
 *  below head - this can never change, so it is cached immutably at the edge.
 *  Deliberately generous: a stale-but-correct cache entry costs nothing, a
 *  cached reorged log would be wrong forever. */
const REORG_DEPTH = 128

/** Rotation cursor for upstream selection, per isolate. */
let poolCursor = 0
const PAINT_SELECTOR = '67640514' // paint(uint32,uint32,uint32,uint32,uint32[],string,address,bytes32,uint256,uint256)
const TRANSPARENT = 0xffffffff

/** On every reply the Worker makes. Pages from the asset layer already carry
 *  these and more, from web/public/_headers. */
const SECURITY_HEADERS = {
  'strict-transport-security': 'max-age=31536000',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
}

function withSecurityHeaders(response) {
  // A WebSocket upgrade can't be copied, and needs none of this.
  if (response.webSocket || response.status === 101) return response
  const out = new Response(response.body, response)
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!out.headers.has(name)) out.headers.set(name, value)
  }
  return out
}

export default {
  async fetch(request, env, ctx) {
    return withSecurityHeaders(await this.route(request, env, ctx))
  },

  async route(request, env, ctx) {
    const url = new URL(request.url)
    if (url.pathname === '/api/app-name') {
      return handleAppName(url)
    }
    if (url.pathname === '/api/tag-image') {
      return handleTagImage(url)
    }
    if (url.pathname === '/api/replay-image') {
      return handleReplayImage(url, env, ctx)
    }
    // wrangler.toml routes /replay here before the asset layer
    // (run_worker_first) so each shared link gets its own preview tags.
    if (url.pathname === '/replay') {
      return handleReplayPage(request, url, env)
    }
    const rpcMatch = url.pathname.match(/^\/api\/rpc\/(\d+)$/)
    if (rpcMatch) {
      return handleRpc(request, rpcMatch[1], ctx)
    }
    const snapMatch = url.pathname.match(/^\/api\/canvas\/(\d+)\/snapshot$/)
    if (snapMatch) {
      return handleSnapshot(snapMatch[1], env)
    }
    if (url.pathname === '/api/canvas/status') {
      return handleSnapshotStatus(env)
    }
    if (url.pathname === '/api/click') {
      return handleClick(request, env)
    }
    const roomMatch = url.pathname.match(/^\/api\/room(?:\/([a-z0-9]{10})(\/image)?)?$/)
    if (roomMatch) {
      return handleRoom(request, url, env, ctx, roomMatch[1] ?? null, !!roomMatch[2])
    }
    // wrangler.toml routes /d/* here before the asset layer, for the same
    // reason as /replay: each shared drawing gets its own preview tags.
    const draftPage = url.pathname.match(/^\/d\/([a-z0-9]{10})\/?$/)
    if (draftPage) {
      return handleDraftPage(request, url, env, draftPage[1])
    }
    if (url.pathname === '/api/ops/clicks') {
      return handleClickStats(request, env)
    }
    if (url.pathname === '/api/ops/nonce') {
      return handleOpsNonce(url, env)
    }
    if (url.pathname === '/api/ops/login') {
      return handleOpsLogin(request, url, env)
    }
    if (url.pathname === '/api/ops/logout') {
      return handleOpsLogout()
    }
    if (url.pathname === '/api/ops/session') {
      const address = await opsSessionAddress(request, env)
      return address ? opsJson({ address }) : opsJson({ error: 'not signed in' }, 401)
    }
    // wrangler.toml routes /ops here before the asset layer (run_worker_first).
    if (url.pathname === '/ops' || url.pathname.startsWith('/ops/')) {
      return handleOpsPage(request, env)
    }
    // Everything else: static assets (with SPA not-found handling).
    return env.ASSETS.fetch(request)
  },

  /** Cron entrypoint: advances each chain's paint snapshot. See buildSnapshot. */
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(refreshSnapshots(env))
  },
}

/* ------------------------------------------------------------------ *
 * POST /api/rpc/<chainId>
 *
 * Same-origin, read-only JSON-RPC proxy over the chain's upstream pool.
 * Exists for three reasons:
 *
 *   1. Rotation and failover happen server-side, so a dead upstream can be
 *      swapped by redeploying the Worker with no frontend build.
 *   2. Historical `eth_getLogs` windows are immutable once they sit below the
 *      reorg horizon, so they are cached at Cloudflare's edge. The first
 *      visitor to a chain warms it for everyone else. On BSC, whose only
 *      usable public endpoint takes 15-24s per 9.5k-block chunk, this is the
 *      difference between an unusable cold load and a fast one.
 *   3. It gives chains with a thin public landscape (PulseChain, BSC,
 *      Robinhood) an extra dial target that is not a single point of failure
 *      in the same way a lone direct endpoint is.
 * ------------------------------------------------------------------ */
async function handleRpc(request, chainId, ctx) {
  // Same-origin only: no CORS headers, and a JSON content type is required
  // (another site can't send one without a preflight, which isn't answered),
  // so other sites can't spend this Worker's daily requests from their pages.
  if (request.method !== 'POST') {
    return json({ error: 'POST only' }, 405)
  }
  if (!(request.headers.get('content-type') || '').startsWith('application/json')) {
    return json({ error: 'expected json' }, 415)
  }
  const upstreams = RPC_POOL[chainId]
  if (!upstreams) return json({ error: `unsupported chain ${chainId}` }, 404)

  const raw = await readCapped(request, MAX_RPC_BODY)
  if (raw === null) return json({ error: 'body too large' }, 413)

  let body
  try {
    body = JSON.parse(raw)
  } catch {
    return rpcError(null, -32700, 'Parse error')
  }
  // Batch requests are not forwarded: they would let one call fan out past
  // the allowlist check and complicate cacheability for no benefit here.
  if (Array.isArray(body)) return rpcError(null, -32600, 'Batch requests not supported')
  const method = body?.method
  if (typeof method !== 'string' || !RPC_METHOD_ALLOWLIST.has(method)) {
    return rpcError(body?.id ?? null, -32601, `Method not supported: ${method}`)
  }

  // Forward only what was checked, never the caller's own text. Some upstreams
  // match JSON keys without regard to case, so a second "Method" or "Params"
  // key in the raw body would replace the one checked here.
  const id = typeof body.id === 'number' || (typeof body.id === 'string' && body.id.length <= 64) ? body.id : null
  const params = Array.isArray(body.params) ? body.params : []
  // A third one would override contract code or state, which can make a node
  // return as much as the caller likes.
  if ((method === 'eth_call' || method === 'eth_estimateGas') && params.length > 2) return rpcError(id, -32602, 'Overrides not supported')
  const clean = JSON.stringify({ jsonrpc: '2.0', id: id ?? 1, method, params })

  const cacheKey = await immutableCacheKey(chainId, method, params, upstreams)
  if (cacheKey) {
    const hit = await caches.default.match(cacheKey)
    if (hit) return withCacheStatus(hit, 'HIT')
  }

  const upstreamResponse = await poolFetch(upstreams, clean)
  if (!upstreamResponse) {
    return rpcError(body?.id ?? null, -32603, 'All upstream RPCs failed')
  }
  const text = await upstreamResponse.text()

  const response = new Response(text, {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cacheKey ? `public, max-age=${DAY}, immutable` : 'no-store',
    },
  })
  // Only cache successful, error-free payloads. A cached -32602 would pin an
  // upstream's policy error in front of every visitor for a day.
  if (cacheKey && Array.isArray(safeParse(text)?.result)) {
    ctx.waitUntil(caches.default.put(cacheKey, response.clone()))
  }
  return withCacheStatus(response, cacheKey ? 'MISS' : 'BYPASS')
}

/** The body as text, or null once it passes `max` bytes, without reading on. */
async function readCapped(request, max) {
  if (Number(request.headers.get('content-length')) > max) return null
  if (!request.body) return ''
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    size += value.byteLength
    if (size > max) {
      await reader.cancel()
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
}

function withCacheStatus(response, cacheStatus) {
  const out = new Response(response.body, response)
  out.headers.set('x-tagwall-cache', cacheStatus)
  return out
}

function rpcError(id, code, message) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Cache key for a request whose answer can never change, or null if it can.
 *
 * Only `eth_getLogs` for this chain's own canvas, over a window that ends
 * below the reorg horizon, qualifies. Everything else (`eth_call` at latest, head queries) is served
 * fresh. Determining the horizon costs one `eth_blockNumber`, which is itself
 * cheap and heavily deduplicated by the edge.
 */
async function immutableCacheKey(chainId, method, params, upstreams) {
  if (method !== 'eth_getLogs' || params.length !== 1) return null
  const filter = params[0]
  const canvas = CANVAS_BY_CHAIN[chainId]?.address
  if (!canvas || typeof filter?.address !== 'string' || filter.address.toLowerCase() !== canvas.toLowerCase()) return null
  const toBlock = filter?.toBlock
  if (typeof toBlock !== 'string' || !toBlock.startsWith('0x')) return null
  const head = await currentHead(chainId, upstreams)
  if (head === null || parseInt(toBlock, 16) > head - Math.max(REORG_DEPTH, CANVAS_BY_CHAIN[chainId].lag * 2)) return null
  // Key on the semantic content, not the raw body, so differing whitespace or
  // JSON-RPC ids still hit the same entry.
  const canonical = JSON.stringify({ chainId, method, filter })
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return new Request(`https://tagwall.io/__rpccache/${chainId}/${hex}`)
}

const headCache = new Map()

/** Chain head, memoised for 12s per isolate so a burst of tile requests does
 *  not turn into a burst of eth_blockNumber calls. */
async function currentHead(chainId, upstreams) {
  const cached = headCache.get(chainId)
  if (cached && Date.now() - cached.at < 12_000) return cached.head
  const res = await poolFetch(
    upstreams,
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
  )
  if (!res) return null
  try {
    const result = (await res.json())?.result
    if (typeof result !== 'string') return null
    const head = parseInt(result, 16)
    headCache.set(chainId, { head, at: Date.now() })
    return head
  } catch {
    return null
  }
}

/**
 * POST `body` to the pool, rotating the starting upstream and failing over on
 * transport errors or JSON-RPC errors. Returns the first clean response, or
 * null if every upstream failed.
 *
 * Failing over on a JSON-RPC *error* (not just a transport failure) is the
 * point: the endpoints that broke this app returned HTTP 200 with a -32602 or
 * -32601 body. A proxy that only failed over on network errors would have
 * dutifully served those through.
 */
/** The `result` of a JSON-RPC reply from poolFetch, or undefined. */
async function rpcResult(res) {
  return res ? safeParse(await res.text())?.result : undefined
}

async function poolFetch(upstreams, body, { timeoutMs = 25_000 } = {}) {
  const start = poolCursor++ % upstreams.length
  let lastOk = null
  for (let i = 0; i < upstreams.length; i++) {
    const url = upstreams[(start + i) % upstreams.length]
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) continue
      const text = await readCapped(res, MAX_RPC_REPLY)
      // An error page can come with a 200, too.
      if (text === null || !text.trimStart().startsWith('{')) continue
      if (text.includes('"error"')) {
        // Keep it as a last resort: an execution revert is a legitimate answer
        // and should be returned if no upstream does better.
        lastOk = text
        continue
      }
      return new Response(text, { headers: { 'content-type': 'application/json' } })
    } catch {
      // try the next upstream
    }
  }
  return lastOk ? new Response(lastOk, { headers: { 'content-type': 'application/json' } }) : null
}

/** JSON reply. Cached for `maxAge` seconds; errors are never cached. */
function json(body, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': status === 200 && maxAge > 0 ? `public, max-age=${maxAge}` : 'no-store',
      ...CORS_HEADERS,
    },
  })
}

/**
 * GET /api/app-name?platform=ios&id=<trackId>
 * GET /api/app-name?platform=android&id=<packageName>
 * -> { name: string | null }
 */
async function handleAppName(url) {
  // A found name keeps for a day. A miss may just be the store having a bad
  // moment, so it's asked again after five minutes.
  const appName = (name) => json({ name }, 200, name ? DAY : 300)
  const platform = url.searchParams.get('platform')
  const id = url.searchParams.get('id') || ''

  try {
    if (platform === 'ios') {
      if (!/^\d+$/.test(id)) return appName(null)
      const res = await fetch(
        `https://itunes.apple.com/lookup?id=${id}`,
        { cf: { cacheTtl: DAY, cacheEverything: true } },
      )
      const data = await res.json()
      const name = data?.results?.[0]?.trackName
      return appName(typeof name === 'string' && name ? name : null)
    }

    if (platform === 'android') {
      // No first-party Play lookup API; parse the store page's og:title.
      // Best effort, package id is sanitised to the allowed charset.
      if (!/^[A-Za-z0-9._]+$/.test(id)) return appName(null)
      const res = await fetch(
        `https://play.google.com/store/apps/details?id=${encodeURIComponent(id)}&hl=en`,
        { cf: { cacheTtl: DAY, cacheEverything: true } },
      )
      const html = await res.text()
      const m =
        html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i) ||
        html.match(/<title>([^<]+)<\/title>/i)
      let name = m ? m[1].trim() : null
      if (name) name = name.replace(/\s*[-–]\s*Apps on Google Play\s*$/i, '').trim()
      return appName(name || null)
    }
  } catch {
    // fall through
  }
  return appName(null)
}

/* ------------------------------------------------------------------ *
 * /api/tag-image?chain=<id>&tx=<hash>
 *
 * Reads the paint transaction's calldata, decodes the submitted pixel
 * colours, and returns the stamp as a nearest-neighbour-upscaled PNG. Used
 * to embed the painted image in the paint-alert GitHub Discussions. Cached
 * a day (a paint is immutable).
 * ------------------------------------------------------------------ */
const MAX_OUT = 480 // cap the longest upscaled side

async function handleTagImage(url) {
  const chain = url.searchParams.get('chain') || ''
  const tx = (url.searchParams.get('tx') || '').toLowerCase()
  if (!Object.hasOwn(CANVAS_BY_CHAIN, chain) || !/^0x[0-9a-f]{64}$/.test(tx)) {
    return new Response('bad request', { status: 400, headers: CORS_HEADERS })
  }
  try {
    // One upstream at a time: an upstream that has dropped old transactions
    // answers null, which poolFetch rightly takes for a clean reply.
    const ask = async (method) => {
      for (const upstream of RPC_POOL[chain]) {
        const res = await poolFetch([upstream], JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [tx] }), { timeoutMs: 8_000 })
        const result = res ? (await res.json())?.result : null
        if (result) return result
      }
      return null
    }
    const [sent, receipt] = await Promise.all([ask('eth_getTransactionByHash'), ask('eth_getTransactionReceipt')])
    // Only a paint that went straight to the canvas and succeeded. Anything
    // else could carry a picture that was never put on the wall.
    const decoded = receipt?.status === '0x1' ? decodeCanvasTx(sent, chain) : null
    if (!decoded) return new Response('not a paint', { status: 404, headers: CORS_HEADERS })
    const png = await renderPng(decoded)
    return new Response(png, {
      headers: {
        'content-type': 'image/png',
        'cache-control': `public, max-age=${DAY}, immutable`,
        ...CORS_HEADERS,
      },
    })
  } catch (err) {
    console.error('tag image failed', err)
    return new Response('render failed', { status: 500, headers: CORS_HEADERS })
  }
}

/**
 * A transaction's paint, or null unless it was sent to this chain's canvas.
 *
 * The recipient matters: any contract can take calldata that looks like
 * paint() and pass something else on to the canvas, so calldata sent anywhere
 * else says nothing about what was painted.
 */
function decodeCanvasTx(tx, chainId) {
  if (typeof tx?.to !== 'string' || tx.to.toLowerCase() !== CANVAS_BY_CHAIN[chainId].address.toLowerCase()) return null
  return decodePaint(tx.input)
}

/** The colours of a Painted region from its own transaction, or null if the
 *  transaction doesn't account for exactly what the event says was painted. */
function regionPixels(region, tx, chainId) {
  const paint = decodeCanvasTx(tx, chainId)
  if (!paint) return null
  if (paint.x !== region.x || paint.y !== region.y || paint.w !== region.w || paint.h !== region.h) return null
  let opaque = 0
  for (const c of paint.colors) if (c !== TRANSPARENT) opaque++
  return opaque === region.pixelsPainted ? paint.colors : null
}

/** Decode paint() calldata -> { x, y, w, h, colors: Uint32Array }. */
function decodePaint(inputHex) {
  if (typeof inputHex !== 'string') return null
  let hex = inputHex.startsWith('0x') ? inputHex.slice(2) : inputHex
  if (hex.slice(0, 8).toLowerCase() !== PAINT_SELECTOR) return null
  const args = hexToBytes(hex.slice(8))
  // ABI word reader (big-endian, value taken from the low 6 bytes — enough
  // for our uint32 dims/colours and the small dynamic offsets).
  const word = (i) => {
    let v = 0
    for (let b = 26; b < 32; b++) v = v * 256 + args[i * 32 + b]
    return v
  }
  const w = word(2)
  const h = word(3)
  if (w <= 0 || h <= 0 || w * h > 4_000_000) return null
  const colorsOff = word(4) // byte offset into args
  const n = readUint(args, colorsOff)
  if (n !== w * h) return null
  const colors = new Uint32Array(n)
  for (let i = 0; i < n; i++) {
    // each colour is a uint32 in the low 4 bytes of its 32-byte word
    const base = colorsOff + 32 + i * 32 + 28
    colors[i] = ((args[base] << 24) | (args[base + 1] << 16) | (args[base + 2] << 8) | args[base + 3]) >>> 0
  }
  return { x: word(0), y: word(1), w, h, colors }
}

function readUint(bytes, byteOffset) {
  let v = 0
  for (let b = 26; b < 32; b++) v = v * 256 + bytes[byteOffset + b]
  return v
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16)
  return out
}

// ---------------------------------------------------------------------------
// /replay link previews
//
// /replay is a client-rendered page, so every shared link would otherwise get
// the same static preview. The Worker serves the prerendered replay.html with
// og:image / description tags for the link's own chain, area and moment, and
// /api/replay-image draws that picture from the KV snapshot (no RPC).
//
// Cost: one Worker request per direct /replay load or link-preview fetch (in-
// app navigation to /replay never reaches the Worker), plus one per preview
// image fetch. Images go through the Cache API, so a widely shared link
// renders once: 30 days when the link names an end time (history up to then
// is fixed), 1 hour without one (the wall can still change).
//
// The image is drawn from the raw snapshot, so it does not apply the
// frontend's client-side filter lists; /api/tag-image has the same property.
// ---------------------------------------------------------------------------

const WALL_W = 1250
const WALL_H = 800
/** Link-preview image size: 1.91:1 for large cards, small enough to render
 *  well inside the free plan's per-request CPU budget. */
const OG_W = 600
const OG_H = 315

const REPLAY_CHAIN_BY_SLUG = {
  pulse: '369', pulsechain: '369',
  eth: '1', ethereum: '1', mainnet: '1',
  base: '8453',
  bsc: '56',
  hyperevm: '999', hyperliquid: '999', hype: '999',
  robinhood: '4663', hood: '4663',
}
const REPLAY_CHAIN_NAME = {
  369: 'PulseChain', 1: 'Ethereum', 8453: 'Base', 56: 'BSC', 999: 'HyperEVM', 4663: 'Robinhood Chain',
}

/** chain / area / to from a /replay or /api/replay-image query, mirroring
 *  ReplayPage.tsx. Null for an unknown chain. */
function parseReplayView(params) {
  const raw = (params.get('chain') || 'pulse').toLowerCase()
  const chainId = REPLAY_CHAIN_BY_SLUG[raw] ?? (REPLAY_CHAIN_NAME[raw] ? raw : null)
  if (!chainId || !CANVAS_BY_CHAIN[chainId]) return null
  let area = null
  const parts = (params.get('area') || '').split(',').map((n) => Number.parseInt(n, 10))
  if (parts.length === 4 && parts.every(Number.isFinite)) {
    const x = Math.min(Math.max(parts[0], 0), WALL_W - 1)
    const y = Math.min(Math.max(parts[1], 0), WALL_H - 1)
    const w = Math.min(Math.max(parts[2], 1), WALL_W - x)
    const h = Math.min(Math.max(parts[3], 1), WALL_H - y)
    area = { x, y, w, h }
  }
  const toN = Number.parseInt(params.get('to') || '', 10)
  const to = Number.isFinite(toN) && toN > 0 ? toN : null
  return { chainId, area, to }
}

/** Canonical query string for a view, so equal views share one cache entry. */
function replayViewQuery(view) {
  const q = new URLSearchParams({ chain: view.chainId })
  if (view.area) q.set('area', `${view.area.x},${view.area.y},${view.area.w},${view.area.h}`)
  if (view.to) q.set('to', String(view.to))
  return q.toString()
}

async function handleReplayImage(url, env, ctx) {
  const view = parseReplayView(url.searchParams)
  if (!view) return new Response('bad request', { status: 400, headers: CORS_HEADERS })
  const cacheKey = new Request(`${url.origin}/api/replay-image?${replayViewQuery(view)}`)
  const cache = caches.default
  const hit = await cache.match(cacheKey)
  if (hit) return hit

  const stored = await env.SNAPSHOTS.get(`snapshot:${view.chainId}`)
  if (!stored) return new Response('no snapshot', { status: 404, headers: CORS_HEADERS })
  let regions
  try {
    regions = JSON.parse(stored).regions ?? []
  } catch {
    return new Response('bad snapshot', { status: 500, headers: CORS_HEADERS })
  }
  const png = await renderReplayPng(regions, view.area ?? { x: 0, y: 0, w: WALL_W, h: WALL_H }, view.to)
  const res = new Response(png, {
    headers: {
      'content-type': 'image/png',
      'cache-control': `public, max-age=${view.to ? 30 * DAY : 3600}`,
      ...CORS_HEADERS,
    },
  })
  ctx.waitUntil(cache.put(cacheKey, res.clone()))
  return res
}

/** The wall inside `area` as of `to` (unix s, or null for now), letterboxed
 *  into an OG_W x OG_H PNG with square, unsmoothed pixels. */
async function renderReplayPng(regions, area, to) {
  const BG = [11, 11, 16]
  const colors = new Uint32Array(area.w * area.h).fill(TRANSPARENT)
  for (const r of regions) {
    if (!r.pixels) continue
    if (to && typeof r.blockTimestamp === 'number' && r.blockTimestamp > to) continue
    if (r.x >= area.x + area.w || r.x + r.w <= area.x || r.y >= area.y + area.h || r.y + r.h <= area.y) continue
    const px = uint32FromBase64(r.pixels)
    const x0 = Math.max(r.x, area.x)
    const y0 = Math.max(r.y, area.y)
    const x1 = Math.min(r.x + r.w, area.x + area.w)
    const y1 = Math.min(r.y + r.h, area.y + area.h)
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const c = px[(y - r.y) * r.w + (x - r.x)]
        if (c !== undefined && c !== TRANSPARENT) colors[(y - area.y) * area.w + (x - area.x)] = c
      }
    }
  }
  // Letterbox: largest scale that fits, centred, nearest-neighbour.
  const scale = Math.min(OG_W / area.w, OG_H / area.h)
  const dw = Math.max(1, Math.round(area.w * scale))
  const dh = Math.max(1, Math.round(area.h * scale))
  const ox = Math.floor((OG_W - dw) / 2)
  const oy = Math.floor((OG_H - dh) / 2)
  const stride = OG_W * 3 + 1
  const raw = new Uint8Array(stride * OG_H)
  for (let y = 0; y < OG_H; y++) {
    let p = y * stride + 1
    const inY = y >= oy && y < oy + dh
    const sy = inY ? Math.min(area.h - 1, ((y - oy) / scale) | 0) : 0
    for (let x = 0; x < OG_W; x++) {
      let c = TRANSPARENT
      if (inY && x >= ox && x < ox + dw) {
        c = colors[sy * area.w + Math.min(area.w - 1, ((x - ox) / scale) | 0)]
      }
      if (c === TRANSPARENT) {
        raw[p++] = BG[0]; raw[p++] = BG[1]; raw[p++] = BG[2]
      } else {
        raw[p++] = (c >>> 16) & 0xff; raw[p++] = (c >>> 8) & 0xff; raw[p++] = c & 0xff
      }
    }
  }
  return encodePngRgb(OG_W, OG_H, raw)
}

/** Inverse of base64FromUint32: base64 of big-endian uint32 words. */
function uint32FromBase64(b64) {
  const bin = atob(b64)
  const out = new Uint32Array(bin.length >>> 2)
  for (let i = 0; i < out.length; i++) {
    const o = i * 4
    out[i] = ((bin.charCodeAt(o) << 24) | (bin.charCodeAt(o + 1) << 16) | (bin.charCodeAt(o + 2) << 8) | bin.charCodeAt(o + 3)) >>> 0
  }
  return out
}

function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Prerendered replay.html with preview tags for this link's own view. */
async function handleReplayPage(request, url, env) {
  const assetRes = await env.ASSETS.fetch(request)
  const view = parseReplayView(url.searchParams)
  if (!view || !assetRes.ok || !(assetRes.headers.get('content-type') || '').includes('text/html')) {
    return assetRes
  }
  const image = `${url.origin}/api/replay-image?${replayViewQuery(view)}`
  const chainName = REPLAY_CHAIN_NAME[view.chainId]
  const when = view.to
    ? ` up to ${new Date(view.to * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}`
    : ''
  const what = view.area ? `a ${view.area.w}×${view.area.h} area of the ${chainName} wall` : `the ${chainName} wall`
  const description = `Replay ${what}${when} on tagwall, one paint at a time. Every paint is stored on chain.`
  const tags = [
    `<meta property="og:image" content="${escAttr(image)}" />`,
    `<meta property="og:image:width" content="${OG_W}" />`,
    `<meta property="og:image:height" content="${OG_H}" />`,
    `<meta name="twitter:image" content="${escAttr(image)}" />`,
  ].join('')
  const setContent = (value) => ({ element(el) { el.setAttribute('content', value) } })
  return new HTMLRewriter()
    .on('meta[name="description"]', setContent(description))
    .on('meta[property="og:description"]', setContent(description))
    .on('head', { element(el) { el.append(tags, { html: true }) } })
    .transform(assetRes)
}

/** Build an upscaled RGB raster and PNG-encode it. */
async function renderPng({ w, h, colors }) {
  const scale = Math.max(1, Math.floor(MAX_OUT / Math.max(w, h)))
  const W = w * scale
  const H = h * scale
  // PNG raw: each row prefixed with a filter byte (0 = none), then RGB.
  const stride = W * 3 + 1
  const raw = new Uint8Array(stride * H)
  const BG = [11, 11, 16] // #0b0b10 backdrop for transparent pixels
  for (let oy = 0; oy < H; oy++) {
    const sy = (oy / scale) | 0
    let p = oy * stride + 1 // skip filter byte (already 0)
    for (let ox = 0; ox < W; ox++) {
      const sx = (ox / scale) | 0
      const c = colors[sy * w + sx]
      let r, g, b
      if ((c & 0xffffffff) === TRANSPARENT) {
        r = BG[0]; g = BG[1]; b = BG[2]
      } else {
        r = (c >>> 16) & 0xff; g = (c >>> 8) & 0xff; b = c & 0xff
      }
      raw[p++] = r; raw[p++] = g; raw[p++] = b
    }
  }
  return encodePngRgb(W, H, raw)
}

/** PNG-encode a raw RGB raster whose rows each start with a 0 filter byte. */
async function encodePngRgb(W, H, raw) {
  const ihdr = new Uint8Array(13)
  const dv = new DataView(ihdr.buffer)
  dv.setUint32(0, W)
  dv.setUint32(4, H)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // colour type: truecolour RGB
  // 10,11,12 = compression/filter/interlace = 0
  const idat = await zlibDeflate(raw)
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  return concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))])
}

async function zlibDeflate(bytes) {
  const cs = new CompressionStream('deflate')
  const writer = cs.writable.getWriter()
  writer.write(bytes)
  writer.close()
  return new Uint8Array(await new Response(cs.readable).arrayBuffer())
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

function crc32(buf) {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

function concat(arrays) {
  let len = 0
  for (const a of arrays) len += a.length
  const out = new Uint8Array(len)
  let off = 0
  for (const a of arrays) {
    out.set(a, off)
    off += a.length
  }
  return out
}

/* ------------------------------------------------------------------ *
 * GET /api/canvas/<chainId>/snapshot
 *
 * The cold-load fix.
 *
 * Reconstructing the canvas from chain state alone means walking every
 * Painted event from the deploy block (a serial `eth_getLogs` paginate) and
 * then reading every painted pixel back with `pixelAt`. Both halves have aged
 * badly: on BSC the log walk is 1,385 chunks at 15-24s each, and a full-canvas
 * tile load was issuing ~200 concurrent multicalls holding ~40 MB of calldata.
 *
 * Neither is necessary. A paint's pixel colours are already in its own
 * transaction calldata, which `decodePaint` above has always known how to
 * read. So a cron job walks the logs once, decodes each paint's colours, and
 * parks the result in KV. The browser fetches one JSON, renders the whole
 * historical canvas from it, and only scans chain state forward from
 * `snapshotBlock`.
 *
 * Progress is incremental and resumable. Each cron run advances the scan by a
 * bounded number of subrequests and writes back what it got, so a chain whose
 * backfill needs hundreds of calls converges over successive runs instead of
 * blowing the per-invocation subrequest limit. Partial snapshots are served
 * happily: the frontend just scans forward from whatever `snapshotBlock` it
 * is given, so a half-built snapshot is strictly better than none.
 * ------------------------------------------------------------------ */

/** Painted(address,address,bytes32,uint32,uint32,uint32,uint32,uint32,uint256,uint32) */
const PAINTED_TOPIC = '0x5d25316e707ac9e251fa4433187862ac94eb0cae501474a1473bee69e546f899'

/** Canvas address and deploy block per chain. Mirrors web/src/contracts/canvas.ts
 *  and web/src/lib/deployBlocks.ts.
 *
 *  `chunk` is the widest `eth_getLogs` range the upstreams this Worker can
 *  actually reach will serve, which is not always what the frontend uses.
 *  BSC caps at 5,000 and Base at 2,000; both were tightened in the
 *  frontend on 2026-09-11 but not here, so every backfill chunk on those two
 *  chains failed from then on. Base is 1,000 here because the only upstream a
 *  Worker can reach reliably (tenderly) caps there. Robinhood's frontend chunk
 *  is 500k against the official RPC, but that RPC answers 429 to Cloudflare's
 *  egress, so the Worker scans through daybreak, which caps at 2,000
 *  (ordofi, at 10,000, is gone). About 3,000 Robinhood blocks a cron period
 *  is two chunks, and the stampCount skip covers any backlog. Measured from
 *  a Worker on 2026-11-24.
 *
 *  `lag` is about a minute of the chain's blocks, which the scan leaves for
 *  the next pass (see advanceSnapshot). `depth` is how many blocks back the
 *  upstreams still have logs, where that isn't all of them. */
const CANVAS_BY_CHAIN = {
  '1': { address: '0xd58D54ec0dBa952Efd56cE2a04DCDF1719676415', deployBlock: 25161961, chunk: 9500, lag: 5 },
  '56': { address: '0xd58D54ec0dBa952Efd56cE2a04DCDF1719676415', deployBlock: 100071283, chunk: 5000, lag: 130, depth: 8000 },
  '369': { address: '0xd58D54ec0dBa952Efd56cE2a04DCDF1719676415', deployBlock: 26606708, chunk: 9500, lag: 6 },
  '8453': { address: '0xd58D54ec0dBa952Efd56cE2a04DCDF1719676415', deployBlock: 46399049, chunk: 1000, lag: 30 },
  '999': { address: '0xbe682DB4c67F723Ad52a2f7Ba7Bc982C8BBDC5A4', deployBlock: 36585579, chunk: 1000, lag: 60 },
  '4663': { address: '0x280f4b7AD154109B35B550D8caBfAc98Fa02Fa4C', deployBlock: 7648180, chunk: 1900, lag: 600 },
}

/** stampCount() selector. The contract increments it exactly once per
 *  successful paint, in the same call that emits Painted. */
const STAMP_COUNT_SELECTOR = '0x3974428f'

/**
 * Subrequest budget for one cron invocation, shared across all chains.
 *
 * Workers caps subrequests per invocation at 50 on the free plan and 1000 on
 * Workers Paid. 45 is the safe figure; raise it toward ~900 on Paid and the
 * backfills finish in a couple of runs instead of over an hour. The budget is
 * spent on `eth_getLogs` chunks, one `eth_getTransactionByHash` per newly
 * seen paint, and one `eth_getBlockByNumber` per newly seen block.
 */
const CRON_SUBREQUEST_BUDGET = 45

/**
 * Wall-clock budget for one cron pass, milliseconds.
 *
 * A run only writes KV once, at the end of `advanceSnapshot`, so anything the
 * platform kills mid-pass is work thrown away. BSC's sole usable endpoint
 * answers a 9.5k-block chunk in 15-24s, so a full 45-subrequest pass there
 * would run ~15 minutes and sit right on the invocation limit. Stopping at 20s
 * and persisting what we have keeps every pass durable: the next run resumes
 * from the stored cursor.
 */
const CRON_TIME_BUDGET_MS = 120_000

/**
 * Concurrent `eth_getLogs` chunks per backfill pass.
 *
 * Sequential scanning cannot finish BSC. Its only usable endpoint answers a
 * 9.5k window in 10-24s and refuses wider ranges (a 50k window hits the
 * node's own 30s timeout), so one chunk per 20s against 1,385 chunks is a
 * multi-day backfill.
 *
 * Probed 2026-08-01: that endpoint serves 4 concurrent chunks cleanly (all
 * four returned inside 20s) and collapses at 8, where half time out. So 4 is
 * the measured ceiling, not a guess. The other chains are far faster and
 * nowhere near any limit at this width.
 */
const SCAN_CONCURRENCY = 4

/** Lookups of a paint's transaction that may come back empty before its
 *  colours are left to the frontend's chain reads. */
const MAX_TX_MISSES = 12

/** Cron interval, milliseconds. Must match the `crons` entry in wrangler.toml;
 *  used to derive the backfill rotation index from the clock. */
const CRON_PERIOD_MS = 5 * 60_000

/**
 * How stale a snapshot may get before we rewrite it even though nothing
 * material changed.
 *
 * Workers KV on the free plan allows 1,000 writes a day. The first cut of this
 * cron rewrote every near-head chain on every run purely to advance
 * `snapshotBlock` by a few blocks, which burned ~3,100 writes a day and
 * exhausted the quota in an afternoon. Nothing needed that: a stale
 * `snapshotBlock` only means the browser scans a slightly longer range
 * forward, and even a full day of drift is one getLogs chunk on every chain we
 * run. So writes now happen when something real changed (a new paint, decoded
 * pixels, completion, or a chunk's worth of backfill progress) and otherwise
 * at most once an hour per chain.
 */
const SNAPSHOT_HEARTBEAT_MS = 60 * 60_000

/**
 * Is this new payload worth a KV write?
 *
 * Deliberately conservative about what counts as "material": anything a
 * consumer could actually observe. A new or removed region, a region that
 * gained decoded pixels, a change in completeness, or enough scan progress to
 * matter. Timestamp-only churn is not material.
 */
function snapshotWorthWriting(prev, next, cfg) {
  if (!prev) return true
  if (prev.complete !== next.complete) return true
  // Clearing a recorded failure is material: otherwise /api/canvas/status
  // would keep reporting an error the chain has already recovered from.
  if (prev.lastError && !next.lastError) return true
  // Anything about the regions a visitor could see: which ones there are, and
  // whether each has its colours and its time.
  const seen = (list) =>
    (list ?? [])
      .map((r) => [r.txHash, r.logIndex, !!r.pixels, !!r.pixelsUnavailable, typeof r.blockTimestamp === 'number'].join())
      .join(' ')
  if (seen(prev.regions) !== seen(next.regions)) return true
  if (next.snapshotBlock - (prev.snapshotBlock ?? 0) >= cfg.chunk) return true
  const writtenAt = Date.parse(prev.generatedAt ?? '')
  return !(Number.isFinite(writtenAt) && Date.now() - writtenAt < SNAPSHOT_HEARTBEAT_MS)
}

async function handleSnapshot(chainId, env) {
  if (!CANVAS_BY_CHAIN[chainId]) return json({ error: `unsupported chain ${chainId}` }, 404)
  if (!env.SNAPSHOTS) return json({ error: 'snapshot store not bound' }, 503)
  const stored = await env.SNAPSHOTS.get(`snapshot:${chainId}`)
  if (!stored) {
    // Nothing built yet. Not an error: the frontend falls back to scanning
    // from the deploy block, exactly as it did before snapshots existed.
    return json({ chainId: Number(chainId), snapshotBlock: null, regions: [], pending: true })
  }
  return new Response(stored, {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // Short TTL: a new paint should show up quickly. The heavy history
      // inside is what we are avoiding refetching, not the freshness.
      'cache-control': 'public, max-age=30',
      ...CORS_HEADERS,
    },
  })
}

/**
 * One cron pass.
 *
 * Two-phase, because the two jobs have very different costs. Keeping a
 * finished snapshot current costs about two calls (head, plus one log chunk
 * covering the reorg window). Backfilling one from the deploy block costs
 * hundreds, and on BSC over a thousand. Interleaving them naively let the
 * first chain in the map swallow the whole budget every run, so the rest
 * never started at all.
 *
 * So: top up every complete chain first, then hand the entire remaining
 * budget to a single backfilling chain, rotating which one across runs. That
 * finishes backfills as fast as the budget allows instead of advancing six of
 * them a few chunks at a time, while never letting a long backfill stall the
 * freshness of the chains that are already done.
 */
/**
 * GET /api/canvas/status
 *
 * Backfill progress for every chain, without the region payloads. Answers
 * "is the snapshot for chain X built yet, and if not how far along is it",
 * which is otherwise invisible: the cron runs detached and a failing chain
 * looks identical to one that has not had its turn.
 */
async function handleSnapshotStatus(env) {
  if (!env.SNAPSHOTS) return json({ error: 'snapshot store not bound' }, 503)
  const chains = {}
  for (const chainId of Object.keys(CANVAS_BY_CHAIN)) {
    const raw = await env.SNAPSHOTS.get(`snapshot:${chainId}`)
    const state = raw ? safeParse(raw) : null
    chains[chainId] = state
      ? {
          snapshotBlock: state.snapshotBlock,
          cursor: state.cursor,
          complete: state.complete,
          head: state.head ?? null,
          // Blocks still to scan, and whether the chain is close enough to
          // head that the cheap keep-current pass covers it. Exposed because
          // without them "why is this chain being rewritten every run" is
          // guesswork, which is what made the KV write-quota burn hard to see.
          backlog: typeof state.head === 'number' && typeof state.snapshotBlock === 'number'
            ? state.head - state.snapshotBlock
            : null,
          nearHead: isNearHead(chainId, state),
          regionCount: state.regionCount,
          pixelsPending: (state.regions ?? []).filter((r) => !r.pixels && !r.pixelsUnavailable).length,
          generatedAt: state.generatedAt,
          lastError: state.lastError ?? null,
        }
      : null
  }
  return json({ turn: Number((await env.SNAPSHOTS.get('snapshot:turn')) ?? '0'), chains }, 200, 30)
}

/**
 * Is this chain close enough to head that one cheap pass keeps it current?
 *
 * True for a complete snapshot, and for one whose remaining backlog fits in a
 * single pass. Uses the head recorded on the last pass, so it costs nothing.
 */
function isNearHead(chainId, state) {
  if (state.complete) return true
  const cfg = CANVAS_BY_CHAIN[chainId]
  if (!cfg || typeof state.head !== 'number' || typeof state.snapshotBlock !== 'number') return false
  return state.head - state.snapshotBlock <= cfg.chunk * SCAN_CONCURRENCY
}

async function refreshSnapshots(env) {
  if (!env.SNAPSHOTS) return
  let budget = CRON_SUBREQUEST_BUDGET

  const chains = Object.keys(CANVAS_BY_CHAIN)
  const states = []
  for (const chainId of chains) {
    const raw = await env.SNAPSHOTS.get(`snapshot:${chainId}`)
    states.push([chainId, raw ? safeParse(raw) : null])
  }

  // Phase 1: keep caught-up snapshots fresh, every run.
  //
  // "Caught up" deliberately includes chains that are merely close to head,
  // not just complete ones. A single transient getLogs failure sets complete
  // to false, and on a strict reading that demoted a finished chain into the
  // backfill rotation behind BSC's thousand-chunk walk, where it waited turns
  // to recover from a blip it could have cleared in one pass.
  for (const [chainId, state] of states) {
    if (!state || !isNearHead(chainId, state)) continue
    if (budget <= 2) return
    budget -= await advanceOrLog(chainId, state, env, Math.min(budget, 8))
  }

  // Phase 2: one real backfill, rotated so every chain gets its turn.
  //
  // The rotation index comes from the clock, not from a counter in KV. The
  // counter cost one KV write on every single run, which on the free plan's
  // 1,000 writes/day was 720 of them spent purely on bookkeeping.
  const pending = states.filter(([chainId, state]) => !state || !isNearHead(chainId, state))
  if (!pending.length || budget <= 2) return
  const turn = Math.floor(Date.now() / CRON_PERIOD_MS)
  const [chainId, state] = pending[turn % pending.length]
  await advanceOrLog(chainId, state, env, budget)
}

/** One chain's trouble must not cost the chains after it their turn. */
async function advanceOrLog(chainId, state, env, budget) {
  try {
    return await advanceSnapshot(chainId, state, env, budget)
  } catch (err) {
    console.error(`snapshot of chain ${chainId} failed`, err)
    return budget
  }
}

function safeParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * Advance one chain's snapshot. Returns the number of subrequests spent.
 *
 * Regions are appended in (blockNumber, logIndex) order, which is also the
 * order the canvas must be replayed in: for any overlapping pixel the later
 * paint wins, so a consumer painting regions in array order lands on the same
 * state the chain is in.
 */
async function advanceSnapshot(chainId, state, env, budget, deadline = Date.now() + CRON_TIME_BUDGET_MS) {
  const cfg = CANVAS_BY_CHAIN[chainId]
  const upstreams = RPC_POOL[chainId]
  if (!cfg || !upstreams) return 0

  let spent = 0
  const head = await currentHead(chainId, upstreams)
  spent += 1
  if (head === null) {
    // Record the failure rather than returning silently: without this a chain
    // whose upstreams are all down is indistinguishable from one that simply
    // has not had its rotation turn yet. Surfaced by /api/canvas/status.
    //
    // Only on the transition into failure, though. A chain whose upstreams
    // stay down would otherwise rewrite this on every run forever, which is
    // exactly the kind of idle churn that exhausted the KV write quota.
    const lastError = `no head from ${upstreams.length} upstream(s)`
    if (!state || state.lastError !== lastError) {
      await env.SNAPSHOTS.put(
        `snapshot:${chainId}`,
        JSON.stringify({
          ...(state ?? { chainId: Number(chainId), regions: [], complete: false, snapshotBlock: null }),
          lastError,
          generatedAt: new Date().toISOString(),
        }),
      )
    }
    return spent
  }

  // Copies: snapshotWorthWriting compares these with the stored ones, which
  // must therefore stay as they were read.
  const regions = (state?.regions ?? []).map((r) => ({ ...r }))
  let cursor = state?.cursor ?? cfg.deployBlock
  // Stop short of the head: the node that answers eth_getLogs may be a little
  // behind the one that named the head, and says "no paints" for blocks it
  // hasn't seen. Browsers scan from snapshotBlock on, so they cover the rest.
  const tip = head - cfg.lag
  // And go back over the last stretch each pass, counted from where the scan
  // got to and not from the head, which on a fast chain has moved on by more
  // than the rewind. Backwards only, so nothing is ever skipped.
  cursor = Math.max(cfg.deployBlock, Math.min(cursor, (state?.snapshotBlock ?? cursor) - REORG_DEPTH * 4))
  const seen = new Set(regions.map((r) => `${r.txHash}:${r.logIndex}`))

  let scannedTo = state?.snapshotBlock ?? cfg.deployBlock - 1

  // Skip a paint-free backlog instead of walking it.
  //
  // A chain that falls far behind can become unscannable: BSC's only usable
  // endpoint has pruned the blocks its backlog starts in ("header not found"),
  // so no amount of retrying would ever finish. But the contract counts its
  // own paints, and that count is readable from any node at head, archive or
  // not. If it equals the regions we already hold, nothing was painted in the
  // gap, so the scan can resume one chunk short of head. A mismatch means a
  // paint is in there somewhere and the gap is walked as before.
  if (head - scannedTo > (cfg.depth ?? cfg.chunk * SCAN_CONCURRENCY)) {
    const count = await stampCount(cfg.address, upstreams)
    spent += 1
    const resumeAt = tip - cfg.chunk + 1
    if (count !== null && count === regions.length && resumeAt > cursor) {
      cursor = resumeAt
      scannedTo = resumeAt - 1
    }
  }
  // Scan in concurrent batches. The batch advances `scannedTo` only as far as
  // its longest unbroken run of successes, so a failure mid-batch rewinds the
  // cursor to just before it rather than leaving a hole that nothing revisits.
  /** Regions the chain no longer lists where we once found them. */
  const gone = []
  scan: while (cursor <= tip && spent < budget - 1 && Date.now() < deadline) {
    const windows = []
    for (let i = 0; i < SCAN_CONCURRENCY && cursor <= tip && spent < budget - 1; i++) {
      const to = Math.min(cursor + cfg.chunk - 1, tip)
      windows.push({ from: cursor, to })
      spent += 1
      cursor = to + 1
    }
    if (!windows.length) break

    const responses = await Promise.all(windows.map((w) => poolFetch(
      upstreams,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_getLogs',
        params: [{
          address: cfg.address,
          topics: [PAINTED_TOPIC],
          fromBlock: '0x' + w.from.toString(16),
          toBlock: '0x' + w.to.toString(16),
        }],
      }),
    )))

    for (let i = 0; i < windows.length; i++) {
      const res = responses[i]
      const logs = await rpcResult(res)
      if (!Array.isArray(logs)) {
        // Resume from this window next pass and drop the rest of the batch.
        cursor = windows[i].from
        break scan
      }
      for (const log of logs) {
        const key = `${log.transactionHash}:${parseInt(log.logIndex, 16)}`
        if (seen.has(key)) continue
        seen.add(key)
        const region = decodePaintedLog(log)
        if (region) regions.push(region)
      }
      const listed = new Set(logs.map((log) => `${log.transactionHash}:${parseInt(log.logIndex, 16)}`))
      for (const r of regions) {
        if (r.blockNumber >= windows[i].from && r.blockNumber <= windows[i].to && !listed.has(`${r.txHash}:${r.logIndex}`)) gone.push(r)
      }
      scannedTo = windows[i].to
    }
  }

  // Dropped in a reorg, unless the node simply left them out: the contract's
  // own count settles it. Paints newer than the scan count too, so this may
  // take until a quiet moment, never the other way round.
  if (gone.length) {
    const count = await stampCount(cfg.address, upstreams)
    spent += 1
    if (count !== null && regions.length - gone.length >= count) {
      for (const r of gone) regions.splice(regions.indexOf(r), 1)
    }
  }

  // Two paints in one transaction: one ran inside the other, and the calldata
  // is only the outer one's. Browsers read these from the chain.
  const paintsIn = new Map()
  for (const r of regions) paintsIn.set(r.txHash, (paintsIn.get(r.txHash) ?? 0) + 1)
  for (const r of regions) {
    if (paintsIn.get(r.txHash) < 2) continue
    r.pixels = null
    r.pixelsUnavailable = true
  }

  // Fill in pixel colours for regions that do not have them yet, newest first
  // so a fresh paint becomes renderable before an old backfill completes.
  const missing = regions.filter((r) => !r.pixels && !r.pixelsUnavailable)
  missing.sort((a, b) => b.blockNumber - a.blockNumber)
  let stored = regions.reduce((n, r) => n + (r.pixels?.length ?? 0), 0)
  for (let i = 0; i < missing.length; i += SCAN_CONCURRENCY) {
    if (spent >= budget || Date.now() >= deadline) break
    const batch = missing.slice(i, i + SCAN_CONCURRENCY)
    spent += batch.length
    const responses = await Promise.all(batch.map((region) => poolFetch(
      upstreams,
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionByHash', params: [region.txHash] }),
    )))
    for (let j = 0; j < batch.length; j++) {
      const res = responses[j]
      if (!res) continue
      const tx = await rpcResult(res)
      // The upstream doesn't have this transaction, now or any more. Ask again
      // on later runs before giving up on its colours.
      if (!tx) {
        batch[j].txMisses = (batch[j].txMisses ?? 0) + 1
        if (batch[j].txMisses >= MAX_TX_MISSES) batch[j].pixelsUnavailable = true
        continue
      }
      // A paint sent through a router, a multicall or a smart wallet has
      // calldata that proves nothing about its colours. Leaving pixels null is
      // fine, the frontend reads those from chain state. Marking it
      // unavailable stops us retrying it forever.
      const colors = regionPixels(batch[j], tx, chainId)
      const pixels = colors && base64FromUint32(colors)
      if (pixels && roomForPixels(batch[j], stored + pixels.length)) {
        batch[j].pixels = pixels
        stored += pixels.length
      } else batch[j].pixelsUnavailable = true
    }
  }

  // Resolve block timestamps for regions that lack one, newest first. One
  // `eth_getBlockByNumber` per unique block, once, here, instead of one per
  // block per visitor: the activity feed's "time since paint" column used to
  // issue a getBlock for every row on every page load (26 calls on PulseChain
  // today, scaling 1:1 with tag count up to its 120-row cap).
  const byBlock = new Map()
  for (const r of regions) {
    if (typeof r.blockTimestamp === 'number') continue
    const list = byBlock.get(r.blockNumber)
    if (list) list.push(r)
    else byBlock.set(r.blockNumber, [r])
  }
  const blocksMissingTs = [...byBlock.keys()].sort((a, b) => b - a)
  for (let i = 0; i < blocksMissingTs.length; i += SCAN_CONCURRENCY) {
    if (spent >= budget || Date.now() >= deadline) break
    const batch = blocksMissingTs.slice(i, i + SCAN_CONCURRENCY)
    spent += batch.length
    const responses = await Promise.all(batch.map((bn) => poolFetch(
      upstreams,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_getBlockByNumber',
        params: ['0x' + bn.toString(16), false],
      }),
    )))
    for (let j = 0; j < batch.length; j++) {
      const res = responses[j]
      if (!res) continue
      let ts = null
      try {
        const hex = (await res.json())?.result?.timestamp
        if (typeof hex === 'string') ts = parseInt(hex, 16)
      } catch { /* leave null, retried next pass */ }
      if (!Number.isFinite(ts)) continue
      for (const r of byBlock.get(batch[j])) r.blockTimestamp = ts
    }
  }

  regions.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)

  const complete = cursor > tip
  const payload = {
    chainId: Number(chainId),
    address: cfg.address,
    snapshotBlock: scannedTo,
    cursor,
    complete,
    // Chain head as of this pass. Lets the scheduler judge how far behind a
    // chain is without spending a subrequest to ask.
    head,
    generatedAt: new Date().toISOString(),
    regionCount: regions.length,
    regions,
  }
  if (snapshotWorthWriting(state, payload, cfg)) {
    await env.SNAPSHOTS.put(`snapshot:${chainId}`, JSON.stringify(payload))
  }
  return spent
}

/**
 * Whether a region's colours may still go in the snapshot, given how much it
 * would then hold. A stamp stores its whole rectangle but pays only for what's
 * opaque in it, so nearly empty ones are a cheap way to bloat what every
 * visitor downloads: they get a smaller share. Left out, a region is read from
 * the chain by the browser instead.
 */
function roomForPixels(region, total) {
  const sparse = region.w * region.h > 256 && region.pixelsPainted * 8 < region.w * region.h
  return total <= (sparse ? 2 : 12) * 1024 * 1024
}

/** The canvas's `stampCount()` at the latest block, or null on any failure.
 *  Read at `latest` rather than a pinned block so a non-archive node that has
 *  already pruned the state at our recorded head can still answer. A node a
 *  few blocks behind could miss a paint that just landed, which is why the
 *  skip in advanceSnapshot resumes a full chunk short of head: anything that
 *  recent is inside the window it rescans anyway. */
async function stampCount(address, upstreams) {
  const res = await poolFetch(
    upstreams,
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: address, data: STAMP_COUNT_SELECTOR }, 'latest'],
    }),
  )
  if (!res) return null
  try {
    const result = (await res.json())?.result
    if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(result)) return null
    return Number(BigInt(result))
  } catch {
    return null
  }
}

/** Painted log -> region record. Data layout is the non-indexed tail:
 *  x, y, w, h, pixelsPainted, pricePaid, linkId. */
function decodePaintedLog(log) {
  const data = typeof log.data === 'string' ? log.data.slice(2) : ''
  if (data.length < 7 * 64) return null
  const word = (i) => parseInt(data.slice(i * 64, (i + 1) * 64), 16)
  const topicAddress = (t) => '0x' + String(t).slice(26)
  const w = word(2)
  const h = word(3)
  if (!(w > 0 && h > 0)) return null
  return {
    blockNumber: parseInt(log.blockNumber, 16),
    logIndex: parseInt(log.logIndex, 16),
    txHash: log.transactionHash,
    painter: topicAddress(log.topics?.[1]),
    referrer: topicAddress(log.topics?.[2]),
    metadataHash: log.topics?.[3] ?? null,
    x: word(0),
    y: word(1),
    w,
    h,
    pixelsPainted: word(4),
    // pricePaid can exceed Number.MAX_SAFE_INTEGER in wei, so keep it as the
    // hex string and let the consumer BigInt it.
    pricePaid: '0x' + data.slice(5 * 64, 6 * 64).replace(/^0+/, ''),
    linkId: word(6),
    pixels: null,
  }
}

/** uint32 colours -> base64 of big-endian 4-byte words. */
function base64FromUint32(colors) {
  const bytes = new Uint8Array(colors.length * 4)
  for (let i = 0; i < colors.length; i++) {
    const c = colors[i] >>> 0
    bytes[i * 4] = (c >>> 24) & 0xff
    bytes[i * 4 + 1] = (c >>> 16) & 0xff
    bytes[i * 4 + 2] = (c >>> 8) & 0xff
    bytes[i * 4 + 3] = c & 0xff
  }
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

/* ------------------------------------------------------------------ *
 * Outbound link click counter
 *
 * POST /api/click        {"chain": "369", "url": "https://..."} -> 204
 * GET  /api/ops/clicks   operator only: a signed-in /ops session, or
 *                        Authorization: Bearer <OPS_TOKEN>
 *
 * The outbound-link interstitial sends one beacon when a viewer confirms
 * "Proceed". What's stored is a per-day count for each (chain, link): no IP,
 * no cookie, no user agent, nothing about the viewer. The counts aren't
 * public; the read endpoint wants an operator session or the OPS_TOKEN
 * Worker secret, and answers 503 until OPS_TOKEN is set.
 *
 * Only links registered on that chain's canvas are counted (see
 * isCanvasLink). Anyone who scripts the POST can still inflate a real link's
 * count. Fine for an internal signal of which tags get clicked; not something
 * to quote as an audited number.
 *
 * Mirror operators: the CLICKS binding points at a D1 database in the
 * tagwall.io account. Create your own with `wrangler d1 create <name>` and
 * paste its id into wrangler.toml, or drop the binding: the beacon then gets
 * a 204 and nothing is counted.
 * ------------------------------------------------------------------ */

/** Same cap the contract puts on a link. */
const MAX_CLICK_URL = 256

const NO_STORE = { 'cache-control': 'no-store' }

let clicksSchemaReady = false
async function ensureClicksSchema(db) {
  if (clicksSchemaReady) return
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS clicks (
         day TEXT NOT NULL,
         chain TEXT NOT NULL,
         url TEXT NOT NULL,
         n INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (day, chain, url)
       )`,
    ),
    // The canvas's own link registry, copied as it's needed. A registered link
    // never changes, so a row here never goes stale.
    db.prepare(
      `CREATE TABLE IF NOT EXISTS canvas_links (
         chain TEXT NOT NULL,
         id INTEGER NOT NULL,
         url TEXT NOT NULL,
         PRIMARY KEY (chain, id)
       )`,
    ),
    db.prepare('CREATE INDEX IF NOT EXISTS canvas_links_url ON canvas_links (chain, url)'),
  ])
  clicksSchemaReady = true
}

/** links(uint256) on the canvas: the URL behind a link id, or null. */
async function readCanvasLink(chain, id) {
  const data = '0x881d8a40' + id.toString(16).padStart(64, '0')
  const call = { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: CANVAS_BY_CHAIN[chain].address, data }, 'latest'] }
  const res = await poolFetch(RPC_POOL[chain], JSON.stringify(call), { timeoutMs: 5_000 })
  const hex = res ? (await res.json().catch(() => null))?.result : null
  if (typeof hex !== 'string' || hex.length < 2 + 128) return null
  const length = parseInt(hex.slice(2 + 64, 2 + 128), 16)
  if (!(length > 0 && length <= MAX_CLICK_URL) || hex.length < 2 + 128 + length * 2) return null
  return new TextDecoder().decode(hexToBytes(hex.slice(2 + 128, 2 + 128 + length * 2)))
}

/** Link ids looked up on chain in one go, at most. */
const LINK_READS = 10

/**
 * Whether `url` is registered on this chain's canvas. Answered from D1; a url
 * that isn't there is compared with the link ids in the snapshot, and only
 * ids never seen before are read from the chain. So made-up links cost a few
 * reads and never store anything.
 */
async function isCanvasLink(env, chain, url) {
  const known = () => env.CLICKS.prepare('SELECT 1 AS ok FROM canvas_links WHERE chain = ?1 AND url = ?2').bind(chain, url).first()
  if (await known()) return true
  const snapshot = safeParse((await env.SNAPSHOTS?.get(`snapshot:${chain}`)) ?? '')
  const ids = new Set((snapshot?.regions ?? []).map((r) => r.linkId).filter((id) => id > 0))
  if (!ids.size) return false
  const stored = await env.CLICKS.prepare('SELECT id FROM canvas_links WHERE chain = ?1').bind(chain).all()
  for (const row of stored.results) ids.delete(row.id)
  const found = await Promise.all([...ids].slice(0, LINK_READS).map(async (id) => [id, await readCanvasLink(chain, id)]))
  const rows = found.filter(([, link]) => link)
  if (!rows.length) return false
  await env.CLICKS.batch(
    rows.map(([id, link]) =>
      env.CLICKS.prepare('INSERT OR IGNORE INTO canvas_links (chain, id, url) VALUES (?1, ?2, ?3)').bind(chain, id, link),
    ),
  )
  return rows.some(([, link]) => link === url)
}

async function handleClick(request, env) {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: NO_STORE })
  // The beacon is fire-and-forget, so every outcome below is a bare 204: a
  // malformed or uncountable click isn't worth telling the browser about.
  const done = new Response(null, { status: 204, headers: NO_STORE })
  if (!env.CLICKS) return done
  const text = await readCapped(request, 1024)
  if (text === null) return done
  const body = safeParse(text)
  const chain = typeof body?.chain === 'string' ? body.chain : ''
  const link = typeof body?.url === 'string' ? body.url : ''
  if (!Object.hasOwn(CANVAS_BY_CHAIN, chain) || !link || link.length > MAX_CLICK_URL) return done
  try {
    if (new URL(link).protocol !== 'https:') return done
  } catch {
    return done
  }
  const day = new Date().toISOString().slice(0, 10)
  try {
    await ensureClicksSchema(env.CLICKS)
    if (!(await isCanvasLink(env, chain, link))) return done
    await env.CLICKS
      .prepare(
        `INSERT INTO clicks (day, chain, url, n) VALUES (?1, ?2, ?3, 1)
         ON CONFLICT (day, chain, url) DO UPDATE SET n = n + 1`,
      )
      .bind(day, chain, link)
      .run()
  } catch (err) {
    console.error('click count failed', err)
  }
  return done
}

/** Constant-time string compare, so the token can't be probed byte by byte. */
function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function opsJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE },
  })
}

async function handleClickStats(request, env) {
  if (!env.OPS_TOKEN) return opsJson({ error: 'OPS_TOKEN is not set on this Worker' }, 503)
  // A signed-in operator session (the /ops page), or the raw token as a
  // bearer for scripts and curl.
  const auth = request.headers.get('authorization') ?? ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  const allowed = sameToken(token, env.OPS_TOKEN) || (await opsSessionAddress(request, env)) !== null
  if (!allowed) return opsJson({ error: 'unauthorized' }, 401)
  if (!env.CLICKS) return opsJson({ error: 'click store not bound' }, 503)

  const dayAgo = (n) => new Date(Date.now() - n * DAY * 1000).toISOString().slice(0, 10)
  const since7 = dayAgo(6)
  const since30 = dayAgo(29)
  await ensureClicksSchema(env.CLICKS)
  const [links, daily, totals] = await env.CLICKS.batch([
    env.CLICKS
      .prepare(
        `SELECT chain, url,
                SUM(n) AS total,
                SUM(CASE WHEN day >= ?1 THEN n ELSE 0 END) AS last7,
                SUM(CASE WHEN day >= ?2 THEN n ELSE 0 END) AS last30,
                MIN(day) AS firstDay, MAX(day) AS lastDay
           FROM clicks GROUP BY chain, url
          ORDER BY last30 DESC, total DESC LIMIT 500`,
      )
      .bind(since7, since30),
    env.CLICKS
      .prepare(`SELECT day, SUM(n) AS clicks FROM clicks WHERE day >= ?1 GROUP BY day ORDER BY day`)
      .bind(since30),
    env.CLICKS
      .prepare(
        `SELECT SUM(n) AS total,
                SUM(CASE WHEN day >= ?1 THEN n ELSE 0 END) AS last7,
                SUM(CASE WHEN day >= ?2 THEN n ELSE 0 END) AS last30,
                MIN(day) AS since
           FROM clicks`,
      )
      .bind(since7, since30),
  ])
  const t = totals.results[0] ?? {}
  return opsJson({
    generatedAt: new Date().toISOString(),
    since: t.since ?? null,
    total: t.total ?? 0,
    last7: t.last7 ?? 0,
    last30: t.last30 ?? 0,
    daily: daily.results,
    links: links.results,
  })
}

/* ------------------------------------------------------------------ *
 * Shared drawings (GitLab #5)
 *
 * POST   /api/room             {chain,x,y,w,h,px} -> { id }   start one
 * GET    /api/room/<id>        WebSocket: draw on it together, live (plain
 *                              GET: whether it exists)
 * GET    /api/room/<id>/image  link-preview PNG: the drawing on the wall
 * DELETE /api/room/<id>        operator only: take one down for good
 * GET    /d/<id>               the page, with preview tags for that drawing
 *
 * A shared drawing is a tag nobody has paid for yet. Everyone who opens the
 * link draws on the same picture, and anyone of them can paint it, paying
 * for all of it. Each drawing is a Durable Object (DraftRoom below) holding
 * its pixels and passing every stroke to everyone else in it. Nothing here
 * touches the chain, and nothing about the people drawing is stored.
 *
 * Cost, against the free plan's daily allowances:
 * - Workers (100,000 a day, shared by the whole account): opening a link is
 *   2 requests on top of a normal wall view (the page and the WebSocket
 *   upgrade); a link-preview fetch is the page plus the image, the image
 *   edge-cached for an hour; starting a drawing is 1.
 * - Durable Objects (their own 100,000 a day): each page load reads the
 *   drawing once for its preview tags, each join is 1, and each batch of
 *   strokes sent in is 1 (Cloudflare bills these at 1 in 20, but count them
 *   whole). Browsers batch strokes, a few a second while somebody
 *   is drawing, and an idle room hibernates, so open tabs cost nothing.
 *   Rows written (also 100,000 a day): at most 1 per room every 3 seconds
 *   while somebody draws.
 * - Caps: 20 people in a room, 8 messages a second each, 1,000 pixel changes
 *   a message, 4,000 messages a room a day (then it's read-only until
 *   tomorrow), 500 new drawings a day overall, 20 an hour from one address.
 *   One paint holds the drawing still for 3 minutes at most, not renewable,
 *   a room pauses 4 times an hour at most (2 for one address),
 *   and "it was painted" is passed on once in 30 seconds at most.
 *
 * Unlike a paint, a drawing sits on this site's own server, so it can be
 * taken down: DELETE wipes it and keeps its id blocked.
 *
 * Mirror operators: without the ROOMS and DRAFTS bindings these answer 503
 * and the frontend says sharing isn't available. Everything else works.
 * ------------------------------------------------------------------ */

/** Same cap as the frontend's MAX_STAMP_SIDE. */
const MAX_DRAFT_SIDE = 100
/** 100 x 100 pixels x 4 bytes, base64'd, plus the JSON around it. */
const MAX_DRAFT_BODY = 60_000
/** New drawings accepted per day, over everyone. A flood stops here. */
const MAX_DRAFTS_PER_DAY = 500
/** Of those, the most from one address. */
const MAX_DRAFTS_PER_IP_DAY = 40
/** New drawings per hour from one address. Held in memory only, so it
 *  resets with the isolate and is never stored. */
const MAX_DRAFTS_PER_IP_HOUR = 20
/** Drawings nobody has touched in this long are dropped. */
const DRAFT_TTL_SECONDS = 180 * DAY
const DRAFT_CACHE = 'public, max-age=3600'

let roomsSchemaReady = false
async function ensureRoomsSchema(db) {
  if (roomsSchemaReady) return
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS rooms (
         id TEXT PRIMARY KEY,
         chain TEXT NOT NULL,
         created INTEGER NOT NULL,
         blocked INTEGER NOT NULL DEFAULT 0
       )`,
    ),
    db.prepare('CREATE INDEX IF NOT EXISTS rooms_created ON rooms (created)'),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS room_makers (
         day INTEGER NOT NULL,
         who TEXT NOT NULL,
         n INTEGER NOT NULL,
         PRIMARY KEY (day, who)
       )`,
    ),
  ])
  roomsSchemaReady = true
}

function draftJson(body, status = 200, cache = 'no-store') {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': cache },
  })
}

function roomStub(env, id) {
  return env.ROOMS.get(env.ROOMS.idFromName(id))
}

/** The drawing as {chain,x,y,w,h,px}, or null if there isn't one. */
async function readRoom(env, id) {
  if (!env.ROOMS) return null
  const res = await roomStub(env, id).fetch('https://room/state')
  return res.ok ? res.json() : null
}

async function handleRoom(request, url, env, ctx, id, wantsImage) {
  if (!env.ROOMS || !env.DRAFTS) return draftJson({ error: 'sharing is not set up on this site' }, 503)
  try {
    if (!id) {
      if (request.method !== 'POST') return draftJson({ error: 'method not allowed' }, 405)
      return await createRoom(request, env)
    }
    if (request.method === 'DELETE' && !wantsImage) return await removeRoom(request, url, env, id)
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return draftJson({ error: 'method not allowed' }, 405)
    }
    if (wantsImage) return await handleRoomImage(url, env, ctx, id)
    // Without an upgrade: whether there's a drawing here at all, which a
    // browser can't tell from a socket that didn't open.
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      const room = await readRoom(env, id)
      return room ? draftJson({ chain: room.chain }) : draftJson({ error: 'not found' }, 404)
    }
    // Only this site's own pages may join: another site can't open a
    // socket here on a visitor's behalf.
    const origin = request.headers.get('origin')
    if (origin && origin !== url.origin) return draftJson({ error: 'forbidden' }, 403)
    return roomStub(env, id).fetch(request)
  } catch (err) {
    console.error('room request failed', err)
    return draftJson({ error: 'something went wrong' }, 500)
  }
}

/** Recent creation times per client address. Best effort, per isolate. */
const draftPosts = new Map()
function draftRateLimited(ip) {
  if (!ip) return false
  const now = Date.now()
  const recent = (draftPosts.get(ip) ?? []).filter((t) => now - t < 3_600_000)
  if (recent.length >= MAX_DRAFTS_PER_IP_HOUR) return true
  recent.push(now)
  if (draftPosts.size > 5_000) draftPosts.clear()
  draftPosts.set(ip, recent)
  return false
}

/**
 * Count a new drawing toward its maker's day; false once that's used up. The
 * address is kept only as a keyed hash that changes daily, and only for today.
 */
async function countMaker(db, from, now) {
  if (!from) return true
  const day = Math.floor(now / DAY)
  const who = (await hmacHex(await storedKey(db, 'visitors'), `${day}|${from}`)).slice(0, 16)
  const [, counted] = await db.batch([
    db.prepare('DELETE FROM room_makers WHERE day < ?1').bind(day),
    db
      .prepare('INSERT INTO room_makers (day, who, n) VALUES (?1, ?2, 1) ON CONFLICT (day, who) DO UPDATE SET n = n + 1 RETURNING n')
      .bind(day, who),
  ])
  return counted.results[0].n <= MAX_DRAFTS_PER_IP_DAY
}

/** A validated starting picture from a POST body, or null. */
function parseDraft(body) {
  if (!body || typeof body.chain !== 'string' || !Object.hasOwn(CANVAS_BY_CHAIN, body.chain) || typeof body.px !== 'string') return null
  const { x, y, w, h } = body
  if (![x, y, w, h].every(Number.isInteger)) return null
  if (w < 1 || h < 1 || w > MAX_DRAFT_SIDE || h > MAX_DRAFT_SIDE) return null
  if (x < 0 || y < 0 || x + w > WALL_W || y + h > WALL_H) return null
  let colors
  try {
    colors = uint32FromBase64(body.px)
  } catch {
    return null
  }
  if (colors.length !== w * h) return null
  const pixels = new Map()
  for (let i = 0; i < colors.length; i++) {
    const c = colors[i]
    if (c === TRANSPARENT) continue
    if (c > 0xffffff) return null
    const dx = i % w
    pixels.set((y + (i - dx) / w) * WALL_W + x + dx, c)
  }
  if (pixels.size === 0) return null
  return { chain: body.chain, pixels }
}

/** Ten random characters, no look-alikes. */
function newRoomId() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789' // 32 letters, no l/o/0/1
  const bytes = crypto.getRandomValues(new Uint8Array(10))
  let id = ''
  for (const b of bytes) id += alphabet[b & 31]
  return id
}

async function createRoom(request, env) {
  // A cross-site page can't send this type without a preflight, which is
  // never answered, so only this site's own pages can start drawings.
  if (!(request.headers.get('content-type') || '').startsWith('application/json')) {
    return draftJson({ error: 'expected json' }, 415)
  }
  const text = await readCapped(request, MAX_DRAFT_BODY)
  if (text === null) return draftJson({ error: 'too large' }, 413)
  const draft = parseDraft(safeParse(text))
  if (!draft) return draftJson({ error: 'not a valid drawing' }, 400)
  const from = addressBlock(request.headers.get('cf-connecting-ip') ?? '')
  if (draftRateLimited(from)) {
    return draftJson({ error: 'too many links for now, try again in an hour' }, 429)
  }

  const db = env.DRAFTS
  await ensureRoomsSchema(db)
  const now = Math.floor(Date.now() / 1000)
  const today = await db.prepare('SELECT COUNT(*) AS n FROM rooms WHERE created > ?1').bind(now - DAY).first()
  if (today.n >= MAX_DRAFTS_PER_DAY || !(await countMaker(db, from, now))) {
    return draftJson({ error: 'too many links today, try again tomorrow' }, 429)
  }
  const id = newRoomId()
  await db.batch([
    db.prepare('INSERT INTO rooms (id, chain, created) VALUES (?1, ?2, ?3)').bind(id, draft.chain, now),
    // Rows only count new drawings and remember taken-down ids; the
    // drawings themselves expire in their own rooms.
    db.prepare('DELETE FROM rooms WHERE created < ?1 AND blocked = 0').bind(now - DRAFT_TTL_SECONDS),
  ])
  const res = await roomStub(env, id).fetch('https://room/init', {
    method: 'POST',
    body: JSON.stringify({ chain: draft.chain, p: [...draft.pixels] }),
  })
  if (!res.ok) return draftJson({ error: 'something went wrong' }, 500)
  return draftJson({ id }, 201)
}

/** Take a drawing down. Its id stays blocked, here and in the room. */
async function removeRoom(request, url, env, id) {
  const auth = request.headers.get('authorization') ?? ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  const allowed =
    !!env.OPS_TOKEN && (sameToken(token, env.OPS_TOKEN) || (await opsSessionAddress(request, env)) !== null)
  if (!allowed) return draftJson({ error: 'unauthorized' }, 401)
  await ensureRoomsSchema(env.DRAFTS)
  await env.DRAFTS.prepare('UPDATE rooms SET blocked = 1 WHERE id = ?1').bind(id).run()
  const res = await roomStub(env, id).fetch('https://room/wipe', { method: 'POST' })
  await caches.default.delete(new Request(`${url.origin}/api/room/${id}/image`))
  return res.ok ? draftJson({ removed: id }) : draftJson({ error: 'not found' }, 404)
}

/** The stretch of wall a preview shows: the drawing with room around it,
 *  in the preview's own shape, kept inside the wall. */
function draftPreviewArea(d) {
  const aw = Math.min(WALL_W, Math.ceil(Math.max(d.w * 1.6, (d.h * 1.6 * OG_W) / OG_H, 60)))
  const ah = Math.min(WALL_H, Math.ceil((aw * OG_H) / OG_W))
  const at = (start, size, span, wall) =>
    Math.min(Math.max(Math.round(start + size / 2 - span / 2), 0), wall - span)
  return { x: at(d.x, d.w, aw, WALL_W), y: at(d.y, d.h, ah, WALL_H), w: aw, h: ah }
}

async function handleRoomImage(url, env, ctx, id) {
  const cacheKey = new Request(`${url.origin}/api/room/${id}/image`)
  const cache = caches.default
  const hit = await cache.match(cacheKey)
  if (hit) return hit
  const draft = await readRoom(env, id)
  if (!draft) return new Response('not found', { status: 404 })
  // The wall as it stands, then the drawing on top as if it were the
  // newest paint. No snapshot just means the drawing on an empty wall.
  const snapshot = safeParse((await env.SNAPSHOTS?.get(`snapshot:${draft.chain}`)) ?? '')
  const regions = [...(snapshot?.regions ?? [])]
  if (draft.w > 0) regions.push({ x: draft.x, y: draft.y, w: draft.w, h: draft.h, pixels: draft.px })
  const area = draft.w > 0 ? draftPreviewArea(draft) : { x: 0, y: 0, w: WALL_W, h: WALL_H }
  const png = await renderReplayPng(regions, area, null)
  const res = new Response(png, {
    headers: { 'content-type': 'image/png', 'cache-control': DRAFT_CACHE, ...CORS_HEADERS },
  })
  ctx.waitUntil(cache.put(cacheKey, res.clone()))
  return res
}

/** index.html with this drawing's own preview tags. Unlisted: the page is
 *  for whoever was sent the link, so search engines are told to leave it. */
async function handleDraftPage(request, url, env, id) {
  const assetRes = await env.ASSETS.fetch(request)
  const isHtml = assetRes.ok && (assetRes.headers.get('content-type') || '').includes('text/html')
  if (!isHtml) return assetRes
  const draft = await readRoom(env, id).catch(() => null)
  const page = new Response(assetRes.body, assetRes)
  page.headers.set('x-robots-tag', 'noindex')
  if (!draft) return page
  const image = `${url.origin}/api/room/${id}/image`
  const title = 'draw this with me on the tagwall'
  const description =
    `a drawing in progress on the ${REPLAY_CHAIN_NAME[draft.chain]} wall. ` +
    'open it, draw on it with whoever else is there, and paint it on chain when it looks right.'
  const tags = [
    `<meta property="og:image" content="${escAttr(image)}" />`,
    `<meta property="og:image:width" content="${OG_W}" />`,
    `<meta property="og:image:height" content="${OG_H}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:image" content="${escAttr(image)}" />`,
  ].join('')
  const setContent = (value) => ({ element(el) { el.setAttribute('content', value) } })
  return new HTMLRewriter()
    .on('meta[property="og:title"]', setContent(title))
    .on('meta[property="og:description"]', setContent(description))
    .on('meta[property="og:url"]', setContent(`${url.origin}/d/${id}`))
    .on('meta[name="description"]', setContent(description))
    .on('head', { element(el) { el.append(tags, { html: true }) } })
    .transform(page)
}

/** People in one room at once. */
const ROOM_MAX_PEOPLE = 20
/** Of those, the most from one address: a household or a table of friends. */
const ROOM_MAX_PEOPLE_PER_IP = 8
/** Messages refused for coming too fast before the connection is closed. */
const ROOM_MAX_REFUSED = 200
/** Messages a room takes in a day, over everyone in it; past this it's
 *  read-only until 00:00 UTC. */
const ROOM_MSGS_PER_DAY = 4_000
/** Of those, the most one address can use. */
const ROOM_MSGS_PER_IP_DAY = 3_000
/** Per person: a bucket of this many messages, refilled at RATE a second. */
const ROOM_MSG_BURST = 30
const ROOM_MSG_RATE = 8
/** Largest message accepted, in characters. */
const ROOM_MAX_MSG = 64_000
/** Pixels saved at most this often while somebody draws. */
const ROOM_SAVE_MS = 3_000
/** How long one person's paint holds the drawing still for everyone else.
 *  It can't be renewed while held, and the same connection must wait
 *  ROOM_LOCK_COOLDOWN_MS after it ends, so nobody can freeze a drawing. */
const ROOM_LOCK_MS = 3 * 60_000
const ROOM_LOCK_COOLDOWN_MS = 2 * 60_000
/** Pauses a room grants in an hour, over everyone, and to one address.
 *  Past these a paint still goes ahead, it just doesn't pause the others,
 *  so reconnecting can't freeze a drawing either: 4 pauses is 12 minutes
 *  an hour at the very most. */
const ROOM_LOCKS_PER_HOUR = 4
const ROOM_LOCKS_PER_IP_HOUR = 2
/** Pixel changes taken from one message; the rest are refused. */
const ROOM_MAX_CHANGES = 1_000
/** "Somebody painted it" passed on at most this often per room. */
const ROOM_PAINTED_EVERY_MS = 30_000

/** Pixels as 7 bytes each: wall index (4) and colour (3). */
function packPixels(pixels) {
  const out = new Uint8Array(pixels.size * 7)
  let o = 0
  for (const [i, c] of pixels) {
    out[o] = i >>> 24
    out[o + 1] = (i >>> 16) & 255
    out[o + 2] = (i >>> 8) & 255
    out[o + 3] = i & 255
    out[o + 4] = c >>> 16
    out[o + 5] = (c >>> 8) & 255
    out[o + 6] = c & 255
    o += 7
  }
  return out
}
function unpackPixels(bytes) {
  const pixels = new Map()
  for (let o = 0; o + 7 <= bytes.length; o += 7) {
    const i = ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0
    pixels.set(i, (bytes[o + 4] << 16) | (bytes[o + 5] << 8) | bytes[o + 6])
  }
  return pixels
}

function boundsOfPixels(pixels) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -1
  let maxY = -1
  for (const i of pixels.keys()) {
    const x = i % WALL_W
    const y = (i - x) / WALL_W
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  return maxX < 0 ? null : { minX, minY, maxX, maxY }
}

/**
 * One shared drawing. Holds its pixels in memory, saved to its own storage
 * at most every few seconds, and relays each change to everyone else.
 * WebSockets are accepted with the hibernation API, so a room nobody is
 * drawing in sleeps and costs nothing while its tabs stay open.
 *
 * Messages are JSON. In: {t:'px', p:[x,y,c, ...]} with c = -1 to erase;
 * {t:'lock'} as somebody starts paying; {t:'unlock', painted}. Out: 'hello'
 * on joining (the whole drawing), 'px' (others' changes), 'fix' (the true
 * value of pixels this person's change was refused for), 'people', 'lock',
 * 'painted', 'busy' and 'gone'.
 */
/** The part of an address one person holds: all of an IPv4 address, the first
 *  half (/64) of an IPv6 one, since the rest is theirs to change at will. */
function addressBlock(ip) {
  if (!ip.includes(':')) return ip
  const [head, tail] = ip.toLowerCase().split('::')
  const groups = head ? head.split(':') : []
  if (tail !== undefined) {
    const end = tail ? tail.split(':') : []
    while (groups.length + end.length < 8) groups.push('0')
    groups.push(...end)
  }
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')
}

export class DraftRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    /** {chain, pixels: Map<index, colour>, active, day, msgs, salt, used} or
     *  null. `used` is today's messages per address key (see addressKey),
     *  saved so that it survives the room sleeping. */
    this.room = null
    this.blocked = false
    this.saveTimer = null
    /** Message allowance per connection, by connection id. */
    this.buckets = new Map()
    this.paintedAt = 0
    /** When this room last granted pauses, per address key. Memory only; the
     *  room-wide count is room.locks. */
    this.locksByIp = new Map()
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get('room')
      if (saved?.blocked) this.blocked = true
      else if (saved) this.room = { ...saved, pixels: unpackPixels(saved.px), px: undefined }
    })
  }

  /** Stands for a visitor's address in this room only: a keyed hash, so the
   *  address itself is never saved with the drawing. */
  async addressKey(ip) {
    if (!ip) return ''
    if (!this.room.salt) {
      // Saved at once: a room that slept before its first message would
      // otherwise give the same person a new key each time.
      this.room.salt = randomHex(16)
      await this.save()
    }
    return (await hmacHex(this.room.salt, addressBlock(ip))).slice(0, 16)
  }

  /** Who holds the drawing still, from the holder's own connection, so it
   *  survives the room sleeping. */
  lockHolder() {
    const now = Date.now()
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment()
      if (a?.lockUntil > now) return a.id
    }
    return null
  }

  /** Everyone who has joined, by their connections' notes. One that was turned
   *  away or is closing has none or isn't open, and doesn't count. */
  joined(except) {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN)
      .map((ws) => ws.deserializeAttachment())
      .filter((a) => a?.id)
  }

  people(except) {
    return this.joined(except).length
  }

  broadcast(msg, except) {
    const text = JSON.stringify(msg)
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue
      try {
        ws.send(text)
      } catch {
        /* closing; it'll be gone next time */
      }
    }
  }

  scheduleSave() {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.save()
    }, ROOM_SAVE_MS)
  }

  async save() {
    if (!this.room) return
    const { pixels, ...rest } = this.room
    await this.ctx.storage.put('room', { ...rest, px: packPixels(pixels) })
  }

  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/init' && request.method === 'POST') {
      if (this.room || this.blocked) return new Response('exists', { status: 409 })
      const body = await request.json()
      const now = Date.now()
      this.room = { chain: body.chain, pixels: new Map(body.p), active: now, day: 0, msgs: 0 }
      await this.save()
      await this.ctx.storage.setAlarm(now + DRAFT_TTL_SECONDS * 1000)
      return new Response('ok', { status: 201 })
    }
    if (url.pathname === '/wipe' && request.method === 'POST') {
      const existed = !!this.room
      this.room = null
      this.blocked = true
      clearTimeout(this.saveTimer)
      this.saveTimer = null
      await this.ctx.storage.deleteAll()
      await this.ctx.storage.put('room', { blocked: true })
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(JSON.stringify({ t: 'gone' }))
          ws.close(4404, 'gone')
        } catch {
          /* already closed */
        }
      }
      return new Response(existed ? 'ok' : 'not found', { status: existed ? 200 : 404 })
    }
    if (url.pathname === '/state') {
      if (!this.room) return new Response('not found', { status: 404 })
      const box = boundsOfPixels(this.room.pixels)
      if (!box) return Response.json({ chain: this.room.chain, x: 0, y: 0, w: 0, h: 0, px: '' })
      const w = box.maxX - box.minX + 1
      const h = box.maxY - box.minY + 1
      const colors = new Array(w * h).fill(TRANSPARENT)
      for (const [i, c] of this.room.pixels) {
        const x = i % WALL_W
        colors[((i - x) / WALL_W - box.minY) * w + (x - box.minX)] = c
      }
      return Response.json({ chain: this.room.chain, x: box.minX, y: box.minY, w, h, px: base64FromUint32(colors) })
    }
    if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      if (!this.room) return new Response('not found', { status: 404 })
      const who = await this.addressKey(request.headers.get('cf-connecting-ip'))
      // Wiped while the key was being worked out.
      if (!this.room) return new Response('not found', { status: 404 })
      const pair = new WebSocketPair()
      const [client, server] = Object.values(pair)
      const here = this.joined()
      if (here.length >= ROOM_MAX_PEOPLE || (who && here.filter((a) => a.who === who).length >= ROOM_MAX_PEOPLE_PER_IP)) {
        // Not handed to the room, so nothing it sends is ever read.
        server.accept()
        server.send(JSON.stringify({ t: 'full' }))
        server.close(4429, 'full')
        return new Response(null, { status: 101, webSocket: client })
      }
      this.ctx.acceptWebSocket(server)
      const id = newRoomId()
      server.serializeAttachment({ id, who })
      const p = []
      for (const [i, c] of this.room.pixels) p.push(i % WALL_W, Math.floor(i / WALL_W), c)
      server.send(
        JSON.stringify({ t: 'hello', me: id, chain: this.room.chain, p, people: this.people(), lock: this.lockHolder() }),
      )
      this.broadcast({ t: 'people', n: this.people() }, server)
      return new Response(null, { status: 101, webSocket: client })
    }
    return new Response('not found', { status: 404 })
  }

  /** 'ok', or why not: 'slow' (this connection is going too fast), 'flood' (and
   *  has been for a while) or 'spent' (its share, or the room's, for today). */
  allow(ws, me) {
    const room = this.room
    const day = Math.floor(Date.now() / 86_400_000)
    if (room.day !== day) {
      room.day = day
      room.msgs = 0
      room.used = {}
    }
    const now = Date.now()
    const b = this.buckets.get(me) ?? { tokens: ROOM_MSG_BURST, at: now, refused: 0 }
    const seconds = (now - b.at) / 1000
    b.tokens = Math.min(ROOM_MSG_BURST, b.tokens + seconds * ROOM_MSG_RATE)
    // Forgotten at one a second, and not by getting a message through.
    b.refused = Math.max(0, b.refused - seconds)
    b.at = now
    const refuse = (why) => (++b.refused > ROOM_MAX_REFUSED ? 'flood' : why)
    if (this.buckets.size > 200) this.buckets.clear()
    this.buckets.set(me, b)
    if (b.tokens < 1) return refuse('slow')
    b.tokens -= 1
    // Only a message that gets through counts toward the day, and one address
    // can't use up everybody's share of it.
    if (room.msgs >= ROOM_MSGS_PER_DAY) return refuse('spent')
    const who = ws.deserializeAttachment()?.who
    if (who) {
      room.used ??= {}
      const used = room.used[who] ?? 0
      if (used >= ROOM_MSGS_PER_IP_DAY) return refuse('spent')
      room.used[who] = used + 1
    }
    room.msgs++
    return 'ok'
  }

  async webSocketMessage(ws, message) {
    if (!this.room || typeof message !== 'string' || message.length > ROOM_MAX_MSG) return
    const att = ws.deserializeAttachment() ?? {}
    const me = att.id
    if (!me) return
    const verdict = this.allow(ws, me)
    if (verdict === 'flood') {
      ws.close(1008, 'too many messages')
      return
    }
    const msg = safeParse(message)
    if (!msg || typeof msg.t !== 'string') return
    if (verdict !== 'ok') {
      // "busy" makes the page read-only until tomorrow, so only when it's so.
      if (verdict === 'spent') ws.send(JSON.stringify({ t: 'busy' }))
      // The refused change is undone on the sender's screen.
      if (msg.t === 'px' && Array.isArray(msg.p)) ws.send(JSON.stringify({ t: 'fix', p: this.current(msg.p) }))
      return
    }
    this.scheduleSave()

    if (msg.t === 'px' && Array.isArray(msg.p)) {
      const holder = this.lockHolder()
      if (holder && holder !== me) {
        ws.send(JSON.stringify({ t: 'fix', p: this.current(msg.p) }))
        return
      }
      const { applied, refused } = this.apply(msg.p)
      if (applied.length) {
        this.room.active = Date.now()
        this.broadcast({ t: 'px', p: applied }, ws)
      }
      if (refused.length) ws.send(JSON.stringify({ t: 'fix', p: this.current(refused) }))
      return
    }
    if (msg.t === 'lock') {
      const now = Date.now()
      const holder = this.lockHolder()
      const coolingDown = (att.lockUntil ?? 0) + ROOM_LOCK_COOLDOWN_MS > now
      const hourAgo = now - 3_600_000
      const roomLocks = (this.room.locks ?? []).filter((t) => t > hourAgo)
      const ipLocks = (this.locksByIp.get(att.who) ?? []).filter((t) => t > hourAgo)
      const overCap = roomLocks.length >= ROOM_LOCKS_PER_HOUR || (att.who && ipLocks.length >= ROOM_LOCKS_PER_IP_HOUR)
      if (!holder && !coolingDown && !overCap) {
        // Saved with the drawing, so the count survives the room sleeping.
        this.room.locks = [...roomLocks, now]
        this.scheduleSave()
        if (att.who) {
          if (this.locksByIp.size > 500) this.locksByIp.clear()
          this.locksByIp.set(att.who, [...ipLocks, now])
        }
        ws.serializeAttachment({ ...att, lockUntil: now + ROOM_LOCK_MS })
        this.broadcast({ t: 'lock', by: me })
      } else {
        ws.send(JSON.stringify({ t: 'lock', by: holder }))
      }
      return
    }
    if (msg.t === 'unlock') {
      const now = Date.now()
      // Only the holder can let go, and only they can say it was painted.
      if (!(att.lockUntil > now)) return
      // Ending it early starts the cooldown from now.
      ws.serializeAttachment({ ...att, lockUntil: now })
      this.broadcast({ t: 'lock', by: null })
      if (msg.painted && now - this.paintedAt > ROOM_PAINTED_EVERY_MS) {
        this.paintedAt = now
        this.broadcast({ t: 'painted' }, ws)
      }
    }
  }

  /** Each pixel's value now, as [x, y, c] with c = -1 where there's none. */
  current(p) {
    const out = []
    for (let k = 0; k + 2 < p.length && k < 30_000; k += 3) {
      const x = p[k]
      const y = p[k + 1]
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= WALL_W || y >= WALL_H) continue
      out.push(x, y, this.room.pixels.get(y * WALL_W + x) ?? -1)
    }
    return out
  }

  /** Apply [x, y, c, ...]. A new pixel that would stretch the drawing past
   *  MAX_DRAFT_SIDE either way is refused, like it is on screen. */
  apply(p) {
    const pixels = this.room.pixels
    const applied = []
    const refused = []
    let box = boundsOfPixels(pixels)
    // An erase can shrink the drawing, so the box is measured again before
    // the next new pixel, but once a message at most: a message alternating
    // erases and new pixels can't make it rescan the drawing over and over.
    // After that the box only grows, which at worst refuses a pixel that
    // would just have fitted.
    let remeasured = false
    const end = Math.min(p.length, ROOM_MAX_CHANGES * 3)
    for (let k = end; k + 2 < p.length; k += 3) refused.push(p[k], p[k + 1], 0)
    for (let k = 0; k + 2 < end; k += 3) {
      const x = p[k]
      const y = p[k + 1]
      const c = p[k + 2]
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= WALL_W || y >= WALL_H) continue
      const i = y * WALL_W + x
      if (c === -1) {
        if (pixels.delete(i)) {
          applied.push(x, y, -1)
          if (!remeasured) box = undefined
        }
        continue
      }
      if (!Number.isInteger(c) || c < 0 || c > 0xffffff) {
        refused.push(x, y, 0)
        continue
      }
      if (!pixels.has(i)) {
        if (box === undefined) {
          box = boundsOfPixels(pixels)
          remeasured = true
        }
        const grown = box
          ? {
              minX: Math.min(box.minX, x),
              maxX: Math.max(box.maxX, x),
              minY: Math.min(box.minY, y),
              maxY: Math.max(box.maxY, y),
            }
          : { minX: x, maxX: x, minY: y, maxY: y }
        if (grown.maxX - grown.minX + 1 > MAX_DRAFT_SIDE || grown.maxY - grown.minY + 1 > MAX_DRAFT_SIDE) {
          refused.push(x, y, 0)
          continue
        }
        box = grown
      }
      if (pixels.get(i) === c) continue
      pixels.set(i, c)
      applied.push(x, y, c)
    }
    return { applied, refused }
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment()
    if (att?.lockUntil > Date.now()) this.broadcast({ t: 'lock', by: null }, ws)
    this.broadcast({ t: 'people', n: this.people(ws) }, ws)
    try {
      ws.close(1000, 'bye')
    } catch {
      /* already closed */
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws)
  }

  /** Drop a drawing nobody has touched in DRAFT_TTL_SECONDS. */
  async alarm() {
    if (!this.room) return
    const due = this.room.active + DRAFT_TTL_SECONDS * 1000
    if (Date.now() < due) {
      await this.ctx.storage.setAlarm(due)
      return
    }
    this.room = null
    await this.ctx.storage.deleteAll()
  }
}

/* ------------------------------------------------------------------ *
 * Operator sign-in for /ops
 *
 * /ops is served only to a browser holding a valid session cookie. Without
 * one, the Worker answers with a small sign-in page: connect an injected
 * wallet, sign a one-off text message (no transaction, nothing on-chain),
 * and if the signer is on the allowlist the Worker sets the cookie.
 *
 *   GET  /api/ops/nonce?address=&chain=
 *                          -> { message }   message to sign, valid 5 minutes
 *   POST /api/ops/login    { message, signature } -> 204 + Set-Cookie
 *   POST /api/ops/logout   -> 204, clears the cookie
 *   GET  /api/ops/session  -> { address }   who is signed in; the page shows
 *                          itself only while that wallet is connected
 *
 * The nonce and the session are both HMAC'd with a key of their own (see
 * opsSessionKey), so neither has to be stored. Removing an address from
 * OPS_ADDRESSES ends its sessions; deleting the key ends all of them.
 *
 * The allowlist is the OPS_ADDRESSES Worker secret (comma-separated
 * addresses), deliberately not in this file: the repo is public and the list
 * shouldn't be.
 *
 * Mirror operators: set OPS_TOKEN and OPS_ADDRESSES with `wrangler secret
 * put` and keep the CLICKS database binding, or leave them unset and /ops
 * answers 503.
 * ------------------------------------------------------------------ */

const OPS_COOKIE = 'tw_ops'
const OPS_SESSION_SECONDS = 7 * DAY
const OPS_NONCE_SECONDS = 300

const enc = new TextEncoder()

async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)))
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function opsAllowlist(env) {
  return new Set(
    String(env.OPS_ADDRESSES ?? '')
      .split(',')
      .map((a) => a.trim().toLowerCase())
      .filter((a) => /^0x[0-9a-f]{40}$/.test(a)),
  )
}

function readCookie(request, name) {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return v.join('=')
  }
  return null
}

/**
 * The key that signs operator sessions, made at random on first use and kept
 * in D1. Separate from OPS_TOKEN, which scripts send around as a bearer: a
 * leaked token can't be turned into a session. Delete the row to end every
 * session at once. Read per request, not remembered, so that works straight
 * away.
 */
async function opsSessionKey(env) {
  return env.CLICKS ? storedKey(env.CLICKS, 'session') : null
}

let opsKeysReady = false
/** A random secret this Worker makes for itself and keeps in D1, by name. */
async function storedKey(db, name) {
  if (!opsKeysReady) {
    await db.prepare('CREATE TABLE IF NOT EXISTS ops_keys (name TEXT PRIMARY KEY, value TEXT NOT NULL)').run()
    opsKeysReady = true
  }
  const read = () => db.prepare('SELECT value FROM ops_keys WHERE name = ?1').bind(name).first('value')
  const existing = await read()
  if (existing) return existing
  await db.prepare('INSERT OR IGNORE INTO ops_keys (name, value) VALUES (?1, ?2)').bind(name, randomHex(32)).run()
  return read()
}

const randomHex = (bytes) =>
  [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('')

/** The signed-in operator address, or null. Re-checks the allowlist, so
 *  removing an address from OPS_ADDRESSES ends its sessions at once. */
async function opsSessionAddress(request, env) {
  if (!env.OPS_TOKEN) return null
  const raw = readCookie(request, OPS_COOKIE)
  if (!raw) return null
  const [addr, exp, mac] = raw.split('.')
  if (!addr || !exp || !mac || Number(exp) < Date.now() / 1000) return null
  const key = await opsSessionKey(env)
  if (!key || !sameToken(mac, await hmacHex(key, `session|${addr}|${exp}`))) return null
  return opsAllowlist(env).has(addr) ? addr : null
}

/**
 * The standard sign-in message (EIP-4361), which wallets recognise: they show
 * it as a sign-in and warn if the domain isn't the page's own.
 */
function opsMessage(url, address, chainId, nonce, expires) {
  const iso = (seconds) => new Date(seconds * 1000).toISOString()
  return [
    `${url.host} wants you to sign in with your Ethereum account:`,
    address,
    '',
    'Operator sign-in. It costs nothing and sends no transaction.',
    '',
    `URI: ${url.origin}/ops`,
    'Version: 1',
    `Chain ID: ${chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${iso(expires - OPS_NONCE_SECONDS)}`,
    `Expiration Time: ${iso(expires)}`,
  ].join('\n')
}

/** Letters and digits only, as the standard asks: expiry, random part, MAC. */
async function opsNonce(key, url, address, chainId, expires, random) {
  const mac = (await hmacHex(key, `nonce|${url.host}|${address}|${chainId}|${expires}|${random}`)).slice(0, 32)
  return `${expires}${random}${mac}`
}

/** GET /api/ops/nonce?address=0x...&chain=<id>: the message to sign. */
async function handleOpsNonce(url, env) {
  if (!env.OPS_TOKEN) return opsJson({ error: 'operator sign-in is not configured' }, 503)
  const chainId = Number(url.searchParams.get('chain'))
  let address
  try {
    address = getAddress(url.searchParams.get('address') ?? '')
  } catch {
    return opsJson({ error: 'bad address' }, 400)
  }
  if (!Number.isSafeInteger(chainId) || chainId < 1) return opsJson({ error: 'bad chain' }, 400)
  // Any address gets a message. Refusing here would tell a stranger which
  // wallets are the operator's; that answer takes a signature.
  const key = await opsSessionKey(env)
  if (!key) return opsJson({ error: 'operator sign-in is not configured' }, 503)
  const expires = Math.floor(Date.now() / 1000) + OPS_NONCE_SECONDS
  const nonce = await opsNonce(key, url, address, chainId, expires, randomHex(12))
  return opsJson({ message: opsMessage(url, address, chainId, nonce, expires) })
}

async function handleOpsLogin(request, url, env) {
  if (request.method !== 'POST') return opsJson({ error: 'method not allowed' }, 405)
  if (!env.OPS_TOKEN || opsAllowlist(env).size === 0) {
    return opsJson({ error: 'operator sign-in is not configured' }, 503)
  }
  const body = safeParse((await readCapped(request, 8192)) ?? '')
  const message = typeof body?.message === 'string' ? body.message : ''
  const signature = typeof body?.signature === 'string' ? body.signature : ''
  const address = message.split('\n')[1] ?? ''
  const chainId = message.match(/\nChain ID: (\d{1,15})\n/)?.[1]
  const nonce = message.match(/\nNonce: (\d{10})([0-9a-f]{24})[0-9a-f]{32}\n/)
  if (!chainId || !nonce || !/^0x[0-9a-fA-F]{40}$/.test(address) || !/^0x[0-9a-fA-F]+$/.test(signature)) {
    return opsJson({ error: 'bad request' }, 400)
  }
  const expires = Number(nonce[1])
  if (expires < Date.now() / 1000) return opsJson({ error: 'sign-in expired, try again' }, 401)
  const key = await opsSessionKey(env)
  if (!key) return opsJson({ error: 'operator sign-in is not configured' }, 503)
  // Rebuilt from its parts and compared whole, so nothing in it can differ
  // from what this Worker handed out.
  const issued = opsMessage(url, address, chainId, await opsNonce(key, url, address, chainId, expires, nonce[2]), expires)
  if (!sameToken(message, issued)) return opsJson({ error: 'bad message' }, 401)

  let addr
  try {
    addr = (await recoverMessageAddress({ message, signature })).toLowerCase()
  } catch {
    return opsJson({ error: 'bad signature' }, 401)
  }
  if (addr !== address.toLowerCase()) return opsJson({ error: 'bad signature' }, 401)
  if (!opsAllowlist(env).has(addr)) return opsJson({ error: 'this wallet is not an operator wallet' }, 403)

  const exp = Math.floor(Date.now() / 1000) + OPS_SESSION_SECONDS
  const session = `${addr}.${exp}.${await hmacHex(key, `session|${addr}|${exp}`)}`
  return new Response(null, {
    status: 204,
    headers: {
      ...NO_STORE,
      'set-cookie': `${OPS_COOKIE}=${session}; Path=/; Max-Age=${OPS_SESSION_SECONDS}; HttpOnly; Secure; SameSite=Strict`,
    },
  })
}

function handleOpsLogout() {
  return new Response(null, {
    status: 204,
    headers: { ...NO_STORE, 'set-cookie': `${OPS_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict` },
  })
}

async function handleOpsPage(request, env) {
  const nonce = crypto.randomUUID()
  const headers = {
    ...NO_STORE,
    'x-robots-tag': 'noindex',
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy':
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self'; ` +
      "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  }
  if (!env.OPS_TOKEN || opsAllowlist(env).size === 0) {
    return new Response(OPS_PAGE('Operator sign-in is not configured on this deployment.', false, nonce), {
      status: 503,
      headers,
    })
  }
  if (await opsSessionAddress(request, env)) {
    // Signed in: hand over to the SPA. /ops isn't a file, so the asset layer
    // answers with index.html (not_found_handling) and the router takes over.
    const res = await env.ASSETS.fetch(request)
    const out = new Response(res.body, res)
    out.headers.set('cache-control', 'no-store')
    out.headers.set('x-robots-tag', 'noindex')
    return out
  }
  return new Response(OPS_PAGE('', true, nonce), { status: 401, headers })
}

/** The sign-in page. Self-contained (no bundle), talks to an injected wallet. */
function OPS_PAGE(notice, withButton, nonce) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>operator sign-in · tagwall</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style nonce="${nonce}">
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0a0b0a; color: #e8ebe6;
    font: 15px/1.5 Inter, system-ui, sans-serif; padding: 16px; box-sizing: border-box; }
  main { max-width: 380px; width: 100%; background: #121412; border: 1px solid #262a25; border-radius: 12px; padding: 24px; }
  h1 { font: 700 18px/1.2 "JetBrains Mono", ui-monospace, monospace; margin: 0 0 8px; }
  p { margin: 0 0 16px; color: #9aa196; font-size: 14px; }
  button { width: 100%; padding: 11px; border: 0; border-radius: 8px; background: #A8FF2E; color: #0a0b0a;
    font: 700 14px "JetBrains Mono", ui-monospace, monospace; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  #status { margin: 14px 0 0; min-height: 1.5em; font-size: 13px; }
</style></head>
<body><main>
  <h1>tagwall operator</h1>
  <p>${notice || 'Connect an operator wallet and sign a short message. Signing is free and sends no transaction.'}</p>
  ${withButton ? '<button id="go">Connect wallet and sign</button><p id="status"></p>' : ''}
</main>
${withButton ? `<script nonce="${nonce}">
const btn = document.getElementById('go'), status = document.getElementById('status')
const say = (t) => { status.textContent = t }
btn.onclick = async () => {
  const eth = window.ethereum
  if (!eth) return say('No wallet found. Open this page in a browser with a wallet extension.')
  btn.disabled = true
  try {
    const [account] = await eth.request({ method: 'eth_requestAccounts' })
    const chain = parseInt(await eth.request({ method: 'eth_chainId' }), 16)
    const ask = await fetch('/api/ops/nonce?address=' + account + '&chain=' + chain, { cache: 'no-store' })
    const { message, error } = await ask.json()
    if (!message) { btn.disabled = false; return say(error || 'Sign-in failed (' + ask.status + ').') }
    say('Check your wallet to sign.')
    const hex = '0x' + Array.from(new TextEncoder().encode(message), (b) => b.toString(16).padStart(2, '0')).join('')
    const signature = await eth.request({ method: 'personal_sign', params: [hex, account] })
    const res = await fetch('/api/ops/login', { method: 'POST', body: JSON.stringify({ message, signature }) })
    if (res.status === 204) {
      say('Signed in.')
      // An earlier Disconnect on the site would keep the app from picking the
      // wallet up again, and the page needs it connected.
      for (const k of Object.keys(localStorage)) if (/^wagmi\\..+\\.disconnected$/.test(k)) localStorage.removeItem(k)
      location.reload()
      return
    }
    const err = await res.json().catch(() => ({}))
    say(err.error || 'Sign-in failed (' + res.status + ').')
  } catch (e) {
    say(e && e.code === 4001 ? 'Cancelled in the wallet.' : 'Sign-in failed: ' + ((e && e.message) || e))
  }
  btn.disabled = false
}
</script>` : ''}
</body></html>`
}
