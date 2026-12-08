// Grove bridge: the Grove host (launcher) drives Chrome's cross-window tab
// APIs through this service worker over DevTools, and hears about tab and
// window changes through the `groveEmit` binding it installs here.

type ContentSettingName =
  | 'notifications'
  | 'location'
  | 'camera'
  | 'microphone'
  | 'clipboard'
  | 'popups'
  | 'sound'
  | 'javascript'
  | 'images'

interface PinchState {
  by: number
  running: boolean
  zoom?: number
  done?: ReturnType<typeof setTimeout>
}

interface PendingPermission {
  respond: (decision: unknown) => void
  origin: string
  kinds: string[]
  incognito: boolean
}

type HeldEvent = ['tab', chrome.tabs.Tab] | ['window', chrome.windows.Window]

const g = globalThis as typeof globalThis & {
  groveEmit?: (json: string) => void
  grove: Record<string, (...args: never[]) => unknown>
}

const queue: Record<string, unknown>[] = [] // events that happened before the host connected
function emit(event: Record<string, unknown>): void {
  if (typeof g.groveEmit === 'function') g.groveEmit(JSON.stringify(event))
  else queue.push(event)
}

// Tabs and windows the host asked for are matched to its requests by the
// ids Chrome gives them. Chrome's onCreated for one can come before the
// call that made it answers with its id, so while Grove creates, restores
// or opens a window, new tabs' and windows' onCreated wait (holding) until
// it has. (Matching "the next new tab in that window" instead gave the
// host's request to whatever tab a page or the user opened meanwhile.)
// Tab id -> the host's request id.
const createdRequests = new Map<number, string>()
// Windows Grove opened (newWindow), by id.
const groveWindowIds = new Set<number>()
let holds = 0
// Waiting onCreated events, in order: ['tab', tab] or ['window', window].
const heldEvents: HeldEvent[] = []

async function holding<T>(work: (released: () => boolean) => Promise<T>): Promise<T> {
  holds++
  let released = false
  const release = async (): Promise<void> => {
    if (released) return
    released = true
    if (--holds === 0) await flushHeld()
  }
  // Events never wait long, whatever Chrome does with the call.
  const timer = setTimeout(() => void release(), 10_000)
  try {
    return await work(() => released)
  } finally {
    clearTimeout(timer)
    await release()
  }
}

let flushing = false
async function flushHeld(): Promise<void> {
  if (flushing) return
  flushing = true
  try {
    while (heldEvents.length && !holds) {
      const next = heldEvents.shift()!
      if (next[0] === 'window') {
        windowCreated(next[1])
        continue
      }
      const item = next[1]
      if (item.id === undefined) continue
      // As it is now (it may have loaded meanwhile); a tab already closed
      // again is left out.
      const now = await chrome.tabs.get(item.id).catch(() => undefined)
      if (now && !inOther(now.windowId)) await emitCreated(now)
      else createdRequests.delete(item.id)
    }
  } finally {
    flushing = false
  }
}

const tabInfo = (t: chrome.tabs.Tab) => ({
  id: t.id!,
  windowId: t.windowId,
  index: t.index,
  active: t.active,
  url: t.url || t.pendingUrl || '',
  title: t.title || '',
  favIconUrl: t.favIconUrl || '',
  status: t.status || '',
  audible: !!t.audible,
  openerTabId: t.openerTabId,
  incognito: t.incognito || undefined
})

// Popup and app windows (Grove's own device and screen-share pickers among
// them) aren't Grove windows: their tabs stay out of the workspaces.
const otherWindows = new Set<number>()
const inOther = (windowId: number): boolean => otherWindows.has(windowId)

// ---- Unloading ----
// An unloaded tab is closed, and Chrome keeps it among its recently closed
// tabs (back/forward list, scroll position, form state), so restoring it
// brings all that back. Chrome keeps the last 25; older ones come back
// from their URL alone.

// Sessions of tabs Grove unloaded: session id -> the URL the tab was on.
// (A restored tab is matched to the host's request like a created one: see
// holding.)
const unloaded = new Map<string, string>()

const recentlyClosed = (): Promise<chrome.sessions.Session[]> =>
  chrome.sessions.getRecentlyClosed({ maxResults: chrome.sessions.MAX_SESSION_RESULTS }).catch(() => [])
const sessionIdOf = (s: chrome.sessions.Session): string | undefined => (s.tab ?? s.window)?.sessionId

// Keep `unloaded` pruned as Chrome's recently-closed list shifts so an
// evicted session is never mistaken for a Ctrl+Shift+T restore later.
chrome.sessions.onChanged?.addListener(() => {
  if (!unloaded.size) return
  void recentlyClosed().then((list) => {
    const alive = new Set(list.map(sessionIdOf))
    for (const id of unloaded.keys()) if (!alive.has(id)) unloaded.delete(id)
  })
})

// A tab nobody asked for that is one of Grove's unloaded tabs: the user
// reopened a closed tab (Ctrl+Shift+T), and Chrome took Grove's newest
// unloaded tab for it. That tab goes back to its entry, and the tab the
// user meant, the newest one they closed themselves, opens too.
async function restoredSession(tab: chrome.tabs.Tab): Promise<string | undefined> {
  const url = tab.url || tab.pendingUrl
  const candidates = [...unloaded].filter(([, u]) => u === url)
  if (!candidates.length) return undefined
  const recent = await recentlyClosed()
  const alive = new Set(recent.map(sessionIdOf))
  const gone = candidates.find(([id]) => !alive.has(id))
  if (!gone) return undefined
  unloaded.delete(gone[0])
  const users = recent.find((s) => {
    const sid = sessionIdOf(s)
    return sid !== undefined && !unloaded.has(sid)
  })
  if (users) chrome.sessions.restore(sessionIdOf(users)).catch(() => {})
  return gone[0]
}

async function emitCreated(tab: chrome.tabs.Tab): Promise<void> {
  const tabId = tab.id!
  const requestId = createdRequests.get(tabId)
  createdRequests.delete(tabId)
  const session = requestId || !unloaded.size ? undefined : await restoredSession(tab)
  // Its DevTools target, whose opener the host looks up: a page an agent's
  // page (host/agents.ts) opened is the agent's. (Chrome gives a page a link
  // in a background tab opened the window's active tab as its opener.)
  const targetId = requestId
    ? undefined
    : (await chrome.debugger.getTargets().catch(() => [])).find((t) => t.tabId === tabId)?.id
  emit({ type: 'tabCreated', tab: tabInfo(tab), requestId, restoredSession: session, targetId })
}

chrome.tabs.onCreated.addListener((tab) => {
  if (inOther(tab.windowId)) return
  if (holds || flushing) heldEvents.push(['tab', tab])
  else void emitCreated(tab)
})
chrome.tabs.onRemoved.addListener((tabId, info) => {
  if (inOther(info.windowId)) return
  emit({ type: 'tabRemoved', tabId, windowId: info.windowId, windowClosing: info.isWindowClosing })
})
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (inOther(tab.windowId)) return
  if ('url' in change || 'title' in change || 'favIconUrl' in change || 'status' in change || 'audible' in change) {
    emit({ type: 'tabUpdated', tab: tabInfo(tab) })
  }
})
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  if (!inOther(windowId)) emit({ type: 'tabActivated', tabId, windowId })
})
chrome.tabs.onAttached.addListener((tabId, { newWindowId }) => {
  if (!inOther(newWindowId)) emit({ type: 'tabAttached', tabId, windowId: newWindowId })
})
chrome.tabs.onMoved.addListener((tabId, { windowId }) => {
  if (!inOther(windowId)) emit({ type: 'tabMoved', tabId, windowId })
})
function windowCreated(w: chrome.windows.Window): void {
  const id = w.id!
  const grove = groveWindowIds.delete(id)
  emit({ type: 'windowCreated', windowId: id, grove: grove || undefined, incognito: w.incognito || undefined })
}
chrome.windows.onCreated.addListener((w) => {
  // (At once: their tabs, held or not, stay out.)
  if (w.type !== 'normal') {
    if (w.id !== undefined) otherWindows.add(w.id)
    return
  }
  if (holds || flushing) heldEvents.push(['window', w])
  else windowCreated(w)
})
chrome.windows.onRemoved.addListener((windowId) => {
  if (!otherWindows.delete(windowId)) emit({ type: 'windowRemoved', windowId })
})
// Zen's shortcut for a new blank window (Ctrl/Cmd+Shift+N): the host makes
// it blank, as a window Grove asked for.
// And for a private window, Zen's Ctrl/Cmd+Shift+P.
// Grove's other keyboard shortcuts (shared/keys.ts) go to the host, for the
// window they were pressed in: the one whose tab Chrome passes (its active
// one), else the last focused.
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command === 'new-blank-window') return void groveApi.newWindow({ url: 'chrome://newtab/' }).catch(() => {})
  if (command === 'new-private-window') return void groveApi.newWindow({ url: 'chrome://newtab/', incognito: true }).catch(() => {})
  const windowId = tab?.windowId ?? (await chrome.windows.getLastFocused().catch(() => undefined))?.id
  if (windowId !== undefined && !inOther(windowId)) emit({ type: 'key', command, windowId })
})
// The computer going idle (no input for a couple of minutes) or locked:
// the host organizes tabs then (host/organize.ts).
chrome.idle.setDetectionInterval(120)
chrome.idle.onStateChanged.addListener((state) => emit({ type: 'idle', state }))
// A worker that restarted learns which windows aren't Grove's again.
chrome.windows
  .getAll({ windowTypes: ['popup', 'app', 'devtools'] })
  .then((ws) => ws.forEach((w) => w.id !== undefined && otherWindows.add(w.id)))
  .catch(() => {})

// Permission requests from pages (permissions-relay.ts), waiting for the
// host's answer: id -> { respond, origin, kinds }.
// The kinds kept as Chrome's site settings, by their contentSettings name;
// the host keeps the others (host/site-permissions.ts).
const PERMISSION_SETTINGS: Record<string, ContentSettingName> = {
  notifications: 'notifications',
  geolocation: 'location',
  camera: 'camera',
  microphone: 'microphone',
  clipboard: 'clipboard'
}
const KINDS = new Set([
  ...Object.keys(PERMISSION_SETTINGS),
  'cameraPanTiltZoom',
  'midi',
  'midiSysex',
  'idleDetection',
  'windowManagement',
  'localFonts',
  'storageAccess',
  'localNetwork'
])
// Chrome's zoom levels (zoom::kPresetZoomFactors).
const ZOOM_LEVELS = [0.25, 1 / 3, 0.5, 2 / 3, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]
// A pinch over a page (permissions-relay.ts) zooms it by each step's
// factor, from the zoom it had when the pinch began; Chrome's own zoom
// levels' limits. Steps come quicker than Chrome zooms, so they gather
// while a zoom is under way.
const pinches = new Map<number, PinchState>()
chrome.runtime.onMessage.addListener((message, sender) => {
  const by = message?.groveZoomBy
  const tabId = sender.tab?.id
  if (typeof by !== 'number' || !Number.isFinite(by) || !(by > 0) || tabId === undefined) return
  pinchZoom(tabId, by)
})
function pinchZoom(tabId: number, by: number): void {
  let pinch = pinches.get(tabId)
  if (!pinch) {
    pinch = { by: 1, running: false }
    pinches.set(tabId, pinch)
  }
  pinch.by *= by
  if (!pinch.running) void zoomByPinch(tabId, pinch)
}
async function zoomByPinch(tabId: number, pinch: PinchState): Promise<void> {
  pinch.running = true
  try {
    pinch.zoom ??= await chrome.tabs.getZoom(tabId)
    while (pinch.by !== 1) {
      pinch.zoom = Math.min(ZOOM_LEVELS.at(-1)!, Math.max(ZOOM_LEVELS[0], pinch.zoom * pinch.by))
      pinch.by = 1
      await chrome.tabs.setZoom(tabId, pinch.zoom)
    }
  } catch {
    pinches.delete(tabId)
    return
  }
  pinch.running = false
  // A pinch a moment later is a new one: it starts from the zoom then.
  clearTimeout(pinch.done)
  pinch.done = setTimeout(() => {
    if (pinches.get(tabId) === pinch && !pinch.running) pinches.delete(tabId)
  }, 1000)
}
const SITE_SETTINGS: ContentSettingName[] = ['notifications', 'location', 'camera', 'microphone', 'clipboard', 'popups', 'sound', 'javascript', 'images']
const permissionRequests = new Map<string, PendingPermission>()
let nextPermission = 1
const originOfUrl = (url: string | undefined): string | undefined => {
  if (!url) return undefined
  try {
    const u = new URL(url)
    return /^https?:$/.test(u.protocol) ? u.origin : undefined
  } catch {
    return undefined
  }
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const request = message?.grovePermission as { origin?: unknown; frameOrigin?: unknown; kinds?: unknown } | undefined
  if (!request || !sender.tab) return
  if (inOther(sender.tab.windowId) || !Array.isArray(request.kinds)) {
    respond('fallback')
    return
  }
  const kinds = request.kinds.filter((k): k is string => typeof k === 'string' && KINDS.has(k))
  if (!kinds.length) {
    respond('fallback')
    return
  }
  // Storage access is asked by an embedded site, about its cookies on the
  // page it's in; everything else by the page's own site. Verify against sender URLs.
  const storage = kinds.includes('storageAccess')
  const tabOrigin = originOfUrl(sender.tab.url) ?? (typeof request.origin === 'string' && /^https?:\/\//.test(request.origin) ? request.origin : undefined)
  const frameOrigin = originOfUrl(sender.url) ?? (typeof request.frameOrigin === 'string' && /^https?:\/\//.test(request.frameOrigin) ? request.frameOrigin : undefined)
  const origin = storage ? frameOrigin : tabOrigin
  const topOrigin = storage ? tabOrigin : undefined
  if (!origin || !/^https?:\/\//.test(origin)) {
    respond('fallback')
    return
  }
  const id = `p${nextPermission++}`
  permissionRequests.set(id, { respond, origin, kinds, incognito: !!sender.tab.incognito })
  emit({ type: 'permissionRequest', id, tabId: sender.tab.id, origin, topOrigin, kinds })
  return true
})

// permissions-relay.ts asks whether its page, named as one of Grove's
// picker popups, really is in a popup window (not a Webium one, where
// Chrome's own permission and picker dialogs would crash or hang it).
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message?.groveHelperWindow) return
  const windowId = sender.tab?.windowId
  if (windowId === undefined) {
    respond(false)
    return
  }
  chrome.windows.get(windowId).then(
    (w) => respond(w.type === 'popup'),
    () => respond(false)
  )
  return true
})

// Chrome asks before a site downloads several files in a row, and Grove
// can't see that request coming, so let sites download (each download
// still shows up as usual).
chrome.contentSettings.automaticDownloads.set({ primaryPattern: '<all_urls>', setting: 'allow' }).catch(() => {})

// ---- Downloads ----

// The system's icon for each download's file, once there is a file.
const downloadIcons = new Map<number, string>()
const nameFromUrl = (url: string): string => {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || '') || url
  } catch {
    return url
  }
}
const downloadInfo = async (d: chrome.downloads.DownloadItem) => {
  let icon = downloadIcons.get(d.id)
  if (!icon && d.filename && d.state === 'complete') {
    icon = await chrome.downloads.getFileIcon(d.id, { size: 32 }).catch(() => undefined)
    if (icon) downloadIcons.set(d.id, icon)
  }
  return {
    id: d.id,
    name: d.filename ? d.filename.split(/[\\/]/).pop() : nameFromUrl(d.finalUrl || d.url),
    url: d.finalUrl || d.url,
    state: d.state,
    paused: d.paused,
    canResume: d.canResume,
    received: d.bytesReceived,
    total: d.totalBytes > 0 ? d.totalBytes : 0,
    exists: d.exists,
    error: d.error,
    startTime: d.startTime,
    icon,
    incognito: d.incognito || undefined
  }
}
const emitDownload = async (id: number): Promise<void> => {
  const [d] = await chrome.downloads.search({ id })
  if (d) emit({ type: 'download', download: await downloadInfo(d) })
}
// Chrome says nothing as bytes arrive, so while anything is downloading,
// look now and then.
let downloadPoll: ReturnType<typeof setTimeout> | undefined
const watchProgress = (): void => {
  if (downloadPoll) return
  const tick = async (): Promise<void> => {
    downloadPoll = undefined
    try {
      const running = await chrome.downloads.search({ state: 'in_progress' })
      for (const d of running) emit({ type: 'download', download: await downloadInfo(d) })
      if (running.length && !running.every((d) => d.paused)) {
        downloadPoll = setTimeout(() => void tick(), 700)
      }
    } catch {}
  }
  downloadPoll = setTimeout(() => void tick(), 700)
}
chrome.downloads.onCreated.addListener(async (d) => {
  emit({ type: 'download', download: await downloadInfo(d), created: true })
  if (d.state === 'in_progress') watchProgress()
})
chrome.downloads.onChanged.addListener(async (delta) => {
  await emitDownload(delta.id)
  if (!delta.state || delta.state.current === 'in_progress') watchProgress()
})
chrome.downloads.onErased.addListener((id) => {
  downloadIcons.delete(id)
  emit({ type: 'downloadErased', id })
})

// ---- History, for Grove's URL bar suggestions (host/history-index.ts) ----

const historyItem = (h: chrome.history.HistoryItem) => ({
  url: h.url ?? '',
  title: h.title || '',
  visitCount: h.visitCount || 0,
  typedCount: h.typedCount || 0,
  lastVisitTime: h.lastVisitTime || 0
})
chrome.history.onVisited.addListener((h) => emit({ type: 'historyVisited', item: historyItem(h) }))

// Translate (translate.ts): a page's text, a batch at a time, through
// Google Translate (as Google's own page translator calls it), and how the
// page's translation is going.
async function translateBatch({ texts, source, target }: { texts: string[]; source?: string; target: string }) {
  const body = new URLSearchParams()
  for (const t of texts) body.append('q', t)
  const sl = encodeURIComponent(source || 'auto')
  const tl = encodeURIComponent(target)
  const res = await fetch(`https://translate.googleapis.com/translate_a/t?client=gtx&sl=${sl}&tl=${tl}&format=text`, {
    method: 'POST',
    body
  })
  if (!res.ok) throw new Error(`Google Translate: HTTP ${res.status}`)
  const json: unknown = await res.json()
  // [[text, detected language], ...] when asked to detect; [text, ...] otherwise.
  const rows = Array.isArray(json) ? json : [json]
  const translations = rows.map((r) => (Array.isArray(r) ? r[0] : r))
  const langs = rows.map((r) => (Array.isArray(r) ? r[1] : undefined)).filter((x): x is string => typeof x === 'string' && !!x)
  // The language most of the batch was in.
  const count = new Map<string, number>()
  for (const l of langs) count.set(l, (count.get(l) ?? 0) + 1)
  const detected = [...count].sort((a, b) => b[1] - a[1])[0]?.[0]
  return { translations, source: detected }
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.groveTranslateBatch) {
    translateBatch(message.groveTranslateBatch as { texts: string[]; source?: string; target: string }).then(respond, () => respond(null))
    return true
  }
  if (message?.groveTranslateState && sender.tab && !inOther(sender.tab.windowId)) {
    emit({ type: 'translateState', tabId: sender.tab.id, ...(message.groveTranslateState as Record<string, unknown>) })
  }
})

// An extension removed (chrome://extensions): Grove stops loading it if it
// installed it from the Web Store.
chrome.management.onUninstalled.addListener((id) => emit({ type: 'extensionUninstalled', id }))
chrome.history.onVisitRemoved.addListener(({ allHistory, urls }) =>
  emit({ type: 'historyRemoved', all: allHistory, urls: urls || [] })
)

// A page's first paint (permissions-relay.ts), or its load where nothing
// painted that the page could see.
chrome.runtime.onMessage.addListener((message, sender) => {
  if (!message?.grovePainted || !sender.tab || sender.frameId !== 0 || inOther(sender.tab.windowId)) return
  emit({ type: 'tabPainted', tabId: sender.tab.id })
})

const groveApi = {
  // Called once the host has installed groveEmit.
  ready() {
    const events = queue.splice(0)
    for (const e of events) emit(e)
    return events.length
  },
  async snapshot() {
    const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })
    return windows.map((w) => ({ id: w.id!, focused: w.focused, incognito: w.incognito || undefined, tabs: (w.tabs ?? []).map(tabInfo) }))
  },
  // The keys Grove's commands have now (the user may have changed them at
  // chrome://extensions/shortcuts): [{ name, shortcut }].
  async commands() {
    const all = await chrome.commands.getAll()
    return all.map((c) => ({ name: c.name ?? '', shortcut: c.shortcut ?? '' }))
  },
  async create({ windowId, url, active = true, requestId }: { windowId: number; url?: string; active?: boolean; requestId?: string }) {
    return holding(async (released) => {
      const tab = await chrome.tabs.create({ windowId, url, active })
      if (requestId && tab.id !== undefined && !released()) createdRequests.set(tab.id, requestId)
      return tabInfo(tab)
    })
  },
  // A new window: with an existing tab moved into it, or a new one at
  // `url` (whose onCreated carries requestId). At a screen point, if given.
  // `incognito`: a private window (a tab moved in keeps its own kind).
  async newWindow({
    tabId,
    url,
    left,
    top,
    requestId,
    incognito
  }: {
    tabId?: number
    url?: string
    left?: number
    top?: number
    requestId?: string
    incognito?: boolean
  }) {
    const options: {
      type: string
      focused: boolean
      url?: string
      incognito?: boolean
      tabId?: number
      left?: number
      top?: number
    } = { type: 'normal', focused: true, ...(tabId === undefined ? { url, incognito: !!incognito } : { tabId }) }
    if (left !== undefined && top !== undefined) Object.assign(options, { left: Math.round(left), top: Math.round(top) })
    return holding(async (released) => {
      // A point too near the screen's edge for the window: where Chrome
      // puts a new window.
      const w = await chrome.windows.create(options).catch((e) => {
        if (options.left === undefined) throw e
        delete options.left
        delete options.top
        return chrome.windows.create(options)
      })
      const wid = w.id!
      if (!released()) groveWindowIds.add(wid)
      // Its new tab carries the request (a tab moved in already has one).
      if (requestId && tabId === undefined && !released()) {
        const first = w.tabs?.[0] ?? (await chrome.tabs.query({ windowId: wid }).catch(() => []))[0]
        if (first?.id !== undefined) createdRequests.set(first.id, requestId)
      }
      return wid
    })
  },
  // A window as the user's Ctrl+N opens (not one of Grove's own).
  async userWindow() {
    await chrome.windows.create({ type: 'normal', focused: true })
  },
  async closeWindow(windowId: number) {
    await chrome.windows.remove(windowId)
  },
  // The normal window, other than `except`, under a screen point. (Only
  // where Chrome knows where windows are: not on Wayland.)
  async windowAt({ x, y, except }: { x: number; y: number; except?: number }) {
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] })
    const hit = windows.filter(
      (w) =>
        w.id !== except &&
        w.state !== 'minimized' &&
        w.left !== undefined &&
        w.top !== undefined &&
        w.width !== undefined &&
        w.height !== undefined &&
        x >= w.left &&
        x < w.left + w.width &&
        y >= w.top &&
        y < w.top + w.height
    )
    return (hit.find((w) => w.focused) ?? hit[0])?.id ?? null
  },
  // Every page in history, for the host's index.
  async history() {
    const items = await chrome.history.search({ text: '', startTime: 0, maxResults: 100000 })
    return items.map(historyItem)
  },
  async forgetUrl(url: string) {
    await chrome.history.deleteUrl({ url })
  },
  // What Chrome would warn an extension with this manifest can do.
  async permissionWarnings(manifest: string) {
    return chrome.management.getPermissionWarningsByManifest(manifest)
  },
  // Translate: start (to a language) or stop translating a tab's page, the
  // page's language as Chrome tells it, and the user's.
  async translate({ tabId, to }: { tabId: number; to?: string }) {
    await chrome.tabs.sendMessage(tabId, { groveTranslate: to ?? null }).catch(() => {})
  },
  async detectLanguage(tabId: number) {
    return chrome.tabs.detectLanguage(tabId).catch(() => 'und')
  },
  uiLanguage() {
    return chrome.i18n.getUILanguage()
  },
  // Turns an extension off (Grove removing one it installed: Chrome drops
  // it for good at its next start).
  async disableExtension(id: string) {
    await chrome.management.setEnabled(id, false)
  },
  // Whether an extension is installed (by Grove or otherwise), and how.
  async extension(id: string) {
    const e = await chrome.management.get(id).catch(() => undefined)
    return e ? { installType: e.installType, version: e.version, enabled: e.enabled } : null
  },
  // Every extension, for a debug packet.
  async extensionList() {
    const all = await chrome.management.getAll()
    return all.map((e) => ({ id: e.id, name: e.name, version: e.version, enabled: e.enabled, installType: e.installType }))
  },
  async navigate({ tabId, url }: { tabId: number; url: string }) {
    return tabInfo(await chrome.tabs.update(tabId, { url, active: true }))
  },
  async activate(tabId: number) {
    const tab = await chrome.tabs.update(tabId, { active: true })
    return tabInfo(tab)
  },
  async move({ tabId, windowId, active = true }: { tabId: number; windowId: number; active?: boolean }) {
    const [moved] = [await chrome.tabs.move(tabId, { windowId, index: -1 })].flat()
    return tabInfo(active ? await chrome.tabs.update(tabId, { active: true }) : moved)
  },
  // Each normal window's tab ids in Chrome's order (split view finds a
  // pane's page by its place in its window).
  async order() {
    const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })
    return Object.fromEntries(windows.map((w) => [w.id!, (w.tabs ?? []).map((t) => t.id!)]))
  },
  // A small JPEG of what a window shows now, or null where Chrome won't
  // capture (its own pages).
  async capture(windowId: number) {
    try {
      return await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 45 })
    } catch {
      return null
    }
  },
  // The DevTools target of a tab's page, which agents drive
  // (host/agents.ts). Listing targets attaches to none of them.
  async targetOf(tabId: number) {
    const targets = await chrome.debugger.getTargets()
    return targets.find((t) => t.tabId === tabId && t.type === 'page')?.id ?? null
  },
  // A tab as Chrome has it now, or null once it's gone.
  async get(tabId: number) {
    try {
      return tabInfo(await chrome.tabs.get(tabId))
    } catch {
      return null
    }
  },
  async remove(tabIds: number[]) {
    await chrome.tabs.remove(tabIds)
  },
  // Closes tabs, one at a time so each is its own recently closed entry
  // (oldest first: Chrome forgets the oldest), and says which session
  // each became: tab id -> session id.
  async unload(tabIds: number[]) {
    const sessions: Record<number, string> = {}
    for (const id of tabIds) {
      const tab = await chrome.tabs.get(id).catch(() => undefined)
      if (!tab) continue
      const url = tab.url || tab.pendingUrl || ''
      const sessionable = /^https?:\/\//i.test(url)
      const before = sessionable ? new Set((await recentlyClosed()).map(sessionIdOf)) : null
      await chrome.tabs.remove(id).catch(() => {})
      if (sessionable && before) {
        for (let i = 0; i < 20 && !sessions[id]; i++) {
          const s = (await recentlyClosed()).find((c) => c.tab && !before.has(c.tab.sessionId) && c.tab.url === url)
          if (s?.tab) sessions[id] = s.tab.sessionId
          else await new Promise((r) => setTimeout(r, 50))
        }
      }
      if (sessions[id]) unloaded.set(sessions[id], url)
    }
    // Forget sessions Chrome has dropped.
    const alive = new Set((await recentlyClosed()).map(sessionIdOf))
    for (const id of unloaded.keys()) if (!alive.has(id)) unloaded.delete(id)
    return sessions
  },
  // Reopens an unloaded tab in a window, active. Null if Chrome no longer
  // has its session.
  async restore({ sessionId, windowId, requestId }: { sessionId: string; windowId: number; requestId?: string }) {
    unloaded.delete(sessionId)
    let tab: chrome.tabs.Tab | undefined = await holding(async () => {
      try {
        const restored = (await chrome.sessions.restore(sessionId))?.tab
        if (restored?.id !== undefined && requestId) createdRequests.set(restored.id, requestId)
        return restored
      } catch {
        return undefined // Gone.
      }
    })
    if (!tab) return null
    if (tab.windowId !== windowId && tab.id !== undefined) {
      await chrome.tabs.move(tab.id, { windowId, index: -1 })
      tab = await chrome.tabs.update(tab.id, { active: true })
    }
    return tabInfo(tab)
  },
  // Whether the user has typed into the tab's page something it would lose.
  async edited(tabId: number) {
    return (await chrome.tabs.sendMessage(tabId, { groveEdited: true }).catch(() => false)) === true
  },
  async downloads() {
    const list = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 50 })
    if (list.some((d) => d.state === 'in_progress')) watchProgress()
    return Promise.all(list.map(downloadInfo))
  },
  async downloadAction({ id, action }: { id: number; action: string }) {
    const actions: Record<string, () => Promise<unknown>> = {
      open: () => chrome.downloads.open(id),
      show: () => chrome.downloads.show(id),
      pause: () => chrome.downloads.pause(id),
      resume: () => chrome.downloads.resume(id),
      cancel: () => chrome.downloads.cancel(id),
      remove: () => chrome.downloads.erase({ id }),
      retry: async () => {
        const [d] = await chrome.downloads.search({ id })
        if (d) await chrome.downloads.download({ url: d.url })
      }
    }
    await actions[action]?.()
    if (action !== 'remove') await emitDownload(id)
  },
  async clearDownloads() {
    for (const state of ['complete', 'interrupted']) await chrome.downloads.erase({ state })
  },
  async focusWindow(windowId: number) {
    await chrome.windows.update(windowId, { focused: true })
  },
  // The person's answer to a permission request: 'allow' and 'block' are
  // kept as Chrome's site settings (which then answer the page's call);
  // 'dismiss' decides nothing.
  async answerPermission({ id, decision }: { id: string; decision: string }) {
    const request = permissionRequests.get(id)
    if (!request) return
    permissionRequests.delete(id)
    if (decision === 'allow' || decision === 'block') {
      const scope = request.incognito ? 'incognito_session_only' : 'regular'
      for (const kind of request.kinds.filter((k) => k in PERMISSION_SETTINGS)) {
        await chrome.contentSettings[PERMISSION_SETTINGS[kind]]
          .set({ primaryPattern: `${request.origin}/*`, setting: decision, scope })
          .catch(() => {})
      }
    }
    request.respond(decision)
  },

  // ---- The site panel (src/site-panel.ts) ----

  // The site's settings that differ from the defaults (the ones it was
  // given), by contentSettings name, and whether the page is bookmarked.
  // `incognito`: the private window's own settings (they last until its
  // session ends).
  async siteInfo({ origin, url, tabId, incognito = false }: { origin: string; url?: string; tabId?: number; incognito?: boolean }) {
    const settings: { name: string; setting: string }[] = []
    if (/^https?:/.test(origin)) {
      const checks = await Promise.all(
        SITE_SETTINGS.map(async (name) => {
          const api = chrome.contentSettings[name]
          if (!api) return null
          const [own, usual] = await Promise.all([
            api.get({ primaryUrl: `${origin}/`, incognito }).catch(() => undefined),
            api.get({ primaryUrl: 'https://grove-default.invalid/', incognito }).catch(() => undefined)
          ])
          return own && usual && own.setting !== usual.setting ? { name, setting: own.setting } : null
        })
      )
      for (const s of checks) if (s) settings.push(s)
    }
    const marks = url ? await chrome.bookmarks.search({ url }).catch(() => []) : []
    // Reader view (reader.ts) can be closed from the page itself.
    const reader =
      tabId !== undefined &&
      (await chrome.scripting
        .executeScript({ target: { tabId }, func: () => !!document.getElementById('grove-reader') })
        .then(([r]) => r?.result === true)
        .catch(() => false))
    const zoom = tabId === undefined ? 1 : await chrome.tabs.getZoom(tabId).catch(() => 1)
    return { settings, bookmarked: marks.length > 0, reader, zoom }
  },
  async setSiteSetting({ origin, name, setting, incognito = false }: { origin: string; name: string; setting: string; incognito?: boolean }) {
    if (!SITE_SETTINGS.includes(name as ContentSettingName)) return
    const scope = incognito ? 'incognito_session_only' : 'regular'
    await chrome.contentSettings[name as ContentSettingName].set({ primaryPattern: `${origin}/*`, setting, scope })
  },
  // Bookmarks the page, or removes its bookmarks; whether it's bookmarked now.
  async toggleBookmark({ url, title }: { url: string; title?: string }) {
    const marks = await chrome.bookmarks.search({ url })
    if (marks.length) {
      for (const m of marks) await chrome.bookmarks.remove(m.id)
      return false
    }
    await chrome.bookmarks.create({ url, title })
    return true
  },
  // Forgets what the site keeps here (cookies, storage, cache), then loads
  // the page again.
  async clearSiteData({ origin, tabId }: { origin: string; tabId?: number }) {
    await chrome.browsingData.remove(
      { origins: [origin] },
      { cookies: true, localStorage: true, indexedDB: true, cacheStorage: true, serviceWorkers: true, fileSystems: true, cache: true }
    )
    if (tabId !== undefined) await chrome.tabs.reload(tabId).catch(() => {})
  },
  // Turns reader view (reader.ts) on or off: whether it's on now, or null
  // if the page has no article to show.
  async reader(tabId: number) {
    // Close an already-open reader view without re-injecting Readability (~90KB).
    const [closed] = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const open = document.getElementById('grove-reader')
          if (!open) return false
          open.dispatchEvent(new Event('grove-reader-close'))
          return true
        }
      })
      .catch(() => [])
    if (closed?.result) return false
    const [result] = await chrome.scripting.executeScript({ target: { tabId }, files: ['readability.js', 'reader.js'] })
    return result?.result ?? null
  },
  // Zooms the page to Chrome's next zoom level in or out (step 1 or -1),
  // or back to 100% (0).
  async zoom({ tabId, step }: { tabId: number; step: number }) {
    const now = await chrome.tabs.getZoom(tabId)
    const next =
      step === 0
        ? 1
        : step > 0
          ? (ZOOM_LEVELS.find((z) => z > now + 0.001) ?? ZOOM_LEVELS.at(-1)!)
          : (ZOOM_LEVELS.findLast((z) => z < now - 0.001) ?? ZOOM_LEVELS[0])
    await chrome.tabs.setZoom(tabId, next)
  },
  // A pinch over the window's page that reached Grove's UI (main.ts).
  pinchZoom({ tabId, by }: { tabId: number; by: number }) {
    pinchZoom(tabId, by)
  },
  // Opens Chrome's print preview for the page.
  async print(tabId: number) {
    await chrome.scripting.executeScript({ target: { tabId }, func: () => void setTimeout(() => print()) })
  },
  // What the window shows, as a PNG in Downloads (where the downloads
  // panel shows it).
  async screenshot({ windowId, title }: { windowId: number; title?: string }) {
    const url = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' })
    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' at ').replaceAll(':', '.')
    const safeTitle =
      (title || '')
        .replace(/[\x00-\x1f\\/:*?"<>|]+/g, ' ')
        .replace(/^\.+/, '')
        .trim()
        .slice(0, 80) || 'Screenshot'
    const name = `${safeTitle} ${stamp}.png`
    await chrome.downloads.download({ url, filename: name })
  }
}

g.grove = groveApi as unknown as Record<string, (...args: never[]) => unknown>
