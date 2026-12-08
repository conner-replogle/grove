// Bundles src/ into dist/grove-ui.js (one classic script injected into
// chrome://webui-browser before its own scripts run) and compiles Grove's
// TypeScript bridge extension scripts (extension/src/*.ts) into
// dist/extension/*.js alongside extension/manifest.json and readability.js.
// Chrome's modules (//resources/..., /tab_strip_api/...) stay external and
// are loaded at runtime with import() from the binary itself.
import * as esbuild from 'esbuild'
import { cpSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))

export const EXTENSION_ENTRIES = [
  'grove-bridge.ts',
  'permissions-main.ts',
  'permissions-relay.ts',
  'translate.ts'
] as const

export function uiOptions(dev = false): esbuild.BuildOptions {
  return {
    entryPoints: [join(root, 'src', 'main.ts')],
    outfile: join(root, 'dist', 'grove-ui.js'),
    bundle: true,
    format: 'iife',
    target: 'chrome150',
    minify: !dev,
    sourcemap: dev ? 'inline' : false,
    loader: { '.css': 'text', '.svg': 'text' },
    external: ['//resources/*', '/tab_strip_api/*', 'chrome://*'],
    logLevel: 'warning'
  }
}

export function extensionOptions(dev = false): esbuild.BuildOptions {
  return {
    entryPoints: EXTENSION_ENTRIES.map((f) => join(root, 'extension', 'src', f)),
    outdir: join(root, 'dist', 'extension'),
    bundle: true,
    format: 'iife',
    target: 'chrome150',
    minify: !dev,
    sourcemap: dev ? 'inline' : false,
    logLevel: 'warning'
  }
}

// reader.ts runs via chrome.scripting.executeScript whose return value is the
// script's completion value (true | false | null), so do not wrap it in an
// extra outer IIFE.
export function readerOptions(dev = false): esbuild.BuildOptions {
  return {
    entryPoints: [join(root, 'extension', 'src', 'reader.ts')],
    outfile: join(root, 'dist', 'extension', 'reader.js'),
    bundle: false,
    target: 'chrome150',
    minify: !dev,
    sourcemap: dev ? 'inline' : false,
    logLevel: 'warning'
  }
}

export function copyExtensionAssets(): void {
  const out = join(root, 'dist', 'extension')
  mkdirSync(out, { recursive: true })
  for (const file of ['manifest.json', 'readability.js']) {
    cpSync(join(root, 'extension', file), join(out, file))
  }
}

export async function buildAll(dev = false): Promise<void> {
  await Promise.all([esbuild.build(uiOptions(dev)), esbuild.build(extensionOptions(dev)), esbuild.build(readerOptions(dev))])
  copyExtensionAssets()
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dev = process.argv.includes('--dev')
  await buildAll(dev)
  console.log(`built dist/grove-ui.js and dist/extension/ (${dev ? 'dev' : 'prod'})`)
}
