import { describe, expect, it } from 'vitest'

import { chunkDraft, TRANSPARENT } from '../src/lib/chunkDraft'
import {
  countStatus,
  decodeColors,
  DONE,
  encodeColors,
  LEFT,
  leftColors,
  NOT_PART,
  pieceStatus,
} from '../src/lib/sharedDraft'

const T = TRANSPARENT

describe('colour encoding', () => {
  it('round-trips every kind of pixel', () => {
    const colors = [0, 0xffffff, T, 0x123456, 1]
    expect(decodeColors(encodeColors(colors))).toEqual(colors)
  })
  it('handles a full-size piece', () => {
    const colors = Array.from({ length: 10_000 }, (_, i) => (i * 7919) & 0xffffff)
    expect(decodeColors(encodeColors(colors))).toEqual(colors)
  })
})

describe('pieceStatus', () => {
  const piece = { x: 10, y: 20, w: 3, h: 2, colors: [0xff, 0, T, 0xff, 0xff, 0xff] }
  it('counts a pixel done only in the planned colour', () => {
    const wall: Record<string, number> = { '10,20': 0xff, '11,20': 0, '12,20': 0xff, '10,21': 0xaa }
    const s = pieceStatus(piece, (x, y) => wall[`${x},${y}`] ?? null)
    expect([...s]).toEqual([DONE, DONE, NOT_PART, LEFT, LEFT, LEFT])
  })
  it('does not mistake an unpainted pixel for a planned black one', () => {
    expect(pieceStatus(piece, () => null)[1]).toBe(LEFT)
  })
})

describe('leftColors', () => {
  it('blanks pixels already on the wall, keeps the rest', () => {
    const piece = { x: 0, y: 0, w: 3, h: 1, colors: [0xff, 0x00, T] }
    const status = pieceStatus(piece, (x) => (x === 0 ? 0xff : null))
    expect(leftColors(piece, status)).toEqual([T, 0x00, T])
    expect(countStatus(status, LEFT)).toBe(1)
    expect(countStatus(status, DONE)).toBe(1)
  })
})

describe('what is left of a drawing, as transactions', () => {
  it('trims to the pixels still to paint', () => {
    const piece = { x: 5, y: 5, w: 100, h: 100, colors: new Array(10_000).fill(0xabcdef) }
    // Everything but row 14 is on the wall already.
    const status = pieceStatus(piece, (_x, y) => (y === 19 ? null : 0xabcdef))
    const chunks = chunkDraft(
      { ...piece, colors: leftColors(piece, status), kind: 'drawn', name: '', sourceW: 100, sourceH: 100, thumbUrl: '' },
      1500,
    )
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({ x: 5, y: 19, w: 100, h: 1 })
  })
})
