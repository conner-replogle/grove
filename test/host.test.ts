// The host against a fake Chrome (its bridge) and fake windows (UiSink).
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GroveHost, type Bridge, type BridgeTab, type UiSink } from '../host/host.ts'
import { SitePermissions } from '../host/site-permissions.ts'
import { Store } from '../host/store.ts'
import type { Model } from '../shared/types.ts'

// Chrome's tabs, as the bridge would report them.
class FakeChrome implements Bridge {
  windows = new Map<number, BridgeTab[]>()
  calls: string[] = []

  tab(id: number, windowId: number, url: string, title = url, active = false): BridgeTab {
    return { id, windowId, index: 0, active, url, title, favIconUrl: '', status: 'complete', audible: false }
  }

  async call<T>(fn: string, arg?: unknown): Promise<T> {
    this.calls.push(fn)
    const all = () => [...this.windows.values()].flat()
    switch (fn) {
      case 'snapshot':
        return [...this.windows].map(([id, tabs]) => ({ id, tabs: tabs.map((t, index) => ({ ...t, index })) })) as T
      case 'downloads':
      case 'history':
        return [] as T
      case 'order':
        return Object.fromEntries([...this.windows].map(([id, tabs]) => [id, tabs.map((t) => t.id)])) as T
      case 'uiLanguage':
        return 'en' as T
      case 'get':
        return (all().find((t) => t.id === arg) ?? null) as T
      default:
        return undefined as T
    }
  }
}

const ui: UiSink = {
  push() {},
  focusUrlBar() {},
  openNewTabSearch() {},
  suggestions() {},
  click() {},
  unzoom() {},
  keyboard: async () => undefined,
  restoreKeyboard: async () => {},
  key() {},
  tabList() {},
  keyList() {}
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'grove-host-'))
  const sitePermissions = new SitePermissions(join(dir, 'permissions.json'), async () => {})
  const host = new GroveHost(new Store(join(dir, 'grove-workspaces.json')), ui, undefined, sitePermissions)
  const chrome = new FakeChrome()
  const model = () => (host as unknown as { model: Model }).model
  const entryOf = (tabId: number) => (host as unknown as { entryOf: Map<number, string> }).entryOf.get(tabId)
  return { host, chrome, model, entryOf, sitePermissions }
}

describe('resync', () => {
  it("makes the host's tabs Chrome's again after the bridge missed events", async () => {
    const { host, chrome, model, entryOf } = setup()
    chrome.windows.set(1, [chrome.tab(10, 1, 'https://a.test/', 'A', true), chrome.tab(11, 1, 'https://b.test/', 'B')])
    await host.attach(chrome)
    const titles = () => model().workspaces[0].entries.map((e) => e.title)
    expect(titles()).toEqual(['A', 'B'])
    const entryB = entryOf(11)!

    // While the bridge's worker was down: B closed, C opened, A renamed.
    chrome.windows.set(1, [chrome.tab(10, 1, 'https://a.test/x', 'A2', true), chrome.tab(12, 1, 'https://c.test/', 'C')])
    await host.resync()

    expect(titles()).toEqual(['A2', 'B', 'C'])
    // B's entry stays (unloaded, not closed: a missed close never closes).
    expect(model().workspaces[0].entries.find((e) => e.id === entryB)).toBeTruthy()
    expect(entryOf(11)).toBeUndefined()
    expect(entryOf(12)).toBeTruthy()
    expect(model().workspaces[0].entries.find((e) => e.id === entryOf(10))?.url).toBe('https://a.test/x')

    // Nothing to fix: nothing changes.
    const before = JSON.stringify(model())
    await host.resync()
    expect(JSON.stringify(model())).toBe(before)
  })

  it('takes in windows opened, and lets go of windows closed, meanwhile', async () => {
    const { host, chrome, entryOf } = setup()
    chrome.windows.set(1, [chrome.tab(10, 1, 'https://a.test/', 'A', true)])
    await host.attach(chrome)
    chrome.windows.delete(1)
    chrome.windows.set(2, [chrome.tab(20, 2, 'https://d.test/', 'D', true)])
    await host.resync()
    expect(host.windowIds()).toEqual([2])
    expect(entryOf(20)).toBeTruthy()
  })

  it('does not persist permissions decided in incognito windows', async () => {
    const { host, chrome, sitePermissions } = setup()
    chrome.windows.set(1, [{ ...chrome.tab(10, 1, 'https://secret.test/', 'Secret', true) }])
    await host.attach(chrome)
    ;(host as unknown as { incognito: Set<number> }).incognito.add(1)
    host.onBridgeEvent({
      type: 'permissionRequest',
      id: 'p1',
      tabId: 10,
      origin: 'https://secret.test',
      kinds: ['localNetwork']
    })
    await host.command(1, { type: 'answerPermission', id: 'p1', decision: 'allow' })
    expect(sitePermissions.settingOf('https://secret.test', 'localNetwork')).toBeUndefined()
  })

  it('cleans up startup state when a window is removed', async () => {
    const { host, chrome } = setup()
    chrome.windows.set(1, [chrome.tab(10, 1, 'https://a.test/', 'A', true)])
    await host.attach(chrome)
    const startup = (host as unknown as { startup: Map<number, unknown> }).startup
    startup.set(1, { tabs: [] })
    host.onBridgeEvent({ type: 'windowRemoved', windowId: 1 })
    expect(startup.has(1)).toBe(false)
    expect(host.windowIds()).toEqual([])
  })
})
