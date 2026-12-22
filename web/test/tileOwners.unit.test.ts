import { describe, expect, it } from 'vitest'

import { tileOwners } from '../src/lib/tileOwners'

const T = 0xffffffff
const tag = { x: 0, y: 0, w: 2, h: 2, pixels: Uint32Array.of(1, 2, 3, 4) }

describe('tileOwners', () => {
  it('keeps the tag under a stamp whose pixels there are transparent', () => {
    const cover = { x: 0, y: 0, w: 2, h: 2, pixels: Uint32Array.of(9, T, T, T) }
    expect([...tileOwners([tag, cover], 0, 0, 2, 2)]).toEqual([1, 0, 0, 0])
  })
  it('leaves a transparent pixel over nothing unowned', () => {
    expect([...tileOwners([{ x: 0, y: 0, w: 2, h: 1, pixels: Uint32Array.of(T, 5) }], 0, 0, 2, 2)]).toEqual([-1, 0, -1, -1])
  })
  it('gives every pixel of a stamp with unknown colours to that stamp, to be read from chain', () => {
    expect([...tileOwners([tag, { x: 1, y: 0, w: 1, h: 2, pixels: null }], 0, 0, 2, 2)]).toEqual([0, 1, 0, 1])
  })
  it('clips to the tile and lets a later paint win', () => {
    const later = { x: 1, y: 1, w: 3, h: 3, pixels: new Uint32Array(9).fill(7) }
    expect([...tileOwners([tag, later], 1, 1, 2, 1)]).toEqual([1, 1])
  })
})
