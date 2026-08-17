export interface WindowState { width: number; height: number; x?: number; y?: number; isMaximized?: boolean }

export function clampWindowState(raw: unknown, fallback: WindowState): WindowState {
  if (!raw || typeof raw !== 'object') return fallback
  const r = raw as Record<string, unknown>
  const width = typeof r.width === 'number' && r.width > 0 ? r.width : undefined
  const height = typeof r.height === 'number' && r.height > 0 ? r.height : undefined
  if (width === undefined || height === undefined) return fallback
  const out: WindowState = { width, height }
  if (typeof r.x === 'number') out.x = r.x
  if (typeof r.y === 'number') out.y = r.y
  if (typeof r.isMaximized === 'boolean') out.isMaximized = r.isMaximized
  return out
}
