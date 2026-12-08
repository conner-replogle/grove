// Moving Chrome's keyboard between a window's page and Grove's UI.
//
// Chrome sends keys to the WebContents it last focused: DOM focus in the UI
// alone doesn't take them from the page, but a click in the UI does (the
// host's claimKeyboard: a CDP mouse press on the UI). So a part of the UI
// that wants the keyboard (the sidebar from Alt+S, the tab search, the
// cheat sheet) asks for that click on an invisible catcher, then focuses
// its own element. Handing the keyboard back is a DOM focus on the page's
// <embed>, which does move Chrome's focus.
import { send } from './host-client'

let catcher: HTMLElement | undefined
let pending: (() => void)[] = []
let timer: ReturnType<typeof setTimeout> | undefined

// Gets the keyboard for the UI, then calls `then` (to open and focus what
// should have it) once the click is over, so the click can't close what
// `then` opens (menus close on a press elsewhere).
export function takeKeyboard(then: () => void): void {
  pending.push(then)
  if (catcher) return
  const c = document.createElement('div')
  c.className = 'grove-key-catcher'
  Object.assign(c.style, {
    position: 'fixed',
    left: '0',
    top: '0',
    width: '6px',
    height: '6px',
    zIndex: '2147483647',
    opacity: '0',
    pointerEvents: 'auto'
  })
  catcher = c
  document.body.append(c)
  send({ type: 'claimKeyboard', x: 3, y: 3 })
  // (Should the click never come.)
  timer = setTimeout(finish, 400)
}

// The click is only for Chrome's focus: no listener of the UI's sees it
// (they'd close the URL bar, a menu, ...: this one, on the window and
// added first, runs before them), it takes no DOM focus, and it's over at
// its click event.
for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'pointerover', 'pointermove', 'mouseover', 'mousemove']) {
  addEventListener(
    type,
    (e) => {
      if (!catcher || e.composedPath()[0] !== catcher) return
      e.stopImmediatePropagation()
      if (type === 'mousedown' || type === 'pointerdown') e.preventDefault()
      if (type === 'click') setTimeout(finish, 0)
    },
    true
  )
}

function finish(): void {
  clearTimeout(timer)
  if (!catcher) return
  catcher.remove()
  catcher = undefined
  const run = pending
  pending = []
  for (const f of run) {
    try {
      f()
    } catch (err) {
      console.error('[grove] keyboard callback error', err)
    }
  }
}

// Whether an element is a tab's embedded page surface (<embed> under
// SurfaceEmbed, or <iframe> under GuestContents).
export function isPageSurface(el: Element | null | undefined): boolean {
  return el instanceof HTMLElement && (el.tagName === 'EMBED' || el.tagName === 'IFRAME') && el.classList.contains('content')
}

// Gives the window's page the keyboard back.
export function returnToPage(): void {
  let el: Element | null = document.activeElement
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
  if (el instanceof HTMLElement && !isPageSurface(el)) el.blur()
  const embed = activeEmbed()
  if (!embed) return
  embed.blur()
  // (Past the URL bar's own override of .focus, which skips New Tab pages.)
  HTMLElement.prototype.focus.call(embed)
}

// The active tab's <embed>, inside its cr-tab-webview.
export function activeEmbed(): HTMLElement | undefined {
  const app = document.querySelector('webui-browser-app')?.shadowRoot
  if (!app) return undefined
  const direct = app
    .querySelector('content-region')
    ?.shadowRoot?.querySelector('cr-tab-webview.active')
    ?.shadowRoot?.querySelector<HTMLElement>('.content')
  if (direct) return direct
  let found: HTMLElement | undefined
  const walk = (root: ParentNode): void => {
    for (const el of root.querySelectorAll('*')) {
      if (found) return
      if (el.tagName === 'CR-TAB-WEBVIEW' && el.classList.contains('active')) {
        found = el.shadowRoot?.querySelector<HTMLElement>('.content') ?? undefined
      } else if (el.shadowRoot) walk(el.shadowRoot)
    }
  }
  walk(app)
  return found
}

// The element that has focus, through shadow roots.
export function deepActiveElement(): Element | null {
  let el: Element | null = document.activeElement
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
  return el
}

// Arrow keys, Home and End over a list of buttons (a menu): moves focus,
// wrapping around. Returns whether it handled the key.
export function menuKeys(e: KeyboardEvent, items: HTMLElement[]): boolean {
  const usable = items.filter((b) => !(b as HTMLButtonElement).disabled && b.offsetParent !== null)
  if (!usable.length) return false
  const at = usable.indexOf(deepActiveElement() as HTMLElement)
  let next: number
  if (e.key === 'ArrowDown') next = at < 0 ? 0 : (at + 1) % usable.length
  else if (e.key === 'ArrowUp') next = at < 0 ? usable.length - 1 : (at - 1 + usable.length) % usable.length
  else if (e.key === 'Home') next = 0
  else if (e.key === 'End') next = usable.length - 1
  else return false
  e.preventDefault()
  usable[next].focus()
  return true
}
