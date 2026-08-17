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
const dshLogLines: string[] = []

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'dsh-desktop-it-'))
  const dirs = resolveDataDirs(userData)
  provisionDesktopProfile(dirs, join(projectRoot, 'desktop-profile'))
  host = await startHost(dirs, () => {}, (type, name, text) => {
    dshLogLines.push(`${type} ${name}: ${text}`)
  })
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

  it('dsh 插件树日志重定向接缝有效（exporter 挂接 + 消息送达 sink）', () => {
    // host-runtime 在 boot prepare 阶段注册的自定义 exporter：内置缓冲 + 重定向。
    const svc = host.ctx.logger as unknown as { exporters: Map<unknown, unknown> }
    expect(svc.exporters.size).toBeGreaterThanOrEqual(2)
    // 接缝活性：经根 ctx 实测发射，消息到达 sink（插件树安静路径平时可能零消息）。
    const before = dshLogLines.length
    host.ctx.logger.warn('it-log-seam-probe')
    expect(dshLogLines.length).toBe(before + 1)
    expect(dshLogLines.at(-1)).toContain('it-log-seam-probe')
  })

  it('credentials 席位由桌面 safe-storage 插件接管（无 Electron 时降级不破启动）', async () => {
    // patch 层（disable credentials + insert credentials-safe-storage）装配证据：
    // 席位上的不再是上游 LocalCredentialProvider，而是随 profile 分发的桌面插件。
    const ctx = host.ctx as unknown as {
      credentials?: { constructor: { name: string } }
      get?: (name: string) => unknown
    }
    const credentials = (ctx.credentials ?? ctx.get?.('credentials')) as {
      constructor: { name: string }
      resolve(ref: string): Promise<{ value: string; source: string } | undefined>
      describe(ref: string): Promise<{ configured: boolean; source?: string; writable: boolean }>
      set(ref: string, value: string): Promise<void>
    }
    expect(credentials).toBeDefined()
    expect(credentials.constructor.name).toBe('SafeStorageCredentialProvider')

    // 环境层语义与 credentials-local 一致：process 环境变量只读且优先。
    const envInfo = await credentials.describe('DEEPSEEK_API_KEY')
    expect(envInfo).toEqual({ configured: true, source: 'env', writable: false })
    expect((await credentials.resolve('DEEPSEEK_API_KEY'))?.value).toBe('dummy')

    // 纯 Node 无 globalThis.__dshDesktopSafeStorage 注入：写入被拒绝（fail loud，
    // 绝不退化为明文落盘），但 host 正常启动——降级语义的装配级证据。
    await expect(credentials.set('DSH_IT_DESKTOP_KEY', 'sk-x')).rejects.toThrow(/encryption unavailable/i)
    expect((await credentials.describe('DSH_IT_DESKTOP_KEY')).configured).toBe(false)
  })

  it('dispose() 完整 settle，无悬挂', async () => {
    await expect(host.dispose()).resolves.toBeUndefined()
  }, 30_000)
})
