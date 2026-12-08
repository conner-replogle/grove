// A minimal Chrome DevTools Protocol client over --remote-debugging-pipe:
// Chrome reads commands on fd 3 and writes replies on fd 4, each message
// a JSON object followed by a NUL byte.
//
// Every call gets an answer: Chrome's, an error after `timeoutMs` (by
// default DEFAULT_TIMEOUT_MS), or an error once the pipe closes. A message
// that isn't JSON, or an event handler that throws, is logged and skipped.
import { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'

const DEFAULT_TIMEOUT_MS = 60_000

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  method: string
  timer: ReturnType<typeof setTimeout>
}

interface CdpMessage {
  id?: number
  method?: string
  params?: Record<string, unknown>
  sessionId?: string
  result?: unknown
  error?: { message?: string }
}

export class PipeCDP extends EventEmitter {
  #nextId = 1
  #pending = new Map<number, PendingCall>()
  #chunks: string[] = []
  #closed: string | undefined
  readonly writable: Writable
  readonly log: (...args: unknown[]) => void

  constructor(writable: Writable, readable: Readable, { log = console.error }: { log?: (...args: unknown[]) => void } = {}) {
    super()
    this.setMaxListeners(50)
    this.writable = writable
    this.log = log
    readable.setEncoding('utf8')
    readable.on('data', (chunk: string) => this.#onData(chunk))
    const close = (why: string): void => this.#close(why)
    readable.on('end', () => close('Chrome closed the DevTools pipe'))
    readable.on('close', () => close('Chrome closed the DevTools pipe'))
    readable.on('error', (e: Error) => close(`DevTools pipe: ${e.message}`))
    writable.on?.('close', () => close('Chrome closed the DevTools pipe'))
    writable.on?.('error', (e: Error) => close(`DevTools pipe: ${e.message}`))
  }

  get closed(): boolean {
    return this.#closed !== undefined
  }

  // Splits on NULs without re-scanning what came before (messages can be
  // megabytes: screenshots, big evaluations).
  #onData(chunk: string): void {
    let end = chunk.indexOf('\0')
    if (end < 0) {
      this.#chunks.push(chunk)
      return
    }
    let start = 0
    while (end >= 0) {
      this.#chunks.push(chunk.slice(start, end))
      const raw = this.#chunks.join('')
      this.#chunks = []
      this.#onMessage(raw)
      start = end + 1
      end = chunk.indexOf('\0', start)
    }
    if (start < chunk.length) this.#chunks.push(chunk.slice(start))
  }

  #onMessage(raw: string): void {
    let msg: CdpMessage
    try {
      msg = JSON.parse(raw) as CdpMessage
    } catch (e) {
      this.log("[grove] cdp: a message that isn't JSON:", (e as Error).message, raw.slice(0, 200))
      return
    }
    if (msg.id !== undefined) {
      const waiter = this.#pending.get(msg.id)
      this.#pending.delete(msg.id)
      if (!waiter) return
      clearTimeout(waiter.timer)
      if (msg.error) waiter.reject(new Error(`${waiter.method}: ${msg.error.message}`))
      else waiter.resolve(msg.result)
      return
    }
    if (!msg.method) return
    try {
      this.emit(msg.method, msg.params, msg.sessionId)
      this.emit('event', msg)
    } catch (e) {
      this.log(`[grove] cdp: a handler for ${msg.method} failed:`, (e as Error)?.stack ?? e)
    }
  }

  #close(why: string): void {
    if (this.#closed !== undefined) return
    this.#closed = why
    for (const [, waiter] of this.#pending) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(`${waiter.method}: ${why}`))
    }
    this.#pending.clear()
    this.emit('close', why)
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    { timeoutMs = DEFAULT_TIMEOUT_MS }: { timeoutMs?: number } = {}
  ): Promise<T> {
    if (this.#closed !== undefined) return Promise.reject(new Error(`${method}: ${this.#closed}`))
    const id = this.#nextId++
    const msg: { id: number; method: string; params: Record<string, unknown>; sessionId?: string } = { id, method, params }
    if (sessionId) msg.sessionId = sessionId
    let payload: string
    try {
      payload = JSON.stringify(msg) + '\0'
    } catch (e) {
      return Promise.reject(e)
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.#pending.delete(id)) return
        reject(new Error(`${method}: no answer from Chrome in ${timeoutMs / 1000} s`))
      }, timeoutMs)
      timer.unref?.()
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject, method, timer })
      try {
        this.writable.write(payload)
      } catch (e) {
        clearTimeout(timer)
        this.#pending.delete(id)
        reject(e)
      }
    })
  }
}
