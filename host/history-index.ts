// Grove's own history suggestions for the URL bar.
//
// Webium's URL bar is Chrome's New Tab page searchbox (the "realbox"), and
// Chrome ranks results there for searching: every history match counts for
// a tenth of its score (components/omnibox/browser/match_compare.h), so
// Google's suggestions push sites the user visits all the time off the list,
// and typing "watch." never offers watch.example.com. Grove keeps an index
// of the profile's history (from chrome.history, through the bridge) and
// suggests from it itself, as Firefox and Zen do: the site the input starts
// is filled in ("autofill"), and pages whose address or title match follow,
// ranked by frecency (visits, typed visits and how recent they are).
import type { HistorySuggestion } from '../shared/protocol.ts'

export type { HistorySuggestion }

export interface HistoryItem {
  url: string
  title?: string
  visitCount?: number
  typedCount?: number
  // Milliseconds since the epoch.
  lastVisitTime?: number
}

interface Page {
  url: string
  title: string
  host: string // lowercase hostname + optional :port, without "www."
  // The address as the URL bar shows it: no scheme, no "www.".
  bare: string
  bareLower: string
  titleLower: string
  visits: number
  typed: number
  last: number
  scheme: string
}

const DAY = 86_400_000
const MAX_PAGES = 100_000

// Firefox's frecency buckets, roughly: recent visits count for more.
function recency(last: number, now: number): number {
  const age = now - last
  if (age < 4 * DAY) return 100
  if (age < 14 * DAY) return 70
  if (age < 31 * DAY) return 50
  if (age < 90 * DAY) return 30
  return 10
}

// A typed visit says more than a followed link.
function frecency(p: Page, now: number): number {
  return (p.visits + 2 * p.typed) * recency(p.last, now)
}

// What the URL bar's text means as an address: lowercase, without a scheme
// or "www." (so "https://www.Watch.ex" and "watch.ex" are the same).
export function normalizeInput(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/^www\./, '')
}

function parse(item: HistoryItem): Page | undefined {
  let u: URL
  try {
    u = new URL(item.url)
  } catch {
    return undefined
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
  const hostname = u.hostname.toLowerCase().replace(/^www\./, '')
  const port = u.port ? `:${u.port}` : ''
  const host = `${hostname}${port}`
  const rest = `${u.pathname}${u.search}${u.hash}`
  const bare = `${host}${rest}`
  const title = item.title ?? ''
  return {
    url: item.url,
    title,
    host,
    bare,
    bareLower: bare.toLowerCase(),
    titleLower: title.toLowerCase(),
    visits: item.visitCount ?? 0,
    typed: item.typedCount ?? 0,
    last: item.lastVisitTime ?? 0,
    scheme: u.protocol
  }
}

export class HistoryIndex {
  private readonly pages = new Map<string, Page>()

  get size(): number {
    return this.pages.size
  }

  load(items: HistoryItem[]): void {
    this.pages.clear()
    for (const item of items) this.visit(item)
  }

  // A visit (chrome.history.onVisited carries the page's new counts).
  visit(item: HistoryItem): void {
    const page = parse(item)
    if (!page) return
    if (this.pages.has(page.url)) this.pages.delete(page.url)
    this.pages.set(page.url, page)
    if (this.pages.size > MAX_PAGES) {
      const oldest = this.pages.keys().next().value
      if (oldest !== undefined) this.pages.delete(oldest)
    }
  }

  remove(urls: string[]): void {
    for (const url of urls) this.pages.delete(url)
  }

  clear(): void {
    this.pages.clear()
  }

  // Suggestions for what the user typed, best first: at most one autofill
  // (a site the input is the start of), then pages matching every word.
  suggest(input: string, now = Date.now(), max = 4): HistorySuggestion[] {
    const typed = normalizeInput(input)
    if (!typed) return []
    const out: HistorySuggestion[] = []
    const autofill = /\s/.test(typed) ? undefined : this.autofill(typed, now)
    if (autofill) out.push(autofill)

    const limit = max - out.length
    if (limit <= 0) return out

    const words = typed.split(/\s+/).filter(Boolean)
    const filledLower = autofill ? parse({ url: autofill.url })?.bareLower : undefined
    const seen = new Set(out.map((s) => s.text.toLowerCase()))
    // Keep only the top K matches (deduplicating http/https variants by bareLower).
    const top: { p: Page; score: number }[] = []
    for (const p of this.pages.values()) {
      if (p.bareLower === filledLower || seen.has(p.bareLower)) continue
      let ok = true
      for (let i = 0; i < words.length; i++) {
        const w = words[i]
        if (!p.bareLower.includes(w) && !p.titleLower.includes(w)) {
          ok = false
          break
        }
      }
      if (!ok) continue
      const score = frecency(p, now) * (p.bareLower.startsWith(typed) || p.host.startsWith(typed) ? 4 : 1)
      insertTop(top, p, score, limit)
    }
    for (const { p } of top) {
      out.push({ url: p.url, title: p.title, text: p.bare, autofill: false })
    }
    return out
  }

  // What an empty URL bar suggests: the most frecent pages, one row per
  // address as shown (the https copy of a page wins).
  recent(now = Date.now(), max = 6): HistorySuggestion[] {
    if (max <= 0) return []
    const top: { p: Page; score: number }[] = []
    for (const p of this.pages.values()) {
      insertTop(top, p, frecency(p, now), max)
    }
    return top.map(({ p }) => ({ url: p.url, title: p.title, text: p.bare, autofill: false }))
  }

  // The site to fill in, if the input starts a site's address the user
  // goes to (Firefox's origin autofill). Typed past the host ("site.com/pa"),
  // it fills in the most frecent page under it.
  private autofill(typed: string, now: number): HistorySuggestion | undefined {
    const slash = typed.indexOf('/')
    if (slash < 0) {
      // Sites (hosts) the input starts, by their pages' total frecency.
      const hosts = new Map<
        string,
        { score: number; visits: number; typed: number; https: number; root?: Page; rootScore: number; top?: Page; topScore: number }
      >()
      for (const p of this.pages.values()) {
        if (!p.host.startsWith(typed)) continue
        let h = hosts.get(p.host)
        if (!h) {
          h = { score: 0, visits: 0, typed: 0, https: 0, rootScore: -1, topScore: -1 }
          hosts.set(p.host, h)
        }
        const f = frecency(p, now)
        h.score += f
        h.visits += p.visits
        h.typed += p.typed
        if (p.scheme === 'https:') h.https += p.visits + 1
        else h.https -= p.visits + 1
        const isRoot = p.bareLower === `${p.host}/` || p.bareLower === p.host
        if (isRoot && (!h.root || f > h.rootScore)) {
          h.root = p
          h.rootScore = f
        }
        if (!h.top || f > h.topScore) {
          h.top = p
          h.topScore = f
        }
      }
      let best: [string, typeof hosts extends Map<string, infer V> ? V : never] | undefined
      for (const entry of hosts) {
        // A site visited once, by a link, isn't one the user goes to.
        if (entry[1].visits < 2 && entry[1].typed < 1) continue
        if (!best || entry[1].score > best[1].score) best = entry
      }
      if (!best) return undefined
      const [host, h] = best
      const url = h.root?.url ?? `${h.https >= 0 ? 'https' : 'http'}://${host}/`
      return { url, title: h.root?.title ?? h.top?.title ?? '', text: host, autofill: true }
    }
    // A page under a path the input starts.
    let best: Page | undefined
    let bestScore = -1
    for (const p of this.pages.values()) {
      if (!p.bareLower.startsWith(typed) || (p.visits < 2 && p.typed < 1)) continue
      const f = frecency(p, now)
      if (!best || f > bestScore) {
        best = p
        bestScore = f
      }
    }
    return best && { url: best.url, title: best.title, text: best.bare, autofill: true }
  }
}

// Inserts (p, score) into a descending top-K list, deduplicating by bareLower
// (preferring https:, then higher score, then non-empty title).
function insertTop(top: { p: Page; score: number }[], p: Page, score: number, max: number): void {
  const existing = top.findIndex((r) => r.p.bareLower === p.bareLower)
  if (existing >= 0) {
    const row = top[existing]
    const bestScore = Math.max(row.score, score)
    const keepNew =
      p.scheme !== row.p.scheme
        ? p.scheme === 'https:'
        : score > row.score || (score === row.score && !row.p.title && !!p.title)
    row.p = keepNew ? p : row.p
    row.score = bestScore
    let i = existing
    while (i > 0 && top[i].score > top[i - 1].score) {
      const tmp = top[i - 1]
      top[i - 1] = top[i]
      top[i] = tmp
      i--
    }
    return
  }
  if (top.length >= max && score <= top[top.length - 1].score) return
  let i = top.length
  while (i > 0 && score > top[i - 1].score) i--
  top.splice(i, 0, { p, score })
  if (top.length > max) top.length = max
}
