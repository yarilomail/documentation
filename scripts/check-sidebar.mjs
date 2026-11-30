// Fails when a page's HTML carries more of the sidebar than the list of pages,
// or when the sections the theme adds in the browser name no heading.
// Usage: check-sidebar.mjs <dist>, e.g. .vitepress/dist

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// A page without its <main> is what every page repeats: the sidebar, the
// navigation, the inline scripts. 31 KB when this was written.
const SHELL_LIMIT = 48 * 1024

const dist = process.argv[2]
const errors = []
const fail = (msg) => errors.push(msg)

// Site data lives in a file of its own (metaChunk), not in every page.
const chunks = join(dist, 'assets', 'chunks')
const meta = existsSync(chunks) ? readdirSync(chunks).find((f) => /^metadata\..+\.js$/.test(f)) : undefined
if (!meta) {
  console.error('no assets/chunks/metadata.*.js: site data is not in a file of its own')
  process.exit(1)
}
const js = readFileSync(join(chunks, meta), 'utf8')
const mark = '__VP_SITE_DATA__=JSON.parse('
const from = js.indexOf(mark)
if (from < 0) {
  console.error(`${meta}: no site data in it`)
  process.exit(1)
}
// The argument is one JSON string literal; find its closing quote.
if (js[from + mark.length] !== '"') {
  console.error(`${meta}: site data is not a JSON string literal`)
  process.exit(1)
}
let end = from + mark.length + 1
while (end < js.length && js[end] !== '"') end += js[end] === '\\' ? 2 : 1
if (end >= js.length) {
  console.error(`${meta}: the site data string has no closing quote`)
  process.exit(1)
}
const theme = JSON.parse(JSON.parse(js.slice(from + mark.length, end + 1))).themeConfig

const flat = (items) => items.flatMap((i) => [...(i.link ? [i.link] : []), ...flat(i.items ?? [])])
const pageLinks = flat(theme.sidebar)
const sectionLinks = flat(theme.sidebarSections ?? []).filter((l) => l.includes('#'))
if (pageLinks.some((l) => l.includes('#'))) fail('the served sidebar lists sections, not only pages')
if (!sectionLinks.length) fail('the full sidebar has no sections: nothing for the theme to add')

// Every section the theme adds names a heading of its page.
const ids = new Map()
for (const link of sectionLinks) {
  const [path, hash] = link.split('#')
  const file = join(dist, path.endsWith('/') ? `${path}index.html` : `${path}.html`)
  if (!ids.has(file)) {
    const html = existsSync(file) ? readFileSync(file, 'utf8') : ''
    ids.set(file, new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])))
  }
  if (!ids.get(file).has(decodeURIComponent(hash))) fail(`sidebar section ${link} names no heading`)
}

// Every page: the sidebar is the list of pages, and the shell stays small.
let withSidebar = 0
let largest = 0
for (const page of readdirSync(dist, { recursive: true }).filter((f) => f.endsWith('.html'))) {
  const html = readFileSync(join(dist, page), 'utf8')
  if (html.includes('__VP_SITE_DATA__')) fail(`${page}: site data is inlined in the page`)
  const sidebar = html.match(/<aside class="VPSidebar[\s\S]*?<\/aside>/)?.[0]
  if (!sidebar) continue
  withSidebar++
  const hrefs = [...sidebar.matchAll(/<a [^>]*href="([^"]*)"/g)].map((m) => m[1])
  const sections = hrefs.filter((h) => h.includes('#'))
  if (sections.length) fail(`${page}: ${sections.length} section link(s) in the served sidebar, e.g. ${sections[0]}`)
  if (hrefs.length !== pageLinks.length) fail(`${page}: ${hrefs.length} sidebar links, the sidebar has ${pageLinks.length} pages`)
  const shell = html.length - (html.match(/<main[\s\S]*<\/main>/)?.[0].length ?? 0)
  largest = Math.max(largest, shell)
  if (shell > SHELL_LIMIT) fail(`${page}: ${shell} bytes outside <main>, the limit is ${SHELL_LIMIT}`)
}
if (!withSidebar) fail('no page has a sidebar')

for (const e of errors) console.log(e)
if (errors.length) {
  console.error(`${errors.length} sidebar problem(s)`)
  process.exit(1)
}
console.log(`${withSidebar} pages list ${pageLinks.length} pages each; ${sectionLinks.length} sections added in the browser; largest shell ${largest} bytes; site data ${js.length} bytes in ${meta}`)
