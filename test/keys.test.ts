import { describe, expect, it } from 'vitest'
import { GROVE_KEYS, WINDOW_KEYS, keyLabel, prefsKey, tabOrder } from '../shared/keys.ts'

type E = { id: string; pinned: boolean; groupId?: string }
const e = (id: string, pinned = false, groupId?: string): E => ({ id, pinned, groupId })

describe('tabOrder', () => {
  it('numbers Essentials, then pins, then tabs', () => {
    const order = tabOrder({ essentials: [e('es1'), e('es2')], workspace: { entries: [e('t1'), e('p1', true), e('t2'), e('p2', true)] } })
    expect(order.map((x) => x.id)).toEqual(['es1', 'es2', 'p1', 'p2', 't1', 't2'])
  })

  it("keeps a folder's tabs together where the folder is drawn", () => {
    const order = tabOrder({
      essentials: [],
      workspace: { entries: [e('a'), e('f1', false, 'g'), e('b'), e('f2', false, 'g'), e('c')] }
    })
    expect(order.map((x) => x.id)).toEqual(['a', 'f1', 'f2', 'b', 'c'])
  })
})

describe('the key table', () => {
  const all = [...GROVE_KEYS, ...WINDOW_KEYS]

  it('has one command per name and per key on each platform', () => {
    expect(new Set(all.map((k) => k.command)).size).toBe(all.length)
    for (const platform of ['linux', 'win32', 'darwin']) {
      const keys = all.map((k) => prefsKey(k, platform))
      expect(new Set(keys).size, platform).toBe(keys.length)
    }
  })

  // Chrome's parser (ui/base/accelerators/command.cc) for extension
  // commands: Ctrl or Alt, not both; Shift only with one of them; one key
  // from its list.
  it('only uses keys Chrome lets an extension command have', () => {
    const KEYS = /^([A-Z0-9]|Comma|Period|Up|Down|Left|Right|Insert|Delete|Home|End|PageUp|PageDown|Space|Tab)$/
    for (const k of all) {
      for (const key of [k.key, k.mac ?? k.key]) {
        const parts = key.split('+')
        const last = parts.pop()!
        expect(last, key).toMatch(KEYS)
        const mods = new Set(parts)
        for (const m of mods) expect(['Ctrl', 'Alt', 'Shift', 'MacCtrl', 'Command'], key).toContain(m)
        const ctrl = mods.has('Ctrl') || mods.has('Command') || mods.has('MacCtrl')
        expect(ctrl || mods.has('Alt'), key).toBe(true)
        expect(ctrl && mods.has('Alt'), key).toBe(false)
      }
    }
  })

  it('writes prefs keys as Chrome stores them', () => {
    const pin = GROVE_KEYS.find((k) => k.command === 'tab-pin')!
    expect(prefsKey(pin, 'linux')).toBe('linux:Ctrl+Shift+D')
    expect(prefsKey(pin, 'win32')).toBe('windows:Ctrl+Shift+D')
    expect(prefsKey(pin, 'darwin')).toBe('mac:Command+Shift+D')
    const ws = GROVE_KEYS.find((k) => k.command === 'workspace-2')!
    expect(prefsKey(ws, 'darwin')).toBe('mac:MacCtrl+2')
  })

  it('labels keys for macOS', () => {
    expect(keyLabel('Ctrl+Shift+A', true)).toBe('⇧⌘A')
    expect(keyLabel('MacCtrl+3', true)).toBe('⌃3')
    expect(keyLabel('Alt+PageDown', false)).toBe('Alt+PgDn')
  })

  it('handles empty shortcuts and literal + keys', () => {
    expect(keyLabel('', false)).toBe('')
    expect(keyLabel('', true)).toBe('')
    expect(keyLabel('Ctrl++', false)).toBe('Ctrl++')
    expect(keyLabel('Ctrl++', true)).toBe('⌘+')
  })
})
