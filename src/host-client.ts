// The UI's line to the Grove host (the launcher). The host pushes this
// window's state through window.__groveHost.update(); the UI sends commands
// through the groveHostCall binding the launcher installs in the page.
import { UI_BINDING, UI_RECEIVER, type HistorySuggestion, type HostCommand, type TabListItem, type WindowState } from '../shared/protocol.ts'

type Listener = (state: WindowState) => void

const listeners = new Set<Listener>()
const urlBarListeners = new Set<() => void>()
const newTabSearchListeners = new Set<() => void>()

// Calls `fn` when the host asks this window to open its URL bar (a new tab).
export function onFocusUrlBar(fn: () => void): void {
  urlBarListeners.add(fn)
}

// Calls `fn` when the host asks this window to open a new tab's search
// (Ctrl+T).
export function onOpenNewTabSearch(fn: () => void): void {
  newTabSearchListeners.add(fn)
}
const suggestionListeners = new Set<(input: string, list: HistorySuggestion[]) => void>()

// Calls `fn` with the host's history suggestions for what the URL bar held.
export function onSuggestions(fn: (input: string, list: HistorySuggestion[]) => void): void {
  suggestionListeners.add(fn)
}
const keyListeners = new Set<(command: string) => void>()
const tabListListeners = new Set<(tabs: TabListItem[]) => void>()
const keyListListeners = new Set<(keys: { name: string; shortcut: string }[]) => void>()

// Calls `fn` with the keys Grove's commands have now (listKeys).
export function onKeyList(fn: (keys: { name: string; shortcut: string }[]) => void): void {
  keyListListeners.add(fn)
}

// Calls `fn` with each of Grove's keyboard shortcuts pressed in this window
// (shared/keys.ts).
export function onKey(fn: (command: string) => void): void {
  keyListeners.add(fn)
}

// Calls `fn` with the tabs the host lists for the tab search (listTabs).
export function onTabList(fn: (tabs: TabListItem[]) => void): void {
  tabListListeners.add(fn)
}

// The latest state the host pushed.
export const latestState = (): WindowState | undefined => last

let last: WindowState | undefined

function emit<T extends unknown[]>(set: Set<(...args: T) => void>, ...args: T): void {
  for (const fn of set) {
    try {
      fn(...args)
    } catch (err) {
      console.error('[grove] listener error', err)
    }
  }
}

;(window as unknown as Record<string, unknown>)[UI_RECEIVER] = {
  update(state: WindowState) {
    last = state
    emit(listeners, state)
  },
  focusUrlBar() {
    emit(urlBarListeners)
  },
  openNewTabSearch() {
    emit(newTabSearchListeners)
  },
  suggestions(input: string, list: HistorySuggestion[]) {
    emit(suggestionListeners, input, list)
  },
  key(command: string) {
    emit(keyListeners, command)
  },
  tabList(tabs: TabListItem[]) {
    emit(tabListListeners, tabs)
  },
  keyList(keys: { name: string; shortcut: string }[]) {
    emit(keyListListeners, keys)
  }
}

export function send(command: HostCommand): void {
  const call = (window as unknown as Record<string, unknown>)[UI_BINDING]
  if (typeof call === 'function') (call as (s: string) => void)(JSON.stringify(command))
  else console.error('[grove] host binding missing; is the launcher running?')
}

// Calls `fn` with every state the host pushes, starting with the latest.
// The first subscriber says hello, which also tells the host this window's
// UI is up (it waits for that before changing the window's tabs).
let greeted = false
export function subscribe(fn: Listener): () => void {
  listeners.add(fn)
  if (last) fn(last)
  if (!greeted) {
    greeted = true
    send({ type: 'hello' })
  }
  return () => listeners.delete(fn)
}
