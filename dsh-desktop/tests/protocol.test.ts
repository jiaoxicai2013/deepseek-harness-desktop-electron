import { describe, expect, it } from 'vitest'
import { injectBootManifest, rewriteRootPaths } from '../electron/protocol-helpers.js'

describe('protocol helpers', () => {
  it('injects manifest as first child of <head>', () => {
    const html = '<html><head><title>t</title></head><body></body></html>'
    const out = injectBootManifest(html, { app: 'dsh-desktop' })
    expect(out.indexOf('window.__DSH_BOOT__')).toBeLessThan(out.indexOf('<title>'))
    expect(out).toContain('{"app":"dsh-desktop"}')
  })
  it('rewrites absolute asset paths to dsh:// scheme', () => {
    expect(rewriteRootPaths('<script src="/assets/a.js"></script>'))
      .toContain('src="dsh://app/assets/a.js"')
  })
})
