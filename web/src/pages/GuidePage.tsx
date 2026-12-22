import { useEffect } from 'react'
import { Link } from 'react-router-dom'

import { GUIDES, type Guide } from '../lib/guides'

/** One of the stand-alone pages in lib/guides.ts, with links to the others. */
export default function GuidePage({ guide }: { guide: Guide }) {
  useEffect(() => {
    const prev = document.title
    document.title = guide.title
    window.scrollTo({ top: 0 })
    return () => {
      document.title = prev
    }
  }, [guide])

  return (
    <div className="shell-measure">
      <article className="guide" dangerouslySetInnerHTML={{ __html: guide.html }} />
      <nav className="guide-next" aria-label="read next">
        <h2>read next</h2>
        <ul>
          {GUIDES.filter((g) => g !== guide).map((g) => (
            <li key={g.slug}>
              <Link to={`/${g.slug}`}>{g.name}</Link>
            </li>
          ))}
          <li>
            <Link to="/articles">how and why tagwall was built</Link>
          </li>
        </ul>
      </nav>
    </div>
  )
}
