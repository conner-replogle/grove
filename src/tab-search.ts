// The tab search (Ctrl+Shift+A, Chrome's key for its own): every tab
// Grove has, the Essentials and every workspace's, to go to from the
// keyboard. Empty, it lists the tabs last used first (so Ctrl+Shift+A,
// Enter goes back to the previous tab); words narrow it to tabs whose
// title or address has them all; a number puts that tab of the sidebar
// first (the way to tabs past Ctrl+8). A tab of another workspace takes
// the window there.
import type { TabListItem, WindowState } from '../shared/protocol.ts'
import { tabOrder } from '../shared/keys.ts'
import { onTabList, send } from './host-client'
import { returnToPage, takeKeyboard } from './keyboard'

const MAX_ROWS = 60

let open: { backdrop: HTMLElement; input: HTMLInputElement; list: HTMLElement; tabs: TabListItem[]; numbers: Map<string, number>; recent: string[]; activeId?: string; workspaceId: string; selected: number; shown: TabListItem[] } | undefined

onTabList((tabs) => {
  if (!open) return
  open.tabs = tabs
  render()
})

export function openTabSearch(s: WindowState, recent: string[]): void {
  if (open) return closeTabSearch()
  const root = document.querySelector('webui-browser-app')?.shadowRoot
  if (!root) return
  send({ type: 'listTabs' })
  const backdrop = el('div', 'grove-tab-search-backdrop')
  const card = el('div', 'grove-tab-search')
  const input = el('input', 'grove-tab-search-input')
  input.type = 'text'
  input.spellcheck = false
  input.placeholder = 'Search tabs, or type a tab’s number'
  const list = el('div', 'grove-tab-search-list')
  card.append(input, list)
  backdrop.append(card)
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) closeTabSearch()
  })
  // Until the host lists every workspace's: this window's own.
  const order = tabOrder(s)
  const tabs: TabListItem[] = order.map((e) => ({
    id: e.id,
    title: e.title,
    url: e.url,
    favicon: e.favicon,
    faviconData: e.faviconData,
    workspaceId: s.essentials.includes(e) ? undefined : s.workspace.id,
    workspace: s.essentials.includes(e) ? undefined : s.workspace.name,
    pinned: e.pinned,
    live: e.live,
    lastActive: 0
  }))
  open = {
    backdrop,
    input,
    list,
    tabs,
    numbers: new Map(order.map((e, i) => [e.id, i + 1])),
    recent: [...recent],
    activeId: s.activeEntryId,
    workspaceId: s.workspace.id,
    selected: 0,
    shown: []
  }
  input.addEventListener('input', () => {
    if (open) open.selected = 0
    render()
  })
  input.addEventListener('keydown', (e) => {
    if (!open || e.isComposing) return
    const n = open.shown.length
    if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) open.selected = n ? (open.selected + 1) % n : 0
    else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) open.selected = n ? (open.selected - 1 + n) % n : 0
    else if (e.key === 'PageDown') open.selected = Math.min(n - 1, open.selected + 8)
    else if (e.key === 'PageUp') open.selected = Math.max(0, open.selected - 8)
    else if (e.key === 'Enter') return void (e.preventDefault(), pick(open.shown[open.selected]))
    else if (e.key === 'Escape') return void (e.preventDefault(), closeTabSearch())
    else return
    e.preventDefault()
    paintSelection()
  })
  render()
  root.append(backdrop)
  takeKeyboard(() => input.focus())
}

export function closeTabSearch(back = true): void {
  if (!open) return
  open.backdrop.remove()
  open = undefined
  if (back) returnToPage()
}

function pick(tab: TabListItem | undefined): void {
  if (!tab) return closeTabSearch()
  const same = tab.id === open?.activeId
  closeTabSearch(true)
  if (!same) send({ type: 'goTo', entryId: tab.id })
}

// The tabs that match what's typed, best first.
function matches(): TabListItem[] {
  const o = open!
  const query = o.input.value.trim().toLowerCase()
  const recentAt = (t: TabListItem): number => {
    const i = o.recent.indexOf(t.id)
    return i < 0 ? Infinity : i
  }
  // Last used first: this window's own recent tabs, then by when each was
  // last shown anywhere.
  const byRecent = (a: TabListItem, b: TabListItem): number => recentAt(a) - recentAt(b) || b.lastActive - a.lastActive
  const others = o.tabs.filter((t) => t.id !== o.activeId)
  if (!query) {
    const current = o.tabs.find((t) => t.id === o.activeId)
    return [...others.sort(byRecent), ...(current ? [current] : [])]
  }
  const number = /^\d+$/.test(query) ? Number(query) : undefined
  const words = query.split(/\s+/)
  const text = (t: TabListItem): string => `${t.title}\n${t.url}`.toLowerCase()
  const found = o.tabs.filter((t) => words.every((w) => text(t).includes(w)))
  const score = (t: TabListItem): number => {
    const title = t.title.toLowerCase()
    let s = 0
    if (title.startsWith(words[0])) s += 4
    else if (title.includes(words[0])) s += 2
    if (t.workspaceId === undefined || t.workspaceId === o.workspaceId) s += 1
    return s
  }
  const ranked = found.sort((a, b) => score(b) - score(a) || byRecent(a, b))
  if (number === undefined) return ranked
  const numbered = o.tabs.find((t) => o.numbers.get(t.id) === number)
  return numbered ? [numbered, ...ranked.filter((t) => t !== numbered)] : ranked
}

function render(): void {
  if (!open) return
  open.shown = matches().slice(0, MAX_ROWS)
  open.selected = Math.min(open.selected, Math.max(0, open.shown.length - 1))
  const rows = open.shown.map((t, i) => {
    const row = el('div', 'grove-tab-search-row')
    row.dataset.index = String(i)
    if (!t.live) row.classList.add('unloaded')
    const n = open!.numbers.get(t.id)
    row.append(el('span', 'grove-tab-search-number', n ? String(n) : ''))
    const icon = el('img', 'grove-tab-search-favicon')
    icon.src = faviconFor(t)
    icon.alt = ''
    const text = el('span', 'grove-tab-search-text')
    text.append(el('span', 'grove-tab-search-title', t.title || t.url || 'New Tab'), el('span', 'grove-tab-search-url', shortUrl(t.url)))
    row.append(icon, text)
    if (t.workspaceId !== open!.workspaceId) row.append(el('span', 'grove-tab-search-where', t.workspace ?? 'Essential'))
    if (t.id === open!.activeId) row.append(el('span', 'grove-tab-search-where', 'Current'))
    row.addEventListener('mousedown', (e) => {
      e.preventDefault()
      pick(t)
    })
    return row
  })
  if (!rows.length) rows.push(el('div', 'grove-tab-search-empty', 'No tab matches'))
  open.list.replaceChildren(...rows)
  paintSelection()
}

function paintSelection(): void {
  if (!open) return
  for (const row of open.list.querySelectorAll<HTMLElement>('.grove-tab-search-row')) {
    const on = Number(row.dataset.index) === open.selected
    row.classList.toggle('selected', on)
    if (on) row.scrollIntoView({ block: 'nearest' })
  }
}

const shortUrl = (url: string): string => {
  try {
    const u = new URL(url)
    return /^https?:$/.test(u.protocol) ? u.host + (u.pathname === '/' ? '' : u.pathname) : url
  } catch {
    return url
  }
}

const faviconFor = (t: TabListItem): string =>
  t.faviconData ??
  `chrome://favicon2/?size=16&scaleFactor=1x&allowGoogleServerFallback=0&${
    t.favicon && /^https?:/.test(t.favicon) ? `iconUrl=${encodeURIComponent(t.favicon)}` : `pageUrl=${encodeURIComponent(t.url)}`
  }`

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text) node.textContent = text
  return node
}
