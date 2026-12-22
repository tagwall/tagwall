import { expect, it } from 'vitest'

import { webUrl } from '../src/lib/webUrl'

it('keeps web addresses and drops everything else', () => {
  expect(webUrl('https://tagwall.io/?tx=1')).toBe('https://tagwall.io/?tx=1')
  for (const bad of ['javascript:alert(1)', 'java\tscript:alert(1)', ' JavaScript:x', 'data:text/html,x', '/queue', '', null, 7]) {
    expect(webUrl(bad)).toBeUndefined()
  }
})
