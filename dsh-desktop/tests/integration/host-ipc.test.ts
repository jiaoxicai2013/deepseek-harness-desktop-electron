/**
 * 集成测试：在纯 Node 环境（不起 Electron）中启动真实 dsh 插件树，
 * 验证桌面壳依赖的 host 侧契约：
 *   ① ctx 上存在 apiProxy 服务；
 *   ② toFetchHandler(ctx.apiProxy).fetch 对只读 /api 端点返回非 5xx；
 *   ③ dispose() 完整 settle、无悬挂句柄。
 *
 * DEEPSEEK_API_KEY=dummy 仅为满足配置装配，本测试不发出任何真实模型请求。
 * webserver 行随 dsh-web-app bundle 启动并占用 3080（上游默认值），
 * dispose 后释放；vitest 单文件串行执行，无并发端口竞争。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDataDirs } from '../../electron/paths.js'
import { provisionDesktopProfile, startHost, type HostHandle } from '../../electron/host-runtime.js'
import { toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

// 仅满足配置解析；绝不触发真实 API 调用（本测试只访问本地 fetch 端点）。
process.env.DEEPSEEK_API_KEY = 'dummy'

let userData = ''
let host: HostHandle

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'dsh-desktop-it-'))
  const dirs = resolveDataDirs(userData)
  provisionDesktopProfile(dirs, join(projectRoot, 'desktop-profile'))
  host = await startHost(dirs, () => {})
}, 120_000)

afterAll(() => {
  if (userData) rmSync(userData, { recursive: true, force: true })
})

describe('host 启动与 apiProxy 契约', () => {
  it('ctx 上存在 apiProxy 服务（cordis 服务解析实测）', () => {
    // main.ts 同款访问方式：属性访问优先，回退显式 get()（二者同经 reflect 解析）。
    const ctx = host.ctx as unknown as { apiProxy?: unknown; get?: (name: string) => unknown }
    const apiProxy = ctx.apiProxy ?? ctx.get?.('apiProxy')
    expect(apiProxy).toBeDefined()
    // ApiProxy 结构证据：events（mux/host SSE 源）与 downloads 均在。
    const api = apiProxy as { events?: object; downloads?: object }
    expect(typeof api.events).toBe('object')
    expect(typeof api.downloads).toBe('object')
  })

  it('toFetchHandler 对只读端点返回非 5xx', async () => {
    const ctx = host.ctx as unknown as { apiProxy: never }
    const { fetch } = toFetchHandler(ctx.apiProxy)

    // 只读端点选 GET /api/events.mux：上游 toFetchHandler 的无信封读通道，
    // 直接 200 + SSE，不经过业务 RPC、无需鉴权、无副作用（gateway 无可用的
    // 免鉴权只读端点——其端点均为 POST 信封的 Typert RPC）。
    const res = await fetch('http://dsh.internal/api/events.mux')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    // 连通证据成立后立即取消流，避免悬挂 reader 阻塞 dispose。
    await res.body?.cancel()

    // 第二只读证据：GET /api/session.export 缺 sessionId → 400（载体层参数
    // 校验），证明请求确实到达了 handler 而非 5xx 崩溃。
    const bad = await fetch('http://dsh.internal/api/session.export')
    expect(bad.status).toBe(400)
    await bad.body?.cancel()
  })

  it('dispose() 完整 settle，无悬挂', async () => {
    await expect(host.dispose()).resolves.toBeUndefined()
  }, 30_000)
})
