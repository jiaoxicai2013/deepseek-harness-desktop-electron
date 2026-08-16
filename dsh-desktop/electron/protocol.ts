/**
 * dsh:// custom protocol for the desktop shell.
 *
 * The shipped web frontend references its assets by absolute paths
 * (`/assets/*`), expects the boot manifest on `window.__DSH_BOOT__`
 * (normally injected by the webserver tapIndex), and loads plugin client
 * bundles from `/plugins/<id>/client.js?rev=`. The desktop shell answers
 * all three through one custom protocol:
 *
 * - `/` and `/index.html` serve the packaged index.html with absolute
 *   paths rewritten to `dsh://app/...` and the boot manifest injected as
 *   the first `<head>` child (desktop analogue of the upstream
 *   `injectBootManifest` tap in `@deepseek-ai/dsh-client-modules`).
 * - `/plugins/<id>/client.js` delegates to the host-runtime callback
 *   (wired in Task 9).
 * - everything else maps onto the frontend dist directory.
 *
 * The pure html helpers live in `protocol-helpers.ts` (vitest-friendly,
 * no electron imports); this module re-exports them so the public API
 * stays on `protocol.js`.
 * @module
 */

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, normalize } from 'node:path'
import { net, protocol } from 'electron'
import { injectBootManifest, rewriteRootPaths } from './protocol-helpers.js'

export { injectBootManifest, rewriteRootPaths }

const require = createRequire(import.meta.url)

/** Resolved locations of the packaged web frontend artifacts. */
export interface FrontendPaths {
  /** Directory containing the frontend dist artifacts. */
  distDir: string
  /** Absolute path of the packaged index.html. */
  indexHtml: string
}

/**
 * Locate the packaged frontend dist via the official export mechanism
 * (same resolution the web-app bundle uses — the package exports `./dist/*`).
 * @returns the dist directory and index.html paths.
 */
export function resolveFrontend(): FrontendPaths {
  const indexHtml = require.resolve('@deepseek-ai/dsh-web-frontend/dist/index.html')
  return { distDir: join(indexHtml, '..'), indexHtml }
}

/**
 * Elevate the `dsh` scheme to standard/secure semantics so the renderer
 * can load module scripts and CSS through it and use the fetch API. Must
 * run before `app.whenReady()` (Electron requirement); the actual handler
 * registration ({@link registerDshProtocol}) happens after ready.
 */
export function registerDshScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'dsh', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  ])
}

/**
 * Register the `dsh` protocol handler: index.html gets the boot manifest
 * injected (with absolute paths rewritten), `/plugins/<id>/client.js`
 * delegates to the host-runtime callback, and everything else maps onto
 * the frontend dist directory. Call after `app.whenReady()`, following
 * {@link registerDshScheme} before ready.
 * @param getManifest - supplies the current boot manifest per request.
 * @param loadPluginClient - resolves a plugin client bundle by entry id.
 */
export function registerDshProtocol(
  getManifest: () => Record<string, unknown>,
  loadPluginClient: (id: string) => Buffer | undefined,
): void {
  const fe = resolveFrontend()
  protocol.handle('dsh', (req) => {
    const url = new URL(req.url) // dsh://app/...
    const path = decodeURIComponent(url.pathname)
    if (path === '/' || path === '/index.html') {
      let html = readFileSync(fe.indexHtml, 'utf8')
      html = injectBootManifest(rewriteRootPaths(html), getManifest())
      return new Response(html, { headers: { 'content-type': 'text/html' } })
    }
    if (path.startsWith('/plugins/') && path.endsWith('/client.js')) {
      // id 可能含 scope 斜杠（@scope/name）：按前缀/后缀截取，与上游 serveBundle 一致。
      const id = path.slice('/plugins/'.length, -'/client.js'.length)
      const buf = loadPluginClient(id)
      return buf
        ? new Response(new Uint8Array(buf), { headers: { 'content-type': 'text/javascript' } })
        : new Response('not found', { status: 404 })
    }
    const file = normalize(join(fe.distDir, path))
    if (!file.startsWith(fe.distDir) || !existsSync(file)) return new Response('not found', { status: 404 })
    return net.fetch(`file://${file}`)
  })
}
