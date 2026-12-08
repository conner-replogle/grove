#!/usr/bin/env node
// The Grove launcher and host. Starts Grove (Chromium with its WebUI
// browser, "Webium") and:
//   - injects Grove's UI into every browser window before the window's own
//     scripts run;
//   - loads the Grove bridge extension and drives Chrome's cross-window tab
//     APIs through it;
//   - runs the Grove host (host/host.ts), the one workspace model every
//     window shares.
//
//   node launcher/grove.ts [--dev] [url...]
//
// --dev rebuilds src/ on save, reloads the windows' UI and logs to stdout.
//
//   node launcher/grove.ts sync ...
//
// sets up syncing with other devices (see sync-cli.ts).
//
//   node launcher/grove.ts mcp
//
// lets a local agent drive Grove, as an MCP server over stdio (mcp.ts,
// host/agents.ts).
//
//   GROVE_CHROME   the browser binary     (an installed bundle's own; else
//                  the system chromium. Any Chromium 152+ with Webium works,
//                  e.g. ungoogled-chromium. Not the Grove Chromium fork: its
//                  own C++ workspace service restores and mirrors tabs
//                  itself and fights this host)
//   GROVE_PROFILE  the profile directory  (default ~/.config/grove-webium,
//                  on macOS ~/Library/Application Support/Grove/Profile, on
//                  Windows %LOCALAPPDATA%\Grove\User Data)
//
// An installed bundle's start script (packaging/) also sets GROVE_BUNDLE,
// the bundle the updater may replace, and GROVE_RELAUNCH, what restarts it.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http'
import { arch, homedir, hostname, release, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { formatWithOptions } from 'node:util'
import { DebugRecorder, redact, reveal } from '../host/debug.ts'
import { GroveHost, type Bridge, type BridgeEvent } from '../host/host.ts'
import { SitePermissions } from '../host/site-permissions.ts'
import { Store } from '../host/store.ts'
import { Settings } from '../host/settings.ts'
import { Favicons } from '../host/favicons.ts'
import { SyncManager } from '../host/sync/manager.ts'
import { Updater } from '../host/updates.ts'
import { WorkersAiKeys } from '../host/workers-ai.ts'
import { StoreExtensions } from '../host/extensions.ts'
import { Widevine } from '../host/widevine.ts'
import { AgentServer, agentSocket } from '../host/agents.ts'
import { fetchDictionaries } from '../host/dictionaries.ts'
import { UI_BINDING, UI_RECEIVER, type HostCommand, type WindowState } from '../shared/protocol.ts'
import { GROVE_KEYS, WINDOW_KEYS, prefsKey } from '../shared/keys.ts'
import { PipeCDP } from './cdp.ts'

interface TargetInfo {
  targetId: string
  type: string
  url: string
  title: string
  attached?: boolean
  openerId?: string
  browserContextId?: string
}

interface EvalResult {
  result?: { value?: unknown; description?: string; type?: string }
  exceptionDetails?: { text?: string; exception?: { description?: string } }
  error?: string
}

interface UiSession {
  windowId: number
  script: string
  targetId: string
}

interface ExtensionCommandEntry {
  command_name: string
  extension: string
  global: boolean
}

interface ChromePrefs {
  session?: { restore_on_startup?: number; [k: string]: unknown }
  default_search_provider_data?: { template_url_data?: unknown; [k: string]: unknown }
  profile?: {
    exit_type?: string
    exited_cleanly?: boolean
    default_content_setting_values?: Record<string, number>
    [k: string]: unknown
  }
  browser?: { enable_spellchecking?: boolean; [k: string]: unknown }
  extensions?: { commands?: Record<string, ExtensionCommandEntry>; [k: string]: unknown }
  [k: string]: unknown
}

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const errStack = (e: unknown): unknown => (e instanceof Error ? (e.stack ?? e.message) : e)

const home = homedir()
const mac = process.platform === 'darwin'
const win = process.platform === 'win32'
// Grove's own folder in %LOCALAPPDATA% on Windows (packaging/windows).
const winData = join(process.env.LOCALAPPDATA ?? join(home, 'AppData/Local'), 'Grove')
const CHROME =
  process.env.GROVE_CHROME ??
  (mac
    ? '/Applications/Chromium.app/Contents/MacOS/Chromium'
    : win
      ? join(process.env.LOCALAPPDATA ?? '', 'Chromium/Application/chrome.exe')
      : '/usr/bin/chromium')
const PROFILE =
  process.env.GROVE_PROFILE ??
  (mac ? `${home}/Library/Application Support/Grove/Profile` : win ? join(winData, 'User Data') : `${home}/.config/grove-webium`)
// SurfaceEmbed is disabled by default in Chromium 155 and has a bug in
// RenderFrameHostManager::CommitPending (missing IsInPrimaryMainFrame guard)
// where an OOPIF subframe navigating back to its parent process hijacks
// SurfaceEmbedConnector, permanently freezing the tab's compositor and input.
// Use Webium's GuestContents (<iframe class="content">) with
// AttachUnownedInnerWebContents (required on tab close) instead.
const FEATURES = 'Webium,AttachUnownedInnerWebContents,ExtensionsMenuAccessControl'
const BUNDLE = fileURLToPath(new URL('../dist/grove-ui.js', import.meta.url))
const EXTENSION_SOURCE = fileURLToPath(new URL('../dist/extension', import.meta.url))
const UI_URL = 'chrome://webui-browser'
const BRIDGE_SCRIPT = /\/grove-bridge\.[0-9a-f]+\.js$/

const dev = process.argv.includes('--dev')
// URLs and Chrome flags (--new-window, ...) go on to Chrome.
const passArgs = process.argv.slice(2).filter((a) => a !== '--dev')
// The last 30 seconds of Grove, for Debug mode's packets (host/debug.ts):
// everything Grove logs goes into it, printed or not.
const debug = new DebugRecorder()
const format = (a: unknown[]): string => formatWithOptions({ depth: 4, breakLength: Infinity }, ...a)
const print = console.log.bind(console)
for (const level of ['log', 'warn', 'error'] as const) {
  const write = console[level].bind(console)
  console[level] = (...a: unknown[]) => {
    debug.record(level === 'log' ? 'host' : `host ${level}`, format(a))
    write(...a)
  }
}
const log = (...a: unknown[]): void => {
  if (dev) console.log('[grove]', ...a)
  else debug.record('host', format(['[grove]', ...a]))
}

// If Grove is already running on this profile, Chrome hands this launch
// (a new window, a URL) to it and exits. Leave that instance's profile and
// workspaces alone: no host here, just the handoff.
function runningPid(): number | undefined {
  // Chrome on Windows holds the profile's lockfile open, unshared: it
  // can't be deleted while Chrome runs (and a stale one may as well go).
  if (win) {
    try {
      rmSync(join(PROFILE, 'lockfile'), { force: true })
      return undefined
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code
      return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' ? -1 : undefined
    }
  }
  try {
    const [hostName, pid] = readlinkSync(join(PROFILE, 'SingletonLock')).split(/-(?=\d+$)/)
    if (hostName !== hostname()) return undefined
    try {
      process.kill(Number(pid), 0)
      return Number(pid)
    } catch (e) {
      return (e as NodeJS.ErrnoException)?.code === 'EPERM' ? Number(pid) : undefined
    }
  } catch {
    return undefined
  }
}
if (process.argv[2] === 'sync') {
  const { syncCli } = await import('./sync-cli.ts')
  try {
    await syncCli(PROFILE, process.argv.slice(3), !!runningPid())
  } catch (e) {
    console.error(`grove sync: ${errMessage(e)}`)
    process.exit(1)
  }
  process.exit(0)
}
if (process.argv[2] === 'mcp') {
  const { mcpShim } = await import('./mcp.ts')
  const bin = process.env.GROVE_RELAUNCH ?? join(home, '.local/bin/grove')
  // A checkout starts its own launcher; an installed Grove, its start script.
  const installed = existsSync(fileURLToPath(new URL('../.installed', import.meta.url)))
  const start = installed && existsSync(bin) ? { cmd: bin, args: [] } : { cmd: process.execPath, args: [fileURLToPath(import.meta.url)] }
  await mcpShim(PROFILE, start)
} else if (runningPid()) {
  const handoff = spawn(CHROME, [`--user-data-dir=${PROFILE}`, ...passArgs], { stdio: 'ignore' })
  const code = await new Promise<number>((done) => {
    handoff.on('error', (e) => {
      console.error(`[grove] couldn't start ${CHROME}:`, e.message)
      done(1)
    })
    handoff.on('exit', (c) => done(c ?? 0))
  })
  process.exit(code)
}

// The bridge extension, written into the profile with its service worker
// named after its contents and a version to match. Chrome registers an
// extension's worker again only when the extension's version changes, and
// otherwise keeps running the script it registered before, even once the
// file changes. The folder stays put, so the extension keeps its id.
const BRIDGE_DIR = join(PROFILE, 'Grove Bridge')

// The id Chrome gives an unpacked extension: from its folder's path (on
// Windows the UTF-16 path, drive letter in capitals).
const unpackedId = (dir: string): string =>
  [
    ...createHash('sha256')
      .update(win ? Buffer.from(dir.replace(/^[a-z]:/, (d) => d.toUpperCase()), 'utf16le') : dir)
      .digest('hex')
      .slice(0, 32)
  ]
    .map((h) => String.fromCharCode(97 + parseInt(h, 16)))
    .join('')

function prepareBridge(): string {
  const dir = BRIDGE_DIR
  const files = readdirSync(EXTENSION_SOURCE)
    .filter((f) => f.endsWith('.js'))
    .sort()
  const sources = new Map(files.map((f) => [f, readFileSync(join(EXTENSION_SOURCE, f))]))
  const manifest = JSON.parse(readFileSync(join(EXTENSION_SOURCE, 'manifest.json'), 'utf8')) as {
    version: string
    commands: Record<string, { description: string; suggested_key?: Record<string, string> }>
    background: { service_worker: string }
  }
  // Grove's keyboard shortcuts (shared/keys.ts): their keys are bound in
  // prepareProfile.
  for (const k of GROVE_KEYS) manifest.commands[k.command] = { description: k.description }
  const digest = createHash('sha256')
  digest.update(JSON.stringify(manifest))
  for (const [f, source] of sources) digest.update(f).update(source)
  const hash = digest.digest()
  const name = `grove-bridge.${hash.toString('hex').slice(0, 12)}.js`
  manifest.version = `${manifest.version}.${hash.readUInt16BE(0)}`
  manifest.background.service_worker = name
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  for (const [f, source] of sources) writeFileSync(join(dir, f === 'grove-bridge.js' ? name : f), source)
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  return dir
}

// Grove's host restores the workspaces, so Chrome must not also restore its
// own last session (every restart would duplicate the tabs): drop Chrome's
// session files and don't offer crash restore. Startup is still "continue
// where you left off" (1), with nothing left to restore: any other setting
// makes Chrome delete session cookies at launch, signing out of sites that
// keep their login in one (Microsoft's, for one).
let protectedPending: Record<string, unknown> = {}
function prepareProfile(): void {
  const dir = join(PROFILE, 'Default')
  rmSync(join(dir, 'Sessions'), { recursive: true, force: true })
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {}
  for (const name of names) {
    if (/^(Session_|Tabs_|Current Session|Current Tabs|Last Session|Last Tabs)/.test(name)) {
      rmSync(join(dir, name), { force: true })
    }
  }
  const file = join(dir, 'Preferences')
  let prefs: ChromePrefs = {}
  try {
    prefs = JSON.parse(readFileSync(file, 'utf8')) as ChromePrefs
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.error(`[grove] can't read ${file}; leaving it untouched:`, errMessage(e))
      return
    }
    mkdirSync(dir, { recursive: true })
  }
  // Google searches what's typed in the URL bar until the user picks
  // another engine (Chrome then keeps their choice here). ungoogled-chromium
  // starts with none, and its own Google entry points at dead addresses.
  // (On Windows Chrome keeps these in Secure Preferences.)
  let secure: ChromePrefs = {}
  try {
    secure = JSON.parse(readFileSync(join(dir, 'Secure Preferences'), 'utf8')) as ChromePrefs
  } catch {}
  const protectedPrefs: Record<string, unknown> = {}
  if ((secure.session ?? prefs.session)?.restore_on_startup !== 1) protectedPrefs['session.restore_on_startup'] = 1
  if (!(secure.default_search_provider_data ?? prefs.default_search_provider_data)?.template_url_data) {
    protectedPrefs['default_search_provider_data.template_url_data'] = GOOGLE_SEARCH()
  }
  // On macOS and Windows Chrome keeps a MAC of these two and resets them if
  // anything else writes them: Chrome's own settings page sets them there,
  // once Chrome runs (setProtectedPrefs).
  if (mac || win) protectedPending = protectedPrefs
  else {
    prefs.session = { ...prefs.session, restore_on_startup: 1 }
    if (protectedPrefs['default_search_provider_data.template_url_data']) {
      prefs.default_search_provider_data = { ...prefs.default_search_provider_data, template_url_data: GOOGLE_SEARCH() }
    }
  }
  prefs.profile = { ...prefs.profile, exit_type: 'Normal', exited_cleanly: true }
  // Chrome asks before a site reaches this computer or the local network
  // (Local Network Access), in a bubble a Webium window has no place for:
  // Chrome segfaults drawing it. Grove asks first only where the page's own
  // script makes the request (permissions-main.ts); an <img>, a frame or a
  // name that resolves to a local address would still reach Chrome's
  // bubble. So Chrome's own answer is Block, and the person's Allow, from
  // Grove's prompt or the site panel, overrides it for that site
  // (host/site-permissions.ts).
  const defaults = (prefs.profile.default_content_setting_values = { ...prefs.profile.default_content_setting_values })
  for (const type of ['local_network_access', 'local_network', 'loopback_network']) defaults[type] = 2
  // Spell check is on until the user turns it off, as in Chrome
  // (ungoogled-chromium starts with it off; host/dictionaries.ts fetches
  // the words).
  if (prefs.browser?.enable_spellchecking === undefined) {
    prefs.browser = { ...prefs.browser, enable_spellchecking: true }
  }
  const commands = (prefs.extensions = { ...prefs.extensions, commands: { ...prefs.extensions?.commands } }).commands!
  bindGroveKeys(commands)
  mkdirSync(dir, { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(prefs))
  renameSync(tmp, file)
}

// Grove's keyboard shortcuts (shared/keys.ts), as the bridge's commands.
// Each default is written once (<profile>/grove-keys.json remembers which):
// a key the user then changed or removed at chrome://extensions/shortcuts
// stays as they left it. A key another extension has is left to it.
function bindGroveKeys(commands: Record<string, ExtensionCommandEntry>): void {
  const record = join(PROFILE, 'grove-keys.json')
  let applied: string[] = []
  try {
    applied = JSON.parse(readFileSync(record, 'utf8')) as string[]
  } catch {}
  const done = new Set(applied)
  const id = unpackedId(BRIDGE_DIR)
  for (const k of [...WINDOW_KEYS, ...GROVE_KEYS]) {
    if (done.has(k.command)) continue
    done.add(k.command)
    const key = prefsKey(k, process.platform)
    const taken = commands[key]
    if (taken && taken.extension !== id) continue
    // (Grove's own key, from before: the table's command has it now.)
    commands[key] = { command_name: k.command, extension: id, global: false }
  }
  const tmp = `${record}.tmp`
  writeFileSync(tmp, JSON.stringify([...done]))
  renameSync(tmp, record)
}

const GOOGLE_SEARCH = () => ({
  short_name: 'Google',
  keyword: 'google.com',
  url: 'https://www.google.com/search?q={searchTerms}&ie={inputEncoding}',
  suggestions_url: 'https://www.google.com/complete/search?client=chrome&q={searchTerms}',
  favicon_url: 'https://www.google.com/favicon.ico',
  input_encodings: ['UTF-8'],
  safe_for_autoreplace: false,
  prepopulate_id: 0,
  synced_guid: randomUUID()
})
prepareProfile()
const EXTENSION = prepareBridge()

// The user's own Chrome flags, one or more to a line (# comments), from
// $XDG_CONFIG_HOME/grove-flags.conf (on Windows %LOCALAPPDATA%\Grove\),
// as Arch's chromium reads chromium-flags.conf: --password-store=
// gnome-libsecret, say, where Chrome can't tell which keyring the desktop
// has.
function userFlags(): string[] {
  try {
    const file = join(win ? winData : process.env.XDG_CONFIG_HOME || join(home, '.config'), 'grove-flags.conf')
    return readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.replace(/#.*/, '').trim())
      .flatMap((l) => (l ? l.split(/\s+/) : []))
  } catch {
    return []
  }
}

// Chrome keeps only the last of a repeated switch; these lists are merged
// instead, so the user's features and extensions join Grove's.
function mergeFlags(flags: string[]): string[] {
  const lists = new Map<string, string[]>([
    ['--enable-features', []],
    ['--disable-features', []],
    ['--load-extension', []]
  ])
  const rest: string[] = []
  for (const f of flags) {
    const [name, value] = f.split(/=(.*)/s)
    if (lists.has(name) && value) lists.get(name)!.push(...value.split(','))
    else rest.push(f)
  }
  for (const [name, values] of lists) if (values.length) rest.push(`${name}=${[...new Set(values)].join(',')}`)
  return rest
}

const chromeArgs = mergeFlags([
  // ungoogled-chromium (the bundled browser) defaults WebRTC to public
  // interfaces only, which leaves a LAN peer with no STUN server (a
  // camera, a local stream) no ICE candidates at all. Chrome's default
  // still hides local addresses behind mDNS names. Before the user's
  // flags: the last of a repeated switch wins, so theirs can override.
  '--webrtc-ip-handling-policy=default',
  ...userFlags(),
  `--user-data-dir=${PROFILE}`,
  `--enable-features=${FEATURES}`,
  '--remote-debugging-pipe',
  '--ozone-platform-hint=auto',
  '--no-first-run',
  '--no-default-browser-check',
  '--class=grove',
  // --remote-debugging-pipe marks the browser as automated
  // (navigator.webdriver = true), and bot walls like Akamai's then block
  // it. Grove is a person's browser, not automation.
  '--disable-blink-features=AutomationControlled',
  ...passArgs
])
let host: GroveHost | undefined
let sync: SyncManager | undefined
let agentServer: AgentServer | undefined
let devServer: Server | undefined
let devSocketPath: string | undefined
const stopDevServer = (): void => {
  if (!devServer) return
  try {
    devServer.close()
  } catch {}
  devServer = undefined
  if (!win && devSocketPath) rmSync(devSocketPath, { force: true })
}
const chrome = spawn(CHROME, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] })
chrome.on('error', (e) => {
  console.error(`[grove] couldn't start ${CHROME}:`, e.message)
  process.exit(1)
})
// Chrome's own output: printed in --dev, and kept for a debug packet.
let stderrRest = ''
const chromeStderr = chrome.stdio[2] as Readable
chromeStderr.setEncoding('utf8')
chromeStderr.on('data', (chunk: string) => {
  if (dev) process.stderr.write(chunk)
  const lines = (stderrRest + chunk).split('\n')
  stderrRest = lines.pop() ?? ''
  for (const l of lines) if (l.trim()) debug.record('chrome', l)
})
// Set when Grove quits to restart (into an update): the launcher starts a
// new Grove once Chrome has gone (and released the profile).
let relaunch = false
chrome.on('exit', (code) => {
  stopDebugServer()
  stopDevServer()
  agentServer?.close()
  host?.flush()
  host?.favicons?.flush()
  sync?.flush()
  if (relaunch) {
    const bin = process.env.GROVE_RELAUNCH ?? join(home, '.local/bin/grove')
    const isInstalled = existsSync(fileURLToPath(new URL('../.installed', import.meta.url)))
    const [cmd, args] = isInstalled && existsSync(bin) ? [bin, []] : [process.execPath, [fileURLToPath(import.meta.url)]]
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref()
  }
  process.exit(code ?? 0)
})
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => chrome.kill('SIGTERM'))

// A bug in the host shouldn't take the browser down with it (Node ends the
// process on an uncaught error or rejection): say what it was, save the
// model, and carry on.
let lastCrashSave = 0
function survive(what: string, e: unknown): void {
  console.error(`[grove] ${what}:`, errStack(e))
  debug.record('host', `${what}: ${errStack(e)}`)
  if (Date.now() - lastCrashSave < 1000) return
  lastCrashSave = Date.now()
  try {
    host?.flush()
  } catch {}
}
process.on('uncaughtException', (e) => survive('uncaught error', e))
process.on('unhandledRejection', (e) => survive('unhandled rejection', e))

const cdp = new PipeCDP(chrome.stdio[3] as Writable, chrome.stdio[4] as Readable)
cdp.on('close', (why: string) => console.error('[grove]', why))

// The bridge, loaded over DevTools rather than with --load-extension: only
// this way can it be allowed in incognito, where it runs private windows'
// tabs too (as one extension "spanning" both).
await cdp
  .send('Extensions.loadUnpacked', { path: EXTENSION, enableInIncognito: true })
  .catch((e) => console.error('[grove] the bridge extension failed to load:', errMessage(e)))

// Settings Chrome guards on macOS and Windows (see prepareProfile), set as
// the user would: through chrome.settingsPrivate on Chrome's settings page,
// open in a background tab the host never hears of (ownTabs), before the
// host starts. Chrome then keeps them like any setting of the user's.
const OWN_TAB_URL = 'chrome://settings/'
// (The bridge holds its events until the host starts: count the tabs to
// come rather than watch for them now.)
const ownTabs = new Set<number>()
let ownTabsToCome = 0
async function setProtectedPrefs(): Promise<void> {
  const prefs = Object.entries(protectedPending)
  if (!prefs.length) return
  ownTabsToCome++
  let targetId: string
  try {
    ;({ targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: OWN_TAB_URL, background: true }))
  } catch (e) {
    ownTabsToCome = Math.max(0, ownTabsToCome - 1)
    throw e
  }
  try {
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
    const evaluate = (expression: string): Promise<unknown> =>
      cdp.send<EvalResult>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId).then((r) => r.result?.value)
    let ready = false
    for (let i = 0; i < 100; i++) {
      if ((await evaluate('typeof chrome.settingsPrivate?.setPref')) === 'function') {
        ready = true
        break
      }
      await new Promise((res) => setTimeout(res, 50))
    }
    if (!ready) {
      console.error('[grove] chrome.settingsPrivate.setPref not available')
      return
    }
    for (const [name, value] of prefs) {
      const ok = await evaluate(
        `new Promise((done) => chrome.settingsPrivate.setPref(${JSON.stringify(name)}, ${JSON.stringify(value)}, '', done))`
      )
      if (!ok) console.error(`[grove] Chrome didn't take the setting ${name}`)
    }
  } finally {
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {})
  }
}
const protectedPrefsSet = setProtectedPrefs().catch((e) => console.error('[grove] settings:', errMessage(e)))

// The site permissions Grove keeps itself, applied before any page asks.
const sitePermissions = new SitePermissions(join(PROFILE, 'grove-permissions.json'), (permission, setting, origin) =>
  cdp.send('Browser.setPermission', { permission, setting, origin }).then(() => {})
)
await sitePermissions.applyAll()
let bundle = readFileSync(BUNDLE, 'utf8')

// ---- The host and the windows' UI ----

// UI session id -> { windowId, script: new-document script id, targetId }
const uiSessions = new Map<string, UiSession>()
const sessionOfWindow = (windowId: number): string | undefined => [...uiSessions].find(([, s]) => s.windowId === windowId)?.[0]
// The state last pushed to each window, for a debug packet.
const lastStates = new Map<number, WindowState>()
const lastPushed = new Map<number, string>()

// ---- Debug mode ----

// While it is on, each window's UI page (which has the window's pages in
// it) sends a frame whenever it changes, five a second at most: the
// recording in a debug packet. Chrome's own bubbles and menus aren't in it.
let debugOn = false
let debugServer: Server | undefined
const profileHash = createHash('sha256').update(PROFILE).digest('hex').slice(0, 10)
const runtimeDir = (): string => {
  if (process.env.XDG_RUNTIME_DIR) return process.env.XDG_RUNTIME_DIR
  const dir = join(tmpdir(), `grove-${process.getuid?.() ?? 'user'}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {}
  return dir
}
const debugSocketPath = (): string =>
  win ? `\\\\.\\pipe\\grove-debug-${profileHash}` : join(runtimeDir(), `grove-debug-${profileHash}.sock`)

function stopDebugServer(): void {
  if (!debugServer) return
  try {
    debugServer.close()
  } catch {}
  debugServer = undefined
  if (!win) rmSync(debugSocketPath(), { force: true })
}

// Read-only health check run inside a page or OOPIF target when saving a bug
// report or probing over the debug socket: detects main-thread hangs, rAF /
// compositor stalls, invisible overlays swallowing clicks, and scroll state.
const PAGE_PROBE = `(() => {
  const desc = (el) => {
    if (!el || !(el instanceof Element)) return null
    const cs = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    return {
      tag: el.tagName,
      id: el.id || undefined,
      cls: typeof el.className === 'string' && el.className ? el.className.slice(0, 80) : undefined,
      pos: cs.position,
      z: cs.zIndex,
      pe: cs.pointerEvents,
      op: cs.opacity,
      rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]
    }
  }
  const hitCenter = document.elementsFromPoint(innerWidth / 2, innerHeight / 2).slice(0, 8).map(desc)
  const scrollers = []
  for (const el of document.querySelectorAll('*')) {
    if (el.scrollHeight > el.clientHeight + 20 && el.clientHeight > 100) {
      const oy = getComputedStyle(el).overflowY
      if (oy === 'auto' || oy === 'scroll' || oy === 'overlay' || el === document.documentElement) {
        scrollers.push({
          tag: el.tagName,
          id: el.id || undefined,
          cls: typeof el.className === 'string' && el.className ? el.className.slice(0, 60) : undefined,
          top: Math.round(el.scrollTop),
          sh: el.scrollHeight,
          ch: el.clientHeight,
          oy
        })
        if (scrollers.length >= 6) break
      }
    }
  }
  const dialogs = [...document.querySelectorAll('dialog[open],[aria-modal="true"],[role="dialog"]')]
    .slice(0, 6)
    .map(desc)
  const ae = document.activeElement
  const activeElement = ae ? ae.tagName + (ae.id ? '#' + ae.id : '') + (typeof ae.className === 'string' && ae.className ? '.' + ae.className.trim().split(/\\s+/).slice(0, 2).join('.') : '') : null
  const hcs = document.documentElement ? getComputedStyle(document.documentElement) : null
  const bcs = document.body ? getComputedStyle(document.body) : null
  return new Promise((resolve) => {
    let raf = 0
    const done = setTimeout(finish, 250)
    function tick() {
      raf++
      if (raf < 10) requestAnimationFrame(tick)
      else {
        clearTimeout(done)
        finish()
      }
    }
    requestAnimationFrame(tick)
    function finish() {
      resolve({
        readyState: document.readyState,
        visibilityState: document.visibilityState,
        hasFocus: document.hasFocus(),
        activeElement,
        viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
        style: {
          html: hcs ? { overflow: hcs.overflow, pe: hcs.pointerEvents } : null,
          body: bcs ? { overflow: bcs.overflow, pe: bcs.pointerEvents, us: bcs.userSelect } : null
        },
        hitCenter,
        scrollers,
        dialogs,
        raf
      })
    }
  })
})()`

async function withTargetSession<T>(targetId: string, fn: (sessionId: string) => Promise<T>): Promise<T> {
  let timedOut = false
  const attach = cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true }, undefined, { timeoutMs: 1500 })
  attach.then(
    ({ sessionId }) => {
      if (timedOut) cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {})
    },
    () => {}
  )
  let sessionId: string
  try {
    ;({ sessionId } = await attach)
  } catch (e) {
    timedOut = true
    throw e
  }
  try {
    return await fn(sessionId)
  } finally {
    await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {})
  }
}

async function probeTarget(t: TargetInfo): Promise<Record<string, unknown>> {
  const started = Date.now()
  try {
    const data = await withTargetSession(t.targetId, async (sessionId) => {
      const r = await cdp.send<EvalResult>(
        'Runtime.evaluate',
        { expression: PAGE_PROBE, awaitPromise: true, returnByValue: true },
        sessionId,
        { timeoutMs: 1500 }
      )
      if (r.exceptionDetails) return { error: r.exceptionDetails.exception?.description ?? r.exceptionDetails.text }
      return (r.result?.value ?? null) as Record<string, unknown> | null
    })
    return { targetId: t.targetId, type: t.type, url: t.url, title: t.title, responsive: true, evalMs: Date.now() - started, ...(data ?? {}) }
  } catch (e) {
    return { targetId: t.targetId, type: t.type, url: t.url, title: t.title, responsive: false, evalMs: Date.now() - started, error: errMessage(e) }
  }
}

async function probePages({ skipIncognito = false }: { skipIncognito?: boolean } = {}): Promise<Record<string, unknown>[]> {
  const { targetInfos } = await cdp.send<{ targetInfos: TargetInfo[] }>('Target.getTargets', {}, undefined, { timeoutMs: 3000 })
  const interesting = targetInfos
    .filter((t) => (t.type === 'page' || t.type === 'iframe') && !t.url.startsWith('devtools://') && (!skipIncognito || !t.browserContextId))
    .slice(0, 25)
  const results = new Array<Record<string, unknown>>(interesting.length)
  let idx = 0
  const workers = Array.from({ length: Math.min(6, interesting.length) }, async () => {
    while (idx < interesting.length) {
      const i = idx++
      results[i] = await probeTarget(interesting[i])
    }
  })
  await Promise.all(workers)
  return results
}

async function watchTarget(targetId: string, ms = 3000): Promise<Record<string, unknown>> {
  const events: Record<string, unknown>[] = []
  const duration = Math.min(Math.max(Number(ms) || 3000, 200), 15000)
  const watchKey = `__groveWatch_${randomUUID().replace(/-/g, '')}`
  return await withTargetSession(targetId, async (sessionId) => {
    const onConsole = (p: { type?: string; args?: { value?: unknown; description?: string; type?: string }[] }, sid: string): void => {
      if (sid === sessionId) {
        events.push({ t: Date.now(), kind: 'console', type: p.type, args: (p.args ?? []).map((a) => a.value ?? a.description ?? a.type) })
      }
    }
    const onExc = (p: { exceptionDetails?: { text?: string; exception?: { description?: string } } }, sid: string): void => {
      if (sid === sessionId) {
        events.push({ t: Date.now(), kind: 'exception', text: p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text })
      }
    }
    const onDialog = (p: Record<string, unknown>, sid: string): void => {
      if (sid === sessionId) events.push({ t: Date.now(), kind: 'dialog', ...p })
    }
    const onLog = (p: { entry?: unknown }, sid: string): void => {
      if (sid === sessionId) events.push({ t: Date.now(), kind: 'log', entry: p.entry })
    }
    cdp.on('Runtime.consoleAPICalled', onConsole)
    cdp.on('Runtime.exceptionThrown', onExc)
    cdp.on('Page.javascriptDialogOpening', onDialog)
    cdp.on('Log.entryAdded', onLog)
    try {
      await cdp.send('Runtime.enable', {}, sessionId, { timeoutMs: 1500 }).catch(() => {})
      await cdp.send('Page.enable', {}, sessionId, { timeoutMs: 1500 }).catch(() => {})
      await cdp.send('Log.enable', {}, sessionId, { timeoutMs: 1500 }).catch(() => {})
      const install = `(() => {
        const log = []
        const types = ['pointerdown','pointerup','mousedown','click','wheel','keydown','focus','blur']
        const fn = (e) => {
          const t = e.target
          log.push({ t: Date.now(), type: e.type, x: e.clientX, y: e.clientY, dy: e.deltaY, dx: e.deltaX, key: e.key, defaultPrevented: e.defaultPrevented, target: t && t.tagName ? t.tagName + (t.id ? '#' + t.id : '') : String(t) })
          if (log.length > 100) log.shift()
        }
        for (const ty of types) window.addEventListener(ty, fn, { capture: true, passive: true })
        let stopped = false
        const stop = () => {
          if (stopped) return log
          stopped = true
          clearTimeout(auto)
          for (const ty of types) window.removeEventListener(ty, fn, { capture: true })
          delete window[${JSON.stringify(watchKey)}]
          return log
        }
        const auto = setTimeout(stop, ${duration + 3000})
        window[${JSON.stringify(watchKey)}] = stop
        return true
      })()`
      const installed = await cdp
        .send<EvalResult>('Runtime.evaluate', { expression: install, returnByValue: true }, sessionId, { timeoutMs: 1500 })
        .catch((e): EvalResult => ({ error: errMessage(e) }))
      await new Promise((r) => setTimeout(r, duration))
      const input = await cdp
        .send<EvalResult>(
          'Runtime.evaluate',
          { expression: `window[${JSON.stringify(watchKey)}] ? window[${JSON.stringify(watchKey)}]() : []`, returnByValue: true },
          sessionId,
          { timeoutMs: 1500 }
        )
        .then((r) => r.result?.value)
        .catch((e) => ({ error: errMessage(e) }))
      return { targetId, installed: installed?.error ?? true, input, events }
    } finally {
      cdp.off('Runtime.consoleAPICalled', onConsole)
      cdp.off('Runtime.exceptionThrown', onExc)
      cdp.off('Page.javascriptDialogOpening', onDialog)
      cdp.off('Log.entryAdded', onLog)
    }
  })
}

async function captureTrace(
  ms = 1500,
  categories = 'disabled-by-default-cc.debug.scheduler,cc,viz,input,blink,content,toplevel'
): Promise<Record<string, unknown>> {
  const duration = Math.min(Math.max(Number(ms) || 1500, 200), 15000)
  let resolveDone!: (p: { stream?: string; dataLossOccurred?: boolean }) => void
  const done = new Promise<{ stream?: string; dataLossOccurred?: boolean }>((r) => (resolveDone = r))
  const onComplete = (p: { stream?: string; dataLossOccurred?: boolean }): void => resolveDone(p)
  cdp.on('Tracing.tracingComplete', onComplete)
  try {
    await cdp.send(
      'Tracing.start',
      {
        transferMode: 'ReturnAsStream',
        traceConfig: { includedCategories: categories.split(',').map((s) => s.trim()).filter(Boolean) }
      },
      undefined,
      { timeoutMs: 5000 }
    )
    await new Promise((r) => setTimeout(r, duration))
    await cdp.send('Tracing.end', {}, undefined, { timeoutMs: 5000 })
    const { stream, dataLossOccurred } = await timed(done, 10000, 'Tracing.tracingComplete')
    if (!stream) return { error: 'no trace stream', dataLossOccurred }
    let data = ''
    while (true) {
      const r = await cdp.send<{ data?: string; eof?: boolean }>('IO.read', { handle: stream, size: 1024 * 1024 }, undefined, { timeoutMs: 5000 })
      if (r.data) data += r.data
      if (r.eof) break
    }
    await cdp.send('IO.close', { handle: stream }).catch(() => {})
    const outPath = join(win ? tmpdir() : runtimeDir(), `grove-trace-${Date.now()}.json`)
    writeFileSync(outPath, data, { mode: 0o600 })
    let eventCount = 0
    try {
      const parsed = JSON.parse(data) as { traceEvents?: unknown[] }
      eventCount = Array.isArray(parsed.traceEvents) ? parsed.traceEvents.length : 0
    } catch {}
    return { path: outPath, bytes: data.length, eventCount, dataLossOccurred: !!dataLossOccurred }
  } finally {
    cdp.off('Tracing.tracingComplete', onComplete)
  }
}

async function readBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  let body = ''
  let size = 0
  for await (const chunk of req) {
    size += typeof chunk === 'string' ? Buffer.byteLength(chunk) : (chunk as Buffer).length
    if (size > maxBytes) throw new Error('request body too large')
    body += typeof chunk === 'string' ? chunk : (chunk as Buffer).toString('utf8')
  }
  return body
}

function startDebugServer(): void {
  if (debugServer) return
  const sock = debugSocketPath()
  if (!win) rmSync(sock, { force: true })
  debugServer = createHttpServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    try {
      const body = await readBody(req)
      const u = new URL(req.url ?? '/', 'http://debug')
      if (u.pathname === '/targets') {
        const { targetInfos } = await cdp.send<{ targetInfos: TargetInfo[] }>('Target.getTargets')
        res.end(JSON.stringify({ bridgeConnected: !!bridgeSession, uiSessions: [...uiSessions.entries()], targets: targetInfos }, null, 1) + '\n')
      } else if (u.pathname === '/probe') {
        res.end(JSON.stringify(await probePages(), null, 1) + '\n')
      } else if (u.pathname === '/timeline') {
        const limit = Number(u.searchParams.get('limit') || 300)
        res.end(JSON.stringify(debug.recent(limit, u.searchParams.has('all')), null, 1) + '\n')
      } else if (u.pathname === '/startup') {
        res.end(JSON.stringify(debug.startupLines(), null, 1) + '\n')
      } else if (u.pathname === '/trace') {
        const ms = Number(u.searchParams.get('ms') || 1500)
        const categories = u.searchParams.get('categories') || undefined
        res.end(JSON.stringify(await captureTrace(ms, categories), null, 1) + '\n')
      } else if (u.pathname === '/save') {
        const path = await host!.debug!.save()
        res.end(JSON.stringify({ path }) + '\n')
      } else if (u.pathname === '/watch') {
        const targetId = u.searchParams.get('target')
        const ms = Number(u.searchParams.get('ms') || 3000)
        if (!targetId) {
          res.statusCode = 400
          res.end(JSON.stringify({ error: 'missing target query param' }) + '\n')
          return
        }
        res.end(JSON.stringify(await watchTarget(targetId, ms), null, 1) + '\n')
      } else if (u.pathname === '/cdp') {
        const { method, params, sessionId: given, targetId } = JSON.parse(body) as {
          method: string
          params?: Record<string, unknown>
          sessionId?: string
          targetId?: string
        }
        if (targetId) {
          const r = await withTargetSession(targetId, (sid) => timed(cdp.send(method, params ?? {}, sid), 5000, method))
          res.end(JSON.stringify(r, null, 1) + '\n')
        } else {
          const nth = /^ui(\d*)$/.exec(given ?? '')
          const sessionId = given === 'bridge' ? bridgeSession : nth ? [...uiSessions.keys()][Number(nth[1] || 1) - 1] : given
          const r = await cdp.send(method, params ?? {}, sessionId)
          res.end(JSON.stringify(r, null, 1) + '\n')
        }
      } else if (u.pathname === '/eval') {
        const targetId = u.searchParams.get('target')
        if (targetId) {
          const r = await withTargetSession(targetId, (sid) =>
            timed(cdp.send<EvalResult>('Runtime.evaluate', { expression: body, returnByValue: true, awaitPromise: true }, sid), 5000, 'eval')
          )
          res.end(
            JSON.stringify(
              r.exceptionDetails?.exception?.description ?? r.exceptionDetails?.text ?? r.result?.value ?? r.result?.description ?? null,
              null,
              1
            ) + '\n'
          )
        } else {
          const targets = u.searchParams.has('bridge') ? [bridgeSession].filter((x): x is string => !!x) : [...uiSessions.keys()]
          const out: unknown[] = []
          for (const sessionId of targets) {
            const r = await cdp
              .send<EvalResult>('Runtime.evaluate', { expression: body, returnByValue: true, awaitPromise: true }, sessionId)
              .catch((e): EvalResult => ({ error: errMessage(e) }))
            out.push(r.error ?? r.exceptionDetails?.exception?.description ?? r.result?.value ?? r.result?.description)
          }
          res.end(JSON.stringify(out, null, 1) + '\n')
        }
      } else {
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'unknown endpoint' }) + '\n')
      }
    } catch (e) {
      res.statusCode = 500
      res.end(JSON.stringify({ error: errMessage(e) }) + '\n')
    }
  })
  debugServer.on('error', (e) => log('debug socket:', e.message))
  debugServer.listen(sock, () => {
    if (!win) {
      try {
        chmodSync(sock, 0o600)
      } catch {}
    }
  })
}

function setDebugMode(on: boolean): void {
  if (on === debugOn) return
  debugOn = on
  log('debug mode', on ? 'on' : 'off')
  for (const sessionId of uiSessions.keys()) {
    if (on) void startFrames(sessionId)
    else cdp.send('Page.stopScreencast', {}, sessionId).catch(() => {})
  }
  if (on) startDebugServer()
  else {
    stopDebugServer()
    debug.dropFrames()
  }
}
const startFrames = (sessionId: string): Promise<void> =>
  cdp
    .send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 1440, maxHeight: 1440 }, sessionId)
    .then(() => {})
    .catch((e) => log('screencast:', errMessage(e)))
cdp.on('Page.screencastFrame', ({ data, sessionId: frame }: { data: string; sessionId: number }, sessionId: string) => {
  if (!debugOn) return
  const s = uiSessions.get(sessionId)
  if (s) debug.frame(s.windowId, data)
  // Chrome sends the next frame once this one is acknowledged.
  setTimeout(() => {
    if (debugOn && uiSessions.has(sessionId)) {
      cdp.send('Page.screencastFrameAck', { sessionId: frame }, sessionId).catch(() => {})
    }
  }, 200)
})

// A line for the timeline: what a pushed state shows.
function describeState(s: WindowState): string {
  const active = [...s.essentials, ...s.workspace.entries].find((e) => e.id === s.activeEntryId)
  const extra = (['paused', 'split', 'store', 'translate', 'site', 'update'] as const).filter((k) => s[k])
  return (
    `workspace "${s.workspace.name}", ${s.workspace.entries.length} entries, active ` +
    (active ? `"${active.title}" ${active.url}` : 'none') +
    (extra.length ? `; ${extra.join(', ')}` : '')
  )
}

// The element of a window's UI with DOM focus, inside shadow roots: a
// page's <embed> or <iframe> (.content) when the page has the keyboard.
const deepFocus = `() => {
  let el = document.activeElement
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
  return el
}`
const isPageSurfaceTag = (tag: unknown): boolean => tag === 'EMBED' || tag === 'IFRAME'

// The windows' UI, its open shadow roots included, without long data: URLs.
const DOM_SNAPSHOT = `(() => {
  const roots = []
  const walk = (node) => {
    for (const e of node.querySelectorAll('*')) if (e.shadowRoot) roots.push(e.shadowRoot), walk(e.shadowRoot)
  }
  walk(document)
  return document.documentElement.getHTML({ shadowRoots: roots }).replace(/data:[^"'\\s)]{200,}/g, (m) => m.slice(0, 48) + '…')
})()`

host = new GroveHost(
  new Store(join(PROFILE, 'grove-workspaces.json')),
  {
    push(windowId, state) {
      lastStates.set(windowId, state)
      setDebugMode(!!state.settings.debug)
      const line = describeState(state)
      if (lastPushed.get(windowId) !== line) debug.record(`push w${windowId}`, line)
      lastPushed.set(windowId, line)
      const sessionId = sessionOfWindow(windowId)
      if (!sessionId) return
      const expression = `window.${UI_RECEIVER}?.update(${JSON.stringify(state)})`
      cdp.send('Runtime.evaluate', { expression }, sessionId).catch(() => {})
    },
    focusUrlBar(windowId) {
      const sessionId = sessionOfWindow(windowId)
      if (!sessionId) return
      cdp.send('Runtime.evaluate', { expression: `window.${UI_RECEIVER}?.focusUrlBar()` }, sessionId).catch(() => {})
    },
    openNewTabSearch(windowId) {
      const sessionId = sessionOfWindow(windowId)
      if (!sessionId) return
      cdp.send('Runtime.evaluate', { expression: `window.${UI_RECEIVER}?.openNewTabSearch()` }, sessionId).catch(() => {})
    },
    key(windowId, command) {
      const sessionId = sessionOfWindow(windowId)
      if (!sessionId) return
      cdp.send('Runtime.evaluate', { expression: `window.${UI_RECEIVER}?.key(${JSON.stringify(command)})` }, sessionId).catch(() => {})
    },
    keyList(windowId, keys) {
      const sessionId = sessionOfWindow(windowId)
      if (!sessionId) return
      cdp.send('Runtime.evaluate', { expression: `window.${UI_RECEIVER}?.keyList(${JSON.stringify(keys)})` }, sessionId).catch(() => {})
    },
    tabList(windowId, tabs) {
      const sessionId = sessionOfWindow(windowId)
      if (!sessionId) return
      cdp.send('Runtime.evaluate', { expression: `window.${UI_RECEIVER}?.tabList(${JSON.stringify(tabs)})` }, sessionId).catch(() => {})
    },
    suggestions(windowId, input, list) {
      const sessionId = sessionOfWindow(windowId)
      if (!sessionId) return
      const expression = `window.${UI_RECEIVER}?.suggestions(${JSON.stringify(input)}, ${JSON.stringify(list)})`
      cdp.send('Runtime.evaluate', { expression }, sessionId).catch(() => {})
    },
    async keyboard(windowId) {
      const sessionId = sessionOfWindow(windowId)
      if (!sessionId) return undefined
      const r = await cdp.send<EvalResult>('Runtime.evaluate', { expression: `(${deepFocus})()?.tagName`, returnByValue: true }, sessionId).catch(() => null)
      if (!r) return undefined
      return isPageSurfaceTag(r.result?.value) ? 'page' : 'ui'
    },
    // The page: its <embed>/<iframe> focused again, which hands it the keyboard
    // (Grove's own focus override aside). The UI: a click in the field it
    // had focused, as claimKeyboard does, its selection kept.
    async restoreKeyboard(windowId, holder) {
      const sessionId = sessionOfWindow(windowId)
      if (!sessionId) return
      const expression = `(() => {
        const el = (${deepFocus})()
        if (${JSON.stringify(holder)} === 'page') {
          if (el?.tagName !== 'EMBED' && el?.tagName !== 'IFRAME') return null
          el.blur()
          HTMLElement.prototype.focus.call(el)
          return null
        }
        if (!el || !('selectionStart' in el) || el.selectionStart === null) return null
        const r = el.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) return null
        window.__groveSelection = [el, el.selectionStart, el.selectionEnd, el.selectionDirection]
        return { x: Math.round(r.right - Math.min(4, r.width / 2)), y: Math.round(r.top + r.height / 2) }
      })()`
      const r = await cdp.send<EvalResult>('Runtime.evaluate', { expression, returnByValue: true }, sessionId).catch(() => null)
      const at = r?.result?.value as { x: number; y: number } | null | undefined
      if (!at) return
      await this.click(windowId, at.x, at.y)
      const back = 'const [el, s, e, d] = window.__groveSelection ?? []; delete window.__groveSelection; el?.setSelectionRange(s, e, d)'
      await cdp.send('Runtime.evaluate', { expression: back }, sessionId).catch(() => {})
    },
    unzoom(windowId) {
      const sessionId = sessionOfWindow(windowId)
      if (sessionId) cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 }, sessionId).catch(() => {})
    },
    // A click from DevTools goes through Chrome's input handling like a real
    // one, which is what gives the window's UI the keyboard back from a page.
    async click(windowId, x, y) {
      const sessionId = sessionOfWindow(windowId)
      if (!sessionId) return
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId).catch(() => {})
      }
    }
  },
  log,
  sitePermissions
)

// Grove's settings, and sync with Grove on other devices (set up in the
// settings, or with grove sync). Sync starts once the host has Chrome's
// windows.
const settings = new Settings(join(PROFILE, 'grove-settings.json'))
sync = new SyncManager({
  profile: PROFILE,
  host: {
    model: () => host!.current,
    isLive: (id) => host!.isLive(id),
    apply: (model, remap) => host!.applySynced(model, remap),
    resume: (workspaceId, entryId) => host!.resume(workspaceId, entryId)
  },
  scope: () => ({ unpinnedTabs: settings.get().syncTabs === 'all' }),
  changed: () => host!.refresh(),
  log: (...a) => console.log('[grove]', ...a)
})
host.settings = settings
host.favicons = new Favicons(join(PROFILE, 'grove-favicons.json'), () => host!.refresh())
host.sync = sync
// Organize's Workers AI key, given in the settings.
host.workersAi = new WorkersAiKeys(PROFILE, () => host!.refresh())

// Web Store extensions: Grove installs them itself (host/extensions.ts).
let chromeVersion = '155.0.0.0'
cdp
  .send<{ product: string }>('Browser.getVersion')
  .then(({ product }) => {
    chromeVersion = product.split('/')[1] ?? chromeVersion
    host!.refresh()
  })
  .catch(() => {})
const extensions = new StoreExtensions({
  profile: PROFILE,
  chromeVersion: () => chromeVersion,
  load: async (dir) => (await cdp.send<{ id: string }>('Extensions.loadUnpacked', { path: dir })).id,
  // The copy loaded this session goes at once; an installed one is off
  // until Chrome uninstalls it at its next start.
  unload: (id) =>
    cdp
      .send('Extensions.uninstall', { id })
      .then(() => {})
      .catch(() => bridge.call<void>('disableExtension', id)),
  warnings: (manifest) => bridge.call<string[]>('permissionWarnings', manifest),
  installedElsewhere: async (id) => {
    const e = await bridge.call<{ installType?: string } | null>('extension', id)
    return !!e && e.installType !== 'development'
  },
  onChange: () => host!.refresh(),
  log: (...a) => console.log('[grove]', ...a)
})
host.extensions = extensions
host.chromeVersion = () => chromeVersion
extensions.start()

// Spell check dictionaries, which ungoogled-chromium won't download
// (host/dictionaries.ts).
setTimeout(() => void fetchDictionaries(PROFILE, (...a) => console.log('[grove]', ...a)), 30_000)

// Widevine for DRM video and music, fetched as Chrome would (host/widevine.ts).
if (process.platform === 'linux' || win) {
  new Widevine({ profile: PROFILE, chromeVersion: () => chromeVersion, log: (...a) => console.log('[grove]', ...a) }).start()
}

// The app this launcher runs from, and how it got there: .installed says
// "release <v>" or "bundle <v>" for a copy the updater or a start script
// put there, "checkout ..." for install.sh's. None: a checkout run in place.
const APP_DIR = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
const installedFrom = (() => {
  try {
    return readFileSync(join(APP_DIR, '.installed'), 'utf8').trim()
  } catch {
    return ''
  }
})()

// Tells the start script this app works (it rolls back an app that never
// says so; see host/updates.ts): once a window's UI is up and the host has
// Chrome's tabs.
let uiUp = false
let hostUp = false
function markHealthy(): void {
  if (!uiUp || !hostUp || !installedFrom) return
  const marker = join(APP_DIR, '.healthy')
  if (existsSync(marker)) return
  try {
    writeFileSync(marker, `${new Date().toISOString()}\n`)
    rmSync(join(APP_DIR, '.starts'), { force: true })
  } catch (e) {
    log('healthy marker:', errMessage(e))
  }
}

// Newer releases (host/updates.ts), offered in the windows.
const updater = new Updater({
  appDir: APP_DIR,
  bundleDir: process.env.GROVE_BUNDLE,
  onChange: () => host!.refresh(),
  log: (...a) => console.log('[grove]', ...a)
})
host.updates = updater
// Debug mode's packet: the recorder's 30 seconds, and each window as it is
// now.
host.debug = {
  reveal,
  async save() {
    const files: { name: string; data: string | Buffer }[] = []
    const windows: Record<number, unknown> = {}
    for (const [sessionId, { windowId }] of uiSessions) {
      const send = <T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T | { error: string }> =>
        timed(cdp.send<T>(method, params, sessionId), 5000, method).catch((e) => ({ error: errMessage(e) }))
      const shot = await send<{ data?: string }>('Page.captureScreenshot', { format: 'png' })
      if ('data' in shot && shot.data) files.push({ name: `windows/w${windowId}.png`, data: Buffer.from(shot.data, 'base64') })
      const dom = await send<EvalResult>('Runtime.evaluate', { expression: DOM_SNAPSHOT, returnByValue: true })
      if ('result' in dom && typeof dom.result?.value === 'string') files.push({ name: `windows/w${windowId}.html`, data: dom.result.value })
      windows[windowId] = {
        state: redact(lastStates.get(windowId)),
        screenshot: 'error' in shot ? shot.error : undefined,
        dom: 'error' in dom ? dom.error : undefined
      }
    }
    const targets = await cdp
      .send<{ targetInfos: TargetInfo[] }>('Target.getTargets')
      .then((r) =>
        r.targetInfos
          .filter((t) => !t.browserContextId)
          .map(({ targetId, type, url, title, attached }) => redact({ targetId, type, url, title, attached }))
      )
      .catch((e) => errMessage(e))
    const pages = await probePages({ skipIncognito: true })
      .then((list) => redact(list))
      .catch((e) => ({ error: errMessage(e) }))
    const extensionList = await bridge.call('extensionList').catch((e) => errMessage(e))
    return debug.save(
      {
        grove: updater.current,
        chrome: chromeVersion,
        platform: `${process.platform} ${release()} ${arch()}`,
        node: process.version,
        dev,
        uptimeSeconds: Math.round((Date.now() - debug.startedAt) / 1000),
        chromeBinary: CHROME,
        chromeArgs,
        profile: PROFILE,
        settings: settings.get(),
        bridgeConnected: !!bridgeSession,
        windows,
        targets,
        pages,
        extensions: extensionList,
        model: redact(host!.current)
      },
      files
    )
  }
}
host.restart = () => {
  relaunch = true
  cdp.send('Browser.close').catch(() => chrome.kill('SIGTERM'))
}
updater.start()
host.onModelChange = () => sync!.localChanged()

// DevTools can't say which window a chrome://webui-browser page belongs to
// (Browser.getWindowForTarget: "Browser window not found"), but the page's
// own Tab Strip API can: its snapshot is rooted at the window's node, whose
// id carries the window's session id, the same id chrome.windows uses.
async function windowOfUi(sessionId: string): Promise<string> {
  const expression = `(async () => {
    const m = await import('/tab_strip_api/tab_strip_api.mojom-webui.js')
    const s = await m.TabStripService.getRemote().getTabs()
    return s.tabStrip.data.window.id
  })()`
  for (let i = 0; i < 100; i++) {
    const r = await cdp.send<EvalResult>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
    if (r.result?.value) return String(r.result.value)
    await new Promise((res) => setTimeout(res, 50))
  }
  throw new Error('could not find the window of a browser UI page')
}

// A command that gets no reply in time. A window's UI page sometimes drops
// DevTools commands while it is still settling right after start-up.
function timed<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}: no reply in ${ms}ms`)), ms)
      timer.unref?.()
    })
  ]).finally(() => clearTimeout(timer))
}

async function attachUi(sessionId: string, targetInfo: TargetInfo, waiting: boolean): Promise<void> {
  const send = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> =>
    cdp.send<T>(method, params, sessionId, { timeoutMs: 3000 })
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Runtime.addBinding', { name: UI_BINDING })
  // runImmediately only applies to a page paused at start; on a running
  // page the call never returns.
  const { identifier } = await send<{ identifier: string }>(
    'Page.addScriptToEvaluateOnNewDocument',
    waiting ? { source: bundle, runImmediately: true } : { source: bundle }
  )
  if (waiting) await send('Runtime.runIfWaitingForDebugger')
  else await send('Runtime.evaluate', { expression: bundle })
  const nodeId = await timed(windowOfUi(sessionId), 8000, 'window lookup')
  log('window node', nodeId)
  const windowId = Number(String(nodeId).split(':')[0])
  uiSessions.set(sessionId, { windowId, script: identifier, targetId: targetInfo.targetId })
  if (debugOn) void startFrames(sessionId)
  // The UI's own hello may have come before its window was known; this one
  // tells the host the window's UI is up.
  await host!.command(windowId, { type: 'hello' })
  uiUp = true
  markHealthy()
}

// ---- The bridge extension ----

let bridgeSession: string | undefined
let hostAttached = false
let hostAttaching = false
const bridge: Bridge = {
  async call<T = unknown>(fn: string, arg?: unknown): Promise<T> {
    if (!bridgeSession) throw new Error('bridge not connected')
    const expression = `globalThis.grove.${fn}(${arg === undefined ? '' : JSON.stringify(arg)})`
    // (Some take a while: unloading tabs one by one, a download's icon.)
    const r = await cdp.send<EvalResult>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, bridgeSession, {
      timeoutMs: 300_000
    })
    if (r.exceptionDetails) {
      throw new Error(`${fn}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
    }
    return r.result?.value as T
  }
}

async function attachBridge(sessionId: string, waiting: boolean): Promise<void> {
  await cdp.send('Runtime.enable', {}, sessionId)
  await cdp.send('Runtime.addBinding', { name: 'groveEmit' }, sessionId)
  if (waiting) await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId)
  // Wait for the worker's script to define globalThis.grove before exposing bridgeSession.
  let ready = false
  for (let i = 0; i < 100; i++) {
    const r = await cdp.send<EvalResult>('Runtime.evaluate', { expression: 'typeof globalThis.grove', returnByValue: true }, sessionId)
    if (r.result?.value === 'object') {
      ready = true
      break
    }
    await new Promise((res) => setTimeout(res, 50))
  }
  if (!ready) throw new Error('bridge worker did not define globalThis.grove in time')
  bridgeSession = sessionId
  log('bridge connected')
  if (hostAttached) {
    // The bridge's worker started again (Chrome stops idle workers, and
    // its state with them): send what it held back, then make sure the
    // host's tabs are Chrome's, for events lost in between.
    await bridge.call('ready')
    await host!.resync().catch((e) => console.error('[grove] resync failed:', errMessage(e)))
    return
  }
  if (hostAttaching) return
  hostAttaching = true
  try {
    await protectedPrefsSet
    await host!.attach(bridge)
    hostAttached = true
  } catch (e) {
    // Not attached: the next try (the worker's next start, or this retry)
    // does it again, rather than Grove staying without its tabs.
    console.error('[grove] attaching to Chrome failed:', errStack(e))
    setTimeout(() => {
      if (!hostAttached && !hostAttaching && bridgeSession === sessionId) {
        void attachBridge(sessionId, false).catch((err) => console.error('[grove] bridge:', errMessage(err)))
      }
    }, 2000)
    return
  } finally {
    hostAttaching = false
  }
  hostUp = true
  markHealthy()
  sync!.start().catch((e) => console.log('[grove] sync:', errMessage(e)))
  // Local agents (grove mcp), once there are windows for their tabs.
  agentServer = new AgentServer({
    cdp,
    host: host!,
    bridge,
    version: updater.current,
    log: (...a) => console.log('[grove]', ...a),
    allowed: () => settings.get()
  })
  agentServer.listen(agentSocket(PROFILE))
  await bridge.call('ready')
  ownTabsToCome = 0
}

// ---- DevTools events ----

// Browser UI targets already being set up, so a page reached both by
// auto-attach and by the discovery fallback is only set up once.
const uiTargets = new Set<string>()

cdp.on(
  'Target.attachedToTarget',
  async ({ sessionId, targetInfo, waitingForDebugger }: { sessionId: string; targetInfo: TargetInfo; waitingForDebugger: boolean }) => {
    try {
      if (targetInfo.type === 'browser_ui' && targetInfo.url.startsWith(UI_URL)) {
        if (uiTargets.has(targetInfo.targetId)) {
          if (waitingForDebugger) await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId)
          await cdp.send('Target.detachFromTarget', { sessionId })
          return
        }
        uiTargets.add(targetInfo.targetId)
        try {
          await attachUi(sessionId, targetInfo, waitingForDebugger)
        } catch (e) {
          // Start over on a fresh session a moment later.
          log('ui attach stalled, retrying:', errMessage(e))
          await timed(cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId), 1000, 'resume').catch(() => {})
          uiTargets.delete(targetInfo.targetId)
          uiSessions.delete(sessionId)
          await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {})
          setTimeout(() => {
            if (uiTargets.has(targetInfo.targetId)) return
            cdp.send('Target.attachToTarget', { targetId: targetInfo.targetId, flatten: true }).catch(() => {})
          }, 1000)
        }
      } else if (targetInfo.type === 'service_worker' && BRIDGE_SCRIPT.test(targetInfo.url)) {
        await attachBridge(sessionId, waitingForDebugger)
      } else {
        if (waitingForDebugger) await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId)
        // A website's service worker: leave it alone.
        if (targetInfo.type === 'service_worker') await cdp.send('Target.detachFromTarget', { sessionId })
      }
    } catch (e) {
      log('attach failed', targetInfo.type, errMessage(e))
    }
  }
)

cdp.on('Target.detachedFromTarget', ({ sessionId, targetId }: { sessionId: string; targetId?: string }) => {
  const ui = uiSessions.get(sessionId)
  if (ui) {
    debug.record('chrome', `window ${ui.windowId}'s UI detached`)
    uiTargets.delete(targetId ?? ui.targetId)
    lastStates.delete(ui.windowId)
    lastPushed.delete(ui.windowId)
    debug.dropFrames(ui.windowId)
  } else if (targetId) {
    uiTargets.delete(targetId)
  }
  if (sessionId === bridgeSession) debug.record('chrome', 'bridge detached')
  uiSessions.delete(sessionId)
  if (sessionId === bridgeSession) {
    bridgeSession = undefined
    // Detached while its worker lives on (when the worker stops, a new one
    // attaches by itself): attach again, or Grove can't move a tab until
    // Chrome happens to restart the worker. (attachBridge then resyncs.)
    setTimeout(() => {
      if (bridgeSession || !targetId) return
      cdp.send('Target.attachToTarget', { targetId, flatten: true }).catch((e) => log('bridge reattach:', errMessage(e)))
    }, 500)
  }
})

cdp.on('Runtime.bindingCalled', ({ name, payload }: { name: string; payload: string }, sessionId: string) => {
  if (name === 'groveEmit' && sessionId === bridgeSession) {
    const event = JSON.parse(payload) as BridgeEvent & { tab?: { id: number; url?: string }; tabId?: number }
    // Grove's own settings tab stays out of the workspaces.
    const tabId = event.tab?.id ?? event.tabId
    if (event.type === 'tabCreated' && ownTabsToCome && event.tab?.url?.startsWith(OWN_TAB_URL)) {
      ownTabsToCome--
      if (tabId !== undefined) ownTabs.add(tabId)
    }
    if (tabId !== undefined && ownTabs.has(tabId)) return
    debug.record('bridge', `event ${JSON.stringify(redact(event))}`)
    host!.onBridgeEvent(event)
  } else if (name === UI_BINDING && uiSessions.has(sessionId)) {
    const { windowId } = uiSessions.get(sessionId)!
    const command = JSON.parse(payload) as HostCommand
    debug.record(`ui w${windowId}`, `command ${JSON.stringify(redact(command))}`)
    host!.command(windowId, command).catch((e) => log('command failed', errMessage(e)))
  }
})

// The UI's and the bridge's console output and errors: kept for a debug
// packet, and in --dev printed here.
const sourceOf = (sessionId: string): string | undefined =>
  uiSessions.has(sessionId) ? `ui w${uiSessions.get(sessionId)!.windowId}` : sessionId === bridgeSession ? 'bridge' : undefined
cdp.on(
  'Runtime.consoleAPICalled',
  ({ type, args }: { type: string; args: { value?: unknown; description?: string; type?: string }[] }, sessionId: string) => {
    const source = sourceOf(sessionId)
    if (!source) return
    const text = args
      .map((a) => (a.value === undefined ? (a.description ?? a.type) : typeof a.value === 'string' ? a.value : JSON.stringify(a.value)))
      .join(' ')
    debug.record(source, type === 'log' || type === 'debug' ? text : `console.${type} ${text}`)
    if (dev && (text.startsWith('[grove]') || type === 'error')) print('[ui]', type, text)
  }
)
cdp.on(
  'Runtime.exceptionThrown',
  ({ exceptionDetails: d }: { exceptionDetails: { text?: string; exception?: { description?: string } } }, sessionId: string) => {
    const source = sourceOf(sessionId)
    if (!source) return
    const text = d.exception?.description ?? d.text
    debug.record(source, `exception ${text}`)
    if (dev) print('[ui] exception', text)
  }
)
cdp.on('Target.targetCrashed', ({ targetId, status, errorCode }: { targetId: string; status: string; errorCode: number }) => {
  debug.record('chrome', `renderer crashed: target ${targetId}, ${status} (${errorCode})`)
})

// Auto-attach doesn't always hand over the UI of windows opened later, so
// also watch for new browser UI pages and attach to any that were missed.
// Auto-attach gets first go; the fallback only steps in if it hasn't
// after half a second.
const attachMissed = ({ targetInfo }: { targetInfo: TargetInfo }): void => {
  if (targetInfo.type !== 'browser_ui' || !targetInfo.url.startsWith(UI_URL) || uiTargets.has(targetInfo.targetId)) return
  setTimeout(() => {
    if (uiTargets.has(targetInfo.targetId)) return
    cdp.send('Target.attachToTarget', { targetId: targetInfo.targetId, flatten: true }).catch(() => {})
  }, 500)
}
cdp.on('Target.targetCreated', attachMissed)
cdp.on('Target.targetInfoChanged', attachMissed)

// With browser-level auto-attach on (below), Chrome holds a page that a
// site opens with window.open until a debugger lets it run, even though
// pages are filtered out of auto-attach and nothing asked to wait. Nothing
// would, so the popup and the page that opened it (they share a renderer)
// stay frozen. Let each one go.
cdp.on('Target.targetCreated', async ({ targetInfo }: { targetInfo: TargetInfo }) => {
  if (targetInfo.type !== 'page' || !targetInfo.openerId) return
  let sessionId: string | undefined
  try {
    ;({ sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: targetInfo.targetId, flatten: true }))
    await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId)
  } catch {
  } finally {
    if (sessionId) await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {})
  }
})
await cdp.send('Target.setDiscoverTargets', { discover: true })

// Pages aren't paused on attach: a paused window UI that loses its session
// stays frozen, which costs far more than a brief flash of Webium's own UI
// before Grove's script runs.
await cdp.send('Target.setAutoAttach', {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: [{ type: 'browser_ui' }, { type: 'service_worker' }, { exclude: true }]
})

// ---- Hot reload ----

// Puts the current UI bundle in every window: the next document gets it,
// and each window's UI reloads now (its tabs stay as they are).
async function reloadUi(): Promise<void> {
  bundle = readFileSync(BUNDLE, 'utf8')
  for (const [sessionId, s] of [...uiSessions]) {
    try {
      await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: s.script }, sessionId)
      const { identifier } = await cdp.send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', { source: bundle }, sessionId)
      s.script = identifier
      await reload(sessionId)
    } catch (e) {
      log(`reload window ${s.windowId} failed:`, errMessage(e))
    }
  }
  log('reloaded', uiSessions.size, 'window(s)')
}

// A Grove installed from a checkout (install.sh) picks up a new UI bundle
// without a restart. The host, launcher and extension still need one.
// (install.sh replaces the file, so the directory is watched.) Not a
// release's copy: nothing rewrites its dist/ in place, and on Windows a
// watch inside the app's directory stops the updater renaming it.
if (!dev && installedFrom.startsWith('checkout')) {
  let timer: ReturnType<typeof setTimeout> | undefined
  watch(dirname(BUNDLE), (_event, name) => {
    if (name !== basename(BUNDLE)) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      let next: string
      try {
        next = readFileSync(BUNDLE, 'utf8')
      } catch {
        return
      }
      if (next !== bundle) reloadUi().catch((e) => log('hot reload failed:', errMessage(e)))
    }, 300)
  })
}

// ---- Dev mode ----

// Reloads a window's UI and makes sure Grove is in the new document.
async function reload(sessionId: string): Promise<void> {
  let onLoad!: (_params: unknown, sid: string) => void
  let onDetach!: (params: { sessionId: string }) => void
  let timer: ReturnType<typeof setTimeout> | undefined
  const loaded = new Promise<void>((resolve, reject) => {
    onLoad = (_params, sid) => {
      if (sid === sessionId) resolve()
    }
    onDetach = ({ sessionId: sid }) => {
      if (sid === sessionId) reject(new Error('window detached during reload'))
    }
    timer = setTimeout(() => reject(new Error('reload timed out')), 10_000)
    timer.unref?.()
    cdp.on('Page.loadEventFired', onLoad)
    cdp.on('Target.detachedFromTarget', onDetach)
  })
  try {
    await cdp.send('Page.reload', {}, sessionId)
    await loaded
  } finally {
    clearTimeout(timer)
    cdp.off('Page.loadEventFired', onLoad)
    cdp.off('Target.detachedFromTarget', onDetach)
  }
  if (debugOn) await cdp.send('Page.stopScreencast', {}, sessionId).then(() => startFrames(sessionId), () => {})
  const { result } = await cdp.send<EvalResult>('Runtime.evaluate', { expression: '!!window.__grove', returnByValue: true }, sessionId)
  if (!result?.value) await cdp.send('Runtime.evaluate', { expression: bundle }, sessionId)
}

if (dev) {
  // Evaluate JS in the windows' UI (or, at /bridge, in the bridge extension)
  // from a shell, over a socket only this user can open:
  //   curl --unix-socket $XDG_RUNTIME_DIR/grove-ui-dev.sock -d '<js>' http://ui/eval
  // (on Windows the named pipe \\.\pipe\grove-ui-dev), or send one raw CDP
  // command at /cdp.
  const socket = win ? '\\\\.\\pipe\\grove-ui-dev' : join(runtimeDir(), 'grove-ui-dev.sock')
  devSocketPath = socket
  if (!win) rmSync(socket, { force: true })
  devServer = createHttpServer(async (req, res) => {
    try {
      const body = await readBody(req)
      // /cdp takes {method, params, sessionId?} and sends it as is;
      // sessionId "ui" means the first window's UI, "ui2" the second, and so on.
      if (req.url?.includes('cdp')) {
        const { method, params, sessionId: given } = JSON.parse(body) as {
          method: string
          params?: Record<string, unknown>
          sessionId?: string
        }
        const nth = /^ui(\d*)$/.exec(given ?? '')
        const sessionId = nth ? [...uiSessions.keys()][Number(nth[1] || 1) - 1] : given
        const r = await cdp.send(method, params ?? {}, sessionId).catch((e) => ({ error: errMessage(e) }))
        res.end(JSON.stringify(r, null, 1) + '\n')
        return
      }
      const targets = req.url?.includes('bridge') ? [bridgeSession].filter((x): x is string => !!x) : [...uiSessions.keys()]
      const out: unknown[] = []
      for (const sessionId of targets) {
        const r = await cdp
          .send<EvalResult>('Runtime.evaluate', { expression: body, returnByValue: true, awaitPromise: true }, sessionId)
          .catch((e): EvalResult => ({ error: errMessage(e) }))
        out.push(r.error ?? r.exceptionDetails?.exception?.description ?? r.result?.value ?? r.result?.description)
      }
      res.end(JSON.stringify(out, null, 1) + '\n')
    } catch (e) {
      res.statusCode = 400
      res.end(JSON.stringify({ error: errMessage(e) }) + '\n')
    }
  })
  devServer.on('error', (e) => log('dev socket:', e.message))
  devServer.listen(socket, () => {
    if (!win) {
      try {
        chmodSync(socket, 0o600)
      } catch {}
    }
  })
}

// Rebuilding needs the checkout's src/ (an installed app has only dist/).
if (dev && existsSync(fileURLToPath(new URL('../src', import.meta.url)))) {
  const esbuild = await import('esbuild')
  const { uiOptions } = await import('../build.ts')
  const ctx = await esbuild.context({
    ...uiOptions(true),
    plugins: [
      {
        name: 'reload-windows',
        setup(build) {
          build.onEnd((result) => {
            if (result.errors.length) return
            void reloadUi().catch((e) => log('reload failed:', errMessage(e)))
          })
        }
      }
    ]
  })
  await ctx.watch()
  log('watching src/')
}
