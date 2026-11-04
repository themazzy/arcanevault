import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  PUBLIC_PAGES,
  buildSitemapXml,
  canonicalUrlFor,
  findPageMeta,
  htmlFileFor,
  isIndexablePath,
  normalizePath,
  renderPageHtml,
} from './seoRoutes'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const INDEX_HTML = read('../../index.html')

describe('seoRoutes', () => {
  it('normalises trailing slashes but keeps the root', () => {
    expect(normalizePath('/sets/')).toBe('/sets')
    expect(normalizePath('/')).toBe('/')
    expect(normalizePath('')).toBe('/')
  })

  it('canonicals are self-referencing on public pages', () => {
    expect(canonicalUrlFor('/')).toBe('https://deckloom.app/')
    expect(canonicalUrlFor('/sets/')).toBe('https://deckloom.app/sets')
    expect(findPageMeta('/privacy/').path).toBe('/privacy')
    expect(isIndexablePath('/sets/ecl')).toBe(true)
    expect(isIndexablePath('/d/0b5f3a2e-1111-2222-3333-444455556666')).toBe(true)
    expect(isIndexablePath('/collection')).toBe(false)
    expect(isIndexablePath('/sets/ecl/extra')).toBe(false)
  })

  it('maps pages to files GitHub Pages serves without a redirect', () => {
    // `sets.html`, not `sets/index.html`: Pages 301s a directory to its
    // trailing-slash form, which would put a redirect in front of every page.
    expect(htmlFileFor('/')).toBe('index.html')
    expect(htmlFileFor('/sets')).toBe('sets.html')
  })

  it('every prerendered page is a public route in App.jsx', () => {
    const app = read('../App.jsx')
    const publicBlock = app.slice(app.indexOf('<Route path="/legal"'), app.indexOf('<Route path="/*"'))
    for (const page of PUBLIC_PAGES.filter(p => p.path !== '/')) {
      expect(publicBlock, page.path).toContain(`<Route path="${page.path}"`)
    }
  })

  it('swaps every head tag into index.html', () => {
    const page = findPageMeta('/privacy')
    const html = renderPageHtml(INDEX_HTML, page)
    expect(html).toContain(`<title>${page.title}</title>`)
    expect(html).toContain('<link rel="canonical" href="https://deckloom.app/privacy" />')
    expect(html).toContain('<meta property="og:url" content="https://deckloom.app/privacy" />')
    expect(html).toContain(`<meta name="description" content="${page.description}" />`)
    expect(html).toContain(`<meta name="twitter:title" content="${page.title}" />`)
    expect(html).not.toContain('href="https://deckloom.app/" />')
    // The site-level structured data belongs on the homepage only.
    expect(html).not.toContain('application/ld+json')
    // The 404 redirect handler must survive the rewrite.
    expect(html).toContain("l.search[1] === '/'")
  })

  it('keeps valid JSON-LD on the homepage', () => {
    const html = renderPageHtml(INDEX_HTML, findPageMeta('/'))
    const json = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]
    const data = JSON.parse(json)
    expect(data['@graph'].map(node => node['@type'])).toEqual(['WebApplication', 'Organization'])
    expect(data['@graph'][0].offers.price).toBe('0')
  })

  it('fails loudly when index.html loses a tag it rewrites', () => {
    const broken = INDEX_HTML.replace(/<link rel="canonical"[^>]*>/, '')
    expect(() => renderPageHtml(broken, findPageMeta('/sets'))).toThrow(/canonical/)
  })

  it('escapes page text into attributes', () => {
    const html = renderPageHtml(INDEX_HTML, { path: '/x', title: 'A "B" <C>', description: 'D & E' })
    expect(html).toContain('<title>A &quot;B&quot; &lt;C&gt;</title>')
    expect(html).toContain('content="D &amp; E"')
  })

  it('sitemap lists every public page by its canonical URL', () => {
    const xml = buildSitemapXml()
    for (const page of PUBLIC_PAGES) expect(xml).toContain(`<loc>${canonicalUrlFor(page.path)}</loc>`)
    expect(xml.match(/<url>/g)).toHaveLength(PUBLIC_PAGES.length)
  })

  it('robots.txt points at the sitemap and never blocks a public page', () => {
    const robots = read('../../public/robots.txt')
    expect(robots).toContain('Sitemap: https://deckloom.app/sitemap.xml')
    const disallowed = [...robots.matchAll(/^Disallow:\s*(\S+)/gm)].map(m => m[1])
    const publicPaths = [...PUBLIC_PAGES.map(p => p.path), '/sets/ecl', '/d/abc', '/trade/someone']
    for (const path of publicPaths) {
      for (const rule of disallowed) expect(path.startsWith(rule), `${rule} blocks ${path}`).toBe(false)
    }
  })
})
