import { describe, expect, it } from 'vitest'
import { clampWindowState } from '../electron/window-state.js'

describe('clampWindowState', () => {
  it('falls back to defaults for garbage input', () => {
    expect(clampWindowState(undefined, { width: 1440, height: 900 })).toEqual({ width: 1440, height: 900 })
    expect(clampWindowState({ width: -5, height: 'x' as never, x: 0, y: 0 }, { width: 100, height: 100 })).toEqual({ width: 100, height: 100 })
  })
  it('accepts valid numbers', () => {
    expect(clampWindowState({ width: 1200, height: 800 }, { width: 100, height: 100 }))
      .toEqual({ width: 1200, height: 800 })
  })
})
