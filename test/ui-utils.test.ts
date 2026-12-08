import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>
  if (!g.window) g.window = globalThis
  if (!g.addEventListener) g.addEventListener = () => {}
})

import { downloadProgress, size } from '../src/downloads.ts'
import { colorHex, COLOR_HEX, workspaceIcon } from '../src/workspace-editor.ts'
import { describe as describeTarget } from '../src/debug.ts'
import type { DownloadView } from '../shared/protocol.ts'

const dl = (overrides: Partial<DownloadView>): DownloadView => ({
  id: 1,
  name: 'file.bin',
  url: 'https://example.test/file.bin',
  state: 'in_progress',
  paused: false,
  received: 0,
  total: 0,
  exists: true,
  canResume: false,
  startTime: '2026-01-01T00:00:00Z',
  ...overrides
})

describe('downloads helpers', () => {
  it('computes progress safely with mixed known and unknown totals', () => {
    expect(downloadProgress([dl({ received: 500, total: 0 })])).toEqual({ progress: 0.1, indeterminate: true })
    expect(downloadProgress([dl({ received: 50, total: 100 }), dl({ id: 2, received: 5000, total: 0 })])).toEqual({
      progress: 0.5,
      indeterminate: false
    })
    expect(downloadProgress([dl({ received: 200, total: 100 })])).toEqual({ progress: 1, indeterminate: false })
  })

  it('formats byte sizes cleanly across unit boundaries', () => {
    expect(size(0)).toBe('0 B')
    expect(size(1023)).toBe('1023 B')
    expect(size(1024)).toBe('1.0 KB')
    expect(size(1023 * 1024)).toBe('1023 KB')
    expect(size(1024 * 1024)).toBe('1.0 MB')
  })
})

describe('workspace-editor helpers', () => {
  it('falls back to gray for unknown color names', () => {
    expect(colorHex('#123456')).toBe('#123456')
    expect(colorHex('blue')).toBe(COLOR_HEX.blue)
    expect(colorHex('toString' as never)).toBe(COLOR_HEX.gray)
    expect(colorHex('unknown' as never)).toBe(COLOR_HEX.gray)
  })

  it('does not treat Object.prototype properties as SVG icons', () => {
    // Minimal DOM stub for workspaceIcon() in Node environment.
    const prevDoc = globalThis.document
    globalThis.document = {
      createElement(tag: string) {
        return { tagName: tag.toUpperCase(), className: '', textContent: '' }
      }
    } as unknown as Document
    try {
      const el = workspaceIcon('toString') as unknown as { className: string; textContent: string }
      expect(el.className).toBe('emoji')
      expect(el.textContent).toBe('toString')
      const ctor = workspaceIcon('constructor') as unknown as { className: string; textContent: string }
      expect(ctor.className).toBe('emoji')
      expect(ctor.textContent).toBe('constructor')
    } finally {
      globalThis.document = prevDoc
    }
  })
})

describe('debug.describe privacy', () => {
  it('omits textContent and labels inside settings / sync-code elements', () => {
    class FakeElement {
      localName: string
      id = ''
      classList: string[]
      parentElement: FakeElement | null = null
      textContent: string
      attrs: Record<string, string>
      constructor(tag: string, cls: string[], text: string, attrs: Record<string, string> = {}) {
        this.localName = tag
        this.classList = cls
        this.textContent = text
        this.attrs = attrs
      }
      getAttribute(k: string) {
        return this.attrs[k] ?? null
      }
      getRootNode() {
        return { host: null }
      }
      closest(sel: string) {
        let cur: FakeElement | null = this
        while (cur) {
          if (sel.includes('.grove-sync-code') && cur.classList.includes('grove-sync-code')) return cur
          if (sel.includes('.grove-settings') && cur.classList.includes('grove-settings')) return cur
          cur = cur.parentElement
        }
        return null
      }
    }
    const prevEl = globalThis.Element
    globalThis.Element = FakeElement as unknown as typeof Element
    try {
      const code = new FakeElement('code', ['grove-sync-code'], 'SECRET-SYNC-CODE-12345')
      const normal = new FakeElement('button', ['tab'], 'My Tab')
      expect(describeTarget(code as unknown as EventTarget)).not.toContain('SECRET-SYNC-CODE')
      expect(describeTarget(normal as unknown as EventTarget)).toContain('My Tab')
    } finally {
      globalThis.Element = prevEl
    }
  })
})
