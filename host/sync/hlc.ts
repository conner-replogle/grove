// Hybrid logical clock stamps for sync: "<wall ms>-<counter>-<device>",
// padded so that of two stamps the later change is the greater string, even
// when two devices' clocks disagree a little.
export type Stamp = string

const WALL = 10
const COUNTER = 5
const MAX_COUNTER = 36 ** COUNTER - 1
// How far ahead of this device's clock another device's stamp may pull it.
// A device whose clock is further ahead still merges (its stamps are what
// they are), but doesn't drag every other device's clock along with it.
export const MAX_SKEW_MS = 10 * 60_000

export const newDeviceId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => (b % 36).toString(36)).join('')

function format(wall: number, counter: number, device: string): Stamp {
  return `${wall.toString(36).padStart(WALL, '0')}-${counter.toString(36).padStart(COUNTER, '0')}-${device}`
}

function parse(s: Stamp): { wall: number; counter: number } | undefined {
  const m = /^([0-9a-z]{10})-([0-9a-z]{5})-[0-9a-z]+$/.exec(s)
  return m ? { wall: parseInt(m[1], 36), counter: parseInt(m[2], 36) } : undefined
}

export const isStamp = (s: unknown): s is Stamp => typeof s === 'string' && parse(s) !== undefined

// When a stamp was made, by its maker's clock (ms), or 0 if it isn't one.
export const stampTime = (s: Stamp): number => parse(s)?.wall ?? 0

// Returns a stamp strictly greater than `prev` (for LWW monotonicity when a
// record holds a stamp from a future-skewed device without dragging the global clock).
export function stampAfter(prev: Stamp, device: string): Stamp {
  const p = parse(prev)
  if (!p) return format(0, 1, device)
  if (p.counter < MAX_COUNTER) return format(p.wall, p.counter + 1, device)
  return format(p.wall + 1, 0, device)
}

export class Clock {
  private wall = 0
  private counter = 0
  readonly device: string
  private readonly now: () => number

  constructor(device: string, last?: Stamp, now = () => Date.now()) {
    this.device = device
    this.now = now
    if (last) {
      // Restore this device's own past clock directly without MAX_SKEW_MS
      // rejection, so a backward system clock jump never rewinds stamps.
      const p = parse(last)
      if (p) {
        this.wall = p.wall
        this.counter = p.counter
      }
    }
  }

  // A stamp for a change made now, later than any stamp seen so far.
  tick(): Stamp {
    const t = Math.max(0, this.now())
    if (t > this.wall) {
      this.wall = t
      this.counter = 0
    } else if (this.counter < MAX_COUNTER) {
      this.counter++
    } else {
      // The counter's digits are used up: the next millisecond.
      this.wall++
      this.counter = 0
    }
    return format(this.wall, this.counter, this.device)
  }

  // Moves the clock past a stamp from another device, unless that stamp
  // is from further in the future than MAX_SKEW_MS (a device with its clock
  // wrong). Returns whether it was that far ahead.
  observe(s: Stamp): boolean {
    const p = parse(s)
    if (!p) return false
    if (p.wall > this.now() + MAX_SKEW_MS) return true
    if (p.wall > this.wall) {
      this.wall = p.wall
      this.counter = p.counter
    } else if (p.wall === this.wall && p.counter > this.counter) {
      this.counter = p.counter
    }
    return false
  }

  get last(): Stamp {
    return format(this.wall, this.counter, this.device)
  }
}
