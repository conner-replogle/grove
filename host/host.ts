// The Grove host: one canonical workspace model shared by every window,
// kept in step with Chrome's real windows and tabs through the bridge
// extension. Windows never own tabs; each window shows one workspace, and
// an entry's page lives in at most one window. Selecting an entry that is
// open in another window moves the live page here (settled decision 1).
// Leaving a workspace keeps its pages loaded, as Zen does, so coming back
// is instant; the idle sweep (unloadIdle) frees pages no window has shown
// for a while. (Decision 2 had workspaces no window shows keep no pages,
// which made every return to a workspace reload its tabs from scratch.)
import { DEFAULT_SETTINGS, type DebugStatus, type DownloadView, type EntryView, type HistorySuggestion, type HostCommand, type PermissionDecision, type PermissionKind, type SiteInfo, type SyncStatus, type StoreOffer, type TabListItem, type UpdateStatus, type WindowState, type WorkersAiStatus } from '../shared/protocol.ts'
import type { Entry, Model, Workspace } from '../shared/types.ts'
import { HistoryIndex, type HistoryItem } from './history-index.ts'
import * as M from './model.ts'
import { leaves } from './split.ts'
import { applyOrganize, looseTabs, prepare, sendableUrl } from './organize.ts'
import { organize as runOrganize, type AiRunner } from './organize-ai.ts'
import { storeExtensionId } from './webstore.ts'
import { PageTranslation } from './translate.ts'
import type { Settings } from './settings.ts'
import type { Favicons } from './favicons.ts'
import { keptByHost, type SitePermissions } from './site-permissions.ts'
import type { Store } from './store.ts'

export interface BridgeTab {
  id: number
  windowId: number
  index: number
  active: boolean
  url: string
  title: string
  favIconUrl: string
  status: string
  audible: boolean
  openerTabId?: number
  incognito?: boolean
}

export type BridgeEvent =
  // restoredSession: the user reopened a tab Grove had unloaded.
  // targetId: its DevTools target (see agentOpener).
  | { type: 'tabCreated'; tab: BridgeTab; requestId?: string; restoredSession?: string; targetId?: string }
  | { type: 'tabRemoved'; tabId: number; windowId: number; windowClosing: boolean }
  | { type: 'tabUpdated'; tab: BridgeTab }
  | { type: 'tabActivated'; tabId: number; windowId: number }
  | { type: 'tabAttached'; tabId: number; windowId: number }
  | { type: 'tabMoved'; tabId: number; windowId: number }
  // `grove`: the window Grove itself asked for (newWindow).
  | { type: 'windowCreated'; windowId: number; grove?: boolean; incognito?: boolean }
  | { type: 'windowRemoved'; windowId: number }
  | { type: 'permissionRequest'; id: string; tabId: number; origin: string; topOrigin?: string; kinds: PermissionKind[] }
  | { type: 'download'; download: DownloadView; created?: boolean }
  | { type: 'downloadErased'; id: number }
  // The user's computer went idle or locked, or is in use again.
  | { type: 'idle'; state: 'active' | 'idle' | 'locked' }
  | { type: 'tabPainted'; tabId: number }
  // One of Grove's keyboard shortcuts (shared/keys.ts), pressed in a window.
  | { type: 'key'; command: string; windowId: number }
  | { type: 'historyVisited'; item: HistoryItem }
  | { type: 'extensionUninstalled'; id: string }
  | { type: 'translateState'; tabId: number; state: 'translating' | 'translated' | 'original'; source?: string }
  | { type: 'historyRemoved'; all: boolean; urls: string[] }

export interface Bridge {
  call<T = unknown>(fn: string, arg?: unknown): Promise<T>
}

export interface UiSink {
  push(windowId: number, state: WindowState): void
  // Opens the window's URL bar with keyboard focus, as Ctrl+L does.
  focusUrlBar(windowId: number): void
  // Opens the window's URL bar as a new tab's search, as Zen does: no tab
  // until a result is picked, which then opens in a new tab.
  openNewTabSearch(windowId: number): void
  // History suggestions for what the window's URL bar holds.
  suggestions(windowId: number, input: string, suggestions: HistorySuggestion[]): void
  // A left click at (x, y) in the window's UI, as the user's own would be.
  click(windowId: number, x: number, y: number): void
  // The window's UI back at its own size, after a pinch scaled it.
  unzoom(windowId: number): void
  // What has the window's keyboard, the UI or its page (see agentInput),
  // and giving it back to that.
  keyboard(windowId: number): Promise<KeyboardHolder | undefined>
  restoreKeyboard(windowId: number, holder: KeyboardHolder): Promise<void>
  // One of Grove's keyboard shortcuts, for the window's UI to act on.
  key(windowId: number, command: string): void
  // Every tab the tab search can go to (listTabs).
  tabList(windowId: number, tabs: TabListItem[]): void
  // The keys Grove's commands have (listKeys).
  keyList(windowId: number, keys: { name: string; shortcut: string }[]): void
}

export type KeyboardHolder = 'page' | 'ui'

// Updates as the windows drive them (host/updates.ts).
export interface UpdateControl {
  readonly current: string
  status(): UpdateStatus
  install(): Promise<void>
  check(): Promise<void>
}

// Sync as the settings page drives it (host/sync/manager.ts).
export interface SyncControl {
  status(): SyncStatus
  setup(server?: string, invite?: string): Promise<void>
  join(code: string): Promise<void>
  off(): void
  setScope(scope: { unpinnedTabs: boolean }): void
}

// Web Store extensions Grove installs (host/extensions.ts).
export interface ExtensionsControl {
  status(id: string): StoreOffer
  inspect(id: string): Promise<void>
  install(id: string): Promise<void>
  cancel(id: string): void
  remove(id: string): Promise<void>
  forget(id: string): void
}

// Organize's Workers AI key, as the settings page drives it (host/workers-ai.ts).
export interface WorkersAiControl {
  status(): WorkersAiStatus
  runner(): AiRunner | undefined
  set(accountId: string, token: string): Promise<void>
  clear(): void
}

interface Binding {
  workspaceId: string
  activeEntryId?: string
}

const NEW_TAB_URL = 'chrome://newtab/'
const BLANK_REFUSES = new Set<HostCommand['type']>(['setPinned', 'setEssential', 'newFolder', 'setFolderPinned', 'organize', 'switchWorkspace'])
// A private window's tabs stay in private windows, and stay open: Chrome
// can't be counted on to give an unloaded one back.
const PRIVATE_REFUSES = new Set<HostCommand['type']>(['moveToWorkspace', 'moveWindowTo', 'unload', 'newWorkspace'])
const originOf = (url: string): string | undefined => {
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}
const isNewTabPage = (url: string): boolean => /^chrome:\/\/(newtab|new-tab-page)\/?$/.test(url)
// Chrome knows where windows are on screen, except on Wayland.
const windowsHavePlaces = (): boolean => process.platform !== 'linux' || !process.env.WAYLAND_DISPLAY

export class GroveHost {
  private model: Model
  private bridge?: Bridge
  private readonly windows = new Map<number, Binding>()
  // Every normal tab Chrome has, by window, including ones Grove doesn't show.
  private readonly tabWindow = new Map<number, number>()
  private readonly tabOf = new Map<string, number>() // entry id -> tab id
  private readonly entryOf = new Map<number, string>() // tab id -> entry id
  // Tabs Grove opened only so a window isn't left empty.
  private readonly placeholders = new Set<number>()
  // Tabs Grove is closing itself (unload, close); their removal isn't a user close.
  private readonly closingByHost = new Set<number>()
  private readonly loading = new Set<number>()
  // Tabs shown as loading get their state re-read from Chrome now and then,
  // so a missed "complete" can't leave one spinning for good.
  private readonly loadingChecks = new Map<number, ReturnType<typeof setInterval>>()
  // Tabs Grove asked the bridge to create: request id -> what they are for.
  private readonly requests = new Map<string, { entryId?: string; placeholder?: boolean }>()
  private nextRequest = 1
  private pushQueued = false
  // Windows open at start-up whose workspace isn't shown yet, with Chrome's
  // own start-up tabs to drop once it is.
  private readonly startup = new Map<number, number[]>()
  // The last look of an entry a window gave up to another one (a JPEG data URL).
  private readonly snapshots = new Map<string, string>()
  private readonly uiReady = new Set<number>()
  // Permission requests waiting for an answer, oldest first. A window shows
  // the first one its visible tab made.
  private permissions: { id: string; tabId: number; origin: string; topOrigin?: string; kinds: PermissionKind[] }[] = []
  // Chrome's downloads, newest first.
  private downloads: DownloadView[] = []
  // Whether the user has done anything yet this launch (see resume).
  private userActed = false
  // Unloaded entries Chrome can restore whole (back/forward list and all):
  // entry id -> its recently closed session. For this launch only.
  private readonly sessions = new Map<string, string>()
  // When a window last showed each tab (see unloadIdle).
  private readonly shownAt = new Map<number, number>()
  private readonly audible = new Set<number>()
  readonly history = new HistoryIndex()
  // Workspaces Organize is sorting now, and why the last try failed (per workspace).
  private readonly organizing = new Set<string>()
  private readonly organizeErrors = new Map<string, string>()
  private idleTimer?: ReturnType<typeof setInterval>
  private unloadingIdle = false
  // Serializes concurrent activations/agent tab opens for the same entry.
  private readonly pendingTabs = new Map<string, Promise<void>>()
  private readonly windowGen = new Map<number, number>()
  // The URL each entry had when Organize last saw it: on its own, it only
  // runs once a tab has turned up since. For this launch only.
  private readonly organized = new Map<string, string>()
  // Pages the user just opened in a new tab, waiting to load before
  // Organize files them.
  private readonly freshTabs = new Set<string>()
  // Each tab's place among its window's tabs, which is how a window's UI
  // finds a split's pages (Webium knows its tabs by ids of its own).
  private readonly tabIndex = new Map<number, number>()
  private orderQueued?: ReturnType<typeof setTimeout>
  // Entries activateIn is showing now, and the pending look for paused
  // windows to give their page back to (queueReclaim).
  private readonly activating = new Set<string>()
  private reclaimQueued?: ReturnType<typeof setTimeout>
  // Windows the user just opened whose first tab hasn't come yet.
  private readonly freshWindows = new Set<number>()
  // Blank windows Grove is closing (their last tab went).
  private readonly closingWindows = new Set<number>()
  // Private (incognito) windows.
  private readonly incognito = new Set<number>()
  // A window's next new tab joins this entry in a split (splitNextTab).
  private splitNext?: { windowId: number; entryId: string; at: number }
  // Tabs whose page has drawn (or finished loading); see EntryView.painted.
  private readonly painted = new Set<number>()

  // Told of every change the host makes to the model (sync records them).
  onModelChange?: () => void
  settings?: Settings
  // Icons Chrome's favicon cache lacks (see EntryView.faviconData).
  favicons?: Favicons
  sync?: SyncControl
  workersAi?: WorkersAiControl
  extensions?: ExtensionsControl
  private translation?: PageTranslation
  // The site panel's view of each window's page, once it asked.
  private readonly siteInfos = new Map<number, SiteInfo>()
  updates?: UpdateControl
  // Chrome's version, for the settings' About.
  chromeVersion?: () => string
  // Quits Grove and starts it again (the launcher's).
  restart?: () => void
  // Debug mode's packets (the launcher's: host/debug.ts): saves one and
  // returns its path, or shows one in its folder.
  debug?: { save(): Promise<string>; reveal(path: string): void }
  private debugStatus: DebugStatus = { saving: false }
  // Agents (host/agents.ts): whether an agent drives an entry's page (it
  // isn't unloaded then), and a page an agent's tab opened.
  agentDriven?: (entryId: string) => boolean
  onAgentTab?: (entryId: string, openerEntryId: string) => void
  // The agent's entry whose page opened a page (by its DevTools target).
  agentOpener?: (targetId: string) => string | undefined
  // An update offer the user put away, by version, until the next launch.
  private dismissedUpdate?: string

  private readonly store: Store
  private readonly ui: UiSink
  private readonly log: (...a: unknown[]) => void
  private readonly sitePermissions?: SitePermissions

  constructor(store: Store, ui: UiSink, log: (...a: unknown[]) => void = () => {}, sitePermissions?: SitePermissions) {
    this.store = store
    this.ui = ui
    this.log = log
    this.sitePermissions = sitePermissions
    // A blank window's tabs go with it: none are left from a Grove that
    // didn't get to close them.
    this.model = M.keepPins(M.withoutBlank(store.load()))
  }

  // What a failed call that Grove carries on from (a tab closed meanwhile,
  // say) gives instead, said in the log: when the model and Chrome
  // disagree, these are the first place to look.
  private quiet(what: string): (e: unknown) => void
  private quiet<T>(what: string, fallback: T): (e: unknown) => T
  private quiet<T>(what: string, fallback?: T): (e: unknown) => T | undefined {
    return (e) => {
      this.log(`${what} failed:`, e instanceof Error ? e.message : e)
      return fallback
    }
  }

  // ---- Start-up ----

  async attach(bridge: Bridge): Promise<void> {
    this.bridge = bridge
    this.translation = new PageTranslation(bridge, () => this.queuePush())
    void this.translation.init()
    const windows = await bridge.call<{ id: number; incognito?: boolean; tabs: BridgeTab[] }[]>('snapshot')
    for (const w of windows) {
      if (w.incognito) {
        // (A private window from before a host restart.)
        this.incognito.add(w.id)
        this.makeBlank(w.id)
        for (const tab of w.tabs) {
          this.tabWindow.set(tab.id, w.id)
          if (tab.status === 'complete') this.painted.add(tab.id)
          else if (tab.status === 'loading') this.startLoading(tab.id)
          if (tab.audible) this.audible.add(tab.id)
          this.adoptTab(tab)
        }
        continue
      }
      const ws = M.getWorkspace(this.model, this.model.lastActiveWorkspaceId)
      this.windows.set(w.id, { workspaceId: ws.id, activeEntryId: ws.activeEntryId })
      const stray: number[] = []
      for (const tab of w.tabs) {
        this.tabWindow.set(tab.id, w.id)
        if (tab.status === 'complete') this.painted.add(tab.id)
        else if (tab.status === 'loading') this.startLoading(tab.id)
        if (tab.audible) this.audible.add(tab.id)
        // The new-tab page Chrome opens at start-up gives way to the
        // workspace's own tabs, unless the workspace is empty.
        if (isNewTabPage(tab.url) && ws.entries.length) stray.push(tab.id)
        else this.adoptTab(tab)
      }
      this.startup.set(w.id, stray)
    }
    this.downloads = await bridge.call<DownloadView[]>('downloads').catch(this.quiet('downloads', []))
    void bridge
      .call<HistoryItem[]>('history')
      .then((items) => {
        this.history.load(items)
        this.log(`history: ${this.history.size} pages`)
      })
      .catch((e: unknown) => this.log('history', e))
    clearInterval(this.idleTimer)
    this.idleTimer = setInterval(() => void this.unloadIdle().catch(this.quiet('unloadIdle')), 60_000)
    this.queueOrder()
    this.pushAll()
    // Windows whose UI said hello before the bridge was up.
    for (const id of this.uiReady) void this.finishStartup(id).catch(this.quiet('finishStartup'))
  }

  // Makes the host's picture of Chrome's tabs and windows Chrome's again,
  // after the bridge's worker started over (Chrome stops idle workers):
  // events from while it was down are lost. A tab gone meanwhile is taken
  // as if its window closed (its entry stays, unloaded): a missed close
  // never closes an entry.
  async resync(): Promise<void> {
    if (!this.bridge) return
    const windows = await this.bridge.call<{ id: number; incognito?: boolean; tabs: BridgeTab[] }[]>('snapshot')
    const live = new Map<number, BridgeTab>()
    for (const w of windows) for (const t of w.tabs) live.set(t.id, t)
    const fixes: string[] = []
    const liveWindows = new Set(windows.map((w) => w.id))
    for (const tabId of [...this.tabWindow.keys()]) {
      if (live.has(tabId)) continue
      this.onTabRemoved(tabId, true)
      fixes.push(`tab ${tabId} gone`)
    }
    for (const id of new Set([...this.windows.keys(), ...this.incognito])) {
      if (liveWindows.has(id)) continue
      this.onBridgeEvent({ type: 'windowRemoved', windowId: id })
      fixes.push(`window ${id} gone`)
    }
    for (const w of windows) {
      if (!this.windows.has(w.id) && !this.incognito.has(w.id)) {
        this.onBridgeEvent({ type: 'windowCreated', windowId: w.id, incognito: w.incognito })
        fixes.push(`window ${w.id} new`)
      }
      for (const t of w.tabs) {
        if (!this.tabWindow.has(t.id)) {
          if (t.status === 'complete') this.painted.add(t.id)
          else if (t.status === 'loading') this.startLoading(t.id)
          this.onTabCreated(t)
          fixes.push(`tab ${t.id} new`)
          continue
        }
        if (this.tabWindow.get(t.id) !== t.windowId) {
          this.tabWindow.set(t.id, t.windowId)
          fixes.push(`tab ${t.id} moved`)
        }
        const entryId = this.entryOf.get(t.id)
        const e = entryId ? this.entry(entryId) : undefined
        const statusChanged = (t.status === 'loading') !== this.loading.has(t.id) || (t.status === 'complete' && !this.painted.has(t.id))
        const audibleChanged = !!t.audible !== this.audible.has(t.id)
        const favChanged = !!(t.favIconUrl && e && t.favIconUrl !== e.favicon)
        if ((e && (e.url !== t.url || e.title !== t.title)) || statusChanged || audibleChanged || favChanged) {
          this.onTabUpdated(t)
        }
        const b = this.windows.get(t.windowId)
        if (t.active && b && entryId && b.activeEntryId !== entryId) this.onTabActivated(t.id, t.windowId)
      }
    }
    if (fixes.length) this.log(`resync: ${fixes.join(', ')}`)
    this.queueOrder()
    this.pushAll()
  }

  // Opens a start-up window's workspace. Deferred until the window's UI is
  // up: changing its tabs while Webium's UI is still loading hangs that UI.
  private async finishStartup(windowId: number): Promise<void> {
    const stray = this.startup.get(windowId)
    if (!stray) return
    this.startup.delete(windowId)
    await this.showActive(windowId)
    const leftover = stray.filter((id) => this.tabWindow.get(id) === windowId)
    if (leftover.length && this.tabsIn(windowId).length > leftover.length) await this.closeTabs(leftover)
    else leftover.forEach((id) => this.placeholders.add(id))
    this.pushAll()
  }

  windowIds(): number[] {
    return [...this.windows.keys()]
  }

  // ---- Chrome's side ----

  onBridgeEvent(e: BridgeEvent): void {
    switch (e.type) {
      case 'tabCreated':
        this.queueOrder()
        return this.onTabCreated(e.tab, e.requestId, e.restoredSession, e.targetId)
      case 'tabRemoved':
        this.queueOrder()
        return this.onTabRemoved(e.tabId, e.windowClosing)
      case 'tabUpdated':
        return this.onTabUpdated(e.tab)
      case 'tabActivated':
        return this.onTabActivated(e.tabId, e.windowId)
      case 'tabAttached':
        this.tabWindow.set(e.tabId, e.windowId)
        this.queueOrder()
        return this.queuePush()
      case 'tabMoved':
        return this.queueOrder()
      case 'windowCreated':
        // Grove's own new windows are blank; the user's (Ctrl+N) show a
        // workspace, unless they open with a page (a link opened in a new
        // window), which makes them blank too.
        if (e.incognito) this.incognito.add(e.windowId)
        // A private window is blank (a workspace's tabs can't go there).
        if (e.grove || e.incognito) this.makeBlank(e.windowId)
        else {
          this.bindWindow(e.windowId)
          // (Unless its first tab has come already.)
          if (!this.tabsIn(e.windowId).length) {
            this.freshWindows.add(e.windowId)
            setTimeout(() => this.freshWindows.delete(e.windowId), 3000)
          }
        }
        return this.queuePush()
      case 'windowRemoved': {
        const ws = this.blankOf(e.windowId)
        this.windows.delete(e.windowId)
        this.startup.delete(e.windowId)
        this.uiReady.delete(e.windowId)
        this.siteInfos.delete(e.windowId)
        this.windowGen.delete(e.windowId)
        if (this.splitNext?.windowId === e.windowId) this.splitNext = undefined
        this.freshWindows.delete(e.windowId)
        this.closingWindows.delete(e.windowId)
        this.incognito.delete(e.windowId)
        if (ws) {
          ws.entries.forEach((x) => this.unmap(x.id))
          this.closeEntries(ws.entries.map((x) => x.id))
          this.update((m) => M.deleteWorkspace(m, ws.id))
        }
        return this.queuePush()
      }
      case 'permissionRequest':
        // Local network access is blocked by Chrome until a site is allowed
        // (launcher, prepareProfile), so pages can't tell a site the person
        // blocked from one never asked, and ask again: answer from what
        // they said.
        if (
          e.kinds.length > 0 &&
          !this.isIncognitoTab(e.tabId) &&
          e.kinds.every((k) => keptByHost(k) && this.sitePermissions?.settingOf(e.origin, k) === 'denied')
        ) {
          void this.bridge?.call('answerPermission', { id: e.id, decision: 'block' }).catch(this.quiet('answerPermission'))
          return
        }
        this.permissions.push({ id: e.id, tabId: e.tabId, origin: e.origin, topOrigin: e.topOrigin, kinds: e.kinds })
        return this.queuePush()
      case 'download': {
        const rest = this.downloads.filter((d) => d.id !== e.download.id)
        const at = this.downloads.findIndex((d) => d.id === e.download.id)
        if (at < 0) rest.unshift(e.download)
        else rest.splice(at, 0, e.download)
        this.downloads = rest.slice(0, 50)
        return this.queuePush()
      }
      case 'downloadErased':
        this.downloads = this.downloads.filter((d) => d.id !== e.id)
        return this.queuePush()
      case 'idle':
        if (e.state !== 'active' && this.autoOrganize) void this.organizeAll().catch(this.quiet('organizeAll'))
        return
      case 'key':
        // (A window Grove doesn't show, such as a popup, has no UI.)
        if (this.windows.has(e.windowId)) this.ui.key(e.windowId, e.command)
        return
      case 'tabPainted':
        if (!this.tabWindow.has(e.tabId) || this.painted.has(e.tabId)) return
        this.painted.add(e.tabId)
        return this.queuePush()
      case 'translateState':
        return this.translation?.onState(e.tabId, e.state, e.source)
      case 'extensionUninstalled':
        return this.extensions?.forget(e.id)
      case 'historyVisited':
        return this.history.visit(e.item)
      case 'historyRemoved':
        if (e.all) this.history.clear()
        else this.history.remove(e.urls)
        return
    }
  }

  // Answers a permission request, and the same tab's other requests for
  // the same site that this answer covers.
  private answerPermission(id: string, decision: PermissionDecision): void {
    const answered = this.permissions.find((p) => p.id === id)
    if (!answered) return
    const covered = this.permissions.filter(
      (p) =>
        p === answered ||
        (decision !== 'dismiss' &&
          p.tabId === answered.tabId &&
          p.origin === answered.origin &&
          p.kinds.every((k) => answered.kinds.includes(k)))
    )
    this.permissions = this.permissions.filter((p) => !covered.includes(p))
    this.queuePush()
    void (async () => {
      // Kinds the host keeps are in place before the page's call goes on.
      // Never persist a private window's origins to disk.
      if (decision !== 'dismiss' && !this.isIncognitoTab(answered.tabId)) {
        const setting = decision === 'allow' ? 'granted' : 'denied'
        for (const kind of answered.kinds.filter(keptByHost)) {
          await this.sitePermissions?.set(answered.origin, kind, setting).catch((e: unknown) => this.log('permission', e))
        }
      }
      for (const p of covered) await this.bridge?.call('answerPermission', { id: p.id, decision }).catch(this.quiet('answerPermission'))
    })()
  }

  private isIncognitoTab(tabId: number): boolean {
    const windowId = this.tabWindow.get(tabId)
    return windowId !== undefined && this.incognito.has(windowId)
  }

  // Drops a tab's requests that no longer apply: the tab closed, or left
  // the site that asked.
  private dropPermissions(tabId: number, url?: string): void {
    for (const p of this.permissions) {
      if (p.tabId !== tabId) continue
      if (url !== undefined && originOf(url) === (p.topOrigin ?? p.origin)) continue
      this.answerPermission(p.id, 'dismiss')
    }
  }

  private bindWindow(windowId: number): Binding {
    let b = this.windows.get(windowId)
    if (!b) {
      // Settled decision 4: new windows open on the last active workspace.
      b = { workspaceId: this.model.lastActiveWorkspaceId }
      this.windows.set(windowId, b)
    }
    return b
  }

  private onTabCreated(tab: BridgeTab, requestId?: string, restoredSession?: string, targetId?: string): void {
    this.tabWindow.set(tab.id, tab.windowId)
    // The first tab of a window the user opened: a page (not the new-tab
    // page) makes it a blank window, as Zen opens links in new windows.
    if (this.freshWindows.delete(tab.windowId) && !requestId && tab.url && !isNewTabPage(tab.url)) {
      this.makeBlank(tab.windowId)
    }
    if (tab.audible) this.audible.add(tab.id)
    if (this.entryOf.has(tab.id)) return
    const req = requestId ? this.requests.get(requestId) : undefined
    if (requestId) this.requests.delete(requestId)
    if (req?.placeholder) {
      this.placeholders.add(tab.id)
      return
    }
    if (req?.entryId) {
      this.map(req.entryId, tab.id)
      this.queuePush()
      return
    }
    // Reopened (Ctrl+Shift+T) after Grove unloaded it: its entry's page again.
    const unloadedEntry = restoredSession && [...this.sessions].find(([, s]) => s === restoredSession)?.[0]
    if (unloadedEntry && this.entry(unloadedEntry) && !this.tabOf.has(unloadedEntry)) {
      this.sessions.delete(unloadedEntry)
      this.map(unloadedEntry, tab.id)
      const b = this.bindWindow(tab.windowId)
      if (tab.active && this.shows(b, unloadedEntry)) this.setActive(tab.windowId, b, unloadedEntry)
      // An entry of a workspace this window doesn't show goes back to
      // sleep (after a moment: closing a tab Chrome is still making
      // crashes Webium).
      else if (!this.shows(b, unloadedEntry)) {
        setTimeout(() => void this.settle(unloadedEntry, true).catch(this.quiet('settle')), 1000)
      }
      this.queuePush()
      return
    }
    // A page an agent's tab opened (a link to a new tab, window.open): the
    // agent's too, in the background.
    const opener = targetId ? this.agentOpener?.(targetId) : undefined
    const openerWs = opener ? M.workspaceOfEntry(this.model, opener) : undefined
    if (opener && openerWs?.agent) {
      let entry!: Entry
      this.update((m) =>
        M.withWorkspace(m, openerWs.id, (ws) => ([ws, entry] = M.addEntry(ws, { url: tab.url, title: tab.title }, { afterId: opener }))[0])
      )
      this.map(entry.id, tab.id)
      const b = this.bindWindow(tab.windowId)
      if (tab.active && this.shows(b, entry.id)) this.setActive(tab.windowId, b, entry.id)
      else if (tab.active) this.reshow(tab.windowId)
      this.onAgentTab?.(entry.id, opener)
      this.queuePush()
      return
    }
    // A new tab of the user's own (Ctrl+T): as with New Tab, there's no tab
    // until the search opens one, so this one goes and the search opens.
    // (A window's only tab stays: something has to show.)
    if (tab.active && isNewTabPage(tab.url) && this.tabsIn(tab.windowId).length > 1) {
      // Back to the page the window showed first, then the search: switching
      // tabs gives the page the keyboard, which would take it from the
      // search. Then close the new tab: closing it while Chrome is still
      // making it crashes Webium.
      const back = this.bindWindow(tab.windowId).activeEntryId
      const rawBackTab = back ? this.tabOf.get(back) : undefined
      const backTab =
        rawBackTab !== undefined && this.tabWindow.get(rawBackTab) === tab.windowId
          ? rawBackTab
          : [...this.placeholders].find((t) => this.tabWindow.get(t) === tab.windowId && t !== tab.id)
      const reactivated =
        backTab !== undefined ? this.bridge!.call('activate', backTab).catch(this.quiet('activate')) : Promise.resolve()
      void reactivated.then(() => this.ui.openNewTabSearch(tab.windowId))
      setTimeout(() => {
        if (this.tabWindow.get(tab.id) === tab.windowId && this.tabsIn(tab.windowId).length > 1) {
          void this.closeTabs([tab.id]).catch(this.quiet('closeTabs'))
        }
      }, 500)
      return
    }
    // A tab the user or a page opened: a new entry in that window's workspace,
    // next to the tab that opened it.
    const entry = this.adoptTab(tab)
    if (tab.openerTabId === undefined && this.autoOrganize) this.freshTabs.add(entry.id)
    const b = this.bindWindow(tab.windowId)
    const next = this.splitNext
    if (next?.windowId === tab.windowId && Date.now() - next.at < 10_000) {
      this.splitNext = undefined
      this.editWorkspace(b, (ws) => M.createSplit(ws, [next.entryId, entry.id], 'vsep')[0])
      void this.showSplits(tab.windowId).catch(this.quiet('showSplits'))
    }
    if (tab.active && isNewTabPage(tab.url)) this.ui.focusUrlBar(tab.windowId)
    this.queuePush()
  }

  // Makes an existing Chrome tab an entry of its window's workspace.
  private adoptTab(tab: BridgeTab): Entry {
    const b = this.bindWindow(tab.windowId)
    const opener = tab.openerTabId !== undefined ? this.entryOf.get(tab.openerTabId) : undefined
    let entry!: Entry
    this.update((m) =>
      M.withWorkspace(m, b.workspaceId, (ws) => {
        ;[ws, entry] = M.addEntry(ws, { url: tab.url, title: tab.title }, { afterId: opener })
        return ws
      })
    )
    this.map(entry.id, tab.id)
    if (tab.active) this.setActive(tab.windowId, b, entry.id)
    return entry
  }

  private onTabRemoved(tabId: number, windowClosing: boolean): void {
    this.translation?.removed(tabId)
    const windowId = this.tabWindow.get(tabId)
    this.tabWindow.delete(tabId)
    this.placeholders.delete(tabId)
    this.shownAt.delete(tabId)
    this.audible.delete(tabId)
    this.painted.delete(tabId)
    this.stopLoading(tabId)
    this.dropPermissions(tabId)
    const entryId = this.entryOf.get(tabId)
    if (entryId) {
      this.unmap(entryId)
      this.freshTabs.delete(entryId)
    }
    if (this.closingByHost.delete(tabId) || !entryId) return this.queuePush()
    // Closing a window freezes its tabs; closing a tab closes its entry
    // (and the window moves on to the tab it was split with, if any). A
    // pinned tab or an Essential closed that way is only unloaded.
    if (!windowClosing) {
      const b = windowId !== undefined ? this.windows.get(windowId) : undefined
      const wasActive = b?.activeEntryId === entryId
      const siblings = this.splitMembers(entryId)
      if (!this.keptOnClose(entryId)) this.closeEntries([entryId])
      else this.backToPin(entryId)
      const emptyBlank = windowId !== undefined && this.blankOf(windowId)?.entries.length === 0
      if (windowId !== undefined && (wasActive || emptyBlank)) {
        void this.afterLoss(windowId, { prefer: siblings, lost: [entryId] }).catch(this.quiet('afterLoss'))
      }
    }
    this.queuePush()
  }

  private onTabUpdated(tab: BridgeTab): void {
    let viewChanged = false
    const wasAudible = this.audible.has(tab.id)
    if (tab.audible) this.audible.add(tab.id)
    else this.audible.delete(tab.id)
    if (wasAudible !== this.audible.has(tab.id)) viewChanged = true

    const wasLoading = this.loading.has(tab.id)
    // A page that has just finished loading gets its language looked at.
    if (tab.status === 'complete' && wasLoading) {
      void this.translation?.loaded(tab.id).catch(this.quiet('translateLoaded'))
    }
    if (tab.status === 'loading') this.startLoading(tab.id)
    else this.stopLoading(tab.id)
    if (wasLoading !== this.loading.has(tab.id)) viewChanged = true

    // Chrome's own pages run no content scripts to say they painted.
    if (tab.status === 'complete' && !this.painted.has(tab.id)) {
      this.painted.add(tab.id)
      viewChanged = true
    }
    if (tab.url) this.dropPermissions(tab.id, tab.url)
    const entryId = this.entryOf.get(tab.id)
    if (!entryId) {
      if (viewChanged) this.queuePush()
      return
    }
    const prev = this.entry(entryId)
    if (prev) {
      const url = tab.url || prev.url
      const title = tab.title || prev.title
      const sameOrigin = originOf(url) === originOf(prev.url)
      const favicon = tab.favIconUrl || (sameOrigin ? prev.favicon : undefined)
      // Backfill a pin's title/favicon once the pinned page itself finishes loading.
      let pin = prev.pin
      if (pin && M.samePage(url, pin.url)) {
        const nextPinTitle = !pin.title || pin.title === pin.url ? title : pin.title
        const nextPinFavicon = pin.favicon || favicon
        if (nextPinTitle !== pin.title || nextPinFavicon !== pin.favicon) {
          pin = { url: pin.url, title: nextPinTitle, ...(nextPinFavicon ? { favicon: nextPinFavicon } : {}) }
        }
      }
      if (url !== prev.url || title !== prev.title || favicon !== prev.favicon || pin !== prev.pin) {
        this.update((m) =>
          M.editEntry(m, entryId, (e) => ({
            ...e,
            url,
            title,
            favicon,
            ...(pin ? { pin } : {})
          }))
        )
        viewChanged = false
      }
    }
    if (viewChanged) this.queuePush()
    // A page opened in a new tab has loaded: give its title a moment to
    // settle, then file it.
    if (tab.status === 'complete' && sendableUrl(tab.url) && this.freshTabs.delete(entryId)) {
      setTimeout(() => {
        const ws = M.workspaceOfEntry(this.model, entryId)
        if (ws) void this.organize(ws.id, { entryId }).catch(this.quiet('organize'))
      }, 1500)
    }
  }

  private startLoading(tabId: number): void {
    this.loading.add(tabId)
    if (this.loadingChecks.has(tabId)) return
    const check = setInterval(() => {
      void this.bridge
        ?.call<BridgeTab | null>('get', tabId)
        .then((tab) => {
          if (!tab) {
            this.stopLoading(tabId)
            this.queuePush()
          } else if (tab.status !== 'loading') {
            this.onTabUpdated(tab)
          }
        })
        .catch(this.quiet('get'))
    }, 5000)
    this.loadingChecks.set(tabId, check)
  }

  private stopLoading(tabId: number): void {
    this.loading.delete(tabId)
    clearInterval(this.loadingChecks.get(tabId))
    this.loadingChecks.delete(tabId)
  }

  private onTabActivated(tabId: number, windowId: number): void {
    const entryId = this.entryOf.get(tabId)
    const b = this.windows.get(windowId)
    if (!entryId || !b) return
    if (!this.shows(b, entryId)) {
      // A hidden workspace's page came forward on its own (e.g. window.focus()).
      this.reshow(windowId)
      return
    }
    if (b.activeEntryId === entryId) return
    this.setActive(windowId, b, entryId)
    this.queuePush()
  }

  // ---- The UI's side ----

  async command(windowId: number, c: HostCommand): Promise<void> {
    const b = this.bindWindow(windowId)
    if (c.type !== 'hello') this.userActed = true
    // A blank window has no pins, Essentials or folders.
    if (this.blankOf(windowId) && BLANK_REFUSES.has(c.type)) return
    if (c.type === 'moveEntry' && c.section !== 'tabs' && this.blankOf(windowId)) return
    if (this.blankOf(windowId)?.private && PRIVATE_REFUSES.has(c.type)) return
    switch (c.type) {
      case 'hello':
        this.uiReady.add(windowId)
        this.push(windowId)
        return this.finishStartup(windowId)
      case 'activate':
        return this.activateIn(windowId, c.entryId)
      case 'listTabs':
        return this.ui.tabList(windowId, this.tabList(b))
      case 'goTo':
        return this.goTo(windowId, c.entryId)
      case 'listKeys': {
        const keys = await this.bridge?.call<{ name: string; shortcut: string }[]>('commands').catch((e: unknown) => void this.log('commands', e))
        return this.ui.keyList(windowId, keys ?? [])
      }
      case 'close':
        // A pinned tab or an Essential only unloads (unpin it to close it),
        // and goes back to its own page, as in Zen.
        if (this.keptOnClose(c.entryId)) {
          const members = this.splitMembers(c.entryId)
          await this.unloadByUser(members)
          return members.forEach((id) => this.backToPin(id))
        }
        return this.closeEntriesEverywhere([c.entryId])
      case 'unload':
        // A split unloads whole, as in Zen.
        return this.unloadByUser(this.splitMembers(c.entryId))
      case 'clearTabs': {
        const ws = M.getWorkspace(this.model, b.workspaceId)
        return this.closeEntriesEverywhere(ws.entries.filter((e) => !e.pinned).map((e) => e.id))
      }
      case 'organize':
        return this.organize(b.workspaceId, 'button')
      case 'newTab':
        return this.newTab(windowId)
      case 'setPinned': {
        const found = M.findEntry(this.model, c.entryId)
        if (!found) return
        if (!found.workspace) return this.moveEntry(windowId, c.entryId, { section: c.pinned ? 'pinned' : 'tabs' })
        // A split's tabs are pinned and unpinned together.
        return this.editWorkspace(b, (ws) => M.setPinned(ws, c.entryId, c.pinned))
      }
      case 'resetPin':
        return this.resetPin(windowId, c.entryId, !!c.separate)
      case 'replacePin':
        return this.update((m) =>
          M.editEntry(m, c.entryId, (e) =>
            e.pin && M.pinnable(e.url) ? { ...e, pin: { url: e.url, title: e.title, ...(e.favicon ? { favicon: e.favicon } : {}) } } : e
          )
        )
      case 'setEssential':
        return this.moveEntry(windowId, c.entryId, { section: c.essential ? 'essentials' : 'tabs' })
      case 'newFolder':
        return this.editWorkspace(b, (ws) => M.createGroup(ws, M.splitMembers(ws, c.entryId))[0])
      case 'toggleFolder':
        return this.editWorkspace(b, (ws) => {
          const g = ws.groups.find((x) => x.id === c.groupId)
          return g ? M.updateGroup(ws, g.id, { collapsed: !g.collapsed }) : ws
        })
      case 'ungroup':
        return this.editWorkspace(b, (ws) => M.ungroup(ws, c.groupId))
      case 'renameFolder':
        return this.editWorkspace(b, (ws) => M.updateGroup(ws, c.groupId, { title: c.title }))
      case 'deleteFolder': {
        // Closing its last tab removes the folder (normalize drops empty ones).
        const ws = M.getWorkspace(this.model, b.workspaceId)
        const ids = M.groupEntryIds(ws, c.groupId)
        if (!ids.length) return this.editWorkspace(b, (w) => M.ungroup(w, c.groupId))
        return this.closeEntriesEverywhere(ids)
      }
      case 'setFolderPinned':
        return this.editWorkspace(b, (ws) => M.setGroupPinned(ws, c.groupId, c.pinned))
      case 'moveEntry': {
        if (c.beforeId === c.entryId) return
        // Dragged out of its split in the sidebar: it leaves the split atomically.
        this.update((m) => {
          const ws = M.workspaceOfEntry(m, c.entryId)
          const unsplit = ws ? M.withWorkspace(m, ws.id, (w) => M.unsplitEntry(w, c.entryId)) : m
          return M.moveTo(unsplit, c.entryId, b.workspaceId, { section: c.section, beforeId: c.beforeId, groupId: c.groupId })
        })
        return this.settle(c.entryId)
      }
      case 'split':
        this.editWorkspace(b, (ws) => M.createSplit(ws, c.entryIds, c.layout)[0])
        return this.showSplits(windowId)
      case 'splitBeside':
        this.editWorkspace(b, (ws) => M.splitBeside(ws, c.entryId, c.targetId, c.side))
        // The dropped tab is the one the user wants to look at.
        return this.activateIn(windowId, c.entryId)
      case 'swapPanes':
        return this.editWorkspace(b, (ws) => M.swapSplitPanes(ws, c.entryId, c.otherId))
      case 'unsplit':
        this.editWorkspace(b, (ws) => M.unsplitEntry(ws, c.entryId))
        return this.activateIn(windowId, c.entryId)
      case 'splitNextTab':
        this.splitNext = { windowId, entryId: c.entryId, at: Date.now() }
        return
      case 'unsplitAll':
        return this.editWorkspace(b, (ws) => M.removeSplit(ws, c.splitId))
      case 'setSplitLayout':
        return this.editWorkspace(b, (ws) => M.setSplitLayout(ws, c.splitId, c.layout))
      case 'moveToWorkspace': {
        if (!M.userWorkspaces(this.model).some((w) => w.id === c.workspaceId)) return
        // Out of a blank window: its page is put away first (Chrome keeps it
        // whole, for the workspace to reopen), as the window may close.
        if (M.workspaceOfEntry(this.model, c.entryId)?.blank) await this.unload([c.entryId])
        this.update((m) => M.sendToWorkspace(m, c.entryId, c.workspaceId))
        return this.settle(c.entryId)
      }
      case 'moveWorkspace':
        this.update((m) => M.placeWorkspace(m, c.workspaceId, c.beforeId))
        return
      case 'moveFolder':
        return this.editWorkspace(b, (ws) => M.placeGroup(ws, c.groupId, c.beforeId, c.pinned))
      case 'switchWorkspace':
        return this.switchWorkspace(windowId, c.workspaceId)
      case 'newWorkspace': {
        let id!: string
        this.update((m) => ([m, id] = M.createWorkspace(m, c.name, c.color, c.icon))[0])
        return this.blankOf(windowId) ? this.moveWindowTo(windowId, id) : this.switchWorkspace(windowId, id)
      }
      case 'newWindow':
        return void (await this.bridge?.call('userWindow').catch((e: unknown) => this.log('new window', e)))
      case 'newBlankWindow':
        return void (await this.bridge?.call('newWindow', { url: NEW_TAB_URL }).catch((e: unknown) => this.log('new window', e)))
      case 'newPrivateWindow':
        return void (await this.bridge?.call('newWindow', { url: NEW_TAB_URL, incognito: true }).catch((e: unknown) => this.log('new window', e)))
      case 'tearOff':
        return this.tearOff(windowId, c.entryId, c.x, c.y)
      case 'moveWindowTo':
        return this.moveWindowTo(windowId, c.workspaceId)
      case 'editWorkspace':
        this.update((m) => M.editWorkspace(m, c.workspaceId, { name: c.name, color: c.color, icon: c.icon }))
        return
      case 'answerPermission':
        return this.answerPermission(c.id, c.decision)
      case 'deleteWorkspace':
        return this.deleteWorkspace(c.workspaceId)
      case 'setSettings': {
        const changed = this.settings?.update(c.settings) ?? {}
        if (changed.syncTabs) this.sync?.setScope({ unpinnedTabs: changed.syncTabs === 'all' })
        return this.pushAll()
      }
      case 'syncSetup':
        return this.sync?.setup(c.server, c.invite)
      case 'syncJoin':
        return this.sync?.join(c.code)
      case 'syncOff':
        return this.sync?.off()
      case 'setWorkersAi':
        return this.workersAi?.set(c.accountId, c.token)
      case 'clearWorkersAi':
        return this.workersAi?.clear()
      case 'pinchZoom': {
        const tabId = b.activeEntryId ? this.tabOf.get(b.activeEntryId) : undefined
        if (tabId === undefined || !(c.by > 0)) return
        return void (await this.bridge?.call('pinchZoom', { tabId, by: c.by }).catch((e: unknown) => this.log('pinchZoom', e)))
      }
      case 'translate': {
        const tabId = b.activeEntryId ? this.tabOf.get(b.activeEntryId) : undefined
        return tabId === undefined ? undefined : this.translation?.toggle(tabId)
      }
      case 'storeInspect':
        return this.extensions?.inspect(c.id)
      case 'storeInstall':
        return this.extensions?.install(c.id)
      case 'storeCancel':
        return this.extensions?.cancel(c.id)
      case 'storeRemove':
        return this.extensions?.remove(c.id)
      case 'download':
        return void (await this.bridge?.call('downloadAction', { id: c.id, action: c.action }).catch((e: unknown) => this.log('download', e)))
      case 'clearDownloads':
        return void (await this.bridge?.call('clearDownloads').catch(this.quiet('clearDownloads')))
      case 'claimKeyboard':
        return this.ui.click(windowId, c.x, c.y)
      case 'unzoomUi':
        return this.ui.unzoom(windowId)
      case 'suggest':
        // An empty URL bar gets the most frecent pages.
        return this.ui.suggestions(windowId, c.input, c.input.trim() ? this.history.suggest(c.input) : this.history.recent())
      case 'open':
        return this.open(windowId, c.url, c.newTab)
      case 'forgetUrl':
        this.history.remove([c.url])
        return void (await this.bridge?.call('forgetUrl', c.url).catch(this.quiet('forgetUrl')))
      case 'installUpdate':
        return this.updates?.install()
      case 'restartForUpdate':
        return this.restart?.()
      case 'dismissUpdate':
        this.dismissedUpdate = this.updates?.status().version
        return this.pushAll()
      case 'checkUpdates':
        return this.updates?.check()
      case 'debugSave':
        return this.saveDebugPacket()
      case 'debugReveal':
        if (this.debugStatus.saved) this.debug?.reveal(this.debugStatus.saved.path)
        return
      case 'siteInfo':
      case 'setSiteSetting':
      case 'setKeptPermission':
      case 'toggleBookmark':
      case 'screenshot':
      case 'reader':
      case 'clearSiteData':
      case 'zoom':
      case 'print':
        return this.sitePanel(windowId, b, c)
    }
  }

  // ---- Blank windows (Zen's) ----

  // The blank workspace of a window, if it's a blank window.
  private blankOf(windowId: number): Workspace | undefined {
    const id = this.windows.get(windowId)?.workspaceId
    return id ? this.blankWs(id) : undefined
  }

  private blankWs(workspaceId: string): Workspace | undefined {
    const ws = this.model.workspaces.find((w) => w.id === workspaceId)
    return ws?.blank ? ws : undefined
  }

  // Makes a window blank (once): a workspace of its own, empty so far.
  private makeBlank(windowId: number): string {
    this.freshWindows.delete(windowId)
    const had = this.blankOf(windowId)
    if (had) return had.id
    let id!: string
    this.update((m) => ([m, id] = M.createBlankWorkspace(m, this.incognito.has(windowId)))[0])
    const b = this.bindWindow(windowId)
    b.workspaceId = id
    b.activeEntryId = undefined
    return id
  }

  // Closes a blank window whose last tab went, as Zen does.
  private async closeBlank(windowId: number): Promise<void> {
    if (this.closingWindows.has(windowId)) return
    this.closingWindows.add(windowId)
    this.tabsIn(windowId).forEach((t) => this.closingByHost.add(t))
    await this.bridge?.call('closeWindow', windowId).catch((e: unknown) => this.log('close window', e))
  }

  // A tab dragged off its window (or "Move to new window"): a blank window
  // of its own at the drop point, which its page moves into. Dropped on
  // another of Grove's windows, it joins that window instead.
  private async tearOff(windowId: number, entryId: string, x?: number, y?: number): Promise<void> {
    const found = M.findEntry(this.model, entryId)
    const bridge = this.bridge
    // The Essentials stay.
    if (!found?.workspace || !bridge) return
    const at = x !== undefined && y !== undefined ? { left: x - 120, top: y - 16 } : {}
    if (at.left !== undefined && windowsHavePlaces()) {
      const under = await bridge.call<number | null>('windowAt', { x, y, except: windowId }).catch(this.quiet('windowAt', null))
      // (Private tabs only go to private windows, and others never there.)
      if (under !== null && this.windows.has(under) && this.incognito.has(under) === this.incognito.has(windowId)) {
        return this.moveToWindow(entryId, under)
      }
    }
    // A blank window's only tab is in a window of its own already.
    if (found.workspace.blank && found.workspace.entries.length === 1) return
    const tabId = this.tabOf.get(entryId)
    let created: number | undefined
    if (tabId !== undefined) {
      await this.keepWindowOpen(this.tabWindow.get(tabId)!, [tabId])
      created = await bridge.call<number>('newWindow', { tabId, ...at }).catch((e: unknown) => void this.log('tear off', e))
      if (created !== undefined) this.tabWindow.set(tabId, created)
    } else {
      // Not open: it opens in the new window.
      const requestId = `r${this.nextRequest++}`
      this.requests.set(requestId, { entryId })
      created = await bridge
        .call<number>('newWindow', { url: found.entry.url || NEW_TAB_URL, requestId, incognito: this.incognito.has(windowId), ...at })
        .catch((e: unknown) => void this.log('tear off', e))
      if (created === undefined) this.requests.delete(requestId)
    }
    if (created === undefined) return
    if (this.incognito.has(windowId)) this.incognito.add(created)
    const blankId = this.makeBlank(created)
    const left = this.windowsShowing(entryId, created)
    this.update((m) => M.moveTo(this.unsplit(m, entryId), entryId, blankId, { section: 'tabs' }))
    this.setActive(created, this.windows.get(created)!, entryId)
    await this.moveOn(left, entryId)
    this.pushAll()
  }

  // An entry joins another window (dropped on it): that window's
  // workspace, and its page moves there.
  private async moveToWindow(entryId: string, windowId: number): Promise<void> {
    const b = this.windows.get(windowId)!
    if (!this.shows(b, entryId)) {
      this.update((m) => M.moveTo(this.unsplit(m, entryId), entryId, b.workspaceId, { section: 'tabs' }))
    }
    const left = this.windowsShowing(entryId, windowId)
    // They give the page up rather than keep it, paused.
    for (const w of left) this.windows.get(w)!.activeEntryId = undefined
    await this.activateIn(windowId, entryId)
    await this.moveOn(left, entryId)
    await this.bridge?.call('focusWindow', windowId).catch(this.quiet('focusWindow'))
    this.pushAll()
  }

  // Zen's "Move To": a blank window's tabs join a workspace, in a window
  // that shows it (one on it already, else another window, which switches
  // to it), and the blank window closes. With no other window, this one
  // turns into one on the workspace.
  private async moveWindowTo(windowId: number, workspaceId: string): Promise<void> {
    const blank = this.blankOf(windowId)
    if (!blank || !M.userWorkspaces(this.model).some((w) => w.id === workspaceId)) return
    const b = this.windows.get(windowId)!
    const active = b.activeEntryId
    const ids = blank.entries.map((e) => e.id)
    this.update((m) => ids.reduce((next, id) => M.transferEntry(next, id, blank.id, workspaceId), m))
    const others = [...this.windows].filter(([w]) => w !== windowId && !this.blankOf(w) && !this.closingWindows.has(w))
    const target = (others.find(([, x]) => x.workspaceId === workspaceId) ?? others[0])?.[0]
    if (target === undefined) {
      b.workspaceId = workspaceId
      this.update((m) => ({ ...M.deleteWorkspace(m, blank.id), lastActiveWorkspaceId: workspaceId }))
      if (active) this.setActive(windowId, b, active)
      return this.queuePush()
    }
    // The other pages go over in the background; the one shown, last.
    for (const id of ids) {
      const t = this.tabOf.get(id)
      if (id === active || t === undefined || this.tabWindow.get(t) !== windowId) continue
      await this.keepWindowOpen(windowId, [t])
      const ok = await this.bridge!
        .call('move', { tabId: t, windowId: target, active: false })
        .then(() => true)
        .catch((e: unknown) => {
          this.log('move', e)
          return false
        })
      if (ok) this.tabWindow.set(t, target)
    }
    b.activeEntryId = undefined
    await this.switchWorkspace(target, workspaceId)
    if (active) await this.activateIn(target, active)
    await this.closeBlank(windowId)
    await this.bridge!.call('focusWindow', target).catch(this.quiet('focusWindow'))
    this.queuePush()
  }

  // The windows other than `except` that show an entry.
  private windowsShowing(entryId: string, except: number): number[] {
    return [...this.windows].filter(([w, b]) => w !== except && b.activeEntryId === entryId).map(([w]) => w)
  }

  // Windows that showed an entry now gone from them show another one.
  private async moveOn(windowIds: number[], entryId: string): Promise<void> {
    for (const w of windowIds) {
      await this.afterLoss(w, { lost: [entryId] })
      if (this.windows.has(w) && !this.closingWindows.has(w) && !this.windows.get(w)!.activeEntryId) await this.showActive(w)
    }
  }

  // The model with an entry out of its split.
  private unsplit(m: Model, entryId: string): Model {
    const ws = M.workspaceOfEntry(m, entryId)
    return ws ? M.withWorkspace(m, ws.id, (w) => M.unsplitEntry(w, entryId)) : m
  }

  // ---- The site panel ----

  private async sitePanel(windowId: number, b: Binding, c: HostCommand): Promise<void> {
    const entry = b.activeEntryId ? this.entry(b.activeEntryId) : undefined
    const tabId = b.activeEntryId ? this.tabOf.get(b.activeEntryId) : undefined
    if (!entry || !this.bridge) return
    const url = entry.url
    const origin = originOf(url) ?? ''
    let notice: string | undefined
    try {
      switch (c.type) {
        case 'setSiteSetting':
          await this.bridge.call('setSiteSetting', { origin, name: c.name, setting: c.setting, incognito: this.incognito.has(windowId) })
          break
        case 'setKeptPermission':
          if (this.incognito.has(windowId)) break
          await this.sitePermissions?.set(origin, c.kind, c.setting)
          break
        case 'toggleBookmark':
          await this.bridge.call('toggleBookmark', { url, title: entry.title })
          break
        case 'screenshot':
          await this.bridge.call('screenshot', { windowId, title: entry.title })
          break
        case 'reader': {
          if (tabId === undefined) break
          const on = await this.bridge.call<boolean | null>('reader', tabId)
          if (on === null) notice = 'This page has no article to show in reader view.'
          break
        }
        case 'clearSiteData':
          // A private window's sites keep nothing past it anyway.
          if (this.incognito.has(windowId)) break
          await this.bridge.call('clearSiteData', { origin, tabId })
          break
        case 'zoom':
          if (tabId !== undefined) await this.bridge.call('zoom', { tabId, step: c.step })
          break
        case 'print':
          if (tabId !== undefined) await this.bridge.call('print', tabId)
          break
      }
    } catch (e) {
      notice = (e as Error).message
      this.log('site panel', c.type, notice)
    }
    const info = await this.bridge
      .call<{ settings: SiteInfo['settings']; bookmarked: boolean; reader: boolean; zoom: number }>('siteInfo', { origin, url, tabId, incognito: this.incognito.has(windowId) })
      .catch(this.quiet('siteInfo', ({ settings: [], bookmarked: false, reader: false, zoom: 1 })))
    this.siteInfos.set(windowId, {
      url,
      origin,
      settings: info.settings,
      // (Grove keeps permissions for the user's own profile, not private
      // windows'.)
      kept: this.incognito.has(windowId) ? [] : (this.sitePermissions?.forOrigin(origin) ?? []),
      bookmarked: info.bookmarked,
      reader: info.reader,
      zoom: info.zoom,
      notice
    })
    this.push(windowId)
  }

  private async saveDebugPacket(): Promise<void> {
    if (!this.debug || this.debugStatus.saving) return
    this.debugStatus = { ...this.debugStatus, saving: true, error: undefined }
    this.pushAll()
    try {
      const path = await this.debug.save()
      this.debugStatus = { saving: false, saved: { path, at: Date.now() } }
    } catch (e) {
      this.debugStatus = { ...this.debugStatus, saving: false, error: (e as Error).message }
    }
    this.pushAll()
  }

  // The panel's view, while it's still about the window's page.
  private siteIn(windowId: number, b: Binding): SiteInfo | undefined {
    const info = this.siteInfos.get(windowId)
    const entry = b.activeEntryId ? this.entry(b.activeEntryId) : undefined
    return info && entry?.url === info.url ? info : undefined
  }

  // Opens a URL bar suggestion of Grove's own: in the window's tab, or in a
  // new tab next to the others, as New Tab's search does.
  private async open(windowId: number, url: string, newTab: boolean): Promise<void> {
    if (!this.bridge) return
    const b = this.bindWindow(windowId)
    if (!newTab && b.activeEntryId) {
      let tabId = this.tabOf.get(b.activeEntryId)
      if (tabId === undefined || this.tabWindow.get(tabId) !== windowId) {
        await this.activateIn(windowId, b.activeEntryId)
        tabId = this.tabOf.get(b.activeEntryId)
      }
      if (tabId !== undefined && this.tabWindow.get(tabId) === windowId) {
        await this.bridge.call('navigate', { tabId, url })
        return
      }
    }
    let entry!: Entry
    this.update((m) => M.withWorkspace(m, b.workspaceId, (ws) => ([ws, entry] = M.addEntry(ws, { url, title: url }))[0]))
    this.setActive(windowId, b, entry.id)
    const next = this.splitNext
    let split = false
    if (next?.windowId === windowId && Date.now() - next.at < 10_000) {
      this.splitNext = undefined
      this.editWorkspace(b, (ws) => M.createSplit(ws, [next.entryId, entry.id], 'vsep')[0])
      split = true
    }
    await this.createTab(windowId, url, entry.id)
    if (split) await this.showSplits(windowId)
    await this.dropPlaceholders(windowId)
    this.queuePush()
  }

  private editWorkspace(b: Binding, fn: (ws: Workspace) => Workspace): void {
    this.update((m) => M.withWorkspace(m, b.workspaceId, fn))
  }

  private async moveEntry(windowId: number, entryId: string, drop: M.SectionDrop): Promise<void> {
    const b = this.bindWindow(windowId)
    this.update((m) => M.moveTo(m, entryId, b.workspaceId, drop))
    await this.settle(entryId)
  }

  // After an entry changed workspace: windows on another workspace that
  // were showing it move on, and if no window shows its new workspace, its
  // page is unloaded (workspaces no window shows keep no pages).
  // `strayed`: the page is in a window that doesn't show its workspace,
  // so it's unloaded even if another window shows that workspace.
  private async settle(entryId: string, strayed = false): Promise<void> {
    const found = M.findEntry(this.model, entryId)
    if (!found?.workspace) return this.pushAll()
    const home = found.workspace.id
    for (const [windowId, b] of this.windows) {
      if (b.activeEntryId !== entryId || b.workspaceId === home) continue
      await this.afterLoss(windowId)
      if (!b.activeEntryId) await this.showActive(windowId)
    }
    if (strayed || ![...this.windows.values()].some((b) => b.workspaceId === home)) await this.unload([entryId])
    this.pushAll()
  }

  // Windows on the workspace move to a neighbor first, which unloads it.
  private async deleteWorkspace(workspaceId: string): Promise<void> {
    const ws = this.model.workspaces.find((w) => w.id === workspaceId)
    if (!ws || ws.blank || ws.agent) return
    const own = M.userWorkspaces(this.model)
    if (own.length <= 1) return
    const idx = own.findIndex((w) => w.id === workspaceId)
    const next = own[(idx - 1 + own.length) % own.length].id
    for (const [windowId, b] of this.windows) {
      if (b.workspaceId === workspaceId) await this.switchWorkspace(windowId, next)
    }
    await this.unloadIfHidden(workspaceId)
    this.update((m) => M.deleteWorkspace(m, workspaceId))
    this.queuePush()
  }

  // Shows an entry in a window: activates its tab here, moves the live page
  // over from another window, or opens a frozen entry.
  async activateIn(windowId: number, entryId: string): Promise<void> {
    const b = this.bindWindow(windowId)
    if (!this.shows(b, entryId) || this.closingWindows.has(windowId)) return
    const gen = (this.windowGen.get(windowId) ?? 0) + 1
    this.windowGen.set(windowId, gen)
    this.setActive(windowId, b, entryId)
    this.queuePush()
    const prev = this.pendingTabs.get(entryId)
    const run = (async () => {
      if (prev) await prev.catch(() => {})
      if (this.closingWindows.has(windowId) || this.windowGen.get(windowId) !== gen) return
      this.activating.add(entryId)
      try {
        await this.showIn(windowId, b, entryId, gen)
      } finally {
        this.activating.delete(entryId)
        this.queueReclaim()
      }
    })()
    this.pendingTabs.set(entryId, run)
    try {
      await run
    } finally {
      if (this.pendingTabs.get(entryId) === run) this.pendingTabs.delete(entryId)
    }
  }

  private async showIn(windowId: number, b: Binding, entryId: string, gen: number): Promise<void> {
    const bridge = this.bridge
    if (!bridge) return
    const tabId = this.tabOf.get(entryId)
    if (tabId !== undefined) {
      const from = this.tabWindow.get(tabId)
      if (from === windowId) {
        await bridge.call('activate', tabId)
      } else if (from !== undefined) {
        // The window giving the page up keeps the entry selected, paused.
        const src = this.windows.get(from)
        if (src?.activeEntryId === entryId) await this.pause(from, entryId)
        else await this.keepWindowOpen(from, [tabId])
        if (this.windowGen.get(windowId) !== gen) return
        await bridge.call('move', { tabId, windowId })
        this.tabWindow.set(tabId, windowId)
      }
    } else {
      const entry = this.entry(entryId)
      if (!entry) return
      const active = this.windowGen.get(windowId) === gen
      if (!(await this.restore(windowId, entryId))) {
        await this.createTab(windowId, entry.url || NEW_TAB_URL, entryId, { active })
      }
      if (this.windowGen.get(windowId) !== gen) return
    }
    await this.showSplit(windowId)
    await this.dropPlaceholders(windowId)
    this.queuePush()
  }

  // A window showing a split has every one of its pages: the others are
  // moved over from other windows or reopened, in the background, and the
  // window's own tab stays active.
  private async showSplit(windowId: number, claimedSplits?: Set<string>): Promise<void> {
    const b = this.windows.get(windowId)
    const active = b?.activeEntryId
    if (!b || !active || !this.bridge) return
    const ws = this.model.workspaces.find((w) => w.id === b.workspaceId)
    const split = ws ? M.splitOf(ws, active) : undefined
    if (split && claimedSplits) {
      if (claimedSplits.has(split.id)) return
      claimedSplits.add(split.id)
    }
    const others = this.splitMembers(active).filter((id) => id !== active)
    if (!others.length) return
    const bridge = this.bridge
    let activated = false
    for (const id of others) {
      const tabId = this.tabOf.get(id)
      if (tabId !== undefined) {
        const from = this.tabWindow.get(tabId)
        if (from === undefined || from === windowId) continue
        const src = this.windows.get(from)
        if (src?.activeEntryId === id) await this.pause(from, id)
        else await this.keepWindowOpen(from, [tabId])
        await bridge.call('move', { tabId, windowId, active: false })
        this.tabWindow.set(tabId, windowId)
      } else {
        const entry = this.entry(id)
        if (!entry) continue
        if (await this.restore(windowId, id)) activated = true
        else await this.createTab(windowId, entry.url || NEW_TAB_URL, id, { active: false })
      }
    }
    // Restoring a page makes it active; the window's own tab comes back.
    const own = this.tabOf.get(active)
    if (activated && b.activeEntryId === active && own !== undefined) await bridge.call('activate', own).catch(this.quiet('activate'))
    this.queueOrder()
  }

  // After splits changed: every window showing one has all its pages.
  // Visit `preferWindowId` first so two windows on the same split never steal panes in a loop.
  private async showSplits(preferWindowId?: number): Promise<void> {
    const claimed = new Set<string>()
    const ids = [...this.windows.keys()]
    if (preferWindowId !== undefined && this.windows.has(preferWindowId)) {
      ids.splice(ids.indexOf(preferWindowId), 1)
      ids.unshift(preferWindowId)
    }
    for (const windowId of ids) await this.showSplit(windowId, claimed)
    this.queuePush()
  }

  // An unloaded pin or Essential goes back to its own page: selecting it
  // opens that, not the page it was on (whose session is let go).
  private backToPin(entryId: string): void {
    const pin = this.entry(entryId)?.pin
    if (!pin || this.tabOf.has(entryId)) return
    this.sessions.delete(entryId)
    this.snapshots.delete(entryId)
    this.update((m) =>
      M.editEntry(m, entryId, (e) => ({ ...e, url: pin.url, title: pin.title, favicon: pin.favicon, history: [], historyIndex: -1 }))
    )
  }

  // Zen's reset button on a pin that went elsewhere: the tab goes back to
  // the pin's own page. With `separate` (Ctrl+click), the page it was on
  // stays open as a tab of its own, below the pins, and the pin reopens
  // fresh at its page.
  private async resetPin(windowId: number, entryId: string, separate: boolean): Promise<void> {
    const found = M.findEntry(this.model, entryId)
    const pin = found?.entry.pin
    if (!found || !pin) return
    const tabId = this.tabOf.get(entryId)
    const targetWsId = found.workspace?.id ?? (!this.blankOf(windowId) ? this.bindWindow(windowId).workspaceId : undefined)
    if (separate && targetWsId && tabId !== undefined && !M.samePage(found.entry.url, pin.url)) {
      const { url, title, favicon } = found.entry
      let fresh: Entry | undefined
      this.update((m) =>
        M.withWorkspace(m, targetWsId, (ws) => {
          const pins = ws.entries.filter((e) => e.pinned).length
          ;[ws, fresh] = M.addEntry(ws, { url, title, favicon }, { index: pins })
          return ws
        })
      )
      // The open page is the new tab's now; the pin has none.
      this.unmap(entryId)
      this.map(fresh!.id, tabId)
      // If another window held this tab active, switch its binding to `fresh`.
      const tabWin = this.tabWindow.get(tabId)
      if (tabWin !== undefined && tabWin !== windowId) {
        const other = this.windows.get(tabWin)
        if (other?.activeEntryId === entryId && other.workspaceId === targetWsId) other.activeEntryId = fresh!.id
      }
      this.backToPin(entryId)
      this.queueOrder()
    } else if (tabId !== undefined) {
      this.update((m) => M.editEntry(m, entryId, (e) => ({ ...e, url: pin.url, title: pin.title, favicon: pin.favicon })))
      await this.bridge?.call('navigate', { tabId, url: pin.url }).catch((e: unknown) => this.log('reset pin', e))
    } else this.backToPin(entryId)
    await this.activateIn(windowId, entryId)
  }

  // Whether closing the entry's tab keeps the entry, unloaded: a pin or an
  // Essential (not in a private window, whose tabs Grove doesn't unload).
  private keptOnClose(entryId: string): boolean {
    const found = M.findEntry(this.model, entryId)
    if (!found || found.workspace?.blank) return false
    return !found.workspace || found.entry.pinned === true
  }

  // The entries split with `entryId` (itself included), or just it.
  private splitMembers(entryId: string): string[] {
    const ws = M.workspaceOfEntry(this.model, entryId)
    return ws ? M.splitMembers(ws, entryId) : [entryId]
  }

  // What a window shows: its entry first, then the entries split with it.
  private shownBy(b: Binding): string[] {
    const active = b.activeEntryId
    return active ? [active, ...this.splitMembers(active).filter((id) => id !== active)] : []
  }

  // Re-reads every window's tab order (after tabs came, went or moved).
  private queueOrder(): void {
    if (this.orderQueued || !this.bridge) return
    this.orderQueued = setTimeout(() => {
      this.orderQueued = undefined
      void this.bridge!
        .call<Record<string, number[]>>('order')
        .then((order) => {
          this.tabIndex.clear()
          for (const tabs of Object.values(order)) tabs.forEach((t, i) => this.tabIndex.set(t, i))
          this.queuePush()
        })
        .catch(this.quiet('order'))
    }, 30)
  }

  private async newTab(windowId: number): Promise<void> {
    const b = this.bindWindow(windowId)
    let entry!: Entry
    this.update((m) =>
      M.withWorkspace(m, b.workspaceId, (ws) => ([ws, entry] = M.addEntry(ws, { url: NEW_TAB_URL, title: 'New Tab' }))[0])
    )
    this.setActive(windowId, b, entry.id)
    await this.createTab(windowId, NEW_TAB_URL, entry.id)
    // Chrome has made the new tab active (and given its page the keyboard):
    // open the URL bar, as Zen does for a new tab.
    this.ui.focusUrlBar(windowId)
    await this.dropPlaceholders(windowId)
    this.pushAll()
  }

  private async closeEntriesEverywhere(entryIds: string[]): Promise<void> {
    if (!entryIds.length) return
    const ids = new Set(entryIds)
    const affected = [...this.windows].filter(([, b]) => b.activeEntryId && ids.has(b.activeEntryId)).map(([id]) => id)
    const siblings = new Map(affected.map((w) => [w, this.shownBy(this.windows.get(w)!)]))
    const tabs = entryIds.map((id) => this.tabOf.get(id)).filter((t) => t !== undefined)
    entryIds.forEach((id) => this.unmap(id))
    this.closeEntries(entryIds)
    const byWindow = new Map<number, number[]>()
    for (const t of tabs) {
      const w = this.tabWindow.get(t)
      if (w !== undefined) byWindow.set(w, [...(byWindow.get(w) ?? []), t])
    }
    for (const [windowId, windowTabs] of byWindow) {
      if (this.blankOf(windowId)?.entries.length === 0) await this.closeBlank(windowId)
      else await this.keepWindowOpen(windowId, windowTabs)
    }
    await this.closeTabs(tabs.filter((t) => !this.closingWindows.has(this.tabWindow.get(t)!)))
    for (const w of affected) await this.afterLoss(w, { prefer: siblings.get(w), lost: entryIds })
    this.queuePush()
  }

  // The tab search's tabs: the Essentials, and every workspace's (the
  // window's own first); a blank window's are its own only. Agents' and
  // other blank windows' tabs aren't the user's to go to.
  private tabList(b: Binding): TabListItem[] {
    const item = (e: Entry, ws?: Workspace): TabListItem => ({
      id: e.id,
      title: e.title || e.url,
      url: e.url,
      favicon: e.favicon,
      faviconData: this.tabOf.has(e.id) ? undefined : this.favicons?.get(e.url, e.favicon),
      workspaceId: ws?.id,
      workspace: ws?.name,
      pinned: e.pinned,
      live: this.tabOf.has(e.id),
      lastActive: e.lastActive
    })
    const own = M.getWorkspace(this.model, b.workspaceId)
    if (own.blank) return own.entries.map((e) => item(e, own))
    const others = M.realWorkspaces(this.model).filter((w) => w.id !== own.id && !w.agent)
    return [
      ...this.model.essentials.map((e) => item(e)),
      ...[own, ...others].flatMap((ws) => ws.entries.map((e) => item(e, ws)))
    ]
  }

  // Goes to a tab the tab search picked: in its workspace, which the window
  // switches to first if it shows another.
  private async goTo(windowId: number, entryId: string): Promise<void> {
    const b = this.bindWindow(windowId)
    const ws = M.workspaceOfEntry(this.model, entryId)
    if (ws && ws.id !== b.workspaceId) {
      if (ws.blank || ws.agent || this.blankWs(b.workspaceId)) return
      this.update((m) => M.withWorkspace(m, ws.id, (w) => ({ ...w, activeEntryId: entryId })))
      return this.switchWorkspace(windowId, ws.id)
    }
    return this.activateIn(windowId, entryId)
  }

  private async switchWorkspace(windowId: number, workspaceId: string): Promise<void> {
    const b = this.bindWindow(windowId)
    if (b.workspaceId === workspaceId) return
    const ws = M.getWorkspace(this.model, workspaceId)
    b.workspaceId = workspaceId
    b.activeEntryId = ws.activeEntryId ?? M.mostRecent(ws.entries)?.id
    this.update((m) => ({ ...m, lastActiveWorkspaceId: workspaceId }))
    this.queuePush()
    await this.showActive(windowId)
    this.queuePush()
  }

  // ---- Agents (host/agents.ts) ----

  // Opens a page for an agent: a new entry in the Agents workspace (made
  // the first time), its tab in the background of a window. Returns the
  // entry's id.
  async agentOpen(url: string): Promise<string> {
    if (!this.bridge) throw new Error('Grove is still starting')
    await this.started()
    let wsId = this.model.workspaces.find((w) => w.agent)?.id
    if (!wsId) this.update((m) => ([m, wsId] = M.createAgentWorkspace(m))[0])
    let entry!: Entry
    this.update((m) => M.withWorkspace(m, wsId!, (ws) => ([ws, entry] = M.addEntry(ws, { url, title: url }))[0]))
    try {
      await this.agentTab(entry.id)
    } catch (e) {
      await this.closeEntriesEverywhere([entry.id]).catch(() => {})
      throw e
    }
    return entry.id
  }

  // The tab of an agent's entry, opened again if it isn't open (its window
  // closed, or Grove unloaded it).
  async agentTab(entryId: string): Promise<number> {
    const open = this.tabOf.get(entryId)
    if (open !== undefined) return open
    const pending = this.pendingTabs.get(entryId)
    if (pending) {
      await pending.catch(() => {})
      const ready = this.tabOf.get(entryId)
      if (ready !== undefined) return ready
    }
    const entry = this.entry(entryId)
    if (!entry || !M.workspaceOfEntry(this.model, entryId)?.agent) throw new Error('the tab was closed')
    // A window on the Agents workspace, else the user's first window (not a
    // private one: agents use the user's own profile).
    const windows = [...this.windows].filter(([w]) => !this.incognito.has(w) && !this.closingWindows.has(w))
    const on = windows.find(([, b]) => this.shows(b, entryId)) ?? windows.find(([w]) => !this.blankOf(w)) ?? windows[0]
    if (!on) throw new Error('Grove has no window open')
    const [windowId, b] = on
    // A window on the Agents workspace showing nothing yet shows it.
    const show = this.shows(b, entryId) && !b.activeEntryId
    if (show) this.setActive(windowId, b, entryId)
    let tabId: number | undefined
    const run = (async () => {
      await this.createTab(windowId, entry.url || 'about:blank', entryId, { active: show })
      // (Its created event, which maps it, may come after the call returns.)
      for (let i = 0; i < 100 && !this.tabOf.has(entryId); i++) await new Promise((r) => setTimeout(r, 50))
      tabId = this.tabOf.get(entryId)
      if (tabId === undefined) throw new Error('Chrome did not open the tab')
      await this.dropPlaceholders(windowId)
      this.queuePush()
    })()
    this.pendingTabs.set(entryId, run)
    try {
      await run
      return tabId!
    } finally {
      if (this.pendingTabs.get(entryId) === run) this.pendingTabs.delete(entryId)
    }
  }

  // An agent's mouse press on its page. Chrome gives a page pressed on the
  // keyboard of its window (FocusOwningWebContents), wherever it is, so the
  // keyboard goes back at once to what had it: the user's page, or the
  // window's UI. (Not while the user is watching the agent's tab.)
  async agentPress(entryId: string, press: () => Promise<void>): Promise<void> {
    const tabId = this.tabOf.get(entryId)
    const windowId = tabId === undefined ? undefined : this.tabWindow.get(tabId)
    const b = windowId === undefined ? undefined : this.windows.get(windowId)
    if (windowId === undefined || !b || this.shownBy(b).includes(entryId)) return press()
    const holder = await this.ui.keyboard(windowId).catch(this.quiet('keyboard', undefined))
    try {
      await press()
    } finally {
      if (holder) await this.ui.restoreKeyboard(windowId, holder).catch((e: unknown) => this.log('keyboard', e))
    }
  }

  async agentClose(entryIds: string[]): Promise<void> {
    await this.closeEntriesEverywhere(entryIds.filter((id) => M.workspaceOfEntry(this.model, id)?.agent))
  }

  // An agent's entry and the URL and title Chrome last gave its page.
  agentEntry(entryId: string): Entry | undefined {
    return M.workspaceOfEntry(this.model, entryId)?.agent ? this.entry(entryId) : undefined
  }

  // Whether a window shows an entry now (the user is watching an agent).
  isShown(entryId: string): boolean {
    return [...this.windows.values()].some((b) => this.shownBy(b).includes(entryId))
  }

  // Chrome brought forward a page of a workspace this window doesn't show
  // (an agent's): the window's own page comes back.
  private reshow(windowId: number): void {
    const b = this.windows.get(windowId)
    const own = b?.activeEntryId ? this.tabOf.get(b.activeEntryId) : undefined
    if (own === undefined || this.tabWindow.get(own) !== windowId) return
    void this.bridge?.call('activate', own).catch(this.quiet('activate'))
  }

  // ---- Internals ----

  private async showActive(windowId: number): Promise<void> {
    if (this.closingWindows.has(windowId)) return
    const b = this.bindWindow(windowId)
    const ws = M.getWorkspace(this.model, b.workspaceId)
    const entryId = ws.entries.some((e) => e.id === b.activeEntryId)
      ? b.activeEntryId
      : M.mostRecent(ws.entries)?.id
    if (entryId) await this.activateIn(windowId, entryId)
    else await this.newTab(windowId)
  }

  // A window is about to give its page to another window: snapshot it, then
  // show a blank placeholder tab under the UI's paused overlay (activated
  // first, so Chrome doesn't pick one of the window's other tabs).
  private async pause(windowId: number, entryId: string): Promise<void> {
    const snapshot = await this.bridge!.call<string | null>('capture', windowId).catch(this.quiet('capture', null))
    if (snapshot) this.snapshots.set(entryId, snapshot)
    else this.snapshots.delete(entryId)
    const placeholder = [...this.placeholders].find((t) => this.tabWindow.get(t) === windowId)
    if (placeholder !== undefined) await this.bridge!.call('activate', placeholder)
    else await this.createTab(windowId, 'about:blank', undefined, { placeholder: true, active: true })
  }

  // A window lost the entry it showed (closed, or moved to another window):
  // show its most recent entry that is already open here, without pulling
  // pages from other windows.
  // `prefer`: entries to show first (the ones split with the lost one);
  // `lost`: the entries that went (default: the one the window showed).
  // Chrome may already have made another tab active, which the window
  // shows by now: that one isn't lost.
  private async afterLoss(windowId: number, opts: { prefer?: string[]; lost?: string[] } = {}): Promise<void> {
    const b = this.windows.get(windowId)
    if (!b || this.closingWindows.has(windowId)) return
    const lost = opts.lost ?? [b.activeEntryId]
    const ws = M.getWorkspace(this.model, b.workspaceId)
    if (ws.blank && !ws.entries.some((e) => !lost.includes(e.id))) {
      b.activeEntryId = undefined
      return this.closeBlank(windowId)
    }
    const here = [...ws.entries, ...(ws.blank ? [] : this.model.essentials)].filter((e) => {
      const t = this.tabOf.get(e.id)
      return t !== undefined && this.tabWindow.get(t) === windowId && !lost.includes(e.id)
    })
    const next = here.find((e) => opts.prefer?.includes(e.id)) ?? M.mostRecent(here)
    b.activeEntryId = next?.id
    if (next) {
      await this.bridge?.call('activate', this.tabOf.get(next.id)).catch(this.quiet('activate'))
      await this.dropPlaceholders(windowId)
    }
    this.queuePush()
  }

  // Workspaces no window shows keep no pages.
  private async unloadIfHidden(workspaceId: string): Promise<void> {
    if ([...this.windows.values()].some((b) => b.workspaceId === workspaceId)) return
    const ws = this.model.workspaces.find((w) => w.id === workspaceId)
    await this.unload((ws?.entries ?? []).map((e) => e.id))
  }

  // Closes entries' pages and keeps the entries. Chrome keeps each closed
  // page as a session, which restore() brings back with its back/forward
  // list; the least recently used go first, as Chrome forgets the oldest.
  private async unload(entryIds: string[]): Promise<void> {
    const entries = entryIds
      .flatMap((id) => this.entry(id) ?? [])
      .filter((e) => this.tabOf.has(e.id))
      .sort((a, b) => a.lastActive - b.lastActive)
    if (!entries.length) return
    const tabs = entries.map((e) => this.tabOf.get(e.id)!)
    const entryOfTab = new Map(entries.map((e, i) => [tabs[i], e.id]))
    entries.forEach((e) => this.unmap(e.id))
    const byWindow = new Map<number, number[]>()
    for (const t of tabs) {
      const w = this.tabWindow.get(t)!
      byWindow.set(w, [...(byWindow.get(w) ?? []), t])
    }
    for (const [w, ids] of byWindow) await this.keepWindowOpen(w, ids)
    tabs.forEach((t) => this.closingByHost.add(t))
    let failed = false
    const sessions = await this.bridge!.call<Record<string, string>>('unload', tabs).catch((e: unknown) => {
      failed = true
      this.log('unload failed', e)
      return {}
    })
    if (failed) {
      tabs.forEach((t) => this.closingByHost.delete(t))
      void this.resync().catch(this.quiet('resync'))
    }
    for (const [tabId, sessionId] of Object.entries(sessions)) {
      const entryId = entryOfTab.get(Number(tabId))
      if (entryId) this.sessions.set(entryId, sessionId)
    }
    this.queuePush()
  }

  // Reopens an unloaded entry's page whole, if Chrome still has it.
  private async restore(windowId: number, entryId: string): Promise<boolean> {
    const sessionId = this.sessions.get(entryId)
    if (!sessionId) return false
    this.sessions.delete(entryId)
    const requestId = `r${this.nextRequest++}`
    this.requests.set(requestId, { entryId })
    const tab = await this.bridge!.call<BridgeTab | null>('restore', { sessionId, windowId, requestId }).catch(this.quiet('restore', null))
    if (!tab) this.requests.delete(requestId)
    return !!tab
  }

  // Unload, from the tab's menu. A window showing it moves on to another
  // tab first.
  private async unloadByUser(entryIds: string[]): Promise<void> {
    if (!entryIds.some((id) => this.tabOf.has(id))) return
    for (const [windowId, b] of this.windows) {
      const was = b.activeEntryId
      if (!was || !entryIds.includes(was)) continue
      await this.afterLoss(windowId, { lost: entryIds })
      if (b.activeEntryId) continue
      const ws = M.getWorkspace(this.model, b.workspaceId)
      const next = M.mostRecent(ws.entries.filter((e) => !entryIds.includes(e.id)))
      // The workspace's only tabs stay.
      if (!next) {
        b.activeEntryId = was
        return this.pushAll()
      }
      await this.activateIn(windowId, next.id)
    }
    await this.unload(entryIds)
  }

  // Unloads tabs no window has shown for the minutes in the settings, but
  // not one playing sound, asking for a permission, or holding text the
  // user typed and hasn't sent.
  private async unloadIdle(): Promise<void> {
    const minutes = this.settings?.get().unloadAfter ?? DEFAULT_SETTINGS.unloadAfter
    if (!this.bridge || this.startup.size || this.unloadingIdle) return
    this.noteShown()
    if (!minutes) return
    this.unloadingIdle = true
    try {
      const now = Date.now()
      const candidates = new Set<string>()
      for (const [entryId, tabId] of this.tabOf) {
        // Private tabs stay open (see PRIVATE_REFUSES).
        if (M.workspaceOfEntry(this.model, entryId)?.private) continue
        // Nor does a page an agent is driving.
        if (this.agentDriven?.(entryId)) continue
        const since = this.shownAt.get(tabId)
        if (since === undefined) this.shownAt.set(tabId, now)
        else if (now - since >= minutes * 60_000 && !this.audible.has(tabId) && !this.permissions.some((p) => p.tabId === tabId)) {
          candidates.add(entryId)
        }
      }
      // Splits unload whole or stay whole: drop any split whose live partners aren't all idle.
      const idle: string[] = []
      const checked = new Set<string>()
      for (const entryId of candidates) {
        if (checked.has(entryId)) continue
        const group = this.splitMembers(entryId)
        group.forEach((id) => checked.add(id))
        const liveGroup = group.filter((id) => this.tabOf.has(id))
        if (liveGroup.every((id) => candidates.has(id))) idle.push(...liveGroup)
      }
      const keep = await Promise.all(idle.map((id) => this.bridge!.call<boolean>('edited', this.tabOf.get(id)).catch(this.quiet('edited', true))))
      const keepSet = new Set(idle.filter((_, i) => keep[i]))
      // Shown again while that was asked.
      const shown = new Set([...this.windows.values()].flatMap((b) => this.shownBy(b)))
      const go: string[] = []
      const seenGo = new Set<string>()
      for (const id of idle) {
        if (seenGo.has(id)) continue
        const group = this.splitMembers(id)
        group.forEach((g) => seenGo.add(g))
        const liveGroup = group.filter((g) => this.tabOf.has(g))
        if (liveGroup.length && liveGroup.every((g) => !keepSet.has(g) && !shown.has(g))) go.push(...liveGroup)
      }
      if (!go.length) return
      this.log(`unloading ${go.length} idle tab(s)`)
      await this.unload(go)
    } finally {
      this.unloadingIdle = false
    }
  }

  private get autoOrganize(): boolean {
    return this.settings?.get().autoOrganize ?? DEFAULT_SETTINGS.autoOrganize
  }

  // Sorts a workspace's loose tabs into folders with Workers AI, on the
  // user's own key (host/organize.ts): all of them for the button; while the user is away
  // ('idle'), all but the tabs windows show, and only once a tab has turned
  // up since last time, so a tab the user took out of a folder stays out;
  // or just a page the user opened in a new tab, which can only join a
  // folder that's there (one tab makes no new folder).
  private async organize(workspaceId: string, mode: 'button' | 'idle' | { entryId: string }): Promise<void> {
    const ws = this.model.workspaces.find((w) => w.id === workspaceId)
    // Never agent, blank or private workspaces: their tabs stay on this device.
    if (!ws || ws.agent || ws.blank || ws.private || this.organizing.has(workspaceId)) return
    const shown = new Set([...this.windows.values()].flatMap((b) => this.shownBy(b)))
    const tabs = looseTabs(ws).filter((e) =>
      mode === 'idle' ? !shown.has(e.id) : mode === 'button' || e.id === mode.entryId
    )
    const hasFolders = ws.groups.some((g) => !g.pinned)
    if (!tabs.length || (!hasFolders && tabs.length < (mode === 'button' ? 2 : 3))) return
    if (mode === 'idle' && tabs.every((e) => this.organized.get(e.id) === e.url)) return
    const ai = this.workersAi?.runner()
    if (!ai) return
    this.organizing.add(workspaceId)
    this.organizeErrors.delete(workspaceId)
    this.queuePush()
    try {
      const { request, ids } = prepare(ws, tabs)
      const answer = await runOrganize(ai, request)
      for (const e of tabs) this.organized.set(e.id, e.url)
      this.log(`organize: ${Object.keys(answer.assign).length} into folders, ${answer.create.length} new folder(s)`)
      if (this.model.workspaces.some((w) => w.id === workspaceId)) {
        this.update((m) => M.withWorkspace(m, workspaceId, (w) => applyOrganize(w, answer, ids)))
      }
    } catch (e) {
      this.organizeErrors.set(workspaceId, e instanceof Error ? e.message : String(e))
      this.log('organize', e)
    } finally {
      this.organizing.delete(workspaceId)
      this.queuePush()
    }
  }

  private async organizeAll(): Promise<void> {
    for (const ws of M.realWorkspaces(this.model)) await this.organize(ws.id, 'idle')
  }

  // The tabs windows show now count as just seen.
  private noteShown(): void {
    const now = Date.now()
    for (const b of this.windows.values()) {
      for (const id of this.shownBy(b)) {
        const t = this.tabOf.get(id)
        if (t !== undefined) this.shownAt.set(t, now)
      }
    }
  }

  // Chrome closes a window when its last tab leaves; give it a placeholder.
  private async keepWindowOpen(windowId: number, leaving: number[]): Promise<void> {
    const remaining = this.tabsIn(windowId).filter((t) => !leaving.includes(t) && !this.closingByHost.has(t))
    if (remaining.length === 0) await this.createTab(windowId, NEW_TAB_URL, undefined, { placeholder: true, active: false })
  }

  private async dropPlaceholders(windowId: number): Promise<void> {
    const ids = [...this.placeholders].filter((t) => this.tabWindow.get(t) === windowId)
    if (!ids.length || this.tabsIn(windowId).length <= ids.length) return
    await this.closeTabs(ids)
  }

  private async createTab(
    windowId: number,
    url: string,
    entryId?: string,
    opts: { placeholder?: boolean; active?: boolean } = {}
  ): Promise<void> {
    const requestId = `r${this.nextRequest++}`
    this.requests.set(requestId, { entryId, placeholder: opts.placeholder })
    try {
      await this.bridge!.call('create', { windowId, url, active: opts.active ?? true, requestId })
    } catch (e) {
      this.requests.delete(requestId)
      throw e
    }
  }

  private async closeTabs(tabIds: number[]): Promise<void> {
    if (!tabIds.length) return
    tabIds.forEach((t) => this.closingByHost.add(t))
    await this.bridge!.call('remove', tabIds).catch((e: unknown) => {
      tabIds.forEach((t) => this.closingByHost.delete(t))
      this.log('remove failed', e)
    })
  }

  private tabsIn(windowId: number): number[] {
    return [...this.tabWindow].filter(([, w]) => w === windowId).map(([t]) => t)
  }

  private closeEntries(ids: string[]): void {
    ids.forEach((id) => {
      this.snapshots.delete(id)
      this.sessions.delete(id)
      this.organized.delete(id)
    })
    this.update((m) => M.removeEntries(m, ids))
  }

  // Whether a window on binding `b` shows the entry: its workspace's own,
  // or an Essential (but not in a blank window).
  private shows(b: Binding, entryId: string): boolean {
    const found = M.findEntry(this.model, entryId)
    if (!found) return false
    return found.workspace ? found.workspace.id === b.workspaceId : !this.blankWs(b.workspaceId)
  }

  private setActive(_windowId: number, b: Binding, entryId: string): void {
    // The tab the window showed until now was last seen just now.
    const was = b.activeEntryId ? this.tabOf.get(b.activeEntryId) : undefined
    if (was !== undefined) this.shownAt.set(was, Date.now())
    b.activeEntryId = entryId
    // New windows open on the workspace last used, never a blank window's.
    const lastActiveWorkspaceId = this.blankWs(b.workspaceId) ? this.model.lastActiveWorkspaceId : b.workspaceId
    if (!M.findEntry(this.model, entryId)?.workspace) {
      // An Essential: the workspace keeps its own last tab.
      const now = Date.now()
      this.update((m) => ({ ...M.editEntry(m, entryId, (e) => ({ ...e, lastActive: now })), lastActiveWorkspaceId }))
      return
    }
    this.update((m) => ({ ...M.withWorkspace(m, b.workspaceId, (ws) => M.activateEntry(ws, entryId)), lastActiveWorkspaceId }))
  }

  private entry(entryId: string): Entry | undefined {
    return M.findEntry(this.model, entryId)?.entry
  }

  private map(entryId: string, tabId: number): void {
    const oldTab = this.tabOf.get(entryId)
    if (oldTab !== undefined && oldTab !== tabId) this.entryOf.delete(oldTab)
    const oldEntry = this.entryOf.get(tabId)
    if (oldEntry !== undefined && oldEntry !== entryId) this.tabOf.delete(oldEntry)
    this.tabOf.set(entryId, tabId)
    this.entryOf.set(tabId, entryId)
  }

  private unmap(entryId: string): void {
    const t = this.tabOf.get(entryId)
    if (t !== undefined) this.entryOf.delete(t)
    this.tabOf.delete(entryId)
  }

  private update(fn: (m: Model) => Model): void {
    const next = M.keepPins(fn(this.model))
    if (next === this.model) return
    this.model = next
    this.store.save(M.withoutBlank(next))
    this.queuePush()
    this.onModelChange?.()
  }

  // ---- Sync ----

  // Without blank windows' tabs, which aren't synced.
  get current(): Model {
    return M.withoutBlank(this.model)
  }

  isLive(entryId: string): boolean {
    return this.tabOf.has(entryId)
  }

  // Takes a model with other devices' changes merged in, and brings the
  // windows and Chrome's tabs in line: pages of entries closed elsewhere
  // close, entries moved to another workspace settle, and windows on a
  // workspace that's gone (deleted elsewhere, or merged into the synced one
  // of the same name when this device joined) move on. Windows showing an
  // entry keep showing it.
  async applySynced(synced: Model, remap: ReadonlyMap<string, string>): Promise<void> {
    const prev = this.model
    // Blank windows keep their own tabs, and agents theirs (agents before blank).
    const agents = prev.workspaces.filter((w) => w.agent)
    const blanks = prev.workspaces.filter((w) => w.blank)
    const next = M.keepPins({ ...synced, workspaces: [...synced.workspaces, ...agents, ...blanks] })
    const whereOf = (m: Model): Map<string, string | undefined> => {
      const map = new Map<string, string | undefined>()
      for (const e of m.essentials) map.set(e.id, undefined)
      for (const w of m.workspaces) for (const e of w.entries) map.set(e.id, w.id)
      return map
    }
    const prevWhere = whereOf(prev)
    const nextWhere = whereOf(next)
    const gone = [...prevWhere.keys()].filter((id) => !nextWhere.has(id))
    const moved = [...nextWhere.keys()].filter((id) => prevWhere.has(id) && prevWhere.get(id) !== nextWhere.get(id))
    this.model = next
    this.store.save(M.withoutBlank(next))
    const rebound: number[] = []
    for (const [windowId, b] of this.windows) {
      if (!next.workspaces.some((w) => w.id === b.workspaceId)) {
        const to = remap.get(b.workspaceId)
        b.workspaceId = to && next.workspaces.some((w) => w.id === to) ? to : next.lastActiveWorkspaceId
        rebound.push(windowId)
      }
      if (b.activeEntryId && !this.shows(b, b.activeEntryId)) b.activeEntryId = undefined
    }
    this.pushAll()
    if (!this.bridge) return
    await this.started()
    await this.closeEntriesEverywhere(gone)
    for (const id of moved) await this.settle(id)
    for (const windowId of rebound) if (!this.windows.get(windowId)?.activeEntryId) await this.showActive(windowId)
    await this.showSplits()
    this.queuePush()
  }

  // Once sync has caught up at launch, if the user was last on another
  // device: unless they've started on something here, the first window
  // goes to the workspace and tab they were on there.
  async resume(workspaceId: string, entryId: string | undefined): Promise<void> {
    if (this.userActed || !this.bridge || this.settings?.get().resume === false) return
    await this.started()
    const windowId = [...this.windows.keys()].find((w) => !this.blankOf(w))
    const b = windowId === undefined ? undefined : this.windows.get(windowId)
    if (windowId === undefined || !b || this.userActed || !this.model.workspaces.some((w) => w.id === workspaceId)) return
    this.log('resuming where the user was on another device')
    await this.switchWorkspace(windowId, workspaceId)
    if (entryId && entryId !== b.activeEntryId && this.shows(b, entryId)) await this.activateIn(windowId, entryId)
  }

  // Until the windows open at launch show their workspaces: their tabs
  // mustn't change while Webium's UI is still loading.
  private async started(): Promise<void> {
    for (let i = 0; i < 100 && this.startup.size; i++) await new Promise((r) => setTimeout(r, 200))
  }

  flush(): void {
    this.store.save(M.withoutBlank(this.model))
    this.store.flush()
  }

  // ---- Telling the windows ----

  private queuePush(): void {
    if (this.pushQueued) return
    this.pushQueued = true
    queueMicrotask(() => {
      this.pushQueued = false
      this.pushAll()
    })
  }

  // Something the windows show besides the model changed (sync's status).
  refresh(): void {
    this.queuePush()
  }

  private pushAll(): void {
    this.noteShown()
    for (const id of this.windows.keys()) this.push(id)
    this.queueReclaim()
  }

  // A window that shows an entry paused (its page is live in another
  // window) gets the page back once that window moves off it: another
  // tab, another workspace, the window closed. Looked at a moment after
  // each change, so a move under way (activating) settles first.
  private queueReclaim(): void {
    if (this.reclaimQueued || !this.bridge) return
    this.reclaimQueued = setTimeout(() => {
      this.reclaimQueued = undefined
      const claimed = new Set<string>()
      const pausedIds = new Set<string>()
      for (const [windowId, b] of this.windows) {
        if (this.closingWindows.has(windowId)) continue
        const paused = this.pausedIn(windowId, b)
        if (!paused) continue
        pausedIds.add(paused.entryId)
        if (claimed.has(paused.entryId) || this.activating.has(paused.entryId)) continue
        const holder = this.windows.get(this.tabWindow.get(this.tabOf.get(paused.entryId)!)!)
        if (holder && this.shownBy(holder).includes(paused.entryId)) continue
        claimed.add(paused.entryId)
        void this.activateIn(windowId, paused.entryId).catch((e: unknown) => this.log('reclaim', e))
      }
      for (const id of this.snapshots.keys()) if (!pausedIds.has(id)) this.snapshots.delete(id)
    }, 100)
  }

  push(windowId: number): void {
    const b = this.windows.get(windowId)
    if (b) this.ui.push(windowId, this.view(windowId, b))
  }

  private updateOffer(): UpdateStatus | undefined {
    const u = this.updates?.status()
    if (!u || u.state === 'none') return undefined
    if (u.state === 'available' && u.version === this.dismissedUpdate) return undefined
    return u
  }

  private translateIn(b: Binding): WindowState['translate'] {
    const tabId = b.activeEntryId ? this.tabOf.get(b.activeEntryId) : undefined
    if (tabId !== undefined) this.translation?.shown(tabId)
    return this.translation?.status(tabId)
  }

  // The Web Store extension the window's page is about.
  private storeIn(b: Binding): StoreOffer | undefined {
    const url = b.activeEntryId ? this.entry(b.activeEntryId)?.url : undefined
    const id = url ? storeExtensionId(url) : undefined
    return id && this.extensions ? this.extensions.status(id) : undefined
  }

  private pausedIn(windowId: number, b: Binding): WindowState['paused'] {
    const entryId = b.activeEntryId
    const tabId = entryId ? this.tabOf.get(entryId) : undefined
    if (!entryId || tabId === undefined || this.tabWindow.get(tabId) === windowId) return undefined
    return { entryId, title: this.entry(entryId)?.title ?? '', snapshot: this.snapshots.get(entryId) }
  }

  private splitIn(windowId: number, b: Binding, ws: Workspace): WindowState['split'] {
    const split = b.activeEntryId ? M.splitOf(ws, b.activeEntryId) : undefined
    if (!split) return undefined
    const tabIndex: Record<string, number | null> = {}
    for (const id of leaves(split.layout)) {
      const t = this.tabOf.get(id)
      const here = t !== undefined && this.tabWindow.get(t) === windowId
      tabIndex[id] = here ? (this.tabIndex.get(t) ?? null) : null
    }
    return { id: split.id, layout: split.layout, tabIndex }
  }

  // The request of the window's page, or else of a page split with it.
  private permissionIn(windowId: number, b: Binding): WindowState['permission'] {
    for (const id of this.shownBy(b)) {
      const tabId = this.tabOf.get(id)
      if (tabId === undefined || this.tabWindow.get(tabId) !== windowId) continue
      const p = this.permissions.find((x) => x.tabId === tabId)
      if (p) return { id: p.id, origin: p.origin, topOrigin: p.topOrigin, kinds: p.kinds }
    }
    return undefined
  }

  private view(windowId: number, b: Binding): WindowState {
    const ws = M.getWorkspace(this.model, b.workspaceId)
    const splitOf = new Map((ws.splits ?? []).flatMap((s) => leaves(s.layout).map((id) => [id, s.id] as const)))
    const entryView = (e: Entry): EntryView => {
      const t = this.tabOf.get(e.id)
      return {
        id: e.id,
        title: e.title || e.url,
        url: e.url,
        favicon: e.favicon,
        faviconData: t === undefined ? this.favicons?.get(e.url, e.favicon) : undefined,
        pinned: e.pinned,
        pin: e.pin,
        pinChanged: M.pinChanged(e),
        groupId: e.groupId,
        splitId: splitOf.get(e.id),
        live: t !== undefined,
        here: t !== undefined && this.tabWindow.get(t) === windowId,
        loading: t !== undefined && this.loading.has(t),
        painted: t !== undefined && (this.painted.has(t) || (!this.loading.has(t) && !/^https?:/.test(e.url)))
      }
    }
    return {
      windowId,
      workspaces: M.realWorkspaces(this.model).map(({ id, name, color, icon }) => ({ id, name, color, icon })),
      workspace: {
        id: ws.id,
        name: ws.name,
        color: ws.color,
        icon: ws.icon,
        groups: ws.groups,
        entries: ws.entries.map(entryView)
      },
      essentials: ws.blank ? [] : this.model.essentials.map(entryView),
      blank: ws.blank,
      activeEntryId: b.activeEntryId,
      split: this.splitIn(windowId, b, ws),
      paused: this.pausedIn(windowId, b),
      permission: this.permissionIn(windowId, b),
      settings: this.settings?.get() ?? DEFAULT_SETTINGS,
      sync: this.sync?.status() ?? { state: 'off', pending: 0 },
      downloads: this.downloads.filter((d) => !!d.incognito === !!ws.private),
      private: ws.private,
      organize: { available: !ws.blank && !!this.workersAi?.status().accountId, busy: this.organizing.has(ws.id), error: this.organizeErrors.get(ws.id) },
      workersAi: this.workersAi?.status() ?? {},
      store: this.storeIn(b),
      translate: this.translateIn(b),
      update: this.updateOffer(),
      site: this.siteIn(windowId, b),
      debug: this.settings?.get().debug ? this.debugStatus : undefined,
      about: {
        version: this.updates?.current ?? '',
        chromium: this.chromeVersion?.(),
        update: this.updates?.status()
      }
    }
  }
}
