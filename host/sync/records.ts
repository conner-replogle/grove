// What sync carries: the whole workspace model (workspaces, the Essentials,
// every tab and folder, each workspace's active tab and the last workspace
// used) as records of fields. Each field keeps the stamp of its last change
// and the later stamp wins, field by field, so devices merge in any order
// and any number of times to the same result. A removal marks the record
// not alive and empties its content (URL, title...) in the same change, so
// a removal wins over older edits and what was closed doesn't linger in
// every device's state. Records dead for TOMBSTONE_DAYS are dropped
// (gcTombstones): a device offline that long may keep showing what others
// removed meanwhile, but only to itself.
// Which window shows what, and pages' own state, stay on the device.
import { COLORS, isWorkspaceColor, type Color, type Entry, type Group, type Model, type PinnedPage, type Workspace } from '../../shared/types.ts'
import { normalize } from '../model.ts'
import { parseSplits } from '../split.ts'
import type { Stamp } from './hlc.ts'
import { isStamp, stampAfter, stampTime } from './hlc.ts'
import { assignKeys } from './order.ts'

export type Kind = 'meta' | 'workspace' | 'entry' | 'group'
export type Value = string | number | boolean | null

// Fields by kind (besides `alive`):
//   meta       lastWorkspace                    (one record, id META)
//   workspace  name, color, icon, active, splits (JSON), order
//   entry      parent ('essentials' or a workspace id), pinned, url, title,
//              favicon, pin (JSON), group, lastActive, order
//   group      parent (a workspace id), title, color, collapsed, pinned
export interface SyncRecord {
  kind: Kind
  f: Record<string, [Value, Stamp]>
}
export type Records = Map<string, SyncRecord>

export const META = 'model'

// What this device syncs. Without unpinned tabs, it neither sends its own
// unpinned tabs and folders nor takes other devices', and the records of
// them are left alone (another device may still sync them).
export interface Scope {
  unpinnedTabs: boolean
}
export const ALL: Scope = { unpinnedTabs: true }
const ESSENTIALS = 'essentials'
const KINDS: readonly string[] = ['meta', 'workspace', 'entry', 'group']

const isAlive = (r: SyncRecord | undefined): r is SyncRecord => r?.f.alive?.[0] === true
const str = (r: SyncRecord | undefined, field: string): string | undefined => {
  const v = r?.f[field]?.[0]
  return typeof v === 'string' ? v : undefined
}
const parseJson = (s: string | undefined): unknown => {
  try {
    return s ? JSON.parse(s) : undefined
  } catch {
    return undefined
  }
}
// How long a removed record is kept, for devices that haven't heard yet.
export const TOMBSTONE_DAYS = 30
// What a tab's title and address may be, to sync: longer titles are cut,
// and a tab with a longer address (a big data: URL) stays on its device.
export const MAX_TITLE = 1000
export const MAX_URL = 8192
// What a removed record keeps: only these fields (the rest is emptied).
// Keeping `pinned` ensures `inScope` still recognizes deleted pinned items on pinned-only devices.
const KEEP_WHEN_DEAD = new Set(['alive', 'parent', 'order', 'pinned'])

// Favicons in data URLs (or huge URLs) can be big; sync only small ones.
const syncedFavicon = (f: string | undefined): string | null =>
  f && f.length <= 2048 ? f : null

// A pin's own page, as JSON (its favicon only if it's one that syncs).
const syncedPin = (pin: PinnedPage | undefined): string | null => {
  if (!pin || pin.url.length > MAX_URL) return null
  const favicon = syncedFavicon(pin.favicon)
  return JSON.stringify({ url: pin.url, title: pin.title.slice(0, MAX_TITLE), ...(favicon ? { favicon } : {}) })
}
const parsePin = (s: string | undefined, local: PinnedPage | undefined): PinnedPage | undefined => {
  const p = parseJson(s) as Partial<PinnedPage> | undefined
  if (!p || typeof p.url !== 'string') return undefined
  const pin: PinnedPage = { url: p.url, title: typeof p.title === 'string' ? p.title : '' }
  // An icon too big to sync stays on the device that has it.
  const favicon = typeof p.favicon === 'string' ? p.favicon : local?.url === p.url && !syncedFavicon(local.favicon) ? local.favicon : undefined
  if (favicon) pin.favicon = favicon
  return pin
}

// Whether a record is one this device syncs.
function inScope(r: SyncRecord | undefined, scope: Scope): boolean {
  if (!r || scope.unpinnedTabs) return true
  if (r.kind === 'entry') return str(r, 'parent') === ESSENTIALS || r.f.pinned?.[0] === true
  if (r.kind === 'group') return r.f.pinned?.[0] === true
  return true
}

// ---- Merging ----

// Takes the later of each field. Returns whether anything changed.
export function merge(into: Records, incoming: Records): boolean {
  let changed = false
  for (const [id, rec] of incoming) {
    const mine = into.get(id)
    if (!mine) {
      into.set(id, { kind: rec.kind, f: Object.assign(Object.create(null), rec.f) })
      changed = true
      continue
    }
    if (mine.kind !== rec.kind) continue
    for (const [field, [value, stamp]] of Object.entries(rec.f)) {
      const cur = mine.f[field]
      if (!cur || stamp > cur[1]) {
        mine.f[field] = [value, stamp]
        changed = true
      }
    }
  }
  return changed
}

// Records from another device, keeping only well-formed ones.
export function parseRecords(raw: unknown): Records {
  const out: Records = new Map()
  if (!Array.isArray(raw)) return out
  for (const item of raw) {
    if (!Array.isArray(item) || typeof item[0] !== 'string') continue
    const [id, rec] = item as [string, { kind?: unknown; f?: unknown }]
    if (!rec || !KINDS.includes(rec.kind as string) || typeof rec.f !== 'object' || !rec.f) continue
    const f: SyncRecord['f'] = Object.create(null)
    for (const [field, pair] of Object.entries(rec.f)) {
      if (!Array.isArray(pair) || !isStamp(pair[1])) continue
      const v = pair[0]
      if (v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
        f[field] = [v, pair[1]]
      }
    }
    out.set(id, { kind: rec.kind as Kind, f })
  }
  return out
}

export const serializeRecords = (records: Records, ids?: Iterable<string>): [string, SyncRecord][] =>
  ids ? [...ids].flatMap((id) => (records.has(id) ? [[id, records.get(id)!] as [string, SyncRecord]] : [])) : [...records]

// ---- From the model to records ----

interface Wanted {
  kind: Kind
  values: Record<string, Value>
}

// What the model says the records should hold, and the lists whose order
// the records keep. Out of scope: unpinned tabs and folders, unless their
// record still says pinned (it just got unpinned here: that goes out, once).
function project(
  model: Model,
  records: Records,
  scope: Scope
): { wanted: Map<string, Wanted>; lists: string[][]; oversizeIds: Set<string> } {
  const wanted = new Map<string, Wanted>()
  const syncs = (id: string, pinned: boolean | undefined): boolean => {
    if (scope.unpinnedTabs || pinned) return true
    const r = records.get(id)
    return isAlive(r) && inScope(r, scope)
  }
  const entry = (e: Entry, parent: string): Wanted => ({
    kind: 'entry',
    values: {
      parent,
      pinned: parent !== ESSENTIALS && e.pinned,
      url: e.url,
      title: e.title.slice(0, MAX_TITLE),
      favicon: syncedFavicon(e.favicon),
      pin: syncedPin(e.pin),
      group: e.groupId ?? null
      // (Not lastActive: each device keeps when it last showed a tab. It
      // changed with every tab switch, filling the log.)
    }
  })
  // A tab with an address too long to sync stays on this device; if it was
  // previously synced, keep its synced record alive rather than tombstoning it.
  const fits = (e: Entry): boolean => e.url.length <= MAX_URL
  const oversizeIds = new Set<string>()
  for (const e of model.essentials) if (!fits(e)) oversizeIds.add(e.id)
  for (const ws of model.workspaces) for (const e of ws.entries) if (!fits(e)) oversizeIds.add(e.id)
  wanted.set(META, { kind: 'meta', values: { lastWorkspace: model.lastActiveWorkspaceId } })
  const lists: string[][] = [model.workspaces.map((w) => w.id), model.essentials.filter(fits).map((e) => e.id)]
  for (const e of model.essentials) if (fits(e)) wanted.set(e.id, entry(e, ESSENTIALS))
  for (const ws of model.workspaces) {
    // The active tab may be one other devices don't get.
    const values: Record<string, Value> = { name: ws.name, color: ws.color, icon: ws.icon ?? null }
    // So are split tabs: split view only syncs with every tab.
    if (scope.unpinnedTabs) {
      values.active = ws.activeEntryId ?? null
      values.splits = ws.splits?.length ? JSON.stringify(ws.splits) : null
    }
    wanted.set(ws.id, { kind: 'workspace', values })
    for (const g of ws.groups) {
      if (!syncs(g.id, g.pinned)) continue
      wanted.set(g.id, {
        kind: 'group',
        values: { parent: ws.id, title: g.title, color: g.color, collapsed: g.collapsed, pinned: !!g.pinned }
      })
    }
    const entries = ws.entries.filter((e) => syncs(e.id, e.pinned) && fits(e))
    for (const e of entries) wanted.set(e.id, entry(e, ws.id))
    lists.push(entries.map((e) => e.id))
  }
  return { wanted, lists, oversizeIds }
}

// Records the model in `records`, stamping what changed. Returns the ids
// of the records that changed.
export function commit(records: Records, model: Model, stamp: () => Stamp, scope: Scope = ALL): Set<string> {
  const changed = new Set<string>()
  let at: Stamp | undefined
  const set = (id: string, rec: SyncRecord, field: string, value: Value): void => {
    const base = (at ??= stamp())
    const prev = rec.f[field]?.[1]
    const nextStamp = prev && base <= prev ? stampAfter(prev, base.split('-').pop() ?? '0') : base
    rec.f[field] = [value, nextStamp]
    changed.add(id)
  }
  const { wanted, lists, oversizeIds } = project(model, records, scope)
  for (const [id, w] of wanted) {
    let rec = records.get(id)
    if (rec && rec.kind !== w.kind) continue
    if (!rec) records.set(id, (rec = { kind: w.kind, f: Object.create(null) }))
    const alive = isAlive(rec)
    if (!alive) set(id, rec, 'alive', true)
    for (const [field, value] of Object.entries(w.values)) {
      if (!alive || rec.f[field]?.[0] !== value) set(id, rec, field, value)
    }
  }
  for (const list of lists) {
    const keys = assignKeys(list, (id) => records.get(id)?.f.order?.[0])
    list.forEach((id, i) => {
      const rec = records.get(id)!
      if (rec.kind !== wanted.get(id)!.kind) return
      if (rec.f.order?.[0] !== keys[i]) set(id, rec, 'order', keys[i])
    })
  }
  for (const [id, rec] of records) {
    if (!isAlive(rec) || wanted.has(id) || oversizeIds.has(id) || !inScope(rec, scope)) continue
    set(id, rec, 'alive', false)
    // Emptied in the same change: what was closed doesn't stay readable in
    // every device's state and snapshot. (Bringing it back sets them all.)
    for (const field of Object.keys(rec.f)) if (!KEEP_WHEN_DEAD.has(field) && rec.f[field][0] !== null) set(id, rec, field, null)
  }
  return changed
}

// Drops records removed more than TOMBSTONE_DAYS ago (by the stamp of their
// removal). Local only: nothing to send. Returns how many went.
export function gcTombstones(records: Records, now = Date.now(), skip?: ReadonlySet<string>): number {
  const before = now - TOMBSTONE_DAYS * 86_400_000
  let dropped = 0
  for (const [id, rec] of records) {
    if (skip?.has(id)) continue
    const alive = rec.f.alive
    if (id === META || !alive || alive[0] !== false || stampTime(alive[1]) > before) continue
    records.delete(id)
    dropped++
  }
  return dropped
}

// ---- From records to the model ----

const byOrder = ([ia, a]: [string, SyncRecord], [ib, b]: [string, SyncRecord]): number => {
  const ka = str(a, 'order') ?? ''
  const kb = str(b, 'order') ?? ''
  return ka < kb ? -1 : ka > kb ? 1 : ia < ib ? -1 : ia > ib ? 1 : 0
}

// The model the records describe. What the records know nothing of (never
// synced: see adopt) or this device doesn't sync (see Scope) stays, after
// the synced parts; so does what they don't carry: tabs' back/forward lists.
export function materialize(model: Model, records: Records, scope: Scope = ALL): Model {
  const alive = [...records].filter(([, r]) => isAlive(r) && inScope(r, scope))
  const aliveOf = (kind: Kind) => alive.filter(([, r]) => r.kind === kind).sort(byOrder)
  const known = (id: string): boolean => records.has(id) && inScope(records.get(id), scope)
  const localWs = new Map(model.workspaces.map((w) => [w.id, w]))
  const localEntry = new Map<string, Entry>()
  for (const e of model.essentials) localEntry.set(e.id, e)
  for (const w of model.workspaces) for (const e of w.entries) localEntry.set(e.id, e)

  // Workspaces: synced ones in their order, then ones never synced. There
  // is always one.
  const wsIds = [...aliveOf('workspace').map(([id]) => id), ...model.workspaces.filter((w) => !known(w.id)).map((w) => w.id)]
  if (!wsIds.length && model.workspaces.length) wsIds.push(model.workspaces[0].id)
  const inModel = (id: string | undefined): id is string => !!id && wsIds.includes(id)

  const entriesOf = new Map<string, [string, SyncRecord][]>()
  for (const item of aliveOf('entry')) {
    const parent = str(item[1], 'parent')
    if (parent !== ESSENTIALS && !inModel(parent)) continue
    entriesOf.set(parent, [...(entriesOf.get(parent) ?? []), item])
  }
  const claimed = new Set<string>()
  for (const list of entriesOf.values()) for (const [id] of list) claimed.add(id)
  const unsynced = (e: Entry): boolean => (!known(e.id) || e.url.length > MAX_URL) && !claimed.has(e.id)
  // A pin or pinned folder another device unpinned leaves this device's
  // scope as an ordinary tab or folder.
  const unpinnedElsewhere = (id: string): boolean => records.has(id) && !inScope(records.get(id), scope)
  const leftover = (e: Entry): Entry => (e.pinned && unpinnedElsewhere(e.id) ? { ...e, pinned: false } : e)

  const fromRecord = ([id, r]: [string, SyncRecord], parent: string): Entry => {
    const local = localEntry.get(id)
    const favicon = str(r, 'favicon') ?? (local?.favicon && !syncedFavicon(local.favicon) ? local.favicon : undefined)
    const group = parent === ESSENTIALS ? undefined : str(r, 'group')
    // This device's own, if it has one (older versions synced it).
    const lastActive = local?.lastActive ?? r.f.lastActive?.[0]
    const url = local && local.url.length > MAX_URL ? local.url : (str(r, 'url') ?? '')
    const e: Entry = {
      id,
      url,
      title: str(r, 'title') ?? '',
      pinned: parent !== ESSENTIALS && r.f.pinned?.[0] === true,
      history: local?.history ?? [],
      historyIndex: local?.historyIndex ?? -1,
      lastActive: typeof lastActive === 'number' ? lastActive : 0
    }
    if (favicon) e.favicon = favicon
    const pin = parsePin(str(r, 'pin'), local?.pin)
    if (pin) e.pin = pin
    if (group) e.groupId = group
    return e
  }

  const essentials = [
    ...(entriesOf.get(ESSENTIALS) ?? []).map((item) => fromRecord(item, ESSENTIALS)),
    ...model.essentials.filter((e) => unsynced(e) && !unpinnedElsewhere(e.id))
  ]
  // An Essential another device made an ordinary tab goes to that tab's
  // workspace, as a tab of this device's own.
  const fromEssentials = new Map<string, Entry[]>()
  for (const e of model.essentials) {
    if (!unsynced(e) || !unpinnedElsewhere(e.id)) continue
    const parent = str(records.get(e.id), 'parent')
    const to = inModel(parent) ? parent : inModel(model.lastActiveWorkspaceId) ? model.lastActiveWorkspaceId : wsIds[0]
    fromEssentials.set(to, [...(fromEssentials.get(to) ?? []), { ...e, pinned: false }])
  }

  const groupRecords = aliveOf('group')
  const workspaces = wsIds.map((id): Workspace => {
    const local = localWs.get(id)
    const rec = records.get(id)
    const synced = isAlive(rec) ? rec : undefined
    const color = synced?.f.color?.[0]
    const ws: Workspace = {
      id,
      name: str(synced, 'name') || local?.name || 'Workspace',
      color: isWorkspaceColor(color) ? color : (local?.color ?? 'gray'),
      entries: [],
      groups: []
    }
    const icon = synced ? str(synced, 'icon') : local?.icon
    if (icon) ws.icon = icon
    const active = synced && scope.unpinnedTabs ? str(synced, 'active') : local?.activeEntryId
    if (active) ws.activeEntryId = active
    const splits = synced && scope.unpinnedTabs ? parseSplits(parseJson(str(synced, 'splits'))) : local?.splits
    if (splits?.length) ws.splits = splits

    const syncedGroups = groupRecords
      .filter(([, r]) => str(r, 'parent') === id)
      .map(([gid, r]): Group => {
        const c = r.f.color?.[0]
        return {
          id: gid,
          title: str(r, 'title') || 'Folder',
          color: COLORS.includes(c as Color) ? (c as Color) : 'gray',
          collapsed: r.f.collapsed?.[0] === true,
          pinned: r.f.pinned?.[0] === true
        }
      })
    const groupIds = new Set(syncedGroups.map((g) => g.id))
    ws.groups = [
      ...syncedGroups,
      ...(local?.groups ?? [])
        .filter((g) => !groupIds.has(g.id) && !known(g.id))
        .map((g) => (g.pinned && unpinnedElsewhere(g.id) ? { ...g, pinned: false } : g))
    ]
    ws.entries = [
      ...(entriesOf.get(id) ?? []).map((item) => fromRecord(item, id)),
      ...(local?.entries ?? []).filter(unsynced).map(leftover),
      ...(fromEssentials.get(id) ?? [])
    ]
    return normalize(ws)
  })

  const last = str(records.get(META), 'lastWorkspace')
  return {
    version: 1,
    workspaces,
    essentials,
    lastActiveWorkspaceId: inModel(last) ? last : inModel(model.lastActiveWorkspaceId) ? model.lastActiveWorkspaceId : wsIds[0]
  }
}

// A device's first sync: its workspaces join the synced ones of the same
// name, and its tabs that are already synced (the same URL in the same
// place) are dropped, unless their page is open here (`isLive`). What's left
// joins in after the synced parts. Returns the new model and which of the
// device's workspaces became which synced one.
export function adopt(
  model: Model,
  records: Records,
  isLive: (entryId: string) => boolean,
  scope: Scope = ALL
): { model: Model; remap: Map<string, string> } {
  const remap = new Map<string, string>()
  const synced = [...records].filter(([, r]) => isAlive(r) && inScope(r, scope))
  const byName = new Map<string, string>()
  for (const [id, r] of synced) {
    const name = r.kind === 'workspace' ? str(r, 'name')?.trim().toLowerCase() : undefined
    if (name && !byName.has(name)) byName.set(name, id)
  }
  const localIds = new Set(model.workspaces.map((w) => w.id))
  const taken = new Set<string>()
  for (const w of model.workspaces) {
    const to = byName.get(w.name.trim().toLowerCase())
    if (to && !taken.has(to) && !records.has(w.id) && !localIds.has(to)) {
      remap.set(w.id, to)
      taken.add(to)
    }
  }
  const urlsIn = new Map<string, Set<string>>()
  for (const [, r] of synced) {
    const parent = r.kind === 'entry' ? str(r, 'parent') : undefined
    if (!parent) continue
    if (!urlsIn.has(parent)) urlsIn.set(parent, new Set())
    urlsIn.get(parent)!.add(str(r, 'url') ?? '')
  }
  const keep = (e: Entry, parent: string): boolean =>
    records.has(e.id) || !urlsIn.get(parent)?.has(e.url) || isLive(e.id)

  const renamed: Model = {
    ...model,
    workspaces: model.workspaces.map((w) => {
      const id = remap.get(w.id) ?? w.id
      // A synced workspace's own active tab wins.
      const { activeEntryId, ...rest } = w
      return normalize({ ...rest, ...(remap.has(w.id) ? {} : { activeEntryId }), id, entries: w.entries.filter((e) => keep(e, id)) })
    }),
    essentials: model.essentials.filter((e) => keep(e, ESSENTIALS)),
    lastActiveWorkspaceId: remap.get(model.lastActiveWorkspaceId) ?? model.lastActiveWorkspaceId
  }
  return { model: materialize(renamed, records, scope), remap }
}
