/**
 * Stand-alone pages that answer a search ("r/place alternatives"), each at
 * the top level of the site. web/content/guides/<slug>.html is the page as it
 * was approved, kept whole so that an updated one can simply replace it; only
 * the inside of <main> and a few tags from <head> are used. Its styles are in
 * styles.css, under .guide.
 *
 * The files are our own and compiled in, never fetched: that is what makes it
 * safe for GuidePage to place their HTML directly.
 */
export interface Guide {
  slug: string
  title: string
  description: string
  /** What the other pages call this one in their links to it. */
  name: string
  /** Site-relative picture for link previews. */
  image: string
  /** The page's own schema.org block, as JSON text. */
  jsonLd: string
  html: string
}

const WALL = '/guides/wall-pulsechain.png'

/** In the order they're linked. */
const SHOWN: { slug: string; name: string }[] = [
  { slug: 'best-r-place-alternatives', name: 'r/place alternatives, compared' },
  { slug: 'what-happened-to-r-place', name: 'what happened to r/place' },
  { slug: 'how-to-make-pixel-art-for-a-shared-wall', name: 'how to make pixel art for a shared wall' },
]

/** Added to our own entry on the comparison page, which came without one. */
const WALL_FIGURE = `<figure class="guide-wall"><img src="${WALL}" alt="The whole tagwall wall on PulseChain: small logos and drawings scattered over a mostly empty dark canvas" width="1200" height="630" loading="lazy"><figcaption class="dim">The wall on PulseChain, 22 December 2026.</figcaption></figure>`

const RAW = import.meta.glob('../../content/guides/*.html', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

const unescape = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

function parse({ slug, name }: { slug: string; name: string }): Guide {
  const raw = RAW[`../../content/guides/${slug}.html`]
  const part = (what: string, re: RegExp) => {
    const m = raw?.match(re)
    if (!m) throw new Error(`guides: no ${what} in ${slug}.html`)
    return m[1]
  }
  let html = part('main', /<main[^>]*>([\s\S]*)<\/main>/).replaceAll('src="img/', 'src="/guides/')
  if (slug === 'best-r-place-alternatives') html = html.replace('</dl></div>', () => `</dl>${WALL_FIGURE}</div>`)
  return {
    slug,
    name,
    title: unescape(part('title', /<title>([\s\S]*?)<\/title>/)),
    description: unescape(part('description', /<meta name="description" content="([^"]*)"/)),
    image: WALL,
    jsonLd: part('JSON-LD', /<script type="application\/ld\+json">([\s\S]*?)<\/script>/),
    html,
  }
}

export const GUIDES: Guide[] = SHOWN.map(parse)
