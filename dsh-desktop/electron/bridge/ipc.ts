/**
 * IPC 桥：把主进程内的 dsh host 暴露给渲染端。
 *
 * 主进程通过 `toFetchHandler(ctx.apiProxy)`（`@deepseek-ai/dsh-host-apiproxy`）
 * 拿到同构的 `{ fetch }` 载体；本桥把它映射为两个 ipc 通道：
 *
 * - `dsh:api-fetch`：普通 /api 请求走 invoke 往返（status + headers + body）。
 * - `dsh:events.mux` / `dsh:events.host`：SSE 端点不走 invoke 返回，
 *   主进程持续读取响应体并按 chunk 原样经 `dsh:events-mux` /
 *   `dsh:events-host` 事件下行；帧解析留给渲染端。
 *
 * 本桥绕过了上游网关的 loopback 信任围栏（没有真实 TCP peer），因此
 * 每个 handler 都必须校验 `event.sender` 即主窗口 webContents，拒绝
 * 任何其它 contents（如嵌入 webview）的调用。
 * @module
 */

import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'

export interface BridgeDeps {
  /** 主窗口 webContents，用于 sender 校验与事件下行。 */
  getContents: () => WebContents | undefined
  /** toFetchHandler(ctx.apiProxy) 的产物。 */
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
}

export interface FetchPayload {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
}

/** invoke 返回给渲染端的响应快照（SSE 流不走此返回）。 */
export interface FetchResult {
  status: number
  headers: Record<string, string>
  body: string
}

/** SSE 事件下行的通道名，按端点路径区分。 */
export type EventChannel = 'dsh:events-mux' | 'dsh:events-host'

/**
 * toFetchHandler 内部 `new Request(input)` 要求绝对 URL；渲染端可能传
 * 相对路径（events-open 的常量路径）。占位 origin 仅补全语法，
 * toFetchHandler 只消费 pathname/searchParams。
 */
export function toAbsoluteApiUrl(url: string): string {
  return url.startsWith('/') ? `http://dsh-bridge.local${url}` : url
}

const EVENT_PATHS = {
  '/api/events.mux': 'dsh:events-mux',
  '/api/events.host': 'dsh:events-host',
} as const

/**
 * 注册 ipc 桥的所有 handler。重复注册（如窗口重建）前应先
 * `ipcMain.removeHandler` 对应通道；本函数保持幂等注册语义，
 * 由调用方保证生命周期。
 * @param deps - 主窗口 contents 访问器与 toFetchHandler 的 fetch 产物。
 */
export function registerIpcBridge(deps: BridgeDeps): void {
  /** 信任围栏：仅接受主窗口 webContents 发来的消息。 */
  const assertSender = (e: IpcMainInvokeEvent): void => {
    const win = deps.getContents()
    if (!win || e.sender.id !== win.id) throw new Error('untrusted ipc sender')
  }

  /**
   * 持续读取 SSE 响应体，按 chunk 原样转发到主窗口。chunk 边界不保证
   * 对齐 `data:` 帧边界——重组与解析是渲染端职责。
   * @returns 流终止（done / 窗口销毁 / 读取出错）后 settle。
   */
  const pumpSse = async (res: Response, channel: EventChannel): Promise<void> => {
    const reader = res.body?.getReader()
    if (!reader) return
    try {
      for (;;) {
        const win = deps.getContents()
        if (!win || win.isDestroyed()) break
        const { done, value } = await reader.read()
        if (done) break
        win.send(channel, Buffer.from(value).toString('utf8'))
      }
    } catch {
      // 流终止（对端关闭 / host dispose）：静默结束。
    }
  }

  ipcMain.handle('dsh:api-fetch', async (e, payload: FetchPayload): Promise<FetchResult> => {
    assertSender(e)
    const res = await deps.fetch(toAbsoluteApiUrl(payload.url), {
      method: payload.method ?? 'GET',
      headers: payload.headers,
      body: payload.body,
    })
    // SSE 端点：invoke 立即返回空壳，事件流经独立通道下行。
    if (res.headers.get('content-type')?.includes('text/event-stream')) {
      const channel: EventChannel = payload.url.includes('events.host') ? 'dsh:events-host' : 'dsh:events-mux'
      void pumpSse(res, channel)
      return { status: 200, headers: {}, body: '' }
    }
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      body: await res.text(),
    }
  })

  ipcMain.handle('dsh:events-open', async (e, path: keyof typeof EVENT_PATHS): Promise<boolean> => {
    assertSender(e)
    // 主动开流：与 api-fetch 的 SSE 分支共享同一 pump 逻辑，
    // 避免丢弃 SSE 响应体。fetch 失败（host 未就绪）静默吞掉，
    // 渲染端可重试。
    void deps.fetch(toAbsoluteApiUrl(path))
      .then(res => pumpSse(res, EVENT_PATHS[path]))
      .catch(() => {})
    return true
  })
}
