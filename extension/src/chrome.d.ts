// Minimal ambient types for Chrome Extension MV3 APIs and Mozilla Readability
// used by Grove's bridge extension scripts (extension/src/*.ts).
declare namespace chrome {
  export interface Event<T extends (...args: never[]) => void> {
    addListener(callback: T): void
    removeListener(callback: T): void
  }

  export namespace tabs {
    interface Tab {
      id?: number
      windowId: number
      index: number
      active: boolean
      url?: string
      pendingUrl?: string
      title?: string
      favIconUrl?: string
      status?: string
      audible?: boolean
      openerTabId?: number
      incognito?: boolean
      sessionId?: string
    }
    interface TabChangeInfo {
      url?: string
      title?: string
      favIconUrl?: string
      status?: string
      audible?: boolean
    }
    function get(tabId: number): Promise<Tab>
    function query(queryInfo: { windowId?: number }): Promise<Tab[]>
    function create(props: { windowId?: number; url?: string; active?: boolean }): Promise<Tab>
    function update(tabId: number, props: { url?: string; active?: boolean }): Promise<Tab>
    function move(tabId: number, props: { windowId: number; index: number }): Promise<Tab | Tab[]>
    function remove(tabIds: number | number[]): Promise<void>
    function reload(tabId: number): Promise<void>
    function getZoom(tabId: number): Promise<number>
    function setZoom(tabId: number, zoomFactor: number): Promise<void>
    function detectLanguage(tabId: number): Promise<string>
    function sendMessage<T = unknown>(tabId: number, message: unknown): Promise<T>
    function captureVisibleTab(windowId: number, options: { format: 'jpeg' | 'png'; quality?: number }): Promise<string>
    const onCreated: Event<(tab: Tab) => void>
    const onRemoved: Event<(tabId: number, info: { windowId: number; isWindowClosing: boolean }) => void>
    const onUpdated: Event<(tabId: number, changeInfo: TabChangeInfo, tab: Tab) => void>
    const onActivated: Event<(activeInfo: { tabId: number; windowId: number }) => void>
    const onAttached: Event<(tabId: number, attachInfo: { newWindowId: number }) => void>
    const onMoved: Event<(tabId: number, moveInfo: { windowId: number }) => void>
  }

  export namespace windows {
    interface Window {
      id?: number
      type?: string
      focused?: boolean
      incognito?: boolean
      state?: string
      left?: number
      top?: number
      width?: number
      height?: number
      tabs?: tabs.Tab[]
    }
    function get(windowId: number): Promise<Window>
    function getAll(options?: { populate?: boolean; windowTypes?: string[] }): Promise<Window[]>
    function getLastFocused(): Promise<Window>
    function create(options: {
      type?: string
      focused?: boolean
      url?: string
      tabId?: number
      incognito?: boolean
      left?: number
      top?: number
    }): Promise<Window>
    function update(windowId: number, options: { focused?: boolean }): Promise<Window>
    function remove(windowId: number): Promise<void>
    const onCreated: Event<(window: Window) => void>
    const onRemoved: Event<(windowId: number) => void>
  }

  export namespace sessions {
    interface Session {
      tab?: tabs.Tab & { sessionId: string }
      window?: windows.Window & { sessionId: string }
    }
    const MAX_SESSION_RESULTS: number
    function getRecentlyClosed(filter?: { maxResults?: number }): Promise<Session[]>
    function restore(sessionId?: string): Promise<Session>
    const onChanged: Event<() => void> | undefined
  }

  export interface DebuggerApi {
    getTargets(): Promise<{
      id: string
      type: string
      tabId?: number
    }[]>
  }
  const _debugger: DebuggerApi
  export { _debugger as debugger }

  export namespace commands {
    interface Command {
      name?: string
      shortcut?: string
    }
    function getAll(): Promise<Command[]>
    const onCommand: Event<(command: string, tab?: tabs.Tab) => void>
  }

  export namespace idle {
    function setDetectionInterval(intervalInSeconds: number): void
    const onStateChanged: Event<(newState: 'active' | 'idle' | 'locked') => void>
  }

  export namespace runtime {
    interface MessageSender {
      tab?: tabs.Tab
      url?: string
      frameId?: number
    }
    function sendMessage<T = unknown>(message: unknown): Promise<T>
    const onMessage: Event<(message: Record<string, unknown>, sender: MessageSender, sendResponse: (response?: unknown) => void) => boolean | void>
  }

  export namespace contentSettings {
    interface ContentSetting {
      get(details: { primaryUrl: string; incognito?: boolean }): Promise<{ setting: string }>
      set(details: { primaryPattern: string; setting: string; scope?: 'regular' | 'incognito_session_only' }): Promise<void>
    }
    const automaticDownloads: ContentSetting
    const notifications: ContentSetting
    const location: ContentSetting
    const camera: ContentSetting
    const microphone: ContentSetting
    const clipboard: ContentSetting
    const popups: ContentSetting
    const sound: ContentSetting
    const javascript: ContentSetting
    const images: ContentSetting
  }

  export namespace downloads {
    interface DownloadItem {
      id: number
      url: string
      finalUrl?: string
      filename: string
      state: 'in_progress' | 'interrupted' | 'complete'
      paused: boolean
      canResume: boolean
      bytesReceived: number
      totalBytes: number
      exists: boolean
      error?: string
      startTime: string
      incognito?: boolean
    }
    function search(query: { id?: number; state?: string; orderBy?: string[]; limit?: number }): Promise<DownloadItem[]>
    function getFileIcon(id: number, options?: { size?: 16 | 32 }): Promise<string>
    function open(id: number): Promise<void>
    function show(id: number): Promise<void>
    function pause(id: number): Promise<void>
    function resume(id: number): Promise<void>
    function cancel(id: number): Promise<void>
    function erase(query: { id?: number; state?: string }): Promise<number[]>
    function download(options: { url: string; filename?: string }): Promise<number>
    const onCreated: Event<(item: DownloadItem) => void>
    const onChanged: Event<(delta: { id: number; state?: { current?: string } }) => void>
    const onErased: Event<(downloadId: number) => void>
  }

  export namespace history {
    interface HistoryItem {
      url?: string
      title?: string
      visitCount?: number
      typedCount?: number
      lastVisitTime?: number
    }
    function search(query: { text: string; startTime?: number; maxResults?: number }): Promise<HistoryItem[]>
    function deleteUrl(details: { url: string }): Promise<void>
    const onVisited: Event<(item: HistoryItem) => void>
    const onVisitRemoved: Event<(removed: { allHistory: boolean; urls?: string[] }) => void>
  }

  export namespace management {
    interface ExtensionInfo {
      id: string
      name: string
      version: string
      enabled: boolean
      installType: string
    }
    function get(id: string): Promise<ExtensionInfo>
    function getAll(): Promise<ExtensionInfo[]>
    function setEnabled(id: string, enabled: boolean): Promise<void>
    function getPermissionWarningsByManifest(manifestStr: string): Promise<string[]>
    const onUninstalled: Event<(id: string) => void>
  }

  export namespace bookmarks {
    interface BookmarkTreeNode {
      id: string
    }
    function search(query: { url: string }): Promise<BookmarkTreeNode[]>
    function create(bookmark: { url: string; title?: string }): Promise<BookmarkTreeNode>
    function remove(id: string): Promise<void>
  }

  export namespace browsingData {
    function remove(
      options: { origins: string[] },
      dataToRemove: Record<string, boolean>
    ): Promise<void>
  }

  export namespace scripting {
    interface InjectionResult<T = unknown> {
      result?: T
    }
    function executeScript<T = unknown>(injection: {
      target: { tabId: number }
      func?: () => T
      files?: string[]
    }): Promise<InjectionResult<T>[]>
  }

  export namespace i18n {
    function getUILanguage(): string
  }
}

declare class Readability {
  constructor(doc: Document)
  parse(): {
    title?: string | null
    byline?: string | null
    siteName?: string | null
    content?: string | null
  } | null
}
