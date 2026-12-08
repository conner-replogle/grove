// Translates a page in place, for Grove's Translate button (the bridge asks;
// host/translate.ts). Chrome's own Translate doesn't work in Grove (its
// bubble is native UI a Webium window can't show, and ungoogled-chromium
// has no translate service), so this does what Google's page translator
// does: the page's text nodes go to Google Translate in batches, through
// the bridge (no page CSP in the way), and come back translated. The page
// keeps running and stays signed in; Show original puts the text back.
// New text the page adds while translated is translated too.
;(() => {
  // Not translated: code, things typed into, and what a page marks so.
  const SKIP = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
    'CODE', 'PRE', 'KBD', 'SAMP', 'VAR', 'SVG', 'MATH', 'CANVAS', 'IFRAME'
  ])
  const BATCH_NODES = 80
  const BATCH_CHARS = 4500

  let target: string | null = null
  let source = 'auto'
  let runId = 0
  // Each translated text node and the text it had, and what this script
  // wrote into it (to tell its own changes from the page's).
  let originals = new Map<Text, string>()
  let written = new WeakMap<Text, string>()
  let observer: MutationObserver | undefined
  let pending = new Set<Text>()
  let timer: ReturnType<typeof setTimeout> | undefined

  const sendMsg = <T = unknown>(payload: Record<string, unknown>): Promise<T | null> => {
    try {
      return chrome.runtime.sendMessage<T>(payload).catch(() => null)
    } catch {
      return Promise.resolve(null)
    }
  }

  const pruneOriginals = (): void => {
    if (originals.size < 2000) return
    for (const node of originals.keys()) if (!node.isConnected) originals.delete(node)
  }

  const wanted = (node: Text): boolean => {
    if (!/\p{L}/u.test(node.data)) return false
    for (let el = node.parentElement; el; el = el.parentElement) {
      if (SKIP.has(el.tagName)) return false
      if (el.getAttribute('translate') === 'no' || el.classList.contains('notranslate')) return false
      if (el.isContentEditable) return false
    }
    return true
  }

  const textNodes = (root: Node): Text[] => {
    const out: Text[] = []
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n as Text
      if (!originals.has(t) && wanted(t)) out.push(t)
    }
    return out
  }

  async function translateNodes(nodes: Text[], myRun: number): Promise<{ attempted: number; succeeded: number }> {
    let batch: Text[] = []
    let chars = 0
    let succeeded = 0
    let attempted = 0
    const flush = async (): Promise<void> => {
      if (!batch.length || myRun !== runId) return
      const entries = batch.map((node) => ({ node, before: node.data }))
      batch = []
      chars = 0
      attempted++
      const texts = entries.map((e) => e.before.trim())
      const reply = await sendMsg<{ translations?: unknown[]; source?: string }>({ groveTranslateBatch: { texts, source, target } })
      if (!reply?.translations || !target || myRun !== runId) return
      succeeded++
      if (source === 'auto' && reply.source && reply.source !== 'auto' && reply.source !== 'und') source = reply.source
      entries.forEach(({ node, before }, i) => {
        const out = reply.translations![i]
        // Skip nodes detached or mutated by the page while the request was in flight.
        if (typeof out !== 'string' || !node.isConnected || node.data !== before) return
        if (!originals.has(node)) originals.set(node, before)
        const lead = before.match(/^\s*/)![0]
        const trail = before.match(/\s*$/)![0]
        node.data = lead + out + trail
        written.set(node, node.data)
      })
      pruneOriginals()
    }
    for (const node of nodes) {
      if (myRun !== runId) break
      batch.push(node)
      chars += node.data.length
      if (batch.length >= BATCH_NODES || chars >= BATCH_CHARS) await flush()
    }
    await flush()
    return { attempted, succeeded }
  }

  // Text the page adds or changes while translated.
  const watch = (myRun: number): void => {
    observer?.disconnect()
    const root = document.body ?? document.documentElement
    if (!root) return
    observer = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'characterData') {
          const textNode = r.target as Text
          // This script's own writes aside, a change is new text to translate.
          if (written.get(textNode) === textNode.data) continue
          originals.delete(textNode)
          pending.add(textNode)
        } else {
          for (const n of r.addedNodes) {
            if (n.nodeType === Node.TEXT_NODE) pending.add(n as Text)
            else if (n.nodeType === Node.ELEMENT_NODE) for (const t of textNodes(n)) pending.add(t)
          }
        }
      }
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (myRun !== runId || !target) return
        const nodes = [...pending].filter((n) => n.isConnected && !originals.has(n) && wanted(n))
        pending = new Set()
        if (nodes.length) void translateNodes(nodes, myRun)
      }, 300)
    })
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true
    })
  }

  const report = (state: 'translating' | 'translated' | 'original'): void => {
    if (window === top) {
      void sendMsg({ groveTranslateState: { state, source: source === 'auto' ? undefined : source } })
    }
  }

  async function start(to: string): Promise<void> {
    if (target === to) return
    if (target) stop(false)
    const root = document.body ?? document.documentElement
    if (!root) return
    const myRun = ++runId
    target = to
    source = 'auto'
    report('translating')
    // Visible text first: the page reads translated sooner.
    const nodes = textNodes(root)
    const visible: Text[] = []
    const rest: Text[] = []
    const view = window.innerHeight * 2
    for (const n of nodes) {
      const r = n.parentElement?.getBoundingClientRect()
      ;(r && r.bottom > 0 && r.top < view ? visible : rest).push(n)
    }
    const visRes = await translateNodes(visible, myRun)
    if (!target || myRun !== runId) return
    if (visRes.attempted > 0 && visRes.succeeded === 0) {
      stop(true)
      return
    }
    report('translated')
    watch(myRun)
    await translateNodes(rest, myRun)
  }

  function stop(tell = true): void {
    runId++
    observer?.disconnect()
    observer = undefined
    clearTimeout(timer)
    pending = new Set()
    for (const [node, text] of originals) if (node.isConnected) node.data = text
    originals = new Map()
    written = new WeakMap()
    target = null
    if (tell) report('original')
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (!('groveTranslate' in (message ?? {}))) return
    const to = message.groveTranslate
    if (typeof to === 'string' && to) void start(to)
    else stop()
  })
})()
