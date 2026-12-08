// What Grove's keyboard shortcuts do (shared/keys.ts has the keys). The
// bridge extension catches them and the host passes each to the window's
// UI, which acts on its own state: the tab numbers it shows are the ones
// the keys go by.
import type { EntryView, WindowState } from '../shared/protocol.ts'
import { tabOrder } from '../shared/keys.ts'
import { toggleSidebar } from './compact'
import { latestState, onKey, send, subscribe } from './host-client'
import { closeKeyHelp, showKeyHelp } from './key-help'
import { closeSettings, openSettings } from './settings'
import { closeTabSearch, openTabSearch } from './tab-search'
import { closeUrlBar, focusUrlBarFromKeyboard } from './urlbar'

// What the sidebar does for keys (src/sidebar.ts).
export interface SidebarKeys {
  focusList(): void
  openTabMenu(): void
  openWorkspaceMenu(): void
}

const sidebar = (): SidebarKeys | undefined =>
  (document.querySelector('webui-browser-app')?.shadowRoot?.querySelector('grove-sidebar') as unknown as SidebarKeys | null) ??
  undefined

// The tabs this window showed, most recent first (for Alt+Q).
const recent: string[] = []

export function handleKeys(): void {
  subscribe((s) => {
    const id = s.activeEntryId
    if (!id || recent[0] === id) return
    const at = recent.indexOf(id)
    if (at >= 0) recent.splice(at, 1)
    recent.unshift(id)
    if (recent.length > 50) recent.length = 50
  })
  onKey((command) => {
    const s = latestState()
    if (s) run(command, s)
  })
}

function run(command: string, s: WindowState): void {
  const order = tabOrder(s)
  const active = order.find((e) => e.id === s.activeEntryId)
  const go = (e: EntryView | undefined): void => {
    if (e && e.id !== s.activeEntryId) send({ type: 'activate', entryId: e.id })
  }
  const step = (by: number): void => {
    if (!order.length) return
    const at = active ? order.indexOf(active) : by > 0 ? -1 : 0
    go(order[(at + by + order.length) % order.length])
  }
  // Workspaces: a blank or private window has none of its own to switch.
  const workspaces = s.blank ? [] : s.workspaces
  const wsAt = workspaces.findIndex((w) => w.id === s.workspace.id)

  const tabN = /^tab-(\d)$/.exec(command)
  if (tabN) return go(order[Number(tabN[1]) - 1])
  const wsN = /^workspace-(\d)$/.exec(command)
  if (wsN) {
    const w = workspaces[Number(wsN[1]) - 1]
    if (w && w.id !== s.workspace.id) send({ type: 'switchWorkspace', workspaceId: w.id })
    return
  }
  const moveN = /^move-to-workspace-(\d)$/.exec(command)
  if (moveN) {
    const w = workspaces[Number(moveN[1]) - 1]
    if (w && active && w.id !== s.workspace.id && !s.private) send({ type: 'moveToWorkspace', entryId: active.id, workspaceId: w.id })
    return
  }

  const dismissOverlays = (except?: 'tab-search' | 'settings' | 'keys-help'): void => {
    closeUrlBar(false)
    if (except !== 'tab-search') closeTabSearch(false)
    if (except !== 'settings') closeSettings(false)
    if (except !== 'keys-help') closeKeyHelp(false)
  }

  switch (command) {
    case 'tab-last':
      return go(order.at(-1))
    case 'tab-next':
    case 'tab-next-page':
      return step(1)
    case 'tab-prev':
    case 'tab-prev-page':
      return step(-1)
    case 'tab-recent':
      return go(order.find((e) => e.id === recent.find((id) => id !== s.activeEntryId && order.some((o) => o.id === id))))
    case 'tab-search':
      dismissOverlays('tab-search')
      return openTabSearch(s, recent)
    case 'tab-move-up':
    case 'tab-move-down':
      if (active) moveTab(s, active, command === 'tab-move-up' ? -1 : 1)
      return
    case 'tab-pin':
      // (An Essential isn't a workspace's to pin.)
      if (active && !s.blank && !isEssential(s, active)) send({ type: 'setPinned', entryId: active.id, pinned: !active.pinned })
      return
    case 'tab-essential':
      if (active && !s.blank) send({ type: 'setEssential', entryId: active.id, essential: !isEssential(s, active) })
      return
    case 'tab-unload':
      if (active?.live && !s.private) send({ type: 'unload', entryId: active.id })
      return
    case 'tab-menu':
      dismissOverlays()
      return sidebar()?.openTabMenu()
    case 'clear-tabs':
      return send({ type: 'clearTabs' })
    case 'workspace-next':
    case 'workspace-prev': {
      if (workspaces.length < 2 || wsAt < 0) return
      const by = command === 'workspace-next' ? 1 : -1
      return send({ type: 'switchWorkspace', workspaceId: workspaces[(wsAt + by + workspaces.length) % workspaces.length].id })
    }
    case 'workspace-menu':
      dismissOverlays()
      return sidebar()?.openWorkspaceMenu()
    case 'focus-urlbar':
    case 'focus-urlbar-alt':
      closeTabSearch(false)
      closeSettings(false)
      closeKeyHelp(false)
      return focusUrlBarFromKeyboard()
    case 'focus-sidebar':
      dismissOverlays()
      return sidebar()?.focusList()
    case 'toggle-sidebar':
      return toggleSidebar()
    case 'app-menu':
      dismissOverlays()
      return void dispatchEvent(new Event('grove-app-menu-open'))
    case 'settings':
      dismissOverlays('settings')
      return openSettings(true)
    case 'keys-help':
      dismissOverlays('keys-help')
      return showKeyHelp()
  }
}

const isEssential = (s: WindowState, e: EntryView): boolean => s.essentials.some((x) => x.id === e.id)

// Moves the active tab one place up or down its section, as a drag would:
// within its folder, out of the folder at either end, and over a whole
// folder in one step. Essentials move among the Essentials.
function moveTab(s: WindowState, e: EntryView, by: -1 | 1): void {
  if (isEssential(s, e)) {
    const list = s.essentials
    const at = list.indexOf(list.find((x) => x.id === e.id)!)
    const to = at + by
    if (to < 0 || to >= list.length) return
    // In front of the one it passes going up; going down, in front of the
    // one after that (or at the end).
    const before = by < 0 ? list[to] : list[to + 1]
    return send({ type: 'moveEntry', entryId: e.id, section: 'essentials', beforeId: before?.id })
  }
  const section = e.pinned ? 'pinned' : 'tabs'
  const entries = s.workspace.entries.filter((x) => x.pinned === e.pinned)
  // The section as the sidebar draws it: loose tabs, and folders as one block.
  const blocks: EntryView[][] = []
  const seen = new Map<string, EntryView[]>()
  for (const x of entries) {
    if (!x.groupId) blocks.push([x])
    else if (!seen.has(x.groupId)) {
      const members = entries.filter((y) => y.groupId === x.groupId)
      seen.set(x.groupId, members)
      blocks.push(members)
    }
  }
  const blockAt = blocks.findIndex((b) => b.some((x) => x.id === e.id))
  const move = (beforeId: string | undefined, groupId?: string): void =>
    send({ type: 'moveEntry', entryId: e.id, section, beforeId, groupId })
  if (e.groupId) {
    const members = blocks[blockAt]
    const at = members.findIndex((x) => x.id === e.id)
    if (by < 0) {
      // Up within the folder, or out above it: a loose tab in front of the
      // folder's next tab is gathered out in front of the folder.
      if (at > 0) return move(members[at - 1].id, e.groupId)
      return move(members[1]?.id ?? blocks[blockAt + 1]?.[0]?.id)
    }
    if (at < members.length - 1) return move(members[at + 2]?.id, e.groupId)
    // Out below it.
    return move(blocks[blockAt + 1]?.[0]?.id)
  }
  if (by < 0) {
    if (blockAt > 0) {
      const prev = blocks[blockAt - 1]
      const prevGroup = prev[0]?.groupId
      if (prevGroup) move(undefined, prevGroup)
      else move(prev[0].id)
    }
    return
  }
  if (blockAt < blocks.length - 1) {
    const next = blocks[blockAt + 1]
    const nextGroup = next[0]?.groupId
    if (nextGroup) move(next[0].id, nextGroup)
    else move(blocks[blockAt + 2]?.[0]?.id)
  }
}
