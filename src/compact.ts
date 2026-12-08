// Zen's compact mode: the sidebar can be hidden, giving the page the whole
// window. It slides back over the page while the pointer rests on the
// window's left edge, and goes again once the pointer leaves it. The choice
// belongs to the window: each window's UI is its own document, and the state
// is kept in its sessionStorage so a reloaded UI (hot reload) keeps it, while
// other windows and new ones are untouched.
import panelCloseSvg from 'lucide-static/icons/panel-left-close.svg'
import panelOpenSvg from 'lucide-static/icons/panel-left-open.svg'
import { svg } from './svg'

const KEY = 'grove.sidebarHidden'
// How long the sidebar stays after the pointer leaves it (Zen's
// zen.view.compact.sidebar-keep-hover.duration is similar).
const KEEP_MS = 300
// How long the pointer must rest on the window's left edge to bring the
// sidebar out.
const DWELL_MS = 150

const listeners = new Set<() => void>()

export function sidebarHidden(): boolean {
  try {
    return sessionStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

function setHidden(hidden: boolean): void {
  try {
    if (hidden) sessionStorage.setItem(KEY, '1')
    else sessionStorage.removeItem(KEY)
  } catch {}
  for (const l of listeners) l()
}

// Hides the sidebar, or keeps it open again (the button, Ctrl+Shift+S).
export function toggleSidebar(): void {
  setHidden(!sidebarHidden())
}

// While the keyboard, a drag, a menu or an editor is open in the hidden
// sidebar, it stays out over the page, as it does under the pointer.
export function holdSidebarOut(on: boolean, key = 'nav'): void {
  dispatchEvent(new CustomEvent('grove-sidebar-hold', { detail: { on, key } }))
}

// The button at the start of the sidebar's top row, where Zen has it:
// hides the sidebar, or keeps it open again.
export function sidebarToggle(): HTMLElement {
  const button = document.createElement('button')
  button.id = 'groveSidebarToggle'
  const update = (): void => {
    const hidden = sidebarHidden()
    button.title = hidden ? 'Keep the sidebar open' : 'Hide the sidebar'
    button.replaceChildren(svg(hidden ? panelOpenSvg : panelCloseSvg))
  }
  update()
  addEventListener('grove-sidebar-hidden', update)
  button.addEventListener('click', toggleSidebar)
  return button
}

// Sets up compact mode on `app` (webui-browser-app) and returns the strip
// along the window's left edge that shows the hidden sidebar, to put in its
// grid. The window gets a `grove-sidebar-hidden` event when it changes.
export function compactMode(app: HTMLElement): HTMLElement {
  const edge = document.createElement('div')
  edge.className = 'grove-compact-edge'
  let leave: ReturnType<typeof setTimeout> | undefined
  const peek = (on: boolean): void => {
    clearTimeout(leave)
    leave = undefined
    app.classList.toggle('grove-peek', on)
  }
  const apply = (): void => {
    const hidden = sidebarHidden()
    app.classList.toggle('grove-compact', hidden)
    peek(false)
    if (hidden) {
      const box = app.shadowRoot?.querySelector<HTMLElement>('#topContainer')
      if (box?.matches(':focus-within')) {
        let el: Element | null = document.activeElement
        while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
        if (el instanceof HTMLElement) el.blur()
      }
    }
    dispatchEvent(new Event('grove-sidebar-hidden'))
  }
  listeners.add(apply)
  apply()

  // Opening needs the pointer to rest on the edge for a moment, so passing
  // over it on the way to something else (the page's own left side, another
  // window) doesn't throw the sidebar over the page. Zen's hover-to-show
  // waits the same way.
  let enter: ReturnType<typeof setTimeout> | undefined
  const cancelEnter = (): void => {
    clearTimeout(enter)
    enter = undefined
  }
  // Where the pointer is, from the UI's own pointer events rather than
  // :hover, which goes stale once the pointer is over the page (the page's
  // <embed> takes the events, so the UI document never updates its hover).
  let inside = false
  const sidebar = (): HTMLElement | null | undefined => app.shadowRoot?.querySelector<HTMLElement>('#topContainer')
  const isOurs = (path: EventTarget[]): boolean => {
    const box = sidebar()
    return path.includes(edge) || (!!box && path.includes(box))
  }
  // Out while held by keyboard nav, drag, menu, or workspace editor.
  const holds = new Set<string>()
  addEventListener('grove-sidebar-hold', (e) => {
    const detail = (e as CustomEvent<boolean | { on: boolean; key?: string }>).detail
    const on = typeof detail === 'boolean' ? detail : !!detail?.on
    const key = typeof detail === 'boolean' ? 'nav' : (detail?.key ?? 'nav')
    if (on) holds.add(key)
    else holds.delete(key)
    if (holds.size > 0 && app.classList.contains('grove-compact')) peek(true)
    else if (holds.size === 0) hideLater()
  })
  // Goes once the pointer is off it, but not while its URL bar is open.
  const hideLater = (): void => {
    if (!app.classList.contains('grove-peek') || holds.size > 0) return
    clearTimeout(leave)
    leave = setTimeout(() => {
      leave = undefined
      if (inside || holds.size > 0 || sidebar()?.matches(':has(#address:focus-within)')) return
      peek(false)
    }, KEEP_MS)
  }
  const pointerAt = (e: Event, onEdge: boolean): void => {
    inside = isOurs(e.composedPath())
    if (!inside) {
      cancelEnter()
      hideLater()
    } else if (app.classList.contains('grove-peek')) {
      clearTimeout(leave)
      leave = undefined
    } else if (onEdge && app.classList.contains('grove-compact') && !enter) {
      enter = setTimeout(() => {
        enter = undefined
        if (inside && app.classList.contains('grove-compact')) peek(true)
      }, DWELL_MS)
    }
  }
  app.shadowRoot?.addEventListener('pointerover', (e) => pointerAt(e, e.composedPath().includes(edge)))
  // pointerover alone misses a pointer that enters the edge from outside
  // the window, so moves on the edge start the wait too (once).
  edge.addEventListener('pointermove', (e) => pointerAt(e, true))
  // Out of the window altogether: no pointerover follows.
  document.documentElement.addEventListener('pointerleave', () => {
    inside = false
    cancelEnter()
    hideLater()
  })
  app.shadowRoot?.addEventListener('focusout', hideLater)
  return edge
}
