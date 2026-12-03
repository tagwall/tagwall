import { describe, expect, it } from 'vitest'

import { chunkDraft, opaqueRuns, trimToOpaque, TRANSPARENT } from '../src/lib/chunkDraft'
import type { PaintDraft } from '../src/hooks/usePaintDraft'

const T = TRANSPARENT

function draft(x: number, y: number, w: number, h: number, colors: number[]): PaintDraft {
  return { kind: 'drawn', name: 't', sourceW: w, sourceH: h, x, y, w, h, colors, thumbUrl: '' }
}

/** Every opaque pixel of a list of chunks, as "x,y=color". */
function painted(chunks: { x: number; y: number; w: number; colors: number[] }[]): string[] {
  const out: string[] = []
  for (const c of chunks) {
    c.colors.forEach((col, i) => {
      if (col !== T) out.push(`${c.x + (i % c.w)},${c.y + Math.floor(i / c.w)}=${col}`)
    })
  }
  return out.sort()
}

describe('trimToOpaque', () => {
  it('shrinks to the opaque bounding box', () => {
    // 4×3 with two drawn pixels at (1,0) and (2,2)
    const colors = [T, 1, T, T, T, T, T, T, T, T, 2, T]
    const c = trimToOpaque({ x: 10, y: 20, w: 4, h: 3, colors, pixels: 12 })
    expect(c).toEqual({ x: 11, y: 20, w: 2, h: 3, colors: [1, T, T, T, T, 2], pixels: 6 })
  })

  it('returns null when nothing is opaque', () => {
    expect(trimToOpaque({ x: 0, y: 0, w: 2, h: 2, colors: [T, T, T, T], pixels: 4 })).toBeNull()
  })

  it('leaves a fully opaque chunk as it is', () => {
    const chunk = { x: 0, y: 0, w: 2, h: 1, colors: [0, 0xffffff], pixels: 2 }
    expect(trimToOpaque(chunk)).toBe(chunk)
  })
})

describe('chunkDraft', () => {
  it('drops bands with nothing drawn and keeps every drawn pixel once', () => {
    // 10 wide, 6 tall, cap 20 → bands of 2 rows. Only rows 0 and 5 drawn,
    // so the middle band (rows 2-3) has nothing and must not be sent: the
    // contract reverts EmptyStamp on an all-transparent paint.
    const colors = new Array(60).fill(T)
    colors[3] = 7 // (3,0)
    colors[5 * 10 + 9] = 8 // (9,5)
    const d = draft(100, 200, 10, 6, colors)
    const chunks = chunkDraft(d, 20)
    expect(chunks).toHaveLength(2)
    for (const c of chunks) expect(c.w * c.h).toBeLessThanOrEqual(20)
    expect(painted(chunks)).toEqual(['103,200=7', '109,205=8'])
  })

  it('returns no chunks for a fully transparent stamp', () => {
    expect(chunkDraft(draft(0, 0, 3, 3, new Array(9).fill(T)), 1500)).toEqual([])
  })

  it('treats only 0xFFFFFFFF as transparent', () => {
    // White is a colour, not transparency.
    const chunks = chunkDraft(draft(0, 0, 2, 1, [0xffffff, T]), 1500)
    expect(painted(chunks)).toEqual([`0,0=${0xffffff}`])
  })
})

describe('opaqueRuns', () => {
  it('splits each row into runs of drawn pixels', () => {
    const colors = [1, 1, T, 1, T, T, 2, 2]
    expect(opaqueRuns({ x: 5, y: 9, w: 4, h: 2, colors })).toEqual([
      { x: 5, y: 9, w: 2 },
      { x: 8, y: 9, w: 1 },
      { x: 7, y: 10, w: 2 },
    ])
  })
})
