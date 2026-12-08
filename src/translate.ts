// The Translate button at the right end of the URL bar, for a page in
// another language than the user's (host/translate.ts): translates the
// page, and shows it as it was again.
import languagesSvg from 'lucide-static/icons/languages.svg'
import type { TranslateStatus } from '../shared/protocol.ts'
import { send, subscribe } from './host-client'
import { svg } from './svg'

let displayNames: Intl.DisplayNames | undefined
const languageName = (code: string): string => {
  try {
    displayNames ??= new Intl.DisplayNames([navigator.language], { type: 'language' })
    return displayNames.of(code) ?? code
  } catch {
    return code
  }
}

export function showTranslateButton(): void {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'grove-translate'
  button.append(svg(languagesSvg))
  button.addEventListener('pointerdown', (e) => e.stopPropagation())
  button.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!button.disabled) send({ type: 'translate' })
  })
  let latest: TranslateStatus | undefined
  let lastKey = ''
  let retrying = false

  const render = (): void => {
    const box = document.querySelector('webui-browser-app')?.shadowRoot?.querySelector('#addressBox')
    if (!box) {
      if (!retrying) {
        retrying = true
        requestAnimationFrame(() => {
          retrying = false
          render()
        })
      }
      return
    }
    if (button.parentNode !== box) box.append(button)
    const t = latest
    const key = t ? `${t.from}|${t.to}|${t.state}` : ''
    if (key === lastKey && button.hidden === !t) return
    lastKey = key
    button.hidden = !t
    if (!t) return
    const from = languageName(t.from)
    button.dataset.state = t.state
    button.disabled = t.state === 'translating'
    const label =
      t.state === 'original'
        ? `Translate this page from ${from} to ${languageName(t.to)}`
        : t.state === 'translating'
          ? `Translating from ${from}…`
          : `Show the original (${from})`
    button.title = label
    button.setAttribute('aria-label', label)
  }
  subscribe((s) => {
    latest = s.translate
    render()
  })
}
