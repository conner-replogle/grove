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

interface IndexedTab {
  tab: TabListItem
  titleLower: string
  searchText: string
}

let open:
  | {
      backdrop: HTMLElement
      input: HTMLInputElement
      list: HTMLElement
      tabs: IndexedTab[]
      numbers: Map<string, number>
      recent: string[]
      activeId?: string
      workspaceId: string
      selected: number
      shown: TabListItem[]
    }
  | undefined

const indexTabs = (tabs: TabListItem[]): IndexedTab[] =>
  tabs.map((tab) => {
    const titleLower = tab.title.toLowerCase()
    return { tab, titleLower, searchText: `${titleLower}\n${tab.url.toLowerCase()}` }
  })

onTabList((tabs) => {
  if (!open) return
  const prevId = open.shown[open.selected]?.id
  open.tabs = indexTabs(tabs)
  render(prevId)
})

export function openTabSearch(s: WindowState, recent: string[]): void {
  if (open) return closeTabSearch()
  const root = document.querySelector('webui-browser-app')?.shadowRoot
  if (!root) return
  send({ type: 'listTabs' })
  const backdrop = el('div', 'grove-tab-search-backdrop')
  const card = el('div', 'grove-tab-search')
  card.setAttribute('role', 'dialog')
  card.setAttribute('aria-modal', 'true')
  card.setAttribute('aria-label', 'Search tabs')
  const input = el('input', 'grove-tab-search-input')
  input.type = 'text'
  input.spellcheck = false
  input.placeholder = 'Search tabs, or type a tab’s number'
  input.setAttribute('aria-label', 'Search tabs')
  const list = el('div', 'grove-tab-search-list')
  list.setAttribute('role', 'listbox')
  card.append(input, list)
  backdrop.append(card)
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) closeTabSearch()
    else if (e.target !== input) e.preventDefault()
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
    tabs: indexTabs(tabs),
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
  backdrop.addEventListener('keydown', (e) => {
    if (!open || e.isComposing) return
    const n = open.shown.length
    if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) open.selected = n ? (open.selected + 1) % n : 0
    else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) open.selected = n ? (open.selected - 1 + n) % n : 0
    else if (e.key === 'PageDown') open.selected = n ? Math.min(n - 1, open.selected + 8) : 0
    else if (e.key === 'PageUp') open.selected = Math.max(0, open.selected - 8)
    else if (e.key === 'Enter') return void (e.preventDefault(), e.stopPropagation(), pick(open.shown[open.selected]))
    else if (e.key === 'Escape') return void (e.preventDefault(), e.stopPropagation(), closeTabSearch())
    else return
    e.preventDefault()
    e.stopPropagation()
    paintSelection()
  })
  render()
  root.append(backdrop)
  takeKeyboard(() => {
    if (open?.input === input) input.focus()
  })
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
  const byRecent = (a: IndexedTab, b: IndexedTab): number => recentAt(a.tab) - recentAt(b.tab) || b.tab.lastActive - a.tab.lastActive
  const others = o.tabs.filter((x) => x.tab.id !== o.activeId)
  if (!query) {
    const current = o.tabs.find((x) => x.tab.id === o.activeId)
    return [...others.sort(byRecent).map((x) => x.tab), ...(current ? [current.tab] : [])]
  }
  const number = /^\d+$/.test(query) ? Number(query) : undefined
  const words = query.split(/\s+/)
  const found = o.tabs.filter((x) => words.every((w) => x.searchText.includes(w)))
  const score = (x: IndexedTab): number => {
    let s = 0
    if (x.titleLower.startsWith(words[0])) s += 4
    else if (x.titleLower.includes(words[0])) s += 2
    if (x.tab.workspaceId === undefined || x.tab.workspaceId === o.workspaceId) s += 1
    return s
  }
  const ranked = found.sort((a, b) => score(b) - score(a) || byRecent(a, b)).map((x) => x.tab)
  if (number === undefined) return ranked
  const numbered = o.tabs.find((x) => o.numbers.get(x.tab.id) === number)?.tab
  return numbered ? [numbered, ...ranked.filter((t) => t !== numbered)] : ranked
}

function render(preserveId?: string): void {
  if (!open) return
  open.shown = matches().slice(0, MAX_ROWS)
  if (preserveId) {
    const idx = open.shown.findIndex((t) => t.id === preserveId)
    open.selected = idx >= 0 ? idx : Math.min(open.selected, Math.max(0, open.shown.length - 1))
  } else {
    open.selected = Math.min(open.selected, Math.max(0, open.shown.length - 1))
  }
  const rows = open.shown.map((t, i) => {
    const row = el('div', 'grove-tab-search-row')
    row.setAttribute('role', 'option')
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
      if (e.button !== 0) return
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
    row.setAttribute('aria-selected', on ? 'true' : 'false')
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
