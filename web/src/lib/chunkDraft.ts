import type { PaintDraft } from '../hooks/usePaintDraft'

/**
 * One piece of a multi-transaction paint. Every chunk covers a contiguous,
 * non-overlapping sub-rectangle of the original stamp; tiled together they
 * exactly reconstruct the stamp.
 */
export interface PaintChunk {
  /** Absolute canvas coordinates for this chunk's rectangle. */
  x: number
  y: number
  w: number
  h: number
  /** Row-major RGB colors for this chunk, length `w * h`. */
  colors: number[]
  /** Total pixel count, mirrors `w * h`. Redundant but convenient. */
  pixels: number
}

/**
 * Split a stamp into horizontal bands that each fit under `maxPixelsPerTx`.
 *
 * Band height is maximised so that `w * bandH <= cap`, minimising the
 * number of chunks. For a 33×60 stamp at cap=1500: maxBandH = 45,
 * producing one 33×45 chunk (1485 px) and one 33×15 chunk (495 px).
 *
 * The stamp is trimmed to its opaque pixels first (the few pixels left
 * of a big shared drawing are one transaction, not however many its
 * rectangle spans),
 * then each band is, and a band with none is dropped (see trimToOpaque), so
 * a fully transparent stamp returns [].
 *
 * Guarantees:
 *   - Every chunk satisfies `chunk.w * chunk.h <= maxPixelsPerTx`.
 *   - Painting the chunks in order paints every opaque pixel of the stamp
 *     exactly once.
 *   - Chunk count is at most `ceil(stamp.h / floor(cap / stamp.w))`.
 *
 * Throws if a single full-width row exceeds the cap (i.e. `stamp.w > cap`),
 * which for the current 60-side UI cap is impossible (60 << 1500).
 */
export function chunkDraft(draft: PaintDraft, maxPixelsPerTx: number): PaintChunk[] {
  const stamp = trimToOpaque({ ...draft, pixels: draft.w * draft.h })
  if (!stamp) return []
  const { x, y, w, h, colors } = stamp

  if (w > maxPixelsPerTx) {
    throw new Error(
      `Stamp width ${w} exceeds per-tx cap ${maxPixelsPerTx}; cannot chunk into horizontal bands.`,
    )
  }

  if (w * h <= maxPixelsPerTx) {
    return [{ x, y, w, h, colors, pixels: w * h }]
  }

  const maxBandH = Math.floor(maxPixelsPerTx / w)
  const chunks: PaintChunk[] = []
  let dy = 0
  while (dy < h) {
    const bandH = Math.min(maxBandH, h - dy)
    const sliceStart = dy * w
    const sliceEnd = (dy + bandH) * w
    const band = trimToOpaque({
      x,
      y: y + dy,
      w,
      h: bandH,
      colors: colors.slice(sliceStart, sliceEnd),
      pixels: w * bandH,
    })
    if (band) chunks.push(band)
    dy += bandH
  }
  return chunks
}

/**
 * Canvas.sol's TRANSPARENT sentinel. Only this exact value is skipped; any
 * other colour with high bits set reverts the paint (InvalidColor).
 */
export const TRANSPARENT = 0xffffffff

export function isTransparent(c: number): boolean {
  return c >>> 0 === TRANSPARENT
}

/**
 * Shrink a chunk to the bounding box of its opaque pixels, or return null
 * when it has none. The contract reverts a paint with no opaque pixels
 * (EmptyStamp), which a sparse hand drawing or a "Finish paint" retry can
 * easily produce for a whole band; trimming also stops paying calldata for
 * transparent margins.
 */
export function trimToOpaque(chunk: PaintChunk): PaintChunk | null {
  const { x, y, w, h, colors } = chunk
  let minX = w
  let minY = h
  let maxX = -1
  let maxY = -1
  for (let i = 0; i < colors.length; i++) {
    if (isTransparent(colors[i])) continue
    const cx = i % w
    const cy = (i - cx) / w
    if (cx < minX) minX = cx
    if (cx > maxX) maxX = cx
    if (cy < minY) minY = cy
    if (cy > maxY) maxY = cy
  }
  if (maxX < 0) return null
  const tw = maxX - minX + 1
  const th = maxY - minY + 1
  if (tw === w && th === h) return chunk
  const out: number[] = new Array(tw * th)
  for (let ty = 0; ty < th; ty++) {
    for (let tx = 0; tx < tw; tx++) {
      out[ty * tw + tx] = colors[(minY + ty) * w + (minX + tx)]
    }
  }
  return { x: x + minX, y: y + minY, w: tw, h: th, colors: out, pixels: tw * th }
}

/** A one-row rectangle on the canvas, in absolute pixels. */
export interface PixelRun {
  x: number
  y: number
  w: number
}

/**
 * Horizontal runs of opaque pixels in a stamp. `quote()` is additive over
 * disjoint rectangles, so summing the quote of each run prices exactly the
 * pixels the contract will charge for, which a whole-rectangle quote can't
 * do once transparent pixels sit over pricier tags.
 */
export function opaqueRuns(stamp: { x: number; y: number; w: number; h: number; colors: number[] }): PixelRun[] {
  const { x, y, w, h, colors } = stamp
  const runs: PixelRun[] = []
  for (let ry = 0; ry < h; ry++) {
    let start = -1
    for (let rx = 0; rx <= w; rx++) {
      const opaque = rx < w && !isTransparent(colors[ry * w + rx])
      if (opaque && start < 0) start = rx
      else if (!opaque && start >= 0) {
        runs.push({ x: x + start, y: y + ry, w: rx - start })
        start = -1
      }
    }
  }
  return runs
}
