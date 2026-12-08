// The keyboard cheat sheet (Alt+H, or Keyboard shortcuts in the app menu):
// every key Grove has, with the keys Grove's own commands have now (the
// user may have changed them at chrome://extensions/shortcuts).
import closeSvg from 'lucide-static/icons/x.svg'
import { CHROME_KEYS, GROVE_KEYS, WINDOW_KEYS, keyLabel, type KeyGroup } from '../shared/keys.ts'
import { onKeyList, send } from './host-client'
import { deepActiveElement, returnToPage, takeKeyboard } from './keyboard'
import { svg } from './svg'

const mac = navigator.platform.startsWith('Mac')
const GROUPS: KeyGroup[] = ['Tabs', 'Workspaces', 'Grove', 'Windows', 'Page']

// The sidebar's own keys, once it has the keyboard (Alt+S).
const SIDEBAR_KEYS: [string, string][] = [
  ['↑ ↓', 'Move between tabs and folders (Home, End: first, last)'],
  ['Enter', 'Open the tab and go back to the page (New Tab: search; the workspace name: edit it)'],
  ['Space', 'Open the tab; open or close a folder'],
  ['← →', 'Close or open a folder; ← from a tab in one goes to it'],
  ['Delete / Backspace', 'Close the tab (a pin or an Essential unloads)'],
  ['F2', 'Rename the folder or edit the workspace'],
  ['Shift+F10', "The tab's or folder's menu (also the Menu key, or M)"],
  ['1 … 9', "Go to that tab's row (12: 1 then 2)"],
  ['Esc', 'Back to the page']
]

let panel: HTMLElement | undefined
let onWindowKey: ((e: KeyboardEvent) => void) | undefined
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
  const card = el('div', 'grove-keys')
  card.setAttribute('role', 'dialog')
  card.setAttribute('aria-modal', 'true')
  card.setAttribute('aria-labelledby', 'grove-keys-title')
  card.tabIndex = 0
  backdrop.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.target as HTMLElement).tagName !== 'BUTTON')) {
      e.preventDefault()
      e.stopPropagation()
      closeKeyHelp()
    } else if (e.key === 'Tab') {
      const focusable = [card, ...card.querySelectorAll<HTMLElement>('button:not(:disabled)')]
      if (focusable.length > 1) {
        const at = focusable.indexOf(deepActiveElement() as HTMLElement)
        const next = e.shiftKey
          ? at <= 0 ? focusable.length - 1 : at - 1
          : at < 0 || at >= focusable.length - 1 ? 0 : at + 1
        e.preventDefault()
        focusable[next].focus()
      }
    }
  })
  onWindowKey = (e: KeyboardEvent) => {
    if (panel === backdrop && e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeKeyHelp()
    }
  }
  window.addEventListener('keydown', onWindowKey, true)
  backdrop.append(card)
  panel = backdrop
  fill(backdrop)
  root.append(backdrop)
  takeKeyboard(() => {
    if (panel === backdrop) card.focus()
  })
}

export function closeKeyHelp(back = true): void {
  if (!panel) return
  if (onWindowKey) {
    window.removeEventListener('keydown', onWindowKey, true)
    onWindowKey = undefined
  }
  panel.remove()
  panel = undefined
  if (back) returnToPage()
}

// A command's key now: Chrome's, once the host has said, else the default.
function keyOf(command: string): string {
  const k = [...GROVE_KEYS, ...WINDOW_KEYS].find((x) => x.command === command)
  const current = live.get(command)
  if (current !== undefined) return current ? keyLabel(current, false) : ''
  return k ? keyLabel(mac && k.mac ? k.mac : k.key, mac) : ''
}

function fill(backdrop: HTMLElement): void {
  const card = backdrop.querySelector<HTMLElement>('.grove-keys')!
  const active = deepActiveElement()
  const focusCls =
    active && card.contains(active)
      ? active === card
        ? 'card'
        : active.classList.contains('grove-keys-close')
          ? 'close'
          : active.classList.contains('grove-keys-link')
            ? 'link'
            : undefined
      : undefined
  const head = el('div', 'grove-keys-head')
  const heading = el('h2', '', 'Keyboard shortcuts')
  heading.id = 'grove-keys-title'
  const close = el('button', 'grove-keys-close')
  close.type = 'button'
  close.title = 'Close (Esc)'
  close.setAttribute('aria-label', 'Close')
  close.append(svg(closeSvg))
  close.addEventListener('click', () => closeKeyHelp())
  head.append(heading, close)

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
  const sidebarKey = keyOf('focus-sidebar') || (mac ? keyLabel('Alt+S', true) : 'Alt+S')
  columns.append(section(`In the sidebar (after ${sidebarKey})`, SIDEBAR_KEYS.map(([k, d]) => [mac ? keyLabel(k, true) : k, d])))

  const foot = el('div', 'grove-keys-foot')
  const change = el('button', 'grove-keys-link', 'Change Grove’s keys…')
  change.type = 'button'
  change.addEventListener('click', () => {
    closeKeyHelp()
    send({ type: 'open', url: 'chrome://extensions/shortcuts', newTab: true })
  })
  const lastTabKey = keyOf('tab-last') || keyLabel('Ctrl+9', mac)
  const searchKey = keyOf('tab-search') || keyLabel('Ctrl+Shift+A', mac)
  foot.append(
    el('span', '', `Tab numbers count the Essentials, then the pins, then the other tabs. ${lastTabKey} is always the last tab; ${searchKey} then a number reaches any other.`),
    change
  )
  card.replaceChildren(head, columns, foot)
  if (focusCls === 'card') card.focus()
  else if (focusCls === 'close') close.focus()
  else if (focusCls === 'link') change.focus()
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text) node.textContent = text
  return node
}
