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
import { join, normalize, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { net, protocol } from 'electron'
import { escapeHtml, injectBootManifest, rewriteRootPaths } from './protocol-helpers.js'

export { escapeHtml, injectBootManifest, rewriteRootPaths }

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
 * delegates to the host-runtime callback, `/error` serves the shell's
 * error page (message in the `m` query param, html-escaped), and
 * everything else maps onto the frontend dist directory. Call after
 * `app.whenReady()`, following {@link registerDshScheme} before ready.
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
    let path: string
    try {
      path = decodeURIComponent(url.pathname)
    } catch {
      // 非法百分号编码：不猜测语义，直接 400。
      return new Response('bad request', { status: 400 })
    }
    if (path === '/' || path === '/index.html') {
      let html = readFileSync(fe.indexHtml, 'utf8')
      html = injectBootManifest(rewriteRootPaths(html), getManifest())
      return new Response(html, { headers: { 'content-type': 'text/html' } })
    }
    if (path === '/error') {
      // 壳层错误页：与官方前端同源的 dsh:// 页面（preload 可用，重试按钮
      // 经 window.dshBridge.restartHost 走主进程重启）。消息经 escapeHtml
      // 注入，任意错误文本不能升级为脚本。
      const msg = escapeHtml(url.searchParams.get('m') ?? 'unknown error')
      const logFile = escapeHtml(url.searchParams.get('log') ?? '')
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>DeepSeek Harness Desktop</title></head>`
        + `<body style="font-family:ui-sans-serif,system-ui,sans-serif;padding:40px;color:#1a1a1a">`
        + `<h2>运行时错误</h2><pre style="white-space:pre-wrap">${msg}</pre>`
        + `<p><button id="dsh-restart" style="padding:8px 20px;font-size:14px;cursor:pointer">重启运行时</button>`
        + ` <button id="dsh-retry" style="padding:8px 20px;font-size:14px;cursor:pointer">重试加载</button></p>`
        + `<p id="dsh-restart-status" role="status"></p>`
        + (logFile ? `<p style="color:#666">日志：${logFile}</p>` : '')
        + `<script>`
        + `document.getElementById('dsh-retry').onclick=()=>{location.href='dsh://app/'}`
        + `;document.getElementById('dsh-restart').onclick=async()=>{`
        + `const s=document.getElementById('dsh-restart-status');s.textContent='正在重启运行时…';`
        + `try{await window.dshBridge.restartHost()}catch(e){s.textContent='重启失败：'+String(e)}}`
        + `</script></body></html>`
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
    // 穿越边界：必须落在 distDir 内部（带分隔符前缀比较，避免
    // `/dist-evil` 同前缀目录逃逸）。
    const inside = file === fe.distDir || file.startsWith(fe.distDir + sep)
    if (!inside || !existsSync(file)) return new Response('not found', { status: 404 })
    // file URL 构造交给 pathToFileURL（空格/非 ASCII 安全）。
    return net.fetch(pathToFileURL(file).href)
  })
}
