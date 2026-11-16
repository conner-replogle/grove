// The keyboard cheat sheet (Alt+H, or Keyboard shortcuts in the app menu):
// every key Grove has, with the keys Grove's own commands have now (the
// user may have changed them at chrome://extensions/shortcuts).
import closeSvg from 'lucide-static/icons/x.svg'
import { CHROME_KEYS, GROVE_KEYS, WINDOW_KEYS, keyLabel, type KeyGroup } from '../shared/keys.ts'
import { onKeyList, send } from './host-client'
import { returnToPage, takeKeyboard } from './keyboard'
import { svg } from './svg'

const mac = navigator.platform.startsWith('Mac')
const GROUPS: KeyGroup[] = ['Tabs', 'Workspaces', 'Grove', 'Windows', 'Page']

// The sidebar's own keys, once it has the keyboard (Alt+S).
const SIDEBAR_KEYS: [string, string][] = [
  ['↑ ↓', 'Move between tabs and folders (Home, End: first, last)'],
  ['Enter', 'Open the tab and go back to the page (New Tab: search; the workspace name: edit it)'],
  ['Space', 'Open the tab; open or close a folder'],
  ['← →', 'Close or open a folder; ← from a tab in one goes to it'],
  ['Delete', 'Close the tab (a pin or an Essential unloads)'],
  ['F2', 'Rename the folder'],
  ['Shift+F10', "The tab's or folder's menu (also the Menu key, or M)"],
  ['1 … 9', "Go to that tab's row (12: 1 then 2)"],
  ['Esc', 'Back to the page']
]

let panel: HTMLElement | undefined
let live = new Map<string, string>()

onKeyList((keys) => {
  live = new Map(keys.map((k) => [k.name, k.shortcut]))
  if (panel) fill(panel)
})

export function showKeyHelp(): void {
  if (panel) return closeKeyHelp()
  const root = document.querySelector('webui-browser-app')?.shadowRoot
  if (!root) return
  send({ type: 'listKeys' })
  const backdrop = el('div', 'grove-keys-backdrop')
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) closeKeyHelp()
  })
  backdrop.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.target as HTMLElement).tagName !== 'BUTTON')) {
      e.preventDefault()
      closeKeyHelp()
    }
  })
  const card = el('div', 'grove-keys')
  card.tabIndex = 0
  backdrop.append(card)
  panel = backdrop
  fill(backdrop)
  root.append(backdrop)
  takeKeyboard(() => card.focus())
}

export function closeKeyHelp(): void {
  if (!panel) return
  panel.remove()
  panel = undefined
  returnToPage()
}

// A command's key now: Chrome's, once the host has said, else the default.
function keyOf(command: string): string {
  const k = [...GROVE_KEYS, ...WINDOW_KEYS].find((x) => x.command === command)
  const current = live.get(command)
  if (current !== undefined) return keyLabel(current, false)
  return k ? keyLabel(mac && k.mac ? k.mac : k.key, mac) : ''
}

function fill(backdrop: HTMLElement): void {
  const card = backdrop.querySelector<HTMLElement>('.grove-keys')!
  const head = el('div', 'grove-keys-head')
  const close = el('button', 'grove-keys-close')
  close.title = 'Close (Esc)'
  close.append(svg(closeSvg))
  close.addEventListener('click', closeKeyHelp)
  head.append(el('h2', '', 'Keyboard shortcuts'), close)

  const rows = new Map<KeyGroup, [string, string][]>(GROUPS.map((g) => [g, []]))
  const range = (first: string, last: string): string => {
    const a = keyOf(first)
    const b = keyOf(last)
    return a && b ? `${a} … ${b}` : a || b
  }
  const either = (a: string, b: string): string => [keyOf(a), keyOf(b)].filter(Boolean).join('  ')
  for (const k of [...GROVE_KEYS, ...WINDOW_KEYS]) {
    let keys = keyOf(k.command)
    let description = k.description
    if (k.command === 'tab-1') [keys, description] = [range('tab-1', 'tab-8'), 'Go to tab 1–8 (the numbers beside the tabs)']
    else if (k.command === 'workspace-1') [keys, description] = [range('workspace-1', 'workspace-9'), 'Go to workspace 1–9']
    else if (k.command === 'move-to-workspace-1')
      [keys, description] = [range('move-to-workspace-1', 'move-to-workspace-9'), 'Move the tab to workspace 1–9']
    else if (k.command === 'tab-next') keys = either('tab-next', 'tab-next-page')
    else if (k.command === 'tab-prev') keys = either('tab-prev', 'tab-prev-page')
    else if (k.command === 'focus-urlbar') keys = either('focus-urlbar', 'focus-urlbar-alt')
    else if (k.hidden) continue
    rows.get(k.group)!.push([keys || 'not set', description])
  }
  for (const k of CHROME_KEYS) rows.get(k.group)!.push([keyLabel(mac && k.mac ? k.mac : k.keys, mac), k.description])

  const columns = el('div', 'grove-keys-columns')
  const section = (title: string, list: [string, string][]): HTMLElement => {
    const box = el('section', 'grove-keys-section')
    box.append(el('h3', '', title))
    for (const [keys, description] of list) {
      const row = el('div', 'grove-keys-row')
      const kbd = el('span', 'grove-keys-kbd')
      for (const [i, part] of keys.split('  ').entries()) {
        if (i) kbd.append(el('span', 'grove-keys-or', 'or'))
        kbd.append(el('kbd', '', part))
      }
      row.append(kbd, el('span', 'grove-keys-what', description))
      box.append(row)
    }
    return box
  }
  for (const g of GROUPS) columns.append(section(g, rows.get(g)!))
  columns.append(section('In the sidebar (after Alt+S)', SIDEBAR_KEYS.map(([k, d]) => [mac ? keyLabel(k, true) : k, d])))

  const foot = el('div', 'grove-keys-foot')
  const change = el('button', 'grove-keys-link', 'Change Grove’s keys…')
  change.addEventListener('click', () => {
    closeKeyHelp()
    send({ type: 'open', url: 'chrome://extensions/shortcuts', newTab: true })
  })
  foot.append(
    el('span', '', 'Tab numbers count the Essentials, then the pins, then the other tabs. Ctrl+9 is always the last tab; Ctrl+Shift+A then a number reaches any other.'),
    change
  )
  card.replaceChildren(head, columns, foot)
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text) node.textContent = text
  return node
}
