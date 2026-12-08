// Grove's permission prompts, page side. Runs in every frame's own JS world
// before the page's scripts.
//
// Chrome draws its permission prompts as native bubbles, which a Webium
// window has no place for (Chrome segfaults trying). So the web APIs that
// can ask for a permission are wrapped here: when the site hasn't been
// decided yet, Grove asks first (through permissions-relay.ts, the bridge
// and the host, which shows the prompt in the tab's window) and stores the
// answer as Chrome's own site setting. Then the page's call goes through to
// Chrome, which answers it from that setting and never has to prompt.
//
// Device pickers, screen sharing and sign-in are Chrome's own dialogs,
// which a Webium window can't show either; for those Grove opens a small
// popup window of the same site (a classic Chrome window, where they do
// show) and makes the call there. See "Pickers" below.
//
// The wrappers are Proxies of the native functions and report the native
// source, so pages see the same functions they'd see without Grove.
;(() => {
  type AnyFn = (...args: unknown[]) => unknown
  type Kind =
    | 'notifications'
    | 'geolocation'
    | 'camera'
    | 'cameraPanTiltZoom'
    | 'microphone'
    | 'clipboard'
    | 'midi'
    | 'midiSysex'
    | 'idleDetection'
    | 'windowManagement'
    | 'localFonts'
    | 'storageAccess'
    | 'localNetwork'

  interface KindDef {
    query: PermissionDescriptor & Record<string, unknown>
    feature?: string
    askWhenDenied?: boolean
  }

  interface HelperPopup {
    popup: Window & Record<string, unknown>
    ready: Promise<void>
    show(heading: string, note: string, buttons?: [label: string, onClick: () => void, primary?: boolean][]): void
    onClose(fn: () => void): void
    close(): void
  }

  const g = globalThis as typeof globalThis & Record<string, unknown>
  const win = window as unknown as Window & Record<string, unknown>

  const REQUEST = 'grove:permission-request'
  const ANSWER = 'grove:permission-answer'
  const HELLO_MAIN = 'grove:hello-main'
  const HELLO_RELAY = 'grove:hello-relay'
  const PAIRED = 'grove:paired'
  const HELPER_ANSWER = 'grove:helper'
  // Grove's picker popups (see "Pickers" below) are named so, and make the
  // native calls themselves. A page can name its own window anything, so
  // the name alone proves nothing: the relay asks the bridge whether this
  // page really is in a popup window, where Chrome's own dialogs work.
  const HELPER = 'grove-helper:'
  const claimsHelper = window.name.startsWith(HELPER)

  // Snapshot intrinsic constructors/timers at document_start so page scripts
  // cannot tamper with Grove's permission channel or timers later.
  const NativeCustomEvent = CustomEvent
  const NativeEvent = Event
  const NativePromise = Promise
  const NativeURL = URL
  const NativeDOMException = DOMException
  const NativeProgressEvent = ProgressEvent
  const jsonStringify = JSON.stringify
  const jsonParse = JSON.parse
  const nativeSetTimeout = setTimeout
  const nativeClearTimeout = clearTimeout
  const nativeSetInterval = setInterval
  const nativeClearInterval = clearInterval

  const listen = EventTarget.prototype.addEventListener
  const unlisten = EventTarget.prototype.removeEventListener
  const send = EventTarget.prototype.dispatchEvent
  let channel: Element | null = null
  let helperAnswer!: (ok: boolean) => void
  const isHelper = new NativePromise<boolean>((resolve) => {
    helperAnswer = resolve
    if (claimsHelper) nativeSetTimeout(() => resolve(false), 3000)
    else resolve(false)
  })
  const paired = (e: Event): void => {
    const node = (e as MouseEvent).relatedTarget
    if (channel || !(node instanceof Element) || node.isConnected) return
    channel = node
    Reflect.apply(unlisten, document, [HELLO_RELAY, paired, true])
    Reflect.apply(listen, channel, [ANSWER, onAnswer])
    Reflect.apply(listen, channel, [HELPER_ANSWER, (ev: Event) => helperAnswer((ev as CustomEvent<string>).detail === '1')])
    Reflect.apply(send, channel, [new NativeEvent(PAIRED)])
  }
  Reflect.apply(listen, document, [HELLO_RELAY, paired, true])
  Reflect.apply(send, document, [new NativeEvent(HELLO_MAIN)])

  const nativeToString = Function.prototype.toString
  const disguised = new WeakMap<object, AnyFn>()
  const toString = new Proxy(nativeToString, {
    apply: (target, self, args) => Reflect.apply(target, disguised.get(self as object) ?? self, args)
  })
  disguised.set(toString, nativeToString as unknown as AnyFn)
  Function.prototype.toString = toString

  const wrap = (
    owner: object | undefined,
    name: string,
    apply: (orig: AnyFn, self: unknown, args: unknown[]) => unknown
  ): void => {
    const rec = owner as Record<string, unknown> | undefined
    const orig = rec?.[name]
    if (typeof orig !== 'function') return
    const proxy = new Proxy(orig as AnyFn, { apply })
    disguised.set(proxy, orig as AnyFn)
    rec![name] = proxy
  }
  // The APIs Grove's picker popups call for the page that opened them: in a
  // popup the bridge vouches for, the native call; anywhere else, Grove's.
  const wrapPicker = (
    owner: object | undefined,
    name: string,
    apply: (orig: AnyFn, self: unknown, args: unknown[]) => unknown
  ): void =>
    wrap(owner, name, (orig, self, args) =>
      claimsHelper
        ? isHelper.then((ok) => (ok ? Reflect.apply(orig, self, args) : apply(orig, self, args)))
        : apply(orig, self, args)
    )
  const protoOf = (ctor: unknown): Record<string, AnyFn> => (ctor as { prototype: Record<string, AnyFn> }).prototype

  // The page could replace these later; keep Chrome's own.
  const permissions = navigator.permissions
  const query = Permissions.prototype.query
  const featurePolicy = (document as Document & { featurePolicy?: { allowsFeature?(f: string): boolean } }).featurePolicy
  const allowsFeature = featurePolicy && (Object.getPrototypeOf(featurePolicy) as { allowsFeature?: (f: string) => boolean }).allowsFeature

  // Grove's kinds: their Permissions API descriptors and permissions policy
  // features.
  const KINDS: Record<Kind, KindDef> = {
    notifications: { query: { name: 'notifications' } },
    geolocation: { query: { name: 'geolocation' }, feature: 'geolocation' },
    camera: { query: { name: 'camera' }, feature: 'camera' },
    cameraPanTiltZoom: { query: { name: 'camera', panTiltZoom: true }, feature: 'camera' },
    microphone: { query: { name: 'microphone' }, feature: 'microphone' },
    clipboard: { query: { name: 'clipboard-read' as PermissionName }, feature: 'clipboard-read' },
    midi: { query: { name: 'midi' }, feature: 'midi' },
    midiSysex: { query: { name: 'midi', sysex: true }, feature: 'midi' },
    idleDetection: { query: { name: 'idle-detection' as PermissionName }, feature: 'idle-detection' },
    windowManagement: { query: { name: 'window-management' as PermissionName }, feature: 'window-management' },
    localFonts: { query: { name: 'local-fonts' as PermissionName }, feature: 'local-fonts' },
    storageAccess: { query: { name: 'storage-access' as PermissionName }, feature: 'storage-access' },
    // Chrome's answer is Block until the person allows a site (see "Local
    // network" below), so 'denied' may mean never asked: Grove knows which.
    localNetwork: { query: { name: 'local-network-access' as PermissionName }, askWhenDenied: true }
  }

  const state = (kind: Kind): Promise<string> =>
    (Reflect.apply(query, permissions, [KINDS[kind].query]) as Promise<PermissionStatus>).then(
      (s) => s.state,
      () => 'granted' // Unknown to this Chrome: let the call go through.
    )
  const allowedHere = (kind: Kind): boolean => {
    const feature = KINDS[kind].feature
    try {
      return !feature || !allowsFeature || Boolean(Reflect.apply(allowsFeature, featurePolicy, [feature]))
    } catch {
      return true
    }
  }

  // Asks Grove; resolves 'allow', 'block', 'dismiss', or 'fallback' when
  // Grove can't ask (no relay in this frame, or an opaque origin).
  let nextId = 0
  const waiting = new Map<number, { resolve: (decision: string) => void; timer: ReturnType<typeof setTimeout> }>()
  function onAnswer(e: Event): void {
    let a: { id: number; decision: string }
    try {
      a = jsonParse((e as CustomEvent<string>).detail) as { id: number; decision: string }
    } catch {
      return
    }
    const w = waiting.get(a.id)
    if (!w) return
    if (a.decision === 'ack') {
      nativeClearTimeout(w.timer)
      return
    }
    nativeClearTimeout(w.timer)
    waiting.delete(a.id)
    w.resolve(a.decision)
  }
  const ask = (kinds: Kind[]): Promise<string> =>
    new NativePromise<string>((resolve) => {
      if (!channel) return resolve('fallback')
      const id = ++nextId
      const timer = nativeSetTimeout(() => {
        waiting.delete(id)
        resolve('fallback')
      }, 2000)
      waiting.set(id, { resolve, timer })
      Reflect.apply(send, channel, [new NativeCustomEvent(REQUEST, { detail: jsonStringify({ id, kinds }) })])
    })

  // Runs `run` once every kind is decided (asking Grove for those that
  // aren't), or `refuse` if the prompt was dismissed. When Grove can't ask
  // ('fallback'), the call is refused too: made anyway, it would have
  // Chrome draw its own prompt, and crash.
  const gate = async <T>(kinds: Kind[], run: () => T | Promise<T>, refuse: () => T | Promise<T>): Promise<T> => {
    const open: Kind[] = []
    for (const kind of kinds) {
      if (!allowedHere(kind)) continue
      const s = await state(kind)
      if (s === 'prompt' || (s === 'denied' && KINDS[kind].askWhenDenied)) open.push(kind)
    }
    if (!open.length) return run()
    const decision = await ask(open)
    return decision === 'dismiss' || decision === 'fallback' ? refuse() : run()
  }
  const notAllowed = (message: string): DOMException => new NativeDOMException(message, 'NotAllowedError')

  // ---- Notifications ----

  wrap(globalThis.Notification, 'requestPermission', (orig, self, args) => {
    const callback = typeof args[0] === 'function' ? (args[0] as (p: unknown) => void) : undefined
    const result = gate(
      ['notifications'],
      () => Reflect.apply(orig, self, []),
      () => 'default'
    )
    if (callback) result.then(callback, () => {})
    return result
  })
  wrap(globalThis.PushManager?.prototype, 'subscribe', (orig, self, args) =>
    gate(
      ['notifications'],
      () => Reflect.apply(orig, self, args),
      () => NativePromise.reject(notAllowed('Registration failed - permission denied'))
    )
  )

  // ---- Location ----

  const locationDenied = (): GeolocationPositionError => {
    const e = Object.create(GeolocationPositionError.prototype) as GeolocationPositionError
    Object.defineProperties(e, { code: { value: 1 }, message: { value: 'User denied Geolocation' } })
    return e
  }
  wrap(globalThis.Geolocation?.prototype, 'getCurrentPosition', (orig, self, args) => {
    if (typeof args[0] !== 'function') return Reflect.apply(orig, self, args)
    const error = args[1]
    void gate(
      ['geolocation'],
      () => Reflect.apply(orig, self, args),
      () => typeof error === 'function' && (error as (e: GeolocationPositionError) => void)(locationDenied())
    ).catch(() => {})
  })
  // watchPosition answers with an id right away, before Grove has asked:
  // the page gets Grove's id, which stands for Chrome's once there is one.
  const watches = new Map<number, number | null>() // Grove's id -> Chrome's id, or null until it starts
  let nextWatch = 0
  wrap(globalThis.Geolocation?.prototype, 'watchPosition', (orig, self, args) => {
    if (typeof args[0] !== 'function') return Reflect.apply(orig, self, args)
    const id = ++nextWatch
    watches.set(id, null)
    const error = args[1]
    void gate(
      ['geolocation'],
      () => {
        if (watches.has(id)) watches.set(id, Reflect.apply(orig, self, args) as number)
      },
      () => {
        watches.delete(id)
        if (typeof error === 'function') (error as (e: GeolocationPositionError) => void)(locationDenied())
      }
    ).catch(() => {})
    return id
  })
  wrap(globalThis.Geolocation?.prototype, 'clearWatch', (orig, self, args) => {
    const wid = args[0] as number
    if (!watches.has(wid)) return Reflect.apply(orig, self, args)
    const real = watches.get(wid)
    watches.delete(wid)
    if (real !== null && real !== undefined) Reflect.apply(orig, self, [real])
  })

  // ---- Camera and microphone ----

  wrap(globalThis.MediaDevices?.prototype, 'getUserMedia', (orig, self, args) => {
    const c = args[0] as { video?: unknown; audio?: unknown } | undefined
    const v = c && typeof c === 'object' ? (c.video as Record<string, unknown> | boolean | undefined) : undefined
    const hasPtz = (obj: unknown): boolean =>
      !!obj && typeof obj === 'object' && ['pan', 'tilt', 'zoom'].some((k) => (obj as Record<string, unknown>)[k] !== undefined && (obj as Record<string, unknown>)[k] !== false)
    const ptz = hasPtz(v) || (typeof v === 'object' && v !== null && Array.isArray(v.advanced) && v.advanced.some(hasPtz))
    const kinds: Kind[] = []
    if (c && typeof c === 'object') {
      if (v) kinds.push('camera')
      if (ptz) kinds.push('cameraPanTiltZoom')
      if (c.audio) kinds.push('microphone')
    }
    if (!kinds.length) return Reflect.apply(orig, self, args)
    return gate(
      kinds,
      () => Reflect.apply(orig, self, args),
      () => NativePromise.reject(notAllowed('Permission dismissed'))
    )
  })

  // ---- MIDI, idle detection, window placement, fonts ----

  wrap(globalThis.Navigator?.prototype, 'requestMIDIAccess', (orig, self, args) =>
    gate(
      [(args[0] as { sysex?: boolean } | undefined)?.sysex ? 'midiSysex' : 'midi'],
      () => Reflect.apply(orig, self, args),
      () => NativePromise.reject(notAllowed('Permission denied.'))
    )
  )
  wrap(g.IdleDetector as object | undefined, 'requestPermission', (orig, self, args) =>
    gate(
      ['idleDetection'],
      () => Reflect.apply(orig, self, args),
      () => 'denied'
    )
  )
  wrap(win, 'getScreenDetails', (orig, self, args) =>
    gate(
      ['windowManagement'],
      () => Reflect.apply(orig, self, args),
      () => NativePromise.reject(notAllowed('Permission denied.'))
    )
  )
  wrap(win, 'queryLocalFonts', (orig, self, args) =>
    gate(
      ['localFonts'],
      () => Reflect.apply(orig, self, args),
      () => NativePromise.reject(notAllowed('Permission not granted.'))
    )
  )

  // ---- An embedded site asking for its cookies ----

  wrap(globalThis.Document?.prototype, 'requestStorageAccess', (orig, self, args) => {
    if (window === window.top) return Reflect.apply(orig, self, args)
    return gate(
      ['storageAccess'],
      () => Reflect.apply(orig, self, args),
      () => NativePromise.reject(notAllowed('Permission denied.'))
    )
  })

  // ---- Local network ----

  const levelOf = (hostname: string): number => {
    let h = hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (h.startsWith('::ffff:')) h = h.slice(7)
    if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '::' || h === '0.0.0.0' || /^127\./.test(h)) return 0
    if (
      h.endsWith('.local') ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      /^169\.254\./.test(h) ||
      /^f[cd][0-9a-f]{0,2}:/.test(h) ||
      /^fe80:/.test(h)
    )
      return 1
    return 2
  }
  const here = levelOf(location.hostname)
  const reachesInward = (url: string): boolean => {
    try {
      const u = new NativeURL(url, location.href)
      return /^(https?|wss?):$/.test(u.protocol) && levelOf(u.hostname) < here
    } catch {
      return false
    }
  }
  wrap(win, 'fetch', (orig, self, args) => {
    const input = args[0] as string | URL | { url?: string } | undefined
    const url = typeof input === 'string' || input instanceof NativeURL ? String(input) : input?.url
    if (!url || !reachesInward(url)) return Reflect.apply(orig, self, args)
    return gate(
      ['localNetwork'],
      () => Reflect.apply(orig, self, args),
      () => NativePromise.reject(new TypeError('Failed to fetch'))
    )
  })
  const xhrs = new WeakMap<object, { url: string; async: boolean; gen: number }>()
  wrap(globalThis.XMLHttpRequest?.prototype, 'open', (orig, self, args) => {
    const xhr = self as object
    const prev = xhrs.get(xhr)
    xhrs.set(xhr, {
      url: String(args[1]),
      async: args.length < 3 || args[2] === undefined ? true : Boolean(args[2]),
      gen: (prev?.gen ?? 0) + 1
    })
    return Reflect.apply(orig, self, args)
  })
  wrap(globalThis.XMLHttpRequest?.prototype, 'abort', (orig, self, args) => {
    const prev = xhrs.get(self as object)
    if (prev) prev.gen++
    return Reflect.apply(orig, self, args)
  })
  wrap(globalThis.XMLHttpRequest?.prototype, 'send', (orig, self, args) => {
    const xhr = self as XMLHttpRequest
    const x = xhrs.get(xhr)
    if (!x || !x.async || !reachesInward(x.url)) return Reflect.apply(orig, self, args)
    const gen = x.gen
    void gate(
      ['localNetwork'],
      () => {
        if (xhrs.get(xhr)?.gen !== gen) return
        try {
          return Reflect.apply(orig, self, args)
        } catch {}
      },
      () => {
        if (xhrs.get(xhr)?.gen !== gen) return
        xhr.dispatchEvent(new NativeEvent('readystatechange'))
        xhr.dispatchEvent(new NativeProgressEvent('error'))
        xhr.dispatchEvent(new NativeProgressEvent('loadend'))
      }
    ).catch(() => {})
  })

  let askedAlongside = false
  const askAlongside = (url: string): void => {
    if (askedAlongside || !reachesInward(url)) return
    askedAlongside = true
    void gate(
      ['localNetwork'],
      () => {},
      () => {}
    )
  }
  const wrapClass = (owner: Record<string, unknown>, name: string): void => {
    const orig = owner?.[name]
    if (typeof orig !== 'function') return
    const ctor = orig as new (...args: unknown[]) => unknown
    const proxy: new (...args: unknown[]) => unknown = new Proxy(ctor, {
      construct(target, args, newTarget): object {
        try {
          askAlongside(String(args[0]))
        } catch {}
        return Reflect.construct(target, args, newTarget === proxy ? target : newTarget) as object
      }
    })
    disguised.set(proxy, orig as AnyFn)
    Object.defineProperty(ctor.prototype, 'constructor', { value: proxy, writable: true, configurable: true })
    owner[name] = proxy
  }
  wrapClass(win, 'WebSocket')
  wrapClass(win, 'EventSource')
  wrapClass(win, 'WebTransport')
  wrap(globalThis.Navigator?.prototype, 'sendBeacon', (orig, self, args) => {
    try {
      askAlongside(String(args[0]))
    } catch {}
    return Reflect.apply(orig, self, args)
  })

  // ---- Reading the clipboard ----

  for (const name of ['read', 'readText']) {
    wrap(globalThis.Clipboard?.prototype, name, (orig, self, args) =>
      gate(
        ['clipboard'],
        () => Reflect.apply(orig, self, args),
        () => NativePromise.reject(notAllowed('Read permission denied.'))
      )
    )
  }

  // ---- Pickers ----

  const nativeOpen = window.open
  const site = location.host
  const userActive = (): boolean => (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive ?? true

  const HELPER_CSS = `
    :root { color-scheme: light dark; font: 14px system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center;
      background: light-dark(#f3f3f3, #1c1c1c); color: light-dark(#1f1f1f, #eee); }
    main { max-width: 360px; padding: 20px 22px; border-radius: 14px;
      background: light-dark(#fff, #262626); box-shadow: 0 3px 8px rgba(0,0,0,.24); }
    h1 { margin: 0 0 6px; font-size: 15px; font-weight: 600; }
    p { margin: 0 0 16px; opacity: .7; }
    .buttons { display: flex; justify-content: flex-end; gap: 8px; }
    button { padding: 6px 16px; border: 0; border-radius: 8px; font: inherit; font-weight: 600; cursor: pointer;
      color: inherit; background: light-dark(rgba(0,0,0,.07), rgba(255,255,255,.1)); }
    button.primary { color: #fff; background: #3f7d58; }
  `

  const openHelper = (url = ''): HelperPopup | null => {
    let popup: (Window & Record<string, unknown>) | null = null
    try {
      popup = Reflect.apply(nativeOpen, window, [url, HELPER + Math.random().toString(36).slice(2), 'popup,width=440,height=300']) as
        | (Window & Record<string, unknown>)
        | null
    } catch {}
    if (!popup) return null
    const pw = popup
    let onClose = (): void => {}
    const watch = nativeSetInterval(() => {
      if (!pw.closed) return
      nativeClearInterval(watch)
      onClose()
    }, 250)
    const loaded = (): boolean => {
      try {
        return !url || (pw.location.href !== 'about:blank' && pw.document.readyState !== 'loading')
      } catch {
        return false // Another site's page: it redirected away.
      }
    }
    const ready = new NativePromise<void>((resolve, reject) => {
      const started = Date.now()
      const check = (): void => {
        let sameSite = false
        try {
          sameSite = pw.location.origin === location.origin || pw.location.href === 'about:blank'
        } catch {}
        if (pw.closed || !sameSite || Date.now() - started > 15000) reject(new Error('helper'))
        else if (loaded()) resolve()
        else nativeSetTimeout(check, 50)
      }
      check()
    })
    // Avoid unhandled rejections for callers that never await `ready`.
    ready.catch(() => {})
    return {
      popup: pw,
      ready,
      show(heading, note, buttons = []) {
        const doc = pw.document
        const SheetCtor = pw.CSSStyleSheet as typeof CSSStyleSheet
        const sheet = new SheetCtor()
        sheet.replaceSync(HELPER_CSS)
        doc.adoptedStyleSheets = [sheet]
        const body = doc.body ?? doc.documentElement.appendChild(doc.createElement('body'))
        doc.title = `Grove — ${heading}`
        const main = doc.createElement('main')
        const h = doc.createElement('h1')
        h.textContent = heading
        const n = doc.createElement('p')
        n.textContent = note
        const row = doc.createElement('div')
        row.className = 'buttons'
        for (const [label, onClick, primary] of buttons) {
          const b = doc.createElement('button')
          b.textContent = label
          if (primary) b.className = 'primary'
          b.addEventListener('click', onClick)
          row.append(b)
        }
        main.append(h, n, row)
        body.replaceChildren(main)
        row.querySelector<HTMLElement>('.primary')?.focus()
      },
      onClose(fn) {
        onClose = fn
      },
      close() {
        nativeClearInterval(watch)
        pw.close()
      }
    }
  }

  // ---- USB, HID and serial devices ----

  interface DeviceLike {
    vendorId?: number
    productId?: number
    serialNumber?: string
    productName?: string
  }
  interface SerialPortLike {
    getInfo(): { usbVendorId?: number; usbProductId?: number }
  }

  const noDevice = (): DOMException => new NativeDOMException('No device selected.', 'NotFoundError')
  const sameDevice = (a: unknown, b: unknown): boolean => {
    const x = a as DeviceLike
    const y = b as DeviceLike
    return x.vendorId === y.vendorId && x.productId === y.productId && (x.serialNumber ?? x.productName) === (y.serialNumber ?? y.productName)
  }
  const samePort = (a: unknown, b: unknown): boolean => {
    const x = (a as SerialPortLike).getInfo()
    const y = (b as SerialPortLike).getInfo()
    return x.usbVendorId !== undefined && x.usbVendorId === y.usbVendorId && x.usbProductId === y.usbProductId
  }
  const DEVICE_APIS: [string, string, string, string, 'one' | 'many', (a: unknown, b: unknown) => boolean][] = [
    ['USB', 'requestDevice', 'getDevices', 'a USB device', 'one', sameDevice],
    ['HID', 'requestDevice', 'getDevices', 'a HID device', 'many', sameDevice],
    ['Serial', 'requestPort', 'getPorts', 'a serial port', 'one', samePort]
  ]
  for (const [iface, method, list, what, count, same] of DEVICE_APIS) {
    const proto = (g[iface] as { prototype?: Record<string, unknown> } | undefined)?.prototype
    const nativeList = proto?.[list] as AnyFn | undefined
    const property = iface.toLowerCase()
    wrapPicker(proto, method, (orig, self, args) => {
      if (!userActive() || !nativeList) return Reflect.apply(orig, self, args)
      const helper = openHelper()
      if (!helper) return Reflect.apply(orig, self, args)
      const before = (Reflect.apply(nativeList, self, []) as Promise<unknown[]>).catch(() => [] as unknown[])
      return new NativePromise((resolve, reject) => {
        let done = false
        const finish = (settle: () => void): void => {
          if (done) return
          done = true
          helper.close()
          settle()
        }
        helper.onClose(() => finish(() => reject(noDevice())))
        helper.show(`${site} wants to connect to ${what}`, 'Choose it from the list Chromium shows next.', [
          ['Cancel', () => finish(() => reject(noDevice()))],
          [
            'Choose…',
            async () => {
              const pw = helper.popup
              try {
                const pwProto = protoOf(pw[iface])
                const pwNav = pw.navigator as unknown as Record<string, unknown>
                const picked = await (Reflect.apply(pwProto[method], pwNav[property], args) as Promise<unknown>)
                const pickedList = count === 'many' ? (picked as unknown[]) : [picked]
                const known = new Set(await before)
                const now = await (Reflect.apply(nativeList, self, []) as Promise<unknown[]>)
                const fresh = now.filter((d) => !known.has(d))
                const used = new Set<unknown>()
                const pick = (pool: unknown[], p: unknown): unknown => pool.find((d) => !used.has(d) && same(d, p))
                const mine = pickedList
                  .map((p) => {
                    const hit = pick(fresh, p) ?? pick(now, p) ?? fresh.find((d) => !used.has(d))
                    if (hit) used.add(hit)
                    return hit
                  })
                  .filter(Boolean)
                finish(() => (count === 'many' ? resolve(mine) : mine[0] ? resolve(mine[0]) : reject(noDevice())))
              } catch (e) {
                finish(() => reject(e))
              }
            },
            true
          ]
        ])
      })
    })
  }

  // ---- Sharing the screen, a window or a tab ----

  wrapPicker(globalThis.MediaDevices?.prototype, 'getDisplayMedia', (orig, self, args) => {
    if (!userActive()) return Reflect.apply(orig, self, args)
    const helper = openHelper()
    if (!helper) return Reflect.apply(orig, self, args)
    return new NativePromise((resolve, reject) => {
      let settled = false
      const refuse = (): void => {
        if (settled) return
        settled = true
        helper.close()
        reject(notAllowed('Permission denied'))
      }
      helper.onClose(refuse)
      helper.show(`${site} wants to share your screen`, 'Choose what to share in the list Chromium shows next.', [
        ['Cancel', refuse],
        [
          'Choose…',
          async () => {
            const pw = helper.popup
            let stream: MediaStream
            try {
              const pwProto = protoOf(pw.MediaDevices)
              stream = await (Reflect.apply(pwProto.getDisplayMedia, pw.navigator.mediaDevices, args) as Promise<MediaStream>)
            } catch (e) {
              if (settled) return
              settled = true
              helper.close()
              reject(e)
              return
            }
            if (settled) {
              stream.getTracks().forEach((t) => t.stop())
              return
            }
            settled = true
            const tracks = stream.getTracks()
            const stop = (): void => {
              tracks.forEach((t) => t.stop())
              helper.close()
            }
            helper.show(`Sharing with ${site}`, 'Closing this window stops sharing.', [['Stop sharing', stop, true]])
            helper.onClose(() => tracks.forEach((t) => t.stop()))
            // The site stopping its tracks (stop() fires no event) ends it too.
            const ended = nativeSetInterval(() => {
              if (tracks.every((t) => t.readyState === 'ended')) {
                nativeClearInterval(ended)
                helper.close()
              }
            }, 500)
            window.focus()
            resolve(stream)
          },
          true
        ]
      ])
    })
  })

  // ---- Passkeys, security keys and signing in with another site ----

  if (!claimsHelper) delete win.IdentityCredential
  for (const name of ['get', 'create']) {
    wrapPicker(globalThis.CredentialsContainer?.prototype, name, (orig, self, args) => {
      const options = args[0] as { publicKey?: unknown; identity?: unknown; mediation?: string } | undefined
      const dialog = options && typeof options === 'object' && (options.publicKey || options.identity)
      // Passkey autofill waits quietly for the person to pick one; leave it.
      if (!dialog || options.mediation === 'conditional' || location.protocol !== 'https:') return Reflect.apply(orig, self, args)
      if (options.identity && !options.publicKey && !userActive())
        return NativePromise.reject(new NativeDOMException('Error retrieving a token.', 'NetworkError'))
      const helper = openHelper(`${location.origin}/robots.txt`)
      if (!helper) return Reflect.apply(orig, self, args)
      return new NativePromise((resolve, reject) => {
        let settled = false
        const settle = (fn: () => void): void => {
          if (settled) return
          settled = true
          helper.close()
          fn()
        }
        const cancel = (): void => settle(() => reject(notAllowed('The operation either timed out or was not allowed.')))
        helper.onClose(cancel)
        helper.ready.then(() => {
          if (settled) return
          try {
            helper.show(`Signing in to ${site}`, 'Follow the steps Chromium shows.', [['Cancel', cancel]])
            const pw = helper.popup
            const pwProto = protoOf(pw.CredentialsContainer)
            ;(Reflect.apply(pwProto[name], pw.navigator.credentials, args) as Promise<unknown>).then(
              (credential) => settle(() => resolve(credential)),
              (e) => settle(() => reject(e))
            )
          } catch (e) {
            settle(() => reject(e))
          }
        }, cancel)
      })
    })
  }

  // ---- Opening links of a kind (mailto:, web+...) with this site ----

  // Chrome only opens its question when the call comes from a click, so the
  // call is made from one in the popup; answering is Chrome's, in the popup.
  // Synchronous (returns undefined, never a Promise).
  let confirmedHelper = false
  if (claimsHelper) void isHelper.then((ok) => (confirmedHelper = ok))
  wrap(globalThis.Navigator?.prototype, 'registerProtocolHandler', (orig, self, args) => {
    if (confirmedHelper || !userActive()) return Reflect.apply(orig, self, args)
    const helper = openHelper()
    if (!helper) return Reflect.apply(orig, self, args)
    const scheme = String(args[0]).replace(/^web\+/, '')
    const done = (): void => helper.close()
    helper.onClose(() => {})
    helper.show(`${site} wants to open ${scheme} links`, 'Chromium asks next, at the top of this window.', [
      ['Cancel', done],
      [
        'Continue…',
        () => {
          const pw = helper.popup
          try {
            const pwProto = protoOf(pw.Navigator)
            Reflect.apply(pwProto.registerProtocolHandler, pw.navigator, args)
          } catch {
            done()
            return
          }
          helper.show(`${site} wants to open ${scheme} links`, 'Answer Chromium’s question above, then close this window.', [
            ['Done', done, true]
          ])
        },
        true
      ]
    ])
  })
})()
