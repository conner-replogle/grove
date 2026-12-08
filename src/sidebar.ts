// <grove-sidebar>: the window's workspace, drawn from the Grove host's
// shared model. Every window on a workspace shows the same entries; a click
// asks the host to show that entry here, which moves its page over if it is
// open in another window.
//
// Top to bottom, as in Zen: the Essentials grid (shared by every
// workspace), the workspace's name, its pinned tabs and folders, a
// separator, New Tab and its other tabs and folders (Grove's own: Chrome's
// tab groups only live inside one window). The workspace icons sit at the
// bottom.
//
// A blank window (Zen's) shows only its own tabs: no Essentials, pins,
// folders or workspace icons, and a Move to button that sends its tabs to a
// workspace.
import type { EntryView, WindowState, WorkspaceSummary } from '../shared/protocol.ts'
import { COLORS, MAX_SPLIT, type Group, type SplitLayout } from '../shared/types.ts'
import folderInputSvg from 'lucide-static/icons/folder-input.svg'
import privateSvg from 'lucide-static/icons/venetian-mask.svg'
import { Dragger } from './drag'
import { keyLabel, tabOrder } from '../shared/keys.ts'
import { holdSidebarOut } from './compact'
import { menuKeys, returnToPage, takeKeyboard } from './keyboard'
import { downloadsButton, type Seen } from './downloads'
import { send, subscribe } from './host-client'
import { icons } from './icons'
import sidebarCss from './styles/sidebar.css'
import { svg } from './svg'
import { openNewTabSearch } from './urlbar'
import { updateNotice } from './update-notice'
import { applyWorkspaceTheme } from './theme'
import { COLOR_HEX, colorHex, workspaceEditor, workspaceIcon } from './workspace-editor'
import folderSvg from './zen/folder-icon.svg'
import zenTokens from './zen/tokens.css'

// The icon Grove fetched for a tab that isn't open, else Chrome's favicon
// cache, by the page's own icon URL when the tab has
// reported one (a page looked up by its URL is only found once history has
// stored it), else by the page URL.
const faviconFor = (e: EntryView): string =>
  e.faviconData ??
  `chrome://favicon2/?size=16&scaleFactor=1x&allowGoogleServerFallback=0&${
    e.favicon && /^https?:/.test(e.favicon) ? `iconUrl=${encodeURIComponent(e.favicon)}` : `pageUrl=${encodeURIComponent(e.url)}`
  }`

function cssUrl(url: string): string {
  if (!/^(?:data:image\/|chrome:\/\/favicon2\/|https?:\/\/)/i.test(url)) return 'none'
  const safe = url.replace(/[\r\n\f]/g, '').replace(/[\\"]/g, '\\$&')
  return `url("${safe}")`
}

type MenuItem = [string, () => void] | 'separator'

const BACK_TO_PIN = 'Back to pinned url'

class GroveSidebar extends HTMLElement {
  private readonly root = this.attachShadow({ mode: 'open' })
  // The list and the workspace bar; overlays (menu, editor) sit beside it so
  // a re-render doesn't take them (or the editor's focus) away.
  private readonly body = el('div', 'body')
  private readonly scrollEl = el('div', 'scroll')
  private footLeft?: HTMLElement
  private state?: WindowState
  private lastMainKey = ''
  private lastDownloadsKey = ''
  private menu?: HTMLElement
  private editor?: HTMLElement
  private drag?: Dragger
  private unsub?: () => void
  private ac?: AbortController
  private mounted = false
  // A render that arrived while a drag was under way (it would pull the
  // dragged row out from under the pointer).
  private renderQueued = false
  // The folder being renamed: its field is kept across renders, as each
  // render rebuilds the list.
  private renaming?: { groupId: string; input: HTMLInputElement }
  // Folder-delete two-click arming kept across background renders.
  private armedDelete?: { groupId: string; timer: ReturnType<typeof setTimeout> }
  private rendering = false
  private readonly seenDownloads: Seen = { ids: new Set(), primed: false }
  // The tabs' numbers (Ctrl+1–9), when shown.
  private numbers?: Map<string, number>
  // While the sidebar has the keyboard (Alt+S): what has focus, as its
  // data-nav key ("entry:<id>", "folder:<id>", "new-tab", "workspace"), kept
  // across renders. Each focusable row's menu, by the same key.
  private nav?: { key: string }
  private readonly menus = new Map<string, MenuItem[]>()
  // Digits typed in the sidebar, for a tab number past 9.
  private typed = ''
  private typedTimer?: ReturnType<typeof setTimeout>
  // Marks the list .overflowing while it scrolls (sidebar.css: then it
  // doesn't move the window, as its scroll bar is in it).
  private readonly overflow = new ResizeObserver(([e]) => {
    const scroll = e?.target as HTMLElement | undefined
    scroll?.classList.toggle('overflowing', scroll.scrollHeight > scroll.clientHeight)
  })

  connectedCallback(): void {
    if (this.mounted) return
    this.mounted = true
    this.ac = new AbortController()
    const { signal } = this.ac
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(zenTokens + sidebarCss)
    this.root.adoptedStyleSheets = [sheet]
    this.root.append(this.body)
    this.overflow.observe(this.scrollEl)
    this.drag = new Dragger(this, this.root, () => this.state)
    this.unsub = subscribe((s) => {
      this.state = s
      this.render()
    })
    document.addEventListener(
      'mousedown',
      (ev) => {
        const path = ev.composedPath()
        if (this.menu && !path.includes(this.menu)) this.closeMenu()
        if (this.editor && !path.includes(this.editor)) this.closeEditor()
        // A click anywhere ends keyboard navigation (the click decides
        // where the keyboard goes).
        if (this.nav && !path.includes(this)) this.endNav(false)
      },
      { capture: true, signal }
    )
    this.root.addEventListener('keydown', (ev) => this.navKey(ev as KeyboardEvent), { signal })
    this.root.addEventListener(
      'focusin',
      (ev) => {
        const key = (ev.target as HTMLElement | null)?.dataset?.nav
        if (this.nav && key) this.nav.key = key
      },
      { signal }
    )
    this.root.addEventListener(
      'focusout',
      (ev) => {
        // Focus gone from the sidebar altogether (not a re-render, nor into
        // a menu, the editor or a folder's name field, all in here).
        const to = (ev as FocusEvent).relatedTarget as Node | null
        // (A menu closing takes its focused item with it: focus comes back to
        // the row.)
        const fromMenu = (ev.target as Element | null)?.closest?.('.menu')
        if (!this.nav || this.rendering || fromMenu || (to && this.root.contains(to))) return
        setTimeout(() => {
          if (this.nav && !this.root.activeElement && !this.rendering) this.endNav(false)
        }, 0)
      },
      { signal }
    )
  }

  disconnectedCallback(): void {
    this.mounted = false
    this.unsub?.()
    this.unsub = undefined
    this.ac?.abort()
    this.ac = undefined
    this.drag?.destroy()
    this.drag = undefined
    this.overflow.disconnect()
    clearTimeout(this.typedTimer)
    clearTimeout(this.armedDelete?.timer)
    this.armedDelete = undefined
    this.closeMenu()
    this.closeEditor()
    holdSidebarOut(false, 'nav')
    holdSidebarOut(false, 'rename')
  }

  private mainKey(s: WindowState): string {
    return JSON.stringify([
      s.workspace,
      s.workspaces,
      s.essentials,
      s.activeEntryId,
      s.paused?.entryId,
      s.blank,
      s.private,
      s.organize,
      s.settings.tabNumbers,
      s.update,
      this.renaming?.groupId,
      this.armedDelete?.groupId
    ])
  }

  private render(force = false): void {
    const s = this.state
    if (!s) return
    if (this.drag?.active) {
      this.renderQueued = true
      return
    }
    this.renderQueued = false
    const mKey = this.mainKey(s)
    const dKey = JSON.stringify(s.downloads)
    if (!force && mKey === this.lastMainKey) {
      if (dKey !== this.lastDownloadsKey && this.footLeft) {
        this.lastDownloadsKey = dKey
        this.footLeft.replaceChildren(downloadsButton(s, this.seenDownloads))
      }
      return
    }
    this.lastMainKey = mKey
    this.lastDownloadsKey = dKey

    const ws = s.workspace
    const scroll = this.scrollEl
    const nodes: HTMLElement[] = []
    const order = tabOrder(s)
    this.numbers = s.settings.tabNumbers ? new Map(order.map((e, i) => [e.id, i + 1])) : undefined
    this.menus.clear()

    if (s.essentials.length) {
      const grid = el('div', 'essentials')
      grid.dataset.count = String(s.essentials.length)
      for (const e of s.essentials) grid.append(this.essential(e, s))
      nodes.push(grid)
    }

    const app = (this.getRootNode() as ShadowRoot).host
    if (app) applyWorkspaceTheme(app, colorHex(ws.color))

    nodes.push(s.blank ? this.blankIndicator(s) : this.indicator(s))

    const pinned = ws.entries.filter((e) => e.pinned)
    const tabs = ws.entries.filter((e) => !e.pinned)
    nodes.push(...this.items(pinned, s, 'pinned'))
    // Zen's separator, with its Clear button: closes the workspace's tabs,
    // all but its pins. Organize (with a Workers AI key) sorts loose tabs
    // into folders.
    const sep = el('div', 'pinned-separator')
    sep.dataset.kind = 'tabs-start'
    sep.classList.toggle('empty', !pinned.length && !tabs.length)
    sep.append(el('span', 'line'))
    if (s.organize.available && tabs.some((e) => !e.groupId)) {
      const organize = el('button', 'clear organize')
      organize.type = 'button'
      organize.title = s.organize.error ? `Organize failed: ${s.organize.error}` : 'Sort loose tabs into folders'
      organize.classList.toggle('busy', s.organize.busy)
      organize.classList.toggle('failed', !!s.organize.error)
      organize.disabled = s.organize.busy
      organize.append(svg(icons.sparkles), el('span', '', s.organize.busy ? 'Organizing…' : 'Organize'))
      organize.addEventListener('pointerdown', (ev) => ev.stopPropagation())
      organize.addEventListener('click', () => send({ type: 'organize' }))
      sep.append(organize)
    }
    if (tabs.length) {
      const clear = el('button', 'clear')
      clear.type = 'button'
      clear.title = 'Close all unpinned tabs'
      clear.append(svg(icons.arrowDown), el('span', '', 'Clear'))
      clear.addEventListener('pointerdown', (ev) => ev.stopPropagation())
      clear.addEventListener('click', () => send({ type: 'clearTabs' }))
      sep.append(clear)
    }
    nodes.push(sep)

    const newTab = el('button', 'new-tab')
    newTab.type = 'button'
    newTab.dataset.kind = 'tabs-start'
    newTab.append(iconEl('favicon icon', icons.plus), el('span', 'label', 'New Tab'))
    newTab.addEventListener('click', () => {
      openNewTabSearch()
    })
    newTab.dataset.nav = 'new-tab'
    nodes.push(newTab)

    nodes.push(...this.items(tabs, s, 'tabs'))

    const field = this.renaming?.input
    const typing = !!field && this.root.activeElement === field
    this.rendering = true
    scroll.replaceChildren(...nodes)
    this.body.replaceChildren(...[scroll, updateNotice(s.update), this.foot(s)].filter((n): n is HTMLElement => !!n))
    this.rendering = false
    scroll.classList.toggle('overflowing', scroll.scrollHeight > scroll.clientHeight)
    if (field && !field.isConnected) {
      this.renaming = undefined
      holdSidebarOut(false, 'rename')
    } else if (typing) field?.focus()
    else if (this.nav && !this.menu && !this.editor) this.focusNav()
  }

  private indicator(s: WindowState): HTMLElement {
    const ws = s.workspace
    const indicator = el('div', 'workspace-indicator')
    indicator.dataset.kind = 'pins-start'
    const wsIcon = el('span', 'icon')
    wsIcon.append(workspaceIcon(ws.icon))
    indicator.append(wsIcon, el('span', 'name', ws.name))
    indicator.dataset.nav = 'workspace'
    this.menus.set('workspace', this.workspaceMenu(ws, s))
    indicator.addEventListener('dblclick', () => this.openEditor(ws))
    indicator.addEventListener('contextmenu', (ev) => {
      ev.preventDefault()
      this.openMenu(ev, this.workspaceMenu(ws, s))
    })
    return indicator
  }

  // Zen's blank window: its name in a pill, and Move to, which sends the
  // window's tabs to a workspace (and closes the window). A private window
  // has only its name: its tabs stay private.
  private blankIndicator(s: WindowState): HTMLElement {
    const indicator = el('div', 'workspace-indicator blank')
    if (s.private) {
      const pill = el('span', 'pill')
      pill.append(svg(privateSvg), el('span', '', 'Private'))
      indicator.append(pill)
      return indicator
    }
    const move = el('button', 'move-to')
    move.title = "Move this window's tabs to a workspace"
    move.append(svg(folderInputSvg), el('span', '', 'Move to'))
    move.addEventListener('click', (ev) => {
      ev.stopPropagation()
      this.openMenu(ev, [
        ...s.workspaces.map((w): MenuItem => [w.name, () => send({ type: 'moveWindowTo', workspaceId: w.id })]),
        'separator',
        ['New workspace…', () => this.openEditor(undefined)]
      ])
    })
    indicator.append(el('span', 'pill', 'Blank Window'), move)
    return indicator
  }

  // One section's rows: its loose tabs and splits, and a box for each folder.
  private items(entries: EntryView[], s: WindowState, section: 'pinned' | 'tabs'): HTMLElement[] {
    const out: HTMLElement[] = []
    const seen = new Set<string>()
    const loose: EntryView[] = []
    const flush = (): void => {
      out.push(...this.rows(loose, s, section))
      loose.length = 0
    }
    for (const e of entries) {
      if (!e.groupId) loose.push(e)
      else if (!seen.has(e.groupId)) {
        flush()
        seen.add(e.groupId)
        const group = s.workspace.groups.find((g) => g.id === e.groupId)
        if (group) out.push(this.folder(group, entries.filter((x) => x.groupId === e.groupId), s, section))
      }
    }
    flush()
    return out
  }

  // Tab rows, with a split's tabs (next to each other) in one capsule.
  private rows(entries: EntryView[], s: WindowState, section: 'pinned' | 'tabs'): HTMLElement[] {
    const out: HTMLElement[] = []
    for (let i = 0; i < entries.length; ) {
      const splitId = entries[i].splitId
      let j = i + 1
      while (splitId && j < entries.length && entries[j].splitId === splitId) j++
      out.push(splitId ? this.splitGroup(splitId, entries.slice(i, j), s, section) : this.tabRow(entries[i], s, section))
      i = j
    }
    return out
  }

  // Zen's split group (zen-split-group.inc.css): the split's tabs side by
  // side in one capsule.
  private splitGroup(splitId: string, members: EntryView[], s: WindowState, section: 'pinned' | 'tabs'): HTMLElement {
    const selected = members.some((m) => m.id === s.activeEntryId)
    const box = el('div', `split-group${selected ? ' has-selected' : ''}`)
    box.dataset.split = splitId
    box.dataset.section = section
    for (const m of members) {
      const row = this.tabRow(m, s, section)
      row.classList.add('split-tab')
      box.append(row)
    }
    return box
  }

  // Called by the dragger when a drag ends.
  dragEnded(): void {
    if (this.renderQueued) this.render(true)
  }

  private essential(e: EntryView, s: WindowState): HTMLElement {
    const tile = el('div', `essential${e.id === s.activeEntryId ? ' selected' : ''}${e.live ? '' : ' frozen'}${s.paused?.entryId === e.id ? ' paused' : ''}`)
    tile.title = e.title
    tile.style.setProperty('--favicon', cssUrl(faviconFor(e)))
    tile.append(favicon(e))
    const n = this.numberBadge(e)
    if (n) tile.append(n)
    tile.dataset.kind = 'essential'
    this.wire(tile, e, [
      ...this.pinItems(e, 'Essential'),
      ['Remove from Essentials', () => send({ type: 'setEssential', entryId: e.id, essential: false })],
      ['Pin to this workspace', () => send({ type: 'setPinned', entryId: e.id, pinned: true })],
      // Closing an Essential only unloads it.
      ...(e.live ? (['separator', ['Close', () => send({ type: 'close', entryId: e.id })]] as MenuItem[]) : [])
    ])
    return tile
  }

  private tabRow(e: EntryView, s: WindowState, section: 'pinned' | 'tabs'): HTMLElement {
    const row = el('div', `tab${e.id === s.activeEntryId ? ' selected' : ''}${e.live ? '' : ' frozen'}${s.paused?.entryId === e.id ? ' paused' : ''}`)
    row.title = `${e.title}\n${e.url}`
    const label = el('span', 'label', e.title || e.url || 'New Tab')
    if (section === 'pinned' && e.pinChanged && e.pin) {
      // Zen's changed pin: the icon becomes a button back to the pin's own
      // page, set off from the title by a slash.
      row.classList.add('pin-changed')
      const sublabel = el('span', 'sublabel', BACK_TO_PIN)
      const titles = el('span', 'titles')
      titles.append(label, sublabel)
      row.append(this.resetPinButton(e, sublabel), titles)
    } else row.append(favicon(e), label)
    // A pin's close button only unloads it; an unloaded pin's unpins it.
    const unpin = section === 'pinned' && !e.live
    const close = el('button', 'close')
    close.title = unpin ? 'Unpin tab' : 'Close tab'
    close.append(svg(unpin ? icons.pinOff : icons.x))
    close.addEventListener('mousedown', (ev) => ev.stopPropagation())
    close.addEventListener('pointerdown', (ev) => ev.stopPropagation())
    close.addEventListener('click', (ev) => {
      ev.stopPropagation()
      send(unpin ? { type: 'setPinned', entryId: e.id, pinned: false } : { type: 'close', entryId: e.id })
    })
    const n = this.numberBadge(e)
    if (n) row.append(n)
    row.append(close)
    row.dataset.kind = 'tab'
    row.dataset.section = section
    if (e.groupId) row.dataset.group = e.groupId
    // A private window's tabs stay in private windows.
    const others = s.private ? [] : s.workspaces.filter((w) => w.id !== s.workspace.id)
    // A blank window's only tab is in a window of its own already.
    const ownWindow = !s.blank || s.workspace.entries.length > 1
    this.wire(row, e, [
      ...(section === 'pinned' ? this.pinItems(e, 'pinned') : []),
      ...this.splitItems(e, s),
      ...(s.blank
        ? []
        : ([
            ['Add to Essentials', () => send({ type: 'setEssential', entryId: e.id, essential: true })],
            [e.pinned ? 'Unpin from workspace' : 'Pin to workspace', () => send({ type: 'setPinned', entryId: e.id, pinned: !e.pinned })],
            ...(e.groupId ? [] : [['Add to new folder', () => send({ type: 'newFolder', entryId: e.id })] as MenuItem])
          ] as MenuItem[])),
      ...(others.length || ownWindow ? (['separator'] as MenuItem[]) : []),
      ...others.map((w): MenuItem => [`Move to ${w.name}`, () => send({ type: 'moveToWorkspace', entryId: e.id, workspaceId: w.id })]),
      ...(ownWindow ? [['Move to new window', () => send({ type: 'tearOff', entryId: e.id })] as MenuItem] : []),
      'separator',
      // Closing a pin only unloads it.
      ...(section === 'pinned' ? [] : unloadItem(e, s)),
      ...(section === 'pinned' && !e.live ? [] : [['Close', () => send({ type: 'close', entryId: e.id })] as MenuItem])
    ])
    return row
  }

  // Zen's reset button: shows the pin's own icon on hover; a click takes
  // the tab back there, Ctrl+click keeps this page as a tab of its own.
  private resetPinButton(e: EntryView, sublabel: HTMLElement): HTMLElement {
    const button = el('button', 'reset-pin')
    button.title = 'Reset and pin tab'
    const own = el('img', 'favicon pin-favicon')
    own.src = faviconFor({ ...e, url: e.pin!.url, favicon: e.pin!.favicon, faviconData: undefined })
    own.alt = ''
    own.draggable = false
    button.append(favicon(e), own)
    const hint = (ev: MouseEvent): void => {
      sublabel.textContent = ev.ctrlKey || ev.metaKey ? 'Separate from pinned tab' : BACK_TO_PIN
    }
    button.addEventListener('pointerenter', hint)
    button.addEventListener('pointermove', hint)
    button.addEventListener('pointerleave', () => (sublabel.textContent = BACK_TO_PIN))
    button.addEventListener('mousedown', (ev) => ev.stopPropagation())
    button.addEventListener('pointerdown', (ev) => ev.stopPropagation())
    button.addEventListener('click', (ev) => {
      ev.stopPropagation()
      send({ type: 'resetPin', entryId: e.id, separate: ev.ctrlKey || ev.metaKey })
    })
    return button
  }

  // Zen's items for a pin's or an Essential's own page, once it has gone
  // elsewhere: back to it, or make this page its own.
  private pinItems(e: EntryView, what: 'pinned' | 'Essential'): MenuItem[] {
    if (!e.pin || !e.pinChanged) return []
    return [
      [`Reset ${what} tab`, () => send({ type: 'resetPin', entryId: e.id })],
      [`Replace ${what} URL with current`, () => send({ type: 'replacePin', entryId: e.id })],
      'separator'
    ]
  }

  // Split view, in a tab's menu (Zen's Add Split View…, Join Tabs and
  // Split Out Tab, and its layouts).
  private splitItems(e: EntryView, s: WindowState): MenuItem[] {
    const entries = s.workspace.entries
    const active = entries.find((x) => x.id === s.activeEntryId)
    if (e.splitId) {
      const count = entries.filter((x) => x.splitId === e.splitId).length
      const layout = (label: string, l: SplitLayout): MenuItem => [label, () => send({ type: 'split', entryIds: [e.id], layout: l })]
      return [
        ['Split out tab', () => send({ type: 'unsplit', entryId: e.id })],
        ['Close split view', () => send({ type: 'unsplitAll', splitId: e.splitId! })],
        layout('Side by side', 'vsep'),
        layout('Stacked', 'hsep'),
        ...(count > 2 ? [layout('Grid', 'grid')] : []),
        'separator'
      ]
    }
    if (e.id === s.activeEntryId) {
      return [
        [
          'New split view…',
          () =>
            openNewTabSearch((opened) => {
              if (opened) send({ type: 'splitNextTab', entryId: e.id })
            })
        ],
        'separator'
      ]
    }
    if (!active) return []
    const full = active.splitId && entries.filter((x) => x.splitId === active.splitId).length >= MAX_SPLIT
    if (full) return []
    return [
      [active.splitId ? 'Add to split view' : 'Split with current tab', () => send({ type: 'split', entryIds: [active.id, e.id] })],
      'separator'
    ]
  }

  private folder(group: Group, members: EntryView[], s: WindowState, section: 'pinned' | 'tabs'): HTMLElement {
    const hasSelected = members.some((m) => m.id === s.activeEntryId)
    const box = el('div', `folder${group.collapsed ? ' collapsed' : ''}${hasSelected ? ' has-selected' : ''}`)
    box.style.setProperty('--folder-accent', COLOR_HEX[group.color])
    box.dataset.section = section
    const head = el('div', 'folder-header')
    let label: HTMLElement
    if (this.renaming?.groupId === group.id) {
      label = this.renaming.input
    } else {
      label = el('span', 'label', group.title || 'Folder')
      label.addEventListener('dblclick', (ev) => {
        ev.stopPropagation()
        this.renameFolder(group)
      })
    }
    head.append(iconEl('folder-icon', folderSvg), label)
    head.dataset.kind = 'folder'
    head.dataset.group = group.id
    head.dataset.section = section
    head.dataset.nav = `folder:${group.id}`
    head.addEventListener('pointerdown', (ev) => this.drag?.press(ev, { groupId: group.id }))
    head.addEventListener('click', () => send({ type: 'toggleFolder', groupId: group.id }))
    const folderMenu: MenuItem[] = [
      [
        group.pinned ? 'Unpin from workspace' : 'Pin to workspace',
        () => send({ type: 'setFolderPinned', groupId: group.id, pinned: !group.pinned })
      ],
      ['Rename folder', () => this.renameFolder(group)],
      'separator',
      ['Ungroup', () => send({ type: 'ungroup', groupId: group.id })],
      [`Delete folder and ${tabCount(members.length)}`, () => send({ type: 'deleteFolder', groupId: group.id })]
    ]
    this.menus.set(`folder:${group.id}`, folderMenu)
    head.addEventListener('contextmenu', (ev) => {
      ev.preventDefault()
      this.openMenu(ev, folderMenu)
    })
    head.append(this.deleteFolderButton(group, members.length))
    box.append(head)
    const active = members.find((m) => m.id === s.activeEntryId)
    const shown = group.collapsed
      ? members.filter((m) => m === active || (active?.splitId && m.splitId === active.splitId))
      : members
    if (shown.length) {
      const children = el('div', 'folder-tabs')
      children.append(...this.rows(shown, s, section))
      box.append(children)
    }
    return box
  }

  // Swaps the folder's name for a field: Enter or leaving it saves, Escape
  // cancels.
  private renameFolder(group: Group): void {
    if (this.renaming?.groupId === group.id) return
    const input = el('input', 'rename')
    input.value = group.title
    input.spellcheck = false
    const finish = (save: boolean): void => {
      if (this.renaming?.input !== input) return
      this.renaming = undefined
      holdSidebarOut(false, 'rename')
      const title = input.value.trim()
      if (save && title && title !== group.title) send({ type: 'renameFolder', groupId: group.id, title })
      this.render(true)
    }
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation()
      if (ev.key === 'Enter') finish(true)
      else if (ev.key === 'Escape') finish(false)
    })
    input.addEventListener('blur', (ev) => {
      if (this.rendering) return
      const to = ev.relatedTarget as Node | null
      if (this.nav && (!to || !this.root.contains(to))) this.endNav(false)
      finish(true)
    })
    // Clicks in the field mustn't fold the folder or start a drag.
    for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick']) input.addEventListener(type, (ev) => ev.stopPropagation())
    this.renaming = { groupId: group.id, input }
    holdSidebarOut(true, 'rename')
    this.render(true)
    input.focus()
    input.select()
  }

  private disarmFolderDelete(groupId?: string): void {
    if (!this.armedDelete) return
    if (groupId && this.armedDelete.groupId !== groupId) return
    clearTimeout(this.armedDelete.timer)
    this.armedDelete = undefined
  }

  // Deletes the folder with its tabs. The first click only arms it (the
  // button turns red), so a stray click can't close a whole folder.
  private deleteFolderButton(group: Group, count: number): HTMLElement {
    const button = el('button', 'close folder-delete')
    button.type = 'button'
    const idle = `Delete folder and ${tabCount(count)}`
    const armed = this.armedDelete?.groupId === group.id
    button.classList.toggle('armed', armed)
    button.title = armed ? 'Click again to delete' : idle
    button.append(svg(icons.trash))
    const reset = (): void => {
      this.disarmFolderDelete(group.id)
      button.classList.remove('armed')
      button.title = idle
    }
    button.addEventListener('mousedown', (ev) => ev.stopPropagation())
    button.addEventListener('pointerdown', (ev) => ev.stopPropagation())
    button.addEventListener('mouseleave', reset)
    button.addEventListener('click', (ev) => {
      ev.stopPropagation()
      if (!count || this.armedDelete?.groupId === group.id) {
        reset()
        return send({ type: 'deleteFolder', groupId: group.id })
      }
      this.disarmFolderDelete()
      button.classList.add('armed')
      button.title = 'Click again to delete'
      this.armedDelete = {
        groupId: group.id,
        timer: setTimeout(() => {
          this.disarmFolderDelete(group.id)
          this.render(true)
        }, 3000)
      }
    })
    return button
  }

  private foot(s: WindowState): HTMLElement {
    const foot = el('div', 'foot')
    const switcher = el('div', 'workspace-switcher')
    for (const w of s.workspaces) {
      const active = w.id === s.workspace.id
      const b = el('button', active ? 'active' : '')
      b.type = 'button'
      b.title = w.name
      b.style.setProperty('--ws-color', colorHex(w.color))
      b.dataset.kind = 'workspace'
      b.dataset.workspace = w.id
      b.append(workspaceIcon(w.icon))
      b.addEventListener('pointerdown', (ev) => this.drag?.press(ev, { workspaceId: w.id }))
      b.addEventListener('click', () => send({ type: 'switchWorkspace', workspaceId: w.id }))
      b.addEventListener('contextmenu', (ev) => {
        ev.preventDefault()
        this.openMenu(ev, this.workspaceMenu(w, s))
      })
      switcher.append(b)
    }
    const add = el('button', 'tbtn')
    add.type = 'button'
    add.title = 'New workspace'
    add.append(svg(icons.plus))
    add.addEventListener('click', () => this.openEditor(undefined))
    // Bottom left, as in Zen: downloads. Settings (and in Debug mode, the
    // bug report) are in the app menu (app-menu.ts).
    const left = el('div', 'foot-left')
    left.append(downloadsButton(s, this.seenDownloads))
    this.footLeft = left
    // A blank window has no workspaces of its own to switch between.
    if (s.blank) foot.append(left)
    else foot.append(left, switcher, add)
    return foot
  }

  private workspaceMenu(w: WorkspaceSummary, s: WindowState): MenuItem[] {
    return [
      ['Edit workspace…', () => this.openEditor(w)],
      ['New workspace…', () => this.openEditor(undefined)],
      'separator',
      ['New blank window', () => send({ type: 'newBlankWindow' })],
      ['New private window', () => send({ type: 'newPrivateWindow' })],
      ...(s.workspaces.length > 1
        ? (['separator', ['Delete workspace', () => send({ type: 'deleteWorkspace', workspaceId: w.id })]] as MenuItem[])
        : [])
    ]
  }

  private openEditor(existing: WorkspaceSummary | undefined): void {
    this.closeMenu()
    this.closeEditor()
    const s = this.state
    if (!s) return
    const used = s.workspaces.map((w) => w.color)
    const defaults = {
      name: `Workspace ${s.workspaces.length + 1}`,
      color: COLORS.find((c) => !used.includes(c)) ?? 'gray'
    }
    holdSidebarOut(true, 'editor')
    this.editor = workspaceEditor(existing, defaults, (fields) => {
      this.closeEditor()
      if (this.nav) setTimeout(() => this.focusNav(), 0)
      if (!fields) return
      if (existing) send({ type: 'editWorkspace', workspaceId: existing.id, ...fields })
      else send({ type: 'newWorkspace', ...fields })
    })
    this.root.append(this.editor)
  }

  private closeEditor(): void {
    if (!this.editor) return
    this.editor.remove()
    this.editor = undefined
    holdSidebarOut(false, 'editor')
  }

  private wire(node: HTMLElement, e: EntryView, menu: MenuItem[]): void {
    node.dataset.entry = e.id
    node.dataset.nav = `entry:${e.id}`
    this.menus.set(`entry:${e.id}`, menu)
    node.addEventListener('mousedown', (ev) => {
      if (ev.button === 0) send({ type: 'activate', entryId: e.id })
      else if (ev.button === 1) ev.preventDefault()
    })
    node.addEventListener('pointerdown', (ev) => this.drag?.press(ev, { entryId: e.id }))
    node.addEventListener('auxclick', (ev) => {
      if (ev.button === 1) send({ type: 'close', entryId: e.id })
    })
    node.addEventListener('contextmenu', (ev) => {
      ev.preventDefault()
      this.openMenu(ev, menu)
    })
  }

  // A small Grove menu for Grove's own model (pins, Essentials, folders and
  // workspaces are shared across windows, so Chrome's per-window tab menu
  // can't manage them).
  private openMenu(ev: MouseEvent, items: MenuItem[]): void {
    this.openMenuAt(ev.clientX, ev.clientY, items)
  }

  // `keyboard`: opened from the keyboard, with focus on its first item;
  // the keyboard goes back to the sidebar's row when it closes.
  private openMenuAt(x: number, y: number, items: MenuItem[], keyboard = false): void {
    this.closeMenu()
    this.closeEditor()
    const menu = el('div', 'menu')
    menu.setAttribute('role', 'menu')
    // No separator first, last or twice in a row.
    const shown: MenuItem[] = []
    for (const item of items) {
      if (item === 'separator') {
        if (shown.length > 0 && shown[shown.length - 1] !== 'separator') shown.push(item)
      } else {
        shown.push(item)
      }
    }
    if (shown[shown.length - 1] === 'separator') shown.pop()
    for (const item of shown) {
      if (item === 'separator') {
        menu.append(el('div', 'menu-separator'))
        continue
      }
      const [label, run] = item
      const button = el('button', 'menu-item', label)
      button.type = 'button'
      button.setAttribute('role', 'menuitem')
      button.addEventListener('mousedown', (e) => e.stopPropagation())
      button.addEventListener('click', () => {
        this.closeMenu()
        run()
        // Back to the row, unless what it ran took the keyboard (the
        // workspace editor, a folder's name field).
        if (this.nav) setTimeout(() => !this.editor && !this.renaming && this.focusNav(), 0)
      })
      menu.append(button)
    }
    menu.addEventListener('mousedown', (e) => e.stopPropagation())
    menu.addEventListener('keydown', (e) => {
      if (menuKeys(e, [...menu.querySelectorAll<HTMLElement>('.menu-item')])) return e.stopPropagation()
      if (e.key === 'Escape' || (e.key === 'Tab' && !e.ctrlKey)) {
        e.preventDefault()
        e.stopPropagation()
        this.closeMenu()
        if (this.nav) this.focusNav()
      }
    })
    this.menu = menu
    holdSidebarOut(true, 'menu')
    this.root.append(menu)
    // Keep it inside the sidebar: open upward near the bottom.
    const box = this.getBoundingClientRect()
    const w = menu.offsetWidth || 170
    const h = menu.offsetHeight
    const top = Math.min(y - box.top, box.height - h - 4)
    menu.style.left = `${Math.max(0, Math.min(x - box.left, box.width - w - 4))}px`
    menu.style.top = `${Math.max(0, top)}px`
    if (keyboard) menu.querySelector<HTMLElement>('.menu-item')?.focus()
  }

  private closeMenu(): void {
    if (!this.menu) return
    this.menu.remove()
    this.menu = undefined
    holdSidebarOut(false, 'menu')
  }

  // ---- Tab numbers and the keyboard (src/keys.ts, shared/keys.ts) ----

  // A tab's number: Ctrl+1–8 reach the first eight and Ctrl+9 the last;
  // the ones between are dimmer (Ctrl+Shift+A, then the number).
  private numberBadge(e: EntryView): HTMLElement | undefined {
    const n = this.numbers?.get(e.id)
    if (!n) return undefined
    const last = n === this.numbers!.size
    const badge = el('span', `tab-number${n > 8 && !last ? ' far' : ''}`, String(n))
    const mac = navigator.platform.startsWith('Mac')
    badge.title = n <= 8 ? keyLabel(`Ctrl+${n}`, mac) : last ? `${keyLabel('Ctrl+9', mac)} (the last tab)` : `${keyLabel('Ctrl+Shift+A', mac)}, then ${n}`
    return badge
  }

  // Alt+S: the sidebar takes the keyboard, on the window's tab. (In
  // compact mode it comes out over the page meanwhile.) `then` runs once
  // it has it.
  focusList(then?: () => void): void {
    if (!this.state) return
    holdSidebarOut(true, 'nav')
    takeKeyboard(() => {
      const items = this.navItems()
      if (!items.length) {
        holdSidebarOut(false, 'nav')
        return
      }
      const active = this.state?.activeEntryId
      const activeKey = active ? `entry:${active}` : ''
      const key = activeKey && items.some((n) => n.dataset.nav === activeKey) ? activeKey : items[0].dataset.nav!
      this.nav = { key }
      this.focusNav()
      then?.()
    })
  }

  // Alt+M: the window's tab's menu, from the keyboard.
  openTabMenu(): void {
    const active = this.state?.activeEntryId
    if (!active) return
    this.focusList(() => this.openNavMenu(`entry:${active}`))
  }

  // Alt+W: the workspace's menu (edit, new, delete).
  openWorkspaceMenu(): void {
    if (this.state?.blank) return
    this.focusList(() => {
      this.nav = { key: 'workspace' }
      this.focusNav()
      this.openNavMenu('workspace')
    })
  }

  private openNavMenu(key: string): void {
    const node = this.navItem(key)
    const items = this.menus.get(key)
    if (!node || !items?.length) return
    const r = node.getBoundingClientRect()
    this.openMenuAt(r.left + 24, r.bottom, items, true)
  }

  private navItems(): HTMLElement[] {
    return [...this.root.querySelectorAll<HTMLElement>('[data-nav]')].filter((n) => n.offsetParent !== null)
  }

  private navItem(key: string): HTMLElement | undefined {
    return this.navItems().find((n) => n.dataset.nav === key)
  }

  // Focus on the row navigation is at, or on the window's tab if that row
  // has gone (closed, moved to another workspace).
  private focusNav(): void {
    if (!this.nav) return
    const items = this.navItems()
    const active = this.state?.activeEntryId
    const node =
      items.find((n) => n.dataset.nav === this.nav!.key) ??
      (active ? items.find((n) => n.dataset.nav === `entry:${active}`) : undefined) ??
      items[0]
    if (!node) return
    this.nav.key = node.dataset.nav!
    // (Rows take focus only from the keyboard: a click on one stays a click.)
    node.tabIndex = -1
    this.toggleAttribute('keyboard-nav', true)
    node.focus({ preventScroll: true })
    node.scrollIntoView({ block: 'nearest' })
  }

  // Leaves keyboard navigation; `toPage` gives the page the keyboard.
  private endNav(toPage = true): void {
    if (!this.nav) return
    this.nav = undefined
    this.closeMenu()
    this.removeAttribute('keyboard-nav')
    holdSidebarOut(false, 'nav')
    if (toPage) returnToPage()
    else (this.root.activeElement as HTMLElement | null)?.blur()
  }

  private navKey(ev: KeyboardEvent): void {
    const target = ev.target as HTMLElement
    const key = target.dataset?.nav
    if (!this.nav || !key || ev.isComposing || ev.ctrlKey || ev.altKey || ev.metaKey) return
    const items = this.navItems()
    const at = items.indexOf(target)
    const moveTo = (i: number): void => {
      const node = items[Math.max(0, Math.min(items.length - 1, i))]
      if (!node) return
      this.nav!.key = node.dataset.nav!
      this.focusNav()
    }
    const [kind, id] = key.includes(':') ? [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)] : [key, '']
    const group = kind === 'folder' ? this.state?.workspace.groups.find((g) => g.id === id) : undefined
    const entry = kind === 'entry' ? [...(this.state?.essentials ?? []), ...(this.state?.workspace.entries ?? [])].find((e) => e.id === id) : undefined
    let handled = true
    switch (ev.key) {
      case 'ArrowDown':
        moveTo(at + 1)
        break
      case 'ArrowUp':
        moveTo(at - 1)
        break
      case 'Tab':
        moveTo(at + (ev.shiftKey ? -1 : 1))
        break
      case 'Home':
        moveTo(0)
        break
      case 'End':
        moveTo(items.length - 1)
        break
      case 'Enter':
      case ' ':
        if (entry) {
          this.endNav(true)
          if (entry.id !== this.state?.activeEntryId) send({ type: 'activate', entryId: entry.id })
        } else if (group) send({ type: 'toggleFolder', groupId: group.id })
        else if (kind === 'new-tab') {
          // The search takes the keyboard itself.
          this.endNav(false)
          openNewTabSearch()
        } else if (kind === 'workspace' && this.state && !this.state.blank) this.openEditor(this.state.workspaces.find((w) => w.id === this.state!.workspace.id))
        break
      case 'ArrowRight':
        if (group?.collapsed) send({ type: 'toggleFolder', groupId: group.id })
        else handled = false
        break
      case 'ArrowLeft':
        if (group && !group.collapsed) send({ type: 'toggleFolder', groupId: group.id })
        else if (entry?.groupId) {
          this.nav.key = `folder:${entry.groupId}`
          this.focusNav()
        } else handled = false
        break
      case 'Delete':
      case 'Backspace':
        if (entry) {
          // Focus goes on to the next row (or the one before, at the end).
          const next = items[at + 1]?.dataset.nav?.startsWith('entry:') ? items[at + 1] : items[at - 1]
          if (next) this.nav.key = next.dataset.nav!
          send({ type: 'close', entryId: entry.id })
        } else handled = false
        break
      case 'F2':
        if (group) this.renameFolder(group)
        else if (kind === 'workspace' && this.state) this.openEditor(this.state.workspaces.find((w) => w.id === this.state!.workspace.id))
        else handled = false
        break
      case 'ContextMenu':
      case 'm':
      case 'M':
        this.openNavMenu(key)
        break
      case 'F10':
        if (ev.shiftKey) this.openNavMenu(key)
        else handled = false
        break
      case 'Escape':
        this.endNav(true)
        break
      default:
        if (/^[0-9]$/.test(ev.key)) this.typeNumber(ev.key)
        else handled = false
    }
    if (handled) {
      ev.preventDefault()
      ev.stopPropagation()
    }
  }

  // Digits typed in the sidebar go to that tab's row (Enter opens it):
  // "1", "2" within a moment is tab 12.
  private typeNumber(digit: string): void {
    clearTimeout(this.typedTimer)
    this.typed += digit
    this.typedTimer = setTimeout(() => (this.typed = ''), 900)
    const want = Number(this.typed)
    const found = [...(this.numbers ?? [])].find(([, n]) => n === want)
    // Without numbers shown, the same order.
    const id = found?.[0] ?? (this.state ? tabOrder(this.state)[want - 1]?.id : undefined)
    if (!id || !this.nav) return
    if (this.navItem(`entry:${id}`)) {
      this.nav.key = `entry:${id}`
    } else {
      const entry = this.state?.workspace.entries.find((e) => e.id === id)
      if (entry?.groupId && this.navItem(`folder:${entry.groupId}`)) this.nav.key = `folder:${entry.groupId}`
      else return
    }
    this.focusNav()
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}

function iconEl(cls: string, markup: string): HTMLElement {
  const span = el('span', cls)
  span.append(svg(markup))
  return span
}

function favicon(e: EntryView): HTMLElement {
  if (e.loading) return el('span', 'favicon loading')
  // A blank tab is a page like any other: a globe, never the + of the
  // New Tab button.
  if (!e.url || e.url.startsWith('chrome://newtab')) return iconEl('favicon icon blank-page', icons.globe)
  const img = el('img', 'favicon')
  img.src = faviconFor(e)
  img.alt = ''
  img.draggable = false
  return img
}

customElements.define('grove-sidebar', GroveSidebar)

// Unloading frees a page's memory; selecting the tab reopens it as it was.
function unloadItem(e: EntryView, s?: WindowState): MenuItem[] {
  return e.live && !s?.private ? [['Unload tab', () => send({ type: 'unload', entryId: e.id })]] : []
}

function tabCount(n: number): string {
  return n === 1 ? '1 tab' : `${n} tabs`
}
