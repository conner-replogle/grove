// The app menu: the ⋮ button at the end of the sidebar's top row, with what
// other browsers keep there (new windows, history, downloads, bookmarks,
// passwords, extensions, zoom, print, settings), Grove's own settings, and
// in Debug mode, saving the bug report packet (debug.ts).
// Its last item opens Chrome's own app menu, for the rest (find, cast,
// save page, developer tools, help, exit).
import historySvg from 'lucide-static/icons/history.svg'
import downloadSvg from 'lucide-static/icons/download.svg'
import bookmarkSvg from 'lucide-static/icons/bookmark.svg'
import bugSvg from 'lucide-static/icons/bug.svg'
import ellipsisSvg from 'lucide-static/icons/ellipsis.svg'
import keySvg from 'lucide-static/icons/key-round.svg'
import menuSvg from 'lucide-static/icons/ellipsis-vertical.svg'
import minusSvg from 'lucide-static/icons/minus.svg'
import plusSvg from 'lucide-static/icons/plus.svg'
import printerSvg from 'lucide-static/icons/printer.svg'
import puzzleSvg from 'lucide-static/icons/puzzle.svg'
import settingsSvg from 'lucide-static/icons/settings.svg'
import squarePlusSvg from 'lucide-static/icons/square-plus.svg'
import trashSvg from 'lucide-static/icons/trash-2.svg'
import windowSvg from 'lucide-static/icons/app-window.svg'
import privateSvg from 'lucide-static/icons/hat-glasses.svg'
import wrenchSvg from 'lucide-static/icons/wrench.svg'
import type { EntryView, HostCommand, WindowState } from '../shared/protocol.ts'
import { anchorAt, CHROME_MENU_REACH } from './extensions-anchor'
import { send, subscribe } from './host-client'
import { openSettings } from './settings'
import { svg } from './svg'
import { deepActiveElement, menuKeys, returnToPage, takeKeyboard } from './keyboard'
import { showKeyHelp } from './key-help'
import { keyLabel } from '../shared/keys.ts'
import keyboardSvg from 'lucide-static/icons/keyboard.svg'

const mac = navigator.platform.startsWith('Mac')
const keys = (k: string): string => keyLabel(k, mac)

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

export function showAppMenu(): HTMLElement {
  const root = (): ShadowRoot | null | undefined => document.querySelector('webui-browser-app')?.shadowRoot
  let state: WindowState | undefined
  let menu: HTMLElement | undefined
  let lastRenderKey = ''

  const button = el('button')
  button.type = 'button'
  button.id = 'groveAppMenu'
  button.title = 'Menu'
  button.setAttribute('aria-label', 'Menu')
  button.setAttribute('aria-haspopup', 'menu')
  button.append(svg(menuSvg))
  button.addEventListener('pointerdown', (e) => e.stopPropagation())
  button.addEventListener('click', (e) => {
    e.stopPropagation()
    if (menu) close()
    else open()
  })

  const active = (): EntryView | undefined => {
    const id = state?.activeEntryId
    if (!id || !state) return undefined
    return state.workspace.entries.find((e) => e.id === id) ?? state.essentials.find((e) => e.id === id)
  }

  // Opened from the keyboard (Alt+F): it has the keyboard, and the page
  // gets it back when the menu closes without opening anything that takes it.
  let byKeyboard = false
  const close = (back = true): void => {
    if (!menu) return
    menu.remove()
    menu = undefined
    lastRenderKey = ''
    button.classList.remove('open')
    if (byKeyboard && back) returnToPage()
    byKeyboard = false
  }

  const open = (keyboard = false): void => {
    byKeyboard = keyboard
    lastRenderKey = ''
    menu = el('div', 'grove-app-menu')
    menu.setAttribute('role', 'menu')
    menu.addEventListener('pointerdown', (e) => e.stopPropagation())
    menu.addEventListener('keydown', (e) => {
      if (menu && menuKeys(e, [...menu.querySelectorAll<HTMLElement>('button')])) return e.stopPropagation()
      if (e.key === 'Tab') {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    })
    button.classList.add('open')
    root()?.append(menu)
    // The page's zoom comes with its site info.
    if (active()) send({ type: 'siteInfo' })
    render(true)
  }

  const item = (action: string, icon: string, label: string, run: () => void, shortcut = '', disabled = false): HTMLButtonElement => {
    const b = el('button', 'grove-app-menu-item')
    b.type = 'button'
    b.setAttribute('role', 'menuitem')
    b.dataset.action = action
    b.disabled = disabled
    b.append(svg(icon), el('span', 'grove-app-menu-label', label))
    if (shortcut) b.append(el('span', 'grove-app-menu-keys', keys(shortcut)))
    b.addEventListener('click', () => {
      const keyboard = byKeyboard
      // (What it opens takes the keyboard itself.)
      close(!takesKeyboard.has(run))
      if (keyboard && run === openSettings) openSettings(true)
      else run()
    })
    return b
  }
  // Items whose panels take the keyboard from a menu opened by it.
  const takesKeyboard = new Set<() => void>([openSettings, showKeyHelp])
  const command = (c: HostCommand) => () => send(c)
  const page = (url: string) => command({ type: 'open', url, newTab: true })

  const render = (force = false): void => {
    if (!menu) return
    const entry = active()
    const url = entry?.url ?? ''
    const site = state?.site?.url === url ? state.site : undefined
    const isPage = /^(https?|file):/.test(url)
    const key = JSON.stringify([isPage, site?.zoom ?? 1, !!state?.debug, !!state?.debug?.saving])
    if (!force && key === lastRenderKey) return
    lastRenderKey = key

    // Zoom, as in Chrome's menu: −, the level (a click resets it), +.
    const zoom = el('div', 'grove-app-menu-zoom')
    zoom.append(el('span', 'grove-app-menu-label', 'Zoom'))
    const step = (action: string, icon: string, title: string, s: -1 | 0 | 1, text?: string): HTMLButtonElement => {
      const b = el('button', 'grove-app-menu-step')
      b.type = 'button'
      b.dataset.action = action
      b.title = title
      b.setAttribute('aria-label', title)
      // (Extensions can't zoom Chrome's own pages.)
      b.disabled = !isPage
      if (text) b.textContent = text
      else b.append(svg(icon))
      b.addEventListener('click', () => send({ type: 'zoom', step: s }))
      return b
    }
    zoom.append(
      step('zoom-out', minusSvg, 'Zoom out', -1),
      step('zoom-reset', '', 'Reset zoom to 100%', 0, `${Math.round((site?.zoom ?? 1) * 100)}%`),
      step('zoom-in', plusSvg, 'Zoom in', 1)
    )

    // (A rebuild keeps the keyboard's place.)
    const activeEl = deepActiveElement() as HTMLElement | null
    const focusedAction = activeEl && menu.contains(activeEl) ? activeEl.dataset.action : undefined
    menu.replaceChildren(
      item('new-tab', squarePlusSvg, 'New tab', command({ type: 'newTab' }), 'Ctrl+T'),
      item('new-window', windowSvg, 'New window', command({ type: 'newWindow' }), 'Ctrl+N'),
      item('new-blank', windowSvg, 'New blank window', command({ type: 'newBlankWindow' }), 'Ctrl+Shift+N'),
      item('new-private', privateSvg, 'New private window', command({ type: 'newPrivateWindow' }), 'Ctrl+Shift+P'),
      el('div', 'grove-app-menu-separator'),
      item('history', historySvg, 'History', page('chrome://history'), 'Ctrl+H'),
      item('downloads', downloadSvg, 'Downloads', page('chrome://downloads'), mac ? '⌥⌘L' : 'Ctrl+J'),
      item('bookmarks', bookmarkSvg, 'Bookmarks', page('chrome://bookmarks'), 'Ctrl+Shift+O'),
      item('passwords', keySvg, 'Passwords', page('chrome://password-manager')),
      item('extensions', puzzleSvg, 'Extensions', page('chrome://extensions')),
      item('clear-data', trashSvg, 'Delete browsing data', page('chrome://settings/clearBrowserData'), mac ? '⇧⌘⌫' : 'Ctrl+Shift+Del'),
      el('div', 'grove-app-menu-separator'),
      zoom,
      item('print', printerSvg, 'Print…', command({ type: 'print' }), 'Ctrl+P', !isPage),
      el('div', 'grove-app-menu-separator'),
      item('settings', settingsSvg, 'Grove settings', openSettings, 'Ctrl+Comma'),
      item('keys', keyboardSvg, 'Keyboard shortcuts', showKeyHelp, 'Alt+H'),
      item('chrome-settings', wrenchSvg, 'Chrome settings', page('chrome://settings')),
      ...(state?.debug
        ? [
            item(
              'debug-save',
              bugSvg,
              state.debug.saving ? 'Saving bug report…' : 'Save bug report',
              command({ type: 'debugSave' }),
              '',
              state.debug.saving
            )
          ]
        : []),
      item('chrome-menu', ellipsisSvg, 'More from Chrome…', chromeMenu)
    )
    if (focusedAction) menu.querySelector<HTMLElement>(`button[data-action="${CSS.escape(focusedAction)}"]`)?.focus()
    // Under the button, its left edge with the button's, kept in the window.
    const r = button.getBoundingClientRect()
    const width = menu.offsetWidth
    menu.style.left = `${Math.max(8, Math.min(r.left, innerWidth - width - 8))}px`
    menu.style.top = `${r.bottom + 6}px`
  }

  // Chrome's own app menu, opened from this button.
  const chromeMenu = (): void => {
    const chrome = root()?.querySelector<HTMLElement>('#appMenuButton')
    if (!chrome) return
    void anchorAt(button, 'kToolbarAppMenuButtonElementId', undefined, CHROME_MENU_REACH, chrome).then(() => chrome.click())
  }

  // Alt+F: opens it with the keyboard on its first item.
  addEventListener('grove-app-menu-open', () => {
    if (menu) return close()
    takeKeyboard(() => {
      open(true)
      menu?.querySelector<HTMLElement>('button:not(:disabled)')?.focus()
    })
  })

  // Closes on a press elsewhere, Escape, or the window losing focus.
  addEventListener(
    'pointerdown',
    (e) => {
      if (menu && !e.composedPath().some((n) => n === menu || n === button)) close()
    },
    true
  )
  addEventListener(
    'keydown',
    (e) => {
      if (menu && e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    },
    true
  )
  addEventListener('blur', () => close())
  addEventListener('resize', () => close())

  subscribe((s) => {
    state = s
    render()
  })
  return button
}
