// Grove's keyboard shortcuts: one table that the launcher binds (as the
// bridge extension's commands), the UI acts on, and the cheat sheet
// (Alt+H) shows.
//
// Grove's own keys are bridge extension commands, not keydown listeners:
// Chrome runs an extension's command before the page, Webium's UI or
// Chrome's own shortcut for the same key sees it, so they work whatever
// has the keyboard (a page, Grove's UI, a chrome:// page, a PDF) and no
// page can swallow them. The launcher writes each command's key into the
// profile's prefs (launcher/grove.ts), as Chrome won't take a manifest's
// suggestion for a key of its own; the user can change any of them at
// chrome://extensions/shortcuts. A command's key must have Ctrl or Alt
// (not both), and may add Shift, on A-Z, 0-9, Comma, Period, the arrows,
// Home, End, PageUp, PageDown, Insert, Delete, Space or Tab: so no F-keys,
// no Ctrl+Alt (Zen's workspace and split keys) and no Ctrl+/.
//
// Chrome's shortcuts that already do the right thing in Grove stay
// Chrome's (listed in CHROME_KEYS, for the cheat sheet). The ones that act
// on Chrome's own tab order, which isn't Grove's (Grove's sidebar order
// spans Essentials, pins and folders, and a window's Chrome tabs include
// other workspaces'), are taken over: Ctrl+1–9, Ctrl+Tab, Ctrl+PageUp/Down,
// Ctrl+Shift+PageUp/Down, and Alt+1–9 on Linux.

export type KeyGroup = 'Tabs' | 'Workspaces' | 'Grove' | 'Windows' | 'Page'

export interface GroveKey {
  // The bridge command's name (also what the UI acts on).
  command: string
  description: string
  group: KeyGroup
  // As Chrome writes it ("Ctrl+Shift+D"); on macOS Ctrl is Command, unless
  // `mac` says otherwise (MacCtrl is the Control key there).
  key: string
  mac?: string
  // Shown by the cheat sheet in place of each of a run's own lines.
  hidden?: boolean
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i)

export const GROVE_KEYS: GroveKey[] = [
  // Tabs, in the sidebar's order: Essentials, then the workspace's pins,
  // then its tabs (see tabOrder).
  ...range(1, 8).map((n) => ({
    command: `tab-${n}`,
    description: `Go to tab ${n}`,
    group: 'Tabs' as const,
    key: `Ctrl+${n}`,
    hidden: true
  })),
  { command: 'tab-last', description: 'Go to the last tab', group: 'Tabs', key: 'Ctrl+9' },
  { command: 'tab-next', description: 'Next tab', group: 'Tabs', key: 'Ctrl+Tab', mac: 'MacCtrl+Tab' },
  { command: 'tab-prev', description: 'Previous tab', group: 'Tabs', key: 'Ctrl+Shift+Tab', mac: 'MacCtrl+Shift+Tab' },
  { command: 'tab-next-page', description: 'Next tab', group: 'Tabs', key: 'Ctrl+PageDown', hidden: true },
  { command: 'tab-prev-page', description: 'Previous tab', group: 'Tabs', key: 'Ctrl+PageUp', hidden: true },
  { command: 'tab-recent', description: 'Back to the tab used before this one', group: 'Tabs', key: 'Alt+Q' },
  { command: 'tab-search', description: 'Search and switch tabs (every workspace; a number jumps to that tab)', group: 'Tabs', key: 'Ctrl+Shift+A' },
  { command: 'tab-move-up', description: 'Move the tab up', group: 'Tabs', key: 'Ctrl+Shift+PageUp' },
  { command: 'tab-move-down', description: 'Move the tab down', group: 'Tabs', key: 'Ctrl+Shift+PageDown' },
  { command: 'tab-pin', description: 'Pin or unpin the tab', group: 'Tabs', key: 'Ctrl+Shift+D' },
  { command: 'tab-essential', description: 'Add the tab to Essentials, or take it out', group: 'Tabs', key: 'Ctrl+Shift+E' },
  { command: 'tab-unload', description: 'Unload the tab (keeps it in the sidebar)', group: 'Tabs', key: 'Alt+U' },
  { command: 'tab-menu', description: "The tab's menu (folders, split view, move to…)", group: 'Tabs', key: 'Alt+M' },
  { command: 'clear-tabs', description: 'Close all unpinned tabs (Clear)', group: 'Tabs', key: 'Ctrl+Shift+K' },

  // Workspaces, in the order of the icons at the sidebar's foot.
  ...range(1, 9).map((n) => ({
    command: `workspace-${n}`,
    description: `Go to workspace ${n}`,
    group: 'Workspaces' as const,
    key: `Alt+${n}`,
    mac: `MacCtrl+${n}`,
    hidden: n > 1
  })),
  { command: 'workspace-next', description: 'Next workspace', group: 'Workspaces', key: 'Alt+PageDown' },
  { command: 'workspace-prev', description: 'Previous workspace', group: 'Workspaces', key: 'Alt+PageUp' },
  ...range(1, 9).map((n) => ({
    command: `move-to-workspace-${n}`,
    description: `Move the tab to workspace ${n}`,
    group: 'Workspaces' as const,
    key: `Alt+Shift+${n}`,
    mac: `MacCtrl+Shift+${n}`,
    hidden: n > 1
  })),
  { command: 'workspace-menu', description: 'Workspace menu (edit, new, delete)', group: 'Workspaces', key: 'Alt+W' },

  // Grove's UI. (Chrome's own Ctrl+L shows the URL bar but leaves the
  // keyboard with the page.)
  { command: 'focus-urlbar', description: 'URL bar (search or type an address)', group: 'Grove', key: 'Ctrl+L' },
  { command: 'focus-urlbar-alt', description: 'URL bar', group: 'Grove', key: 'Alt+D', hidden: true },
  { command: 'focus-sidebar', description: 'Move the keyboard into the sidebar', group: 'Grove', key: 'Alt+S' },
  { command: 'toggle-sidebar', description: 'Hide or show the sidebar (compact mode)', group: 'Grove', key: 'Ctrl+Shift+S' },
  { command: 'app-menu', description: "Grove's menu", group: 'Grove', key: 'Alt+F' },
  { command: 'settings', description: 'Grove settings', group: 'Grove', key: 'Ctrl+Comma' },
  { command: 'keys-help', description: 'Keyboard shortcuts (this list)', group: 'Grove', key: 'Alt+H' }
]

// The ones bound before this table existed (launcher/grove.ts keeps them).
export const WINDOW_KEYS: GroveKey[] = [
  { command: 'new-blank-window', description: 'New blank window', group: 'Windows', key: 'Ctrl+Shift+N' },
  { command: 'new-private-window', description: 'New private window', group: 'Windows', key: 'Ctrl+Shift+P' }
]

// Chrome's own shortcuts that work as they are in Grove (for the cheat
// sheet; Chrome binds them).
export const CHROME_KEYS: { keys: string; mac?: string; description: string; group: KeyGroup }[] = [
  { keys: 'Ctrl+T', description: 'New tab (search)', group: 'Tabs' },
  { keys: 'Ctrl+W', description: 'Close the tab (a pin or an Essential unloads)', group: 'Tabs' },
  { keys: 'Ctrl+Shift+T', description: 'Reopen the last closed tab', group: 'Tabs' },
  { keys: 'Ctrl+N', description: 'New window', group: 'Windows' },
  { keys: 'Ctrl+Shift+W', description: 'Close the window', group: 'Windows' },
  { keys: 'Ctrl+R', description: 'Reload (F5; Ctrl+Shift+R skips the cache)', group: 'Page' },
  { keys: 'Alt+Left', mac: 'Ctrl+[', description: 'Back (Alt+Right: forward)', group: 'Page' },
  { keys: 'Ctrl+F', description: 'Find in page (Ctrl+G: next)', group: 'Page' },
  { keys: 'F12', mac: 'Alt+Ctrl+I', description: 'Developer tools (Ctrl+Shift+J: console)', group: 'Page' },
  { keys: 'Ctrl+Plus', description: 'Zoom in (Ctrl+Minus: out, Ctrl+0: reset)', group: 'Page' },
  { keys: 'Ctrl+D', description: 'Bookmark the page', group: 'Page' },
  { keys: 'Ctrl+P', description: 'Print', group: 'Page' },
  { keys: 'Ctrl+H', description: 'History', group: 'Page' },
  { keys: 'Ctrl+J', mac: 'Alt+Ctrl+L', description: 'Downloads', group: 'Page' },
  { keys: 'F11', mac: 'MacCtrl+Ctrl+F', description: 'Full screen', group: 'Page' }
]

// The prefs key Chrome keeps a command's binding under
// (extensions.commands): "<platform>:<key>".
export function prefsKey(k: GroveKey, platform: string): string {
  if (platform === 'darwin') return `mac:${k.mac ?? k.key.replace(/\bCtrl\b/, 'Command')}`
  return `${platform === 'win32' ? 'windows' : 'linux'}:${k.key}`
}

// A key as the user reads it on this platform.
export function keyLabel(key: string, mac: boolean): string {
  if (!key) return ''
  const names: Record<string, string> = { PageDown: 'PgDn', PageUp: 'PgUp', 'Page Down': 'PgDn', 'Page Up': 'PgUp', Comma: ',', Period: '.', Plus: '+', Minus: '−' }
  const trailingPlus = key.endsWith('++') || key === '+'
  const parts = trailingPlus ? (key === '+' ? [] : key.slice(0, -2).split('+')) : key.split('+')
  const last = trailingPlus ? '+' : parts.pop() || ''
  if (!mac) return [...parts, names[last] ?? last].join('+')
  // macOS's order: ⌃⌥⇧⌘.
  const order: [string, string[]][] = [
    ['⌃', ['MacCtrl']],
    ['⌥', ['Alt', 'Option']],
    ['⇧', ['Shift']],
    ['⌘', ['Ctrl', 'Command']]
  ]
  const arrows: Record<string, string> = { Left: '←', Right: '→', Up: '↑', Down: '↓' }
  return order.filter(([, ns]) => ns.some((n) => parts.includes(n))).map(([sym]) => sym).join('') + (arrows[last] ?? names[last] ?? last)
}

// ---- Tab numbers ----

// The entries a window numbers, in the sidebar's order from the top:
// the Essentials (shared by every workspace), then the workspace's pins,
// then its other tabs (folders in place, their tabs counted even while the
// folder is collapsed, so numbers don't move as folders open and close).
// Unloaded pins and Essentials keep their numbers: they're still in the
// sidebar, and going to one loads it. Ctrl+1–8 go to the first eight,
// Ctrl+9 to the last, however many there are.
export function tabOrder<E extends { id: string; pinned: boolean; groupId?: string }>(view: {
  essentials: E[]
  workspace: { entries: E[] }
}): E[] {
  const entries = view.workspace.entries
  return [...view.essentials, ...section(entries.filter((e) => e.pinned)), ...section(entries.filter((e) => !e.pinned))]
}

// A section's entries as the sidebar draws them: a folder's tabs together,
// where its first one is.
function section<E extends { groupId?: string }>(entries: E[]): E[] {
  const byGroup = new Map<string, E[]>()
  for (const e of entries) {
    if (!e.groupId) continue
    let list = byGroup.get(e.groupId)
    if (!list) {
      list = []
      byGroup.set(e.groupId, list)
    }
    list.push(e)
  }
  const out: E[] = []
  const seen = new Set<string>()
  for (const e of entries) {
    if (!e.groupId) out.push(e)
    else if (!seen.has(e.groupId)) {
      seen.add(e.groupId)
      out.push(...byGroup.get(e.groupId)!)
    }
  }
  return out
}
