/**
 * Pure html helpers of the dsh:// protocol layer (no electron imports —
 * unit-testable under vitest). The Electron-facing registration lives in
 * `protocol.ts` and re-exports these.
 *
 * The shipped web frontend references its assets by absolute paths
 * (`/assets/*`) and expects the boot manifest on `window.__DSH_BOOT__`
 * (normally injected by the webserver tapIndex). These helpers perform
 * the two html rewrites the desktop protocol applies to index.html.
 * @module
 */

/**
 * Inject the boot manifest as the first child of `<head>` (desktop
 * equivalent of the upstream `injectBootManifest`; `<` is escaped in the
 * JSON so manifest strings cannot break out of the script element).
 * @param html - the index.html source.
 * @param manifest - the boot manifest served as `window.__DSH_BOOT__`.
 * @returns the html with the manifest script injected (prepended when no
 * `<head>` tag exists, preserving the read-before-shell ordering).
 */
export function injectBootManifest(html: string, manifest: Record<string, unknown>): string {
  const json = JSON.stringify(manifest).replaceAll('<', '\\u003c')
  const script = `<script>window.__DSH_BOOT__ = ${json}</script>`
  const i = html.indexOf('<head>')
  if (i === -1) return script + html
  return html.slice(0, i + '<head>'.length) + script + html.slice(i + '<head>'.length)
}

/**
 * Rewrite absolute-path asset references to the custom protocol scheme
 * (one pass over index.html; `//` protocol-relative URLs are left alone).
 * @param html - the html source.
 * @param scheme - the scheme prefix to substitute for `/`.
 * @returns the html with `src="/..."` and `href="/..."` rewritten.
 */
export function rewriteRootPaths(html: string, scheme = 'dsh://app'): string {
  return html.replace(/(src|href)="\/(?!\/)/g, `$1="${scheme}/`)
}

/**
 * Escape untrusted text for injection into generated html (error page
 * message, log path). Covers the html-significant set so arbitrary error
 * strings cannot escalate into markup or script.
 * @param text - untrusted text.
 * @returns the html-escaped text (attribute- and content-safe).
 */
export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}
