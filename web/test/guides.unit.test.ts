import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { GUIDES } from '../src/lib/guides'

const WEB = join(__dirname, '..')

describe('guides', () => {
  it('has every page in the folder, under the address the page itself names', () => {
    const files = readdirSync(join(WEB, 'content', 'guides')).map((f) => f.replace(/\.html$/, ''))
    expect(GUIDES.map((g) => g.slug).sort()).toEqual(files.sort())
    for (const g of GUIDES) {
      const raw = readFileSync(join(WEB, 'content', 'guides', `${g.slug}.html`), 'utf8')
      expect(raw).toContain(`<link rel="canonical" href="https://tagwall.io/${g.slug}">`)
    }
  })
  it('only shows pictures we serve, and no script', () => {
    for (const g of GUIDES) {
      const pictures = [...g.html.matchAll(/<img[^>]* src="([^"]*)"/g)].map((m) => m[1])
      expect(pictures.length).toBe(g.html.split('<img').length - 1)
      for (const src of [...pictures, g.image]) expect(existsSync(join(WEB, 'public', src)), src).toBe(true)
      expect(g.html).not.toMatch(/<script|<iframe|\son\w+=|javascript:/i)
      expect(() => JSON.parse(g.jsonLd)).not.toThrow()
    }
  })
  it('shows our own wall in our own entry on the comparison page', () => {
    const html = GUIDES.find((g) => g.slug === 'best-r-place-alternatives')!.html
    const wall = html.indexOf('guide-wall')
    expect(wall).toBeGreaterThan(html.indexOf('<h3>1. '))
    expect(wall).toBeLessThan(html.indexOf('<h3>2. '))
  })
})
