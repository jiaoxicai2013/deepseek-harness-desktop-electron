import { describe, expect, it } from 'vitest'
import { resolveDataDirs } from '../electron/paths.js'

describe('resolveDataDirs', () => {
  it('derives dshHome/sessions/logs under userData', () => {
    const d = resolveDataDirs('/tmp/ud')
    expect(d.dshHome).toBe('/tmp/ud/dsh')
    expect(d.sessionsRoot).toBe('/tmp/ud/dsh/sessions')
    expect(d.logsDir).toBe('/tmp/ud/logs')
    expect(d.profilesDir).toBe('/tmp/ud/dsh/profiles')
  })
})
