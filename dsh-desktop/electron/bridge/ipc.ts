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

/** ipcMain 的最小结构面（可注入假实现做单测）。 */
export interface IpcMainLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 与 electron IpcMain.handle 的宽签名对齐才可互换
  handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => any): void
  removeHandler(channel: string): void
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

/** registerIpcBridge 的返回句柄：窗口销毁/重建时取消全部活动事件流。 */
export interface IpcBridgeHandle {
  /** 取消所有活动 SSE reader（渲染窗口销毁/重建前调用）。 */
  cancelAllEventStreams(): void
}

/**
 * 注册 ipc 桥的所有 handler。重复注册（如 host 重启）时先移除同名
 * handler 再注册，本函数自身保证幂等。
 * @param deps - 主窗口 contents 访问器与 toFetchHandler 的 fetch 产物。
 * @param ipc - handler 注册面（默认 electron ipcMain；单测可注入假实现）。
 * @returns 句柄：含事件流统一取消能力。
 */
export function registerIpcBridge(deps: BridgeDeps, ipc: IpcMainLike = ipcMain): IpcBridgeHandle {
  /** 信任围栏：仅接受主窗口 webContents 发来的消息。 */
  const assertSender = (e: IpcMainInvokeEvent): void => {
    const win = deps.getContents()
    if (!win || e.sender.id !== win.id) throw new Error('untrusted ipc sender')
  }

  /**
   * 每个事件通道当前活动的 reader：渲染端重载/重连会再次开流，新开前
   * 必须先顶替（cancel）旧 reader，否则多个 pump 叠加导致帧重复下发与
   * host 侧 SSE 订阅泄漏。pump 结束时仅当自己仍是当前活动项才移除。
   */
  const active = new Map<EventChannel, ReadableStreamDefaultReader<Uint8Array>>()

  /**
   * 持续读取 SSE 响应体，按 chunk 原样转发到主窗口。chunk 边界不保证
   * 对齐 `data:` 帧边界——重组与解析是渲染端职责。
   * @returns 流终止（done / 窗口销毁 / 读取出错 / 被新流顶替）后 settle。
   */
  const pumpSse = async (res: Response, channel: EventChannel): Promise<void> => {
    const reader = res.body?.getReader()
    if (!reader) return
    void active.get(channel)?.cancel().catch(() => {})
    active.set(channel, reader)
    try {
      for (;;) {
        const win = deps.getContents()
        if (!win || win.isDestroyed()) break
        const { done, value } = await reader.read()
        if (done) break
        win.send(channel, Buffer.from(value).toString('utf8'))
      }
    } catch {
      // 流终止（对端关闭 / host dispose / 被顶替的 cancel）：静默结束。
    } finally {
      // 释放 body 上的 reader 锁；仅当自己仍是该通道的活动 reader。
      if (active.get(channel) === reader) active.delete(channel)
      void reader.cancel().catch(() => {})
    }
  }

  const register = (channel: string, listener: Parameters<IpcMainLike['handle']>[1]): void => {
    ipc.removeHandler(channel)
    ipc.handle(channel, listener)
  }

  register('dsh:api-fetch', async (e, payload: FetchPayload): Promise<FetchResult> => {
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

  register('dsh:events-open', async (e, path: keyof typeof EVENT_PATHS): Promise<boolean> => {
    assertSender(e)
    // 主动开流：与 api-fetch 的 SSE 分支共享同一 pump 逻辑（含通道顶替），
    // 避免丢弃 SSE 响应体。fetch 失败（host 未就绪）静默吞掉，
    // 渲染端可重试。
    void deps.fetch(toAbsoluteApiUrl(path))
      .then(res => pumpSse(res, EVENT_PATHS[path]))
      .catch(() => {})
    return true
  })

  return {
    cancelAllEventStreams() {
      for (const reader of active.values()) void reader.cancel().catch(() => {})
      active.clear()
    },
  }
}
