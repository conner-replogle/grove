// Grove's permission prompts, relay: carries permissions-main.ts's requests
// from the page's world to the bridge, and the answers back. The origin
// asked about is taken from here, not from the page: the top-level site,
// which is what Chrome keys a frame's permissions on.
const REQUEST = 'grove:permission-request'
const ANSWER = 'grove:permission-answer'

const topOrigin = (): string => {
  const ancestors = location.ancestorOrigins
  return ancestors && ancestors.length ? ancestors[ancestors.length - 1] : location.origin
}

// permissions-main.ts and this script talk over a private channel: a node
// in no document, handed over before any of the page's scripts run, so
// neither the page nor another frame can send requests or answers, or
// read them. (Events on the document could be sent by anyone there.)
const HELLO_MAIN = 'grove:hello-main'
const HELLO_RELAY = 'grove:hello-relay'
const PAIRED = 'grove:paired'
const HELPER_ANSWER = 'grove:helper'
const channel = document.createElement('grove-channel')
let paired = false
let helperResult: boolean | null = null
const sendHelperResult = (ok: boolean): boolean => channel.dispatchEvent(new CustomEvent(HELPER_ANSWER, { detail: ok ? '1' : '' }))
const announce = (): void => {
  if (!paired) document.dispatchEvent(new MouseEvent(HELLO_RELAY, { relatedTarget: channel }))
}
document.addEventListener(HELLO_MAIN, announce, true)
channel.addEventListener(PAIRED, () => {
  paired = true
  document.removeEventListener(HELLO_MAIN, announce, true)
  if (helperResult !== null) sendHelperResult(helperResult)
})
announce()

const reply = (id: number, decision: string): boolean =>
  channel.dispatchEvent(new CustomEvent(ANSWER, { detail: JSON.stringify({ id, decision }) }))

channel.addEventListener(REQUEST, (e) => {
  let request: { id: number; kinds: unknown }
  try {
    request = JSON.parse((e as CustomEvent<string>).detail) as { id: number; kinds: unknown }
  } catch {
    return
  }
  const { id, kinds } = request
  const origin = topOrigin()
  if (!/^https?:\/\//.test(origin) || !Array.isArray(kinds)) {
    reply(id, 'fallback')
    return
  }
  let asked: Promise<string | undefined>
  try {
    asked = chrome.runtime.sendMessage<string | undefined>({ grovePermission: { origin, frameOrigin: location.origin, kinds } })
  } catch {
    // The extension went away (reloaded): nothing will answer.
    reply(id, 'dismiss')
    return
  }
  reply(id, 'ack')
  asked.then(
    (decision) => reply(id, decision ?? 'dismiss'),
    () => reply(id, 'dismiss')
  )
})

// A window named as one of Grove's picker popups: the bridge says whether
// it really is a popup window (a page can name its own window anything).
if (window.name.startsWith('grove-helper:')) {
  const answer = (ok: unknown): void => {
    helperResult = !!ok
    if (paired) sendHelperResult(helperResult)
  }
  try {
    chrome.runtime.sendMessage<boolean>({ groveHelperWindow: true }).then(answer, () => answer(false))
  } catch {
    answer(false)
  }
}

// ---- Unsaved input ----
// Grove unloads tabs left alone for a while, but not one whose page holds
// text the user typed and hasn't sent: a field they typed into that still
// has something in it (a message box that's been sent and emptied doesn't
// count). Only frames with such text answer.
const typedInto = new Set<Element>()
const TEXT_INPUTS = /^(text|search|email|url|tel|password|number|)$/
// Fields left the page are forgotten (strong references: a WeakRef to a
// DOM node's wrapper can come back empty while the node is still there).
const forgetDetached = (): void => {
  for (const el of typedInto) if (!el.isConnected) typedInto.delete(el)
}
document.addEventListener(
  'input',
  (e) => {
    const target = e.composedPath()[0]
    if (!e.isTrusted || !(target instanceof Element)) return
    forgetDetached()
    typedInto.add(target)
  },
  true
)
// (Not "differs from its default": React keeps a field's default in step
// with its value.)
const holdsText = (el: Element): boolean => {
  if (el instanceof HTMLTextAreaElement) return !!el.value.trim()
  if (el instanceof HTMLInputElement) return TEXT_INPUTS.test(el.type) && !!el.value.trim()
  return (el as HTMLElement).isContentEditable && !!(el.textContent ?? '').trim()
}
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (!message?.groveEdited) return
  forgetDetached()
  if ([...typedInto].some(holdsText)) respond(true)
})

// ---- First paint ----
// Until a new tab's page draws, Webium shows nothing where it goes, and the
// desktop shows through the window. Grove covers it until the page has
// drawn: say so once, on its first paint, or on load for a page that
// painted nothing a paint entry records (a blank page).
if (window === window.top) {
  let told = false
  let paintObserver: PerformanceObserver | undefined
  const tell = (): void => {
    if (told) return
    told = true
    paintObserver?.disconnect()
    paintObserver = undefined
    try {
      chrome.runtime.sendMessage({ grovePainted: true }).catch(() => {})
    } catch {}
  }
  try {
    paintObserver = new PerformanceObserver((list) => {
      if (!list.getEntries().length) return
      tell()
    })
    paintObserver.observe({ type: 'paint', buffered: true })
  } catch {}
  addEventListener('load', () => requestAnimationFrame(() => requestAnimationFrame(tell)), { once: true })
}

// ---- Pinch to zoom ----
// Webium shows each page inside the window's UI, itself a page, and Chrome
// gives a trackpad pinch the page doesn't use to the outermost page: the
// whole window, Grove's UI and all, grows. So a pinch over a page zooms
// the page instead, as Chrome's zoom (Cmd+Plus) does. Chrome tells pages
// of a pinch with wheel events that have ctrlKey set, deltaY being
// -100·ln(scale); taking them (preventDefault) keeps the pinch from Chrome.
// A page that uses pinches itself (a map) has taken them first, and a
// mouse wheel's Ctrl+scroll (whole notches) is left to Chrome. This
// listener is on the window, so the page's own run before it.
addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey || e.defaultPrevented || !e.cancelable || e.deltaMode !== 0) return
    if (Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 50) return
    e.preventDefault()
    if (e.deltaY) {
      try {
        chrome.runtime.sendMessage({ groveZoomBy: Math.exp(-e.deltaY / 100) }).catch(() => {})
      } catch {}
    }
  },
  { passive: false }
)
