// Reader view: the page's article (Mozilla's Readability, readability.js,
// run before this) shown alone over the page, in a column of readable
// type. Run again, or Escape or the close button, puts the page back. The
// page itself stays as it was underneath, so its URL and history don't
// change. The grove-bridge runs both files in the tab
// (chrome.scripting.executeScript); this file's last value is whether
// reader view is now on, or null if the page has no article.
;(() => {
  const ID = 'grove-reader'
  const open = document.getElementById(ID)
  if (open) {
    open.dispatchEvent(new Event('grove-reader-close'))
    return false
  }
  const article = new Readability(document.cloneNode(true) as Document).parse()
  if (!article?.content) return null

  const host = document.createElement('div')
  host.id = ID
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647'
  const root = host.attachShadow({ mode: 'closed' })
  // A constructed sheet: pages' style-src CSP doesn't apply to it.
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(`
    :host { color-scheme: light dark; }
    #gr-page {
      position: absolute; inset: 0; overflow: auto;
      background: light-dark(#fbfaf7, #1c1c1e); color: light-dark(#1d1d1f, #e6e6e9);
      font: 19px/1.65 Charter, 'Iowan Old Style', Georgia, 'Noto Serif', serif;
      -webkit-font-smoothing: antialiased;
    }
    #gr-article { max-width: 680px; margin: 0 auto; padding: 64px 24px 96px; }
    #gr-site { font: 600 13px system-ui, sans-serif; letter-spacing: .02em; text-transform: uppercase; opacity: .55; }
    #gr-title { font: 700 34px/1.2 system-ui, sans-serif; margin: 10px 0 8px; }
    #gr-byline { font: 14px system-ui, sans-serif; opacity: .6; margin-bottom: 32px; }
    #gr-body img, #gr-body video, #gr-body figure, #gr-body picture { max-width: 100%; height: auto; }
    #gr-body figure { margin: 24px 0; }
    #gr-body figcaption { font: 14px system-ui, sans-serif; opacity: .65; margin-top: 6px; }
    #gr-body a { color: light-dark(#2f6fd6, #8fb8ff); }
    #gr-body pre, #gr-body code { font: 15px ui-monospace, monospace; }
    #gr-body pre { overflow: auto; padding: 12px 14px; border-radius: 8px; background: light-dark(rgba(0,0,0,.05), rgba(255,255,255,.07)); }
    #gr-body blockquote { margin: 20px 0; padding-left: 18px; border-left: 3px solid light-dark(rgba(0,0,0,.15), rgba(255,255,255,.2)); }
    #gr-body table { border-collapse: collapse; }
    #gr-body td, #gr-body th { padding: 4px 8px; border: 1px solid light-dark(rgba(0,0,0,.12), rgba(255,255,255,.14)); }
    #gr-close {
      position: fixed; top: 14px; right: 18px; width: 34px; height: 34px;
      display: grid; place-items: center; border: none; border-radius: 10px; cursor: pointer;
      background: light-dark(rgba(0,0,0,.06), rgba(255,255,255,.09)); color: inherit;
      font: 20px/1 system-ui, sans-serif;
    }
    #gr-close:hover { background: light-dark(rgba(0,0,0,.1), rgba(255,255,255,.15)); }
  `)
  root.adoptedStyleSheets = [sheet]

  const page = document.createElement('div')
  page.id = 'gr-page'
  page.tabIndex = -1
  const close = document.createElement('button')
  close.id = 'gr-close'
  close.title = 'Close reader view (Esc)'
  close.textContent = '×'
  const body = document.createElement('article')
  body.id = 'gr-article'
  const site = document.createElement('div')
  site.id = 'gr-site'
  site.textContent = article.siteName || location.hostname
  const title = document.createElement('h1')
  title.id = 'gr-title'
  title.textContent = article.title || document.title
  const byline = document.createElement('div')
  byline.id = 'gr-byline'
  byline.textContent = article.byline || ''
  const content = document.createElement('div')
  content.id = 'gr-body'
  // Sanitize Readability's HTML via DOMParser with a strict element/attribute allowlist
  // so inline event handlers or javascript: URIs can never execute.
  const ALLOWED_TAGS = new Set([
    'A', 'ABBR', 'ARTICLE', 'ASIDE', 'B', 'BDI', 'BDO', 'BLOCKQUOTE', 'BR', 'CAPTION', 'CITE', 'CODE',
    'COL', 'COLGROUP', 'DD', 'DEL', 'DETAILS', 'DFN', 'DIV', 'DL', 'DT', 'EM', 'FIGCAPTION', 'FIGURE',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'I', 'IMG', 'INS', 'KBD', 'LI', 'MAIN', 'MARK', 'OL',
    'P', 'PICTURE', 'PRE', 'Q', 'RP', 'RT', 'RUBY', 'S', 'SAMP', 'SECTION', 'SMALL', 'SOURCE', 'SPAN',
    'STRONG', 'SUB', 'SUMMARY', 'SUP', 'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TIME', 'TR',
    'U', 'UL', 'VAR', 'WBR'
  ])
  const ALLOWED_ATTRS = new Set([
    'href', 'src', 'srcset', 'alt', 'title', 'width', 'height', 'colspan', 'rowspan', 'scope',
    'lang', 'dir', 'start', 'reversed', 'datetime', 'cite', 'media', 'type', 'sizes'
  ])
  const SAFE_URI = /^(?:https?:|mailto:|#|\/(?![/\\]))/i
  const SAFE_IMG_URI = /^(?:https?:|data:image\/(?:png|jpeg|gif|webp|avif);base64,|\/(?![/\\]))/i
  const parsed = new DOMParser().parseFromString(article.content, 'text/html')
  const sanitize = (node: Node): Node | null => {
    if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(node.nodeValue ?? '')
    if (node.nodeType !== Node.ELEMENT_NODE) return null
    const srcEl = node as Element
    const tag = srcEl.tagName.toUpperCase()
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'IFRAME' || tag === 'OBJECT' || tag === 'EMBED' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') {
      return null
    }
    if (!ALLOWED_TAGS.has(tag)) {
      const frag = document.createDocumentFragment()
      for (const child of srcEl.childNodes) {
        const clean = sanitize(child)
        if (clean) frag.append(clean)
      }
      return frag
    }
    const el = document.createElement(tag.toLowerCase())
    for (const attr of srcEl.attributes) {
      const name = attr.name.toLowerCase()
      if (!ALLOWED_ATTRS.has(name)) continue
      const val = attr.value.trim()
      if (name === 'href' || name === 'cite') {
        if (!SAFE_URI.test(val)) continue
        el.setAttribute(name, val)
        if (tag === 'A' && name === 'href' && /^https?:/i.test(val)) {
          el.setAttribute('rel', 'noopener noreferrer')
        }
      } else if (name === 'src') {
        if (!SAFE_IMG_URI.test(val)) continue
        el.setAttribute(name, val)
      } else if (name === 'srcset') {
        const parts = val
          .split(',')
          .map((s) => s.trim())
          .filter((s) => SAFE_IMG_URI.test(s.split(/\s+/)[0] ?? ''))
        if (parts.length) el.setAttribute(name, parts.join(', '))
      } else {
        el.setAttribute(name, attr.value)
      }
    }
    for (const child of srcEl.childNodes) {
      const clean = sanitize(child)
      if (clean) el.append(clean)
    }
    return el
  }
  for (const child of parsed.body.childNodes) {
    const clean = sanitize(child)
    if (clean) content.append(clean)
  }
  body.append(site, title, byline, content)
  page.append(close, body)
  root.append(page)

  const overflow = document.documentElement.style.overflow
  document.documentElement.style.overflow = 'hidden'
  let closed = false
  const cleanup = (): void => {
    if (closed) return
    closed = true
    removeEventListener('keydown', onKey, true)
    observer.disconnect()
    document.documentElement.style.overflow = overflow
    host.remove()
  }
  const onKey = (e: KeyboardEvent): void => {
    if (!host.isConnected) {
      cleanup()
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      cleanup()
    }
  }
  const observer = new MutationObserver(() => {
    if (!host.isConnected) cleanup()
  })
  host.addEventListener('grove-reader-close', cleanup)
  close.addEventListener('click', cleanup)
  addEventListener('keydown', onKey, true)
  document.documentElement.append(host)
  observer.observe(document.documentElement, { childList: true })
  page.focus()
  return true
})()
