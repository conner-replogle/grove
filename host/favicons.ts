// Favicons Grove fetched itself. The sidebar asks Chrome's favicon cache
// first, but it only holds icons of pages this profile's history still
// keeps, so a tab that hasn't loaded here lately (an unloaded pin, an
// Essential, a tab synced from another device) shows nothing. Those icons
// are downloaded once and kept as data URLs in grove-favicons.json in the
// profile.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

// Larger icons aren't kept: every state pushed to the windows carries them.
const MAX_BYTES = 32 * 1024
const TIMEOUT_MS = 8000
// Retry failed fetches after 5 minutes (e.g. came back online).
const RETRY_MS = 5 * 60_000
// The most kept; the longest unused go first.
const MAX_KEPT = 500
const SAFE_IMAGE_MIME = /^image\/[a-z0-9.+-]+$/i
const SAFE_DATA_URL = /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i
const TYPES: Record<string, string> = {
  ico: 'image/x-icon',
  png: 'image/png',
  svg: 'image/svg+xml',
  gif: 'image/gif',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp'
}

export class Favicons {
  private readonly saved = new Map<string, string>()
  // Icons currently being fetched, and failed icons' retry-after timestamps.
  private readonly inflight = new Set<string>()
  private readonly failedAt = new Map<string, number>()
  private saveQueued?: ReturnType<typeof setTimeout>
  private dirty = false
  private seq = 0
  private writing: Promise<void> = Promise.resolve()
  private readonly path: string
  private readonly changed: () => void

  // `changed` is called once a fetched icon is in.
  constructor(path: string, changed: () => void) {
    this.path = path
    this.changed = changed
    try {
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && SAFE_DATA_URL.test(v)) this.saved.set(k, v)
      }
    } catch {}
  }

  // The icon of a page (by its own icon URL, else its site's /favicon.ico)
  // as a data URL, or undefined while it's being fetched or if there's none.
  get(pageUrl: string, iconUrl: string | undefined): string | undefined {
    const url = iconUrl && /^https?:/.test(iconUrl) ? iconUrl : siteIcon(pageUrl)
    if (!url) return undefined
    const have = this.saved.get(url)
    if (have) {
      this.saved.delete(url)
      this.saved.set(url, have)
      return have
    }
    const failed = this.failedAt.get(url)
    if (this.inflight.has(url) || (failed !== undefined && Date.now() - failed < RETRY_MS)) return undefined
    this.inflight.add(url)
    void this.fetch(url).then((data) => {
      this.inflight.delete(url)
      if (!data) {
        this.failedAt.set(url, Date.now())
        if (this.failedAt.size > MAX_KEPT * 2) {
          const first = this.failedAt.keys().next().value
          if (first !== undefined) this.failedAt.delete(first)
        }
        return
      }
      this.failedAt.delete(url)
      this.saved.set(url, data)
      for (const old of this.saved.keys()) {
        if (this.saved.size <= MAX_KEPT) break
        this.saved.delete(old)
      }
      this.dirty = true
      this.queueSave()
      this.changed()
    })
    return undefined
  }

  flush(): void {
    if (this.saveQueued) {
      clearTimeout(this.saveQueued)
      this.saveQueued = undefined
    }
    if (!this.dirty) return
    this.dirty = false
    const tmp = `${this.path}.${process.pid}.${++this.seq}.tmp`
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.saved)))
      renameSync(tmp, this.path)
    } catch {}
  }

  private async fetch(url: string): Promise<string | undefined> {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'image/*' } })
      if (!res.ok) return undefined
      const contentLength = Number(res.headers.get('content-length'))
      if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) {
        await res.body?.cancel().catch(() => {})
        return undefined
      }
      const body = await readCapped(res, MAX_BYTES)
      if (!body || !body.length) return undefined
      const given = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
      const type =
        given && SAFE_IMAGE_MIME.test(given)
          ? given
          : TYPES[/\.(\w+)$/.exec(new URL(url).pathname)?.[1].toLowerCase() ?? '']
      return type ? `data:${type};base64,${body.toString('base64')}` : undefined
    } catch {
      return undefined
    }
  }

  private queueSave(): void {
    this.saveQueued ??= setTimeout(() => {
      this.saveQueued = undefined
      if (!this.dirty) return
      const payload = JSON.stringify(Object.fromEntries(this.saved))
      this.dirty = false
      const tmp = `${this.path}.${process.pid}.${++this.seq}.tmp`
      this.writing = this.writing
        .then(async () => {
          await mkdir(dirname(this.path), { recursive: true })
          await writeFile(tmp, payload)
          await rename(tmp, this.path)
        })
        .catch(() => {
          unlink(tmp).catch(() => {})
        })
    }, 1000)
  }
}

async function readCapped(res: Response, maxBytes: number): Promise<Buffer | undefined> {
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer())
    return buf.length <= maxBytes ? buf : undefined
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return undefined
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

function siteIcon(pageUrl: string): string | undefined {
  try {
    const u = new URL(pageUrl)
    return /^https?:$/.test(u.protocol) ? `${u.origin}/favicon.ico` : undefined
  } catch {
    return undefined
  }
}
