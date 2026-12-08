// Downloads, as in Zen: a button at the bottom left of the sidebar (with a
// ring showing progress while anything downloads) opens a panel over the
// bottom left of the page listing recent downloads. Click a finished one
// to open it. The list is Chrome's own, through the host.
import downloadSvg from 'lucide-static/icons/download.svg'
import fileSvg from 'lucide-static/icons/file.svg'
import folderOpenSvg from 'lucide-static/icons/folder-open.svg'
import pauseSvg from 'lucide-static/icons/pause.svg'
import playSvg from 'lucide-static/icons/play.svg'
import rotateCcwSvg from 'lucide-static/icons/rotate-ccw.svg'
import type { DownloadAction, DownloadView, WindowState } from '../shared/protocol.ts'
import { deepActiveElement } from './keyboard'
import { send, subscribe } from './host-client'
import { icons } from './icons'
import { svg } from './svg'

const TOGGLE = 'grove-downloads-toggle'

export function toggleDownloads(): void {
  window.dispatchEvent(new Event(TOGGLE))
}

// The sidebar's button: the download arrow, a ring for overall progress,
// and a pulse when a download starts.
// `seen`: the downloads this window has shown already (none yet: `primed`
// is false, and nothing pulses).
export interface Seen {
  ids: Set<number>
  primed: boolean
}

export function downloadProgress(running: DownloadView[]): { progress: number; indeterminate: boolean } {
  const known = running.filter((d) => d.total > 0)
  if (!known.length) return { progress: 0.1, indeterminate: true }
  const total = known.reduce((n, d) => n + d.total, 0)
  const got = known.reduce((n, d) => n + Math.min(d.received, d.total), 0)
  return { progress: Math.max(0, Math.min(1, total > 0 ? got / total : 0)), indeterminate: false }
}

export function downloadsButton(s: WindowState, seen: Seen): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'tbtn downloads-button'
  b.title = 'Downloads'
  b.setAttribute('aria-label', 'Downloads')
  b.append(svg(downloadSvg))
  const running = s.downloads.filter((d) => d.state === 'in_progress' && !d.paused)
  if (running.length) {
    const { progress, indeterminate } = downloadProgress(running)
    b.classList.add('active')
    b.style.setProperty('--progress', String(progress))
    b.classList.toggle('indeterminate', indeterminate)
  }
  const fresh = s.downloads.some((d) => !seen.ids.has(d.id))
  for (const d of s.downloads) seen.ids.add(d.id)
  if (fresh && seen.primed) b.classList.add('pulse')
  seen.primed = true
  b.addEventListener('click', toggleDownloads)
  return b
}

export function showDownloads(main: () => HTMLElement | null): void {
  let panel: HTMLElement | undefined
  let latest: DownloadView[] = []
  let lastKey = ''

  const onWindowKey = (e: KeyboardEvent): void => {
    if (panel && e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
    }
  }
  const onBlur = (): void => close()

  const close = (): void => {
    if (!panel) return
    window.removeEventListener('keydown', onWindowKey, true)
    window.removeEventListener('blur', onBlur)
    panel.remove()
    panel = undefined
    lastKey = ''
  }
  const render = (force = false): void => {
    if (!panel) return
    const key = JSON.stringify(latest)
    if (!force && key === lastKey) return
    lastKey = key
    const prevScroll = panel.querySelector<HTMLElement>('.grove-downloads-list')?.scrollTop ?? 0
    const active = deepActiveElement() as HTMLElement | null
    const focusKey = active && panel.contains(active) ? active.dataset.focusKey : undefined
    panel.replaceChildren(...content(latest))
    const list = panel.querySelector<HTMLElement>('.grove-downloads-list')
    if (list) list.scrollTop = prevScroll
    if (focusKey) panel.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(focusKey)}"]`)?.focus()
  }
  window.addEventListener(TOGGLE, () => {
    if (panel) return close()
    const host = main()
    if (!host) return
    panel = el('div', 'grove-downloads')
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-label', 'Downloads')
    window.addEventListener('keydown', onWindowKey, true)
    window.addEventListener('blur', onBlur)
    host.append(panel)
    render(true)
  })
  // A click anywhere else closes it.
  document.addEventListener(
    'mousedown',
    (e) => {
      if (!panel) return
      const path = e.composedPath()
      if (path.includes(panel) || path.some((n) => n instanceof Element && n.classList.contains('downloads-button'))) return
      close()
    },
    true
  )
  subscribe((s) => {
    latest = s.downloads
    render()
  })
}

function content(downloads: DownloadView[]): HTMLElement[] {
  const head = el('div', 'grove-downloads-head')
  head.append(el('span', 'grove-downloads-title', 'Downloads'))
  if (downloads.some((d) => d.state !== 'in_progress')) {
    const clear = el('button', 'grove-downloads-clear', 'Clear')
    clear.type = 'button'
    clear.dataset.focusKey = 'clear'
    clear.title = 'Take finished downloads off the list (the files stay)'
    clear.addEventListener('click', () => send({ type: 'clearDownloads' }))
    head.append(clear)
  }
  if (!downloads.length) return [head, el('div', 'grove-downloads-empty', 'No downloads yet')]
  const list = el('div', 'grove-downloads-list')
  for (const d of downloads) list.append(row(d))
  return [head, list]
}

function row(d: DownloadView): HTMLElement {
  const act = (action: DownloadAction) => (e: Event) => {
    e.stopPropagation()
    send({ type: 'download', id: d.id, action })
  }
  const done = d.state === 'complete'
  const gone = done && !d.exists
  const r = el('div', `grove-download ${d.state}${d.paused ? ' paused' : ''}${gone ? ' gone' : ''}`)
  r.title = d.url
  const icon = el('span', 'grove-download-icon')
  if (d.icon) {
    const img = document.createElement('img')
    img.src = d.icon
    img.alt = ''
    icon.append(img)
  } else {
    icon.append(svg(fileSvg))
  }
  const text = el('div', 'grove-download-text')
  text.append(el('span', 'grove-download-name', d.name), el('span', 'grove-download-sub', describe(d)))
  if (d.state === 'in_progress') {
    const bar = el('div', 'grove-download-bar')
    const fill = el('div', 'grove-download-fill')
    const pct = d.total > 0 ? Math.max(0, Math.min(100, Math.round((d.received / d.total) * 100))) : 30
    fill.style.width = `${pct}%`
    bar.classList.toggle('indeterminate', !(d.total > 0))
    bar.append(fill)
    text.append(bar)
  }
  const actions = el('div', 'grove-download-actions')
  const button = (markup: string, title: string, action: DownloadAction): void => {
    const b = el('button', 'grove-download-action')
    b.type = 'button'
    b.title = title
    b.setAttribute('aria-label', `${title}: ${d.name}`)
    b.dataset.focusKey = `${d.id}:${action}`
    b.append(svg(markup))
    b.addEventListener('click', act(action))
    actions.append(b)
  }
  if (d.state === 'in_progress') {
    if (d.paused) button(playSvg, 'Resume', 'resume')
    else button(pauseSvg, 'Pause', 'pause')
    button(icons.x, 'Cancel', 'cancel')
  } else if (d.state === 'interrupted') {
    if (d.canResume) button(playSvg, 'Resume', 'resume')
    else button(rotateCcwSvg, 'Try again', 'retry')
    button(icons.x, 'Remove from list', 'remove')
  } else {
    if (!gone) button(folderOpenSvg, 'Show in folder', 'show')
    button(icons.x, 'Remove from list', 'remove')
  }
  r.append(icon, text, actions)
  if (done && !gone) {
    r.tabIndex = 0
    r.setAttribute('role', 'button')
    r.dataset.focusKey = `${d.id}:open`
    r.addEventListener('click', act('open'))
    r.addEventListener('keydown', (e) => {
      if (e.target === r && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault()
        send({ type: 'download', id: d.id, action: 'open' })
      }
    })
  }
  return r
}

function describe(d: DownloadView): string {
  if (d.state === 'complete') return d.exists ? size(d.total || d.received) : 'Deleted'
  if (d.state === 'interrupted') return d.error === 'USER_CANCELED' ? 'Canceled' : `Failed${d.error ? ` · ${reason(d.error)}` : ''}`
  const of = d.total ? `${size(d.received)} of ${size(d.total)}` : size(d.received)
  return d.paused ? `Paused · ${of}` : of
}

function reason(error: string): string {
  return error.replace(/^(FILE|NETWORK|SERVER|USER|CRASH)_/, '').toLowerCase().replace(/_/g, ' ')
}

export function size(bytes: number): string {
  const b = Math.max(0, bytes)
  if (b < 1024) return `${Math.round(b)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let n = b / 1024
  let u = 0
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024
    u++
  }
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[u]}`
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}
