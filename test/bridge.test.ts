// The bridge extension (extension/src/grove-bridge.ts) in a sandbox with a fake
// chrome: how it tells the host which new tab or window was the one it
// asked for.
import { transformSync } from 'esbuild'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

const SOURCE = transformSync(readFileSync(new URL('../extension/src/grove-bridge.ts', import.meta.url), 'utf8'), {
  loader: 'ts',
  target: 'chrome150'
}).code

interface FakeTab {
  id: number
  windowId: number
  url?: string
}

// A chrome where every API exists and answers [] unless `apis` says
// otherwise; `fire` calls an event's listeners.
function load(apis: Record<string, (...a: any[]) => unknown>) {
  const listeners: Record<string, ((...a: any[]) => void)[]> = {}
  const make = (path: string): any =>
    new Proxy(function () {}, {
      get(_t, key) {
        if (key === 'then') return undefined
        const p = path ? `${path}.${String(key)}` : String(key)
        if (p in apis) return apis[p]
        if (key === 'addListener') return (fn: (...a: any[]) => void) => (listeners[path] ??= []).push(fn)
        return make(p)
      },
      apply: () => Promise.resolve([])
    })
  const events: any[] = []
  const context: any = { chrome: make(''), console, setTimeout, clearTimeout, URL }
  context.globalThis = context
  runInNewContext(SOURCE, context)
  context.groveEmit = (json: string) => events.push(JSON.parse(json))
  const fire = (event: string, ...args: unknown[]) => listeners[event]?.forEach((fn) => fn(...args))
  return { grove: context.grove, fire, events }
}

const settle = () => new Promise((r) => setTimeout(r, 20))

describe('bridge', () => {
  it("gives the host's request to the tab it made, not one opened meanwhile", async () => {
    const tabs = new Map<number, FakeTab>()
    const add = (t: FakeTab) => (tabs.set(t.id, t), t)
    let fire!: (event: string, ...a: unknown[]) => void
    const bridge = load({
      // Chrome tells of a tab the user opened, then of the host's, and only
      // then answers with the host's.
      'tabs.create': async ({ windowId }: { windowId: number }) => {
        fire('tabs.onCreated', add({ id: 50, windowId, url: 'chrome://newtab/' }))
        const mine = add({ id: 51, windowId, url: 'https://asked.test/' })
        fire('tabs.onCreated', mine)
        await settle()
        return mine
      },
      'tabs.get': async (id: number) => tabs.get(id)
    })
    fire = bridge.fire
    await bridge.grove.create({ windowId: 1, url: 'https://asked.test/', requestId: 'r1' })
    await settle()
    const created = bridge.events.filter((e) => e.type === 'tabCreated')
    expect(created.map((e) => [e.tab.id, e.requestId])).toEqual([
      [50, undefined],
      [51, 'r1']
    ])
  })

  it("marks the window it opened as Grove's, and its tab as the host's", async () => {
    const tabs = new Map<number, FakeTab>()
    let fire!: (event: string, ...a: unknown[]) => void
    const bridge = load({
      'windows.create': async () => {
        // Someone else's window first (the user's Ctrl+N), then Grove's.
        fire('windows.onCreated', { id: 7, type: 'normal' })
        tabs.set(70, { id: 70, windowId: 7 })
        fire('tabs.onCreated', tabs.get(70))
        fire('windows.onCreated', { id: 8, type: 'normal' })
        tabs.set(80, { id: 80, windowId: 8, url: 'https://asked.test/' })
        fire('tabs.onCreated', tabs.get(80))
        await settle()
        return { id: 8, tabs: [tabs.get(80)] }
      },
      'tabs.get': async (id: number) => tabs.get(id)
    })
    fire = bridge.fire
    expect(await bridge.grove.newWindow({ url: 'https://asked.test/', requestId: 'r2' })).toBe(8)
    await settle()
    const windows = bridge.events.filter((e) => e.type === 'windowCreated').map((e) => [e.windowId, e.grove])
    expect(windows).toEqual([
      [7, undefined],
      [8, true]
    ])
    const created = bridge.events.filter((e) => e.type === 'tabCreated').map((e) => [e.tab.id, e.requestId])
    expect(created).toEqual([
      [70, undefined],
      [80, 'r2']
    ])
  })

  it("doesn't hold events back for long when Chrome never answers", async () => {
    const bridge = load({ 'tabs.create': () => new Promise(() => {}), 'tabs.get': async (id: number) => ({ id, windowId: 1 }) })
    void bridge.grove.create({ windowId: 1, url: 'https://slow.test/', requestId: 'r3' })
    bridge.fire('tabs.onCreated', { id: 60, windowId: 1 })
    await settle()
    expect(bridge.events).toHaveLength(0) // held
    await new Promise((r) => setTimeout(r, 10_200))
    expect(bridge.events.map((e) => e.tab?.id)).toEqual([60])
  }, 15_000)
})
