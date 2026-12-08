// Grove's UI, injected into Chromium's WebUI browser (chrome://webui-browser)
// before its own scripts run. It restyles and extends Webium's components;
// the tabs underneath are real Chrome tabs.
import appCss from './styles/app.css'
import panelsCss from './styles/panels.css'
import keysCss from './styles/keys.css'
import zenTokens from './zen/tokens.css'
import searchboxCss from './styles/searchbox.css'
import urlbarResultsCss from './zen/urlbar-results.css'
import { addStyles, patchMethod } from './patch'
import { showAppMenu } from './app-menu'
import { showDomainOnly } from './address'
import { compactMode, sidebarToggle } from './compact'
import { recordDebugInput } from './debug'
import { anchorExtensionsBar } from './extensions-anchor'
import { showDownloads } from './downloads'
import { coverUnpaintedPages } from './loading-cover'
import { showPausedPages } from './paused'
import { showPermissionPrompts } from './permission-prompt'
import { sidebarResizer } from './resize'
import { showSettings } from './settings'
import { showSitePanel } from './site-panel'
import { showSplitView } from './split'
import { showStoreOffers } from './webstore'
import { showTranslateButton } from './translate'
import { suggestFromHistory } from './suggestions'
import { closeAfterEnter, closeUrlBar, isMatchPick, openUrlBarOnNewTab, watchUrlBarPlace } from './urlbar'
import { handleKeys } from './keys'
import { send } from './host-client'
import './sidebar'

declare global {
  interface Window {
    __grove?: { version: number }
  }
}

if (!window.__grove) {
  window.__grove = { version: 1 }

  addStyles('webui-browser-app', zenTokens + appCss + panelsCss + keysCss)
  addStyles('webui-browser-searchbox', searchboxCss)
  addStyles('cr-searchbox-match', urlbarResultsCss)
  showDomainOnly()
  closeUrlBarAfterUse()
  openUrlBarOnNewTab()
  suggestFromHistory()

  // Grove's sidebar takes the tab strip's place. Webium's strip stays in
  // the page (hidden) because the app listens to its tab events.
  keepSidebarMounted()
  const main = (): HTMLElement | null =>
    document.querySelector('webui-browser-app')?.shadowRoot?.querySelector<HTMLElement>('#main') ?? null
  coverUnpaintedPages(main)
  showPausedPages(main)
  showPermissionPrompts(main)
  showDownloads(main)
  showSettings(main)
  showStoreOffers(main)
  showTranslateButton()
  showSitePanel()
  keepUiUnzoomed()
  showSplitView()
  recordDebugInput()
  handleKeys()

  // Webium routes every mousedown in the tab strip into its drag code,
  // which assumes a horizontal strip (and, fed vertical positions, can ask
  // the browser to move a tab it can't find, which is a CHECK failure).
  // Grove's sidebar is vertical: a press on a tab just activates it.
  interface TabStrip {
    activateTab(id: string): void
  }
  interface TabEl extends Element {
    tabData: { id: string }
  }
  patchMethod('webui-browser-tab-strip', 'dragMouseDown', function (this: void, _orig, ...args: unknown[]) {
    const e = args[0] as MouseEvent
    if (e.button !== 0) return
    const tab = e
      .composedPath()
      .find((n): n is TabEl => n instanceof Element && n.tagName === 'WEBUI-BROWSER-TAB')
    const strip = e
      .composedPath()
      .find((n) => n instanceof Element && n.tagName === 'WEBUI-BROWSER-TAB-STRIP') as unknown as TabStrip
    if (tab && strip) strip.activateTab(tab.tabData.id)
  })
}

// Puts <grove-sidebar> in the tab strip's slot, and the sidebar's resize
// handle and compact mode's edge in the window's grid, as soon as Webium's app has rendered them,
// and again if a re-render ever drops them.
function keepSidebarMounted(): void {
  let sidebar: HTMLElement | undefined
  let resizer: HTMLElement | undefined
  let edge: HTMLElement | undefined
  let toggle: HTMLElement | undefined
  let appMenu: HTMLElement | undefined
  let extensionsMounted = false
  const anchored = new WeakSet<Element>()
  // On macOS with the sidebar hidden, a strip above the page for the
  // window's buttons, which stay at the top left (app.css).
  const titlebar = document.createElement('div')
  titlebar.className = 'grove-titlebar'
  const mount = (): boolean => {
    if (
      sidebar?.isConnected &&
      resizer?.isConnected &&
      edge?.isConnected &&
      titlebar.isConnected &&
      toggle?.isConnected &&
      appMenu?.isConnected &&
      extensionsMounted
    ) {
      return true
    }
    const app = document.querySelector<HTMLElement>('webui-browser-app')
    const root = app?.shadowRoot
    const slot = root?.querySelector('.tabstripDiv')
    const grid = root?.querySelector('#rootContainer')
    if (!app || !root || !slot || !grid) return false
    sidebar ??= slot.querySelector<HTMLElement>('grove-sidebar') ?? document.createElement('grove-sidebar')
    if (sidebar.parentNode !== slot) slot.append(sidebar)
    resizer ??= sidebarResizer(app)
    if (resizer.parentNode !== grid) grid.append(resizer)
    edge ??= compactMode(app)
    if (edge.parentNode !== grid) grid.append(edge)
    if (titlebar.parentNode !== grid) grid.append(titlebar)
    const topRow = root.querySelector('#searchBar')
    toggle ??= sidebarToggle()
    if (topRow && toggle.parentNode !== topRow) topRow.prepend(toggle)
    appMenu ??= showAppMenu()
    if (topRow && appMenu.parentNode !== topRow) topRow.append(appMenu)
    // The extensions button lives inside the URL bar, as in Zen.
    const box = root.querySelector<HTMLElement>('#addressBox')
    if (box && !anchored.has(box)) {
      anchored.add(box)
      watchUrlBarPlace(box)
    }
    const extensions = root.querySelector('#extensionsBar')
    if (box && extensions && extensions.parentNode !== box) box.append(extensions)
    if (extensions?.shadowRoot?.querySelector('#extensionsMenuButton') && !anchored.has(extensions)) {
      anchored.add(extensions)
      extensionsMounted = true
      void anchorExtensionsBar(extensions)
    }
    return true
  }
  const wait = (): void => {
    if (!mount()) {
      requestAnimationFrame(wait)
      return
    }
    const app = document.querySelector('webui-browser-app')!
    const root = app.shadowRoot!
    // macOS draws its window controls over the sidebar's top left.
    if (navigator.platform.startsWith('Mac')) app.classList.add('grove-mac')
    // While the URL bar is open nothing moves the window (app.css): its
    // suggestions drop over the sidebar.
    const urlBarOpen = (): void => {
      app.classList.toggle('grove-urlbar-open', !!root.querySelector('#address:focus-within'))
    }
    root.addEventListener('focusin', urlBarOpen)
    root.addEventListener('focusout', () => setTimeout(urlBarOpen, 0))
    new MutationObserver(() => mount()).observe(root, { childList: true, subtree: true })
    // Grove's bundled Chromium keeps Webium's app hidden until this
    // (scripts/webium-pak.ts), so its own UI never shows first.
    document.documentElement.classList.add('grove')
  }
  wait()
}

// The floating URL bar closes once it has done its job: Enter, a click on
// a suggestion, or Escape. (Webium keeps the field focused after it
// navigates, which would leave the panel open over the page.)
function closeUrlBarAfterUse(): void {
  const inUrlBar = (e: Event): boolean =>
    e.composedPath().some((n) => n instanceof Element && n.tagName === 'WEBUI-BROWSER-SEARCHBOX')
  document.addEventListener('keydown', (e) => {
    if (!inUrlBar(e) || e.isComposing) return
    if (e.key === 'Escape') setTimeout(closeUrlBar, 0)
    else if (e.key === 'Enter') closeAfterEnter()
  })
  document.addEventListener('click', (e) => {
    if (inUrlBar(e) && isMatchPick(e)) {
      setTimeout(closeUrlBar, 0)
    }
  })
}

// A trackpad pinch must zoom the page, never Grove's UI. Webium shows each
// page inside the window's UI, itself a page, and Chrome gives a pinch
// nobody takes to the outermost page: the whole window grows. Pages are
// told of a pinch with wheel events that have ctrlKey set (deltaY being
// -100·ln(scale)); taking the first (preventDefault) keeps the pinch from
// Chrome. Over a page, the bridge takes them there (permissions-relay.js);
// those that reach the UI are taken here, and over the page area become
// the page's zoom. A mouse's Ctrl+scroll (whole notches) is left alone.
// If the UI still grows (a pinch nothing caught), the host sets it back.
function keepUiUnzoomed(): void {
  addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey || !e.cancelable || e.deltaMode !== 0) return
      if (Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 50) return
      e.preventDefault()
      const overPage = e.composedPath().some((n) => n instanceof Element && (n.id === 'main' || n.tagName === 'CONTENT-REGION'))
      if (overPage && e.deltaY) send({ type: 'pinchZoom', by: Math.exp(-e.deltaY / 100) })
    },
    { passive: false, capture: true }
  )
  const viewport = window.visualViewport
  let asked = false
  viewport?.addEventListener('resize', () => {
    if (viewport.scale === 1 || asked) return
    asked = true
    send({ type: 'unzoomUi' })
    setTimeout(() => (asked = false), 100)
  })
}
