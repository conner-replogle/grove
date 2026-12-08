// grove-workspaces.json in the profile dir: loaded once, saved debounced, written
// to a temp file and renamed over the old one so a crash never leaves half
// a file.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { COLORS, isWorkspaceColor, type Color, type Entry, type Model, type Workspace } from '../shared/types.ts'
import { emptyModel, normalize } from './model.ts'
import { parseSplits } from './split.ts'

const SAVE_DELAY_MS = 500

export class Store {
  private timer: NodeJS.Timeout | undefined
  private pending: Model | undefined
  private inflight: Model | undefined
  private gen = 0
  private seq = 0
  private writing: Promise<void> = Promise.resolve()

  readonly path: string

  constructor(path: string) {
    this.path = path
  }

  load(): Model {
    let text: string
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyModel()
      console.error(`grove: can't read ${this.path}:`, err)
      throw err
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (err) {
      console.error(`grove: can't parse ${this.path}, starting fresh:`, err)
      this.backUpBroken()
      return emptyModel()
    }
    const model = parseModel(raw)
    if (!model) {
      console.error(`grove: ${this.path} is not a workspace model, starting fresh`)
      this.backUpBroken()
      return emptyModel()
    }
    return model
  }

  save(model: Model): void {
    this.pending = model
    this.gen++
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.flushAsync(), SAVE_DELAY_MS)
  }

  // Synchronous: for quitting, when there is no later.
  flush(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    const model = this.pending ?? this.inflight
    if (!model) return
    this.gen++
    const tmp = `${this.path}.${process.pid}.${++this.seq}.tmp`
    mkdirSync(dirname(this.path), { recursive: true })
    writeFileSync(tmp, serialize(model))
    renameSync(tmp, this.path)
    this.pending = undefined
    this.inflight = undefined
  }

  private flushAsync(): void {
    this.timer = undefined
    const model = this.pending
    if (!model) return
    this.pending = undefined
    this.inflight = model
    const myGen = this.gen
    const tmp = `${this.path}.${process.pid}.${++this.seq}.tmp`
    this.writing = this.writing
      .then(async () => {
        if (this.gen !== myGen) return
        await mkdir(dirname(this.path), { recursive: true })
        await writeFile(tmp, serialize(model))
        if (this.gen !== myGen) {
          await unlink(tmp).catch(() => {})
          return
        }
        await rename(tmp, this.path)
        if (this.inflight === model) this.inflight = undefined
      })
      .catch((err) => {
        unlink(tmp).catch(() => {})
        console.error('grove: saving workspaces failed:', err)
      })
  }

  private backUpBroken(): void {
    try {
      renameSync(this.path, `${this.path}.broken-${Date.now()}`)
    } catch {
      // Nothing to keep.
    }
  }
}

function serialize(model: Model): string {
  return JSON.stringify(model, null, 1)
}

// Accepts a stored model, dropping anything malformed rather than failing:
// a bad entry costs one tab, not every workspace.
export function parseModel(raw: unknown): Model | undefined {
  if (!isObject(raw) || raw.version !== 1 || !Array.isArray(raw.workspaces)) return undefined
  const workspaces = raw.workspaces.map(parseWorkspace).filter((w): w is Workspace => !!w)
  if (workspaces.length === 0) return undefined
  const last = workspaces.find((w) => w.id === raw.lastActiveWorkspaceId) ?? workspaces[0]
  const essentials = Array.isArray(raw.essentials)
    ? raw.essentials.map(parseEntry).flatMap((e) => (e ? [{ ...e, pinned: false, groupId: undefined }] : []))
    : []
  return { version: 1, workspaces, essentials, lastActiveWorkspaceId: last.id }
}

function parseWorkspace(raw: unknown): Workspace | undefined {
  if (!isObject(raw) || !isString(raw.id) || !Array.isArray(raw.entries)) return undefined
  const groups = Array.isArray(raw.groups)
    ? raw.groups.filter(isObject).flatMap((g) =>
        isString(g.id)
          ? [
              {
                id: g.id,
                title: isString(g.title) ? g.title : 'Folder',
                color: color(g.color),
                collapsed: g.collapsed === true,
                pinned: g.pinned === true
              }
            ]
          : []
      )
    : []
  const entries = raw.entries.map(parseEntry).filter((e): e is Entry => !!e)
  return normalize({
    id: raw.id,
    name: isString(raw.name) && raw.name ? raw.name : 'Workspace',
    color: isWorkspaceColor(raw.color) ? raw.color : 'gray',
    ...(isString(raw.icon) && raw.icon ? { icon: raw.icon } : {}),
    entries,
    groups,
    splits: parseSplits(raw.splits),
    activeEntryId: isString(raw.activeEntryId) ? raw.activeEntryId : undefined
  })
}

function parseEntry(raw: unknown): Entry | undefined {
  if (!isObject(raw) || !isString(raw.id) || !isString(raw.url)) return undefined
  const history = Array.isArray(raw.history)
    ? raw.history
        .filter(isObject)
        .filter((h) => isString(h.url))
        .map((h) => ({
          url: h.url as string,
          title: isString(h.title) ? h.title : '',
          ...(isString(h.pageState) ? { pageState: h.pageState } : {})
        }))
    : []
  const index = typeof raw.historyIndex === 'number' && Number.isFinite(raw.historyIndex) ? raw.historyIndex : history.length - 1
  const pin =
    isObject(raw.pin) && isString(raw.pin.url)
      ? {
          url: raw.pin.url,
          title: isString(raw.pin.title) ? raw.pin.title : '',
          ...(isString(raw.pin.favicon) ? { favicon: raw.pin.favicon } : {})
        }
      : undefined
  return {
    id: raw.id,
    url: raw.url,
    title: isString(raw.title) ? raw.title : '',
    favicon: isString(raw.favicon) ? raw.favicon : undefined,
    pinned: raw.pinned === true,
    ...(pin ? { pin } : {}),
    groupId: isString(raw.groupId) ? raw.groupId : undefined,
    history,
    historyIndex: Math.min(Math.max(index, -1), history.length - 1),
    lastActive: typeof raw.lastActive === 'number' && Number.isFinite(raw.lastActive) ? raw.lastActive : 0
  }
}

function color(raw: unknown): Color {
  return COLORS.includes(raw as Color) ? (raw as Color) : 'gray'
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isString(v: unknown): v is string {
  return typeof v === 'string'
}
