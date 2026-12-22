import { isTransparent } from './chunkDraft'

/** The parts of a painted region that decide who owns a pixel. */
export interface OwnedRegion {
  x: number
  y: number
  w: number
  h: number
  /** Row-major colours when known, else null: the chain has to be asked. */
  pixels?: Uint32Array | null
}

/**
 * Which region each pixel of a tile belongs to, as an index into `regions`,
 * or -1 for none. `regions` is in chain order, so a later paint takes over
 * from an earlier one, as it does on chain.
 *
 * A pixel a stamp left transparent was skipped on chain and still belongs to
 * whoever painted it before. Handing it to the newer stamp would blank out
 * the tag underneath, for the price of one opaque pixel.
 */
export function tileOwners(
  regions: readonly OwnedRegion[],
  x0: number,
  y0: number,
  tileW: number,
  tileH: number,
): Int32Array {
  const owner = new Int32Array(tileW * tileH).fill(-1)
  for (let ri = 0; ri < regions.length; ri++) {
    const r = regions[ri]
    const rx0 = Math.max(r.x, x0)
    const ry0 = Math.max(r.y, y0)
    const rx1 = Math.min(r.x + r.w, x0 + tileW)
    const ry1 = Math.min(r.y + r.h, y0 + tileH)
    for (let y = ry0; y < ry1; y++) {
      for (let x = rx0; x < rx1; x++) {
        if (r.pixels && isTransparent(r.pixels[(y - r.y) * r.w + (x - r.x)])) continue
        owner[(y - y0) * tileW + (x - x0)] = ri
      }
    }
  }
  return owner
}
