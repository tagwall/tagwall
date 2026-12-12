import { isTransparent, TRANSPARENT } from './chunkDraft'

/**
 * Shared drawings (GitLab #5): a drawing kept on the site's own server
 * behind a short link, /d/<id>. Everyone who opens the link draws on it
 * together, live, and any of them can paint it, paying for all of it.
 * Nothing about a drawing is on chain until somebody paints it.
 *
 * Server side: the "Shared drawings" section of web/worker/index.js.
 */

export interface DraftShape {
  x: number
  y: number
  w: number
  h: number
  /** Row-major 0x00RRGGBB, or 0xFFFFFFFF for "not part of the drawing". */
  colors: number[]
}

/** Colours as base64 of big-endian 4-byte words, the Worker's own format. */
export function encodeColors(colors: readonly number[]): string {
  const bytes = new Uint8Array(colors.length * 4)
  const view = new DataView(bytes.buffer)
  colors.forEach((c, i) => view.setUint32(i * 4, c >>> 0))
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

export function decodeColors(b64: string): number[] {
  const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))
  const view = new DataView(bytes.buffer)
  return Array.from({ length: bytes.length >>> 2 }, (_, i) => view.getUint32(i * 4))
}

/** Start a shared drawing from `d`; resolves to its id. Throws with a
 *  message fit to show. */
export async function startSharedDrawing(chainId: number, d: DraftShape): Promise<string> {
  let res: Response
  try {
    res = await fetch('/api/room', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chain: String(chainId), x: d.x, y: d.y, w: d.w, h: d.h, px: encodeColors(d.colors) }),
    })
  } catch {
    throw new Error("Couldn't reach the server. Try again in a moment.")
  }
  const body = (await res.json().catch(() => null)) as { id?: string; error?: string } | null
  if (res.ok && body?.id) return body.id
  if (res.status === 429 && body?.error) throw new Error(`Too many links: ${body.error.split(', ').pop()}.`)
  if (res.status === 503) throw new Error("Sharing isn't available on this copy of the site.")
  throw new Error("Couldn't make the link. Try again in a moment.")
}

/** A pixel of a drawing that is nothing yet. */
export const NOT_PART = 0
/** Already on the wall in the drawing's colour. */
export const DONE = 1
/** Still to paint. */
export const LEFT = 2

/** DONE / LEFT for each pixel, given the wall's colour at (x, y) or null
 *  where it is unpainted. */
export function pieceStatus(piece: DraftShape, wallAt: (x: number, y: number) => number | null): Uint8Array {
  const out = new Uint8Array(piece.colors.length)
  for (let i = 0; i < out.length; i++) {
    const c = piece.colors[i]
    if (isTransparent(c)) continue
    const dx = i % piece.w
    out[i] = wallAt(piece.x + dx, piece.y + (i - dx) / piece.w) === c ? DONE : LEFT
  }
  return out
}

/** The colours still to paint: pixels already on the wall blanked, so
 *  they're neither priced nor charged. */
export function leftColors(piece: DraftShape, status: Uint8Array): number[] {
  return piece.colors.map((c, i) => (status[i] === LEFT ? c : TRANSPARENT))
}

export function countStatus(status: Uint8Array, ...wanted: number[]): number {
  let n = 0
  for (const s of status) if (wanted.includes(s)) n++
  return n
}
