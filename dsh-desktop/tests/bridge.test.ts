/**
 * IPC 桥单测：以假 deps（fetch / contents）+ 假 ipc 注册面驱动
 * registerIpcBridge 的内部逻辑，不起 Electron。
 *
 * 覆盖：
 *   ① api-fetch 的 payload→Request 映射与 Response→FetchResult 快照；
 *   ② SSE 分支：invoke 立即返回空壳，chunk 经事件通道下行；
 *   ③ 通道顶替（A1）：同通道二次开流 cancel 旧 reader，不叠加 pump；
 *   ④ cancelAllEventStreams（窗口销毁语义）；
 *   ⑤ sender 校验拒绝非主窗口调用。
 */
import { describe, expect, it } from 'vitest'
import {
  registerIpcBridge,
  toAbsoluteApiUrl,
  type FetchPayload,
  type FetchResult,
  type IpcMainLike,
} from '../electron/bridge/ipc.js'

/** 让出微任务/宏任务队列，等异步 pump 推进。 */
const tick = () => new Promise<void>(r => setTimeout(r, 0))

/** 假主窗口 webContents：记录 send 下行，可标记销毁。 */
function makeContents(id = 1) {
  const sent: Array<{ channel: string; chunk: string }> = []
  let destroyed = false
  return {
    id,
    sent,
    isDestroyed: () => destroyed,
    destroy: () => { destroyed = true },
    send(channel: string, chunk: string) { sent.push({ channel, chunk }) },
  }
}

/** 假 ipcMain：捕获 handler 供测试直接调用。 */
function makeFakeIpc() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handlers = new Map<string, (e: any, ...args: any[]) => any>()
  const ipc: IpcMainLike = {
    handle: (c, l) => { handlers.set(c, l) },
    removeHandler: (c) => { handlers.delete(c) },
  }
  return { ipc, handlers }
}

/** 可控 SSE 流：push 入 chunk，可观测 cancel。 */
function makeSseStream() {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c },
    cancel() { cancelled = true },
  })
  return {
    stream,
    push: (text: string) => controller?.enqueue(new TextEncoder().encode(text)),
    close: () => controller?.close(),
    isCancelled: () => cancelled,
  }
}

const sseHeaders = { 'content-type': 'text/event-stream' }
const event = (senderId: number) => ({ sender: { id: senderId } }) as never

describe('toAbsoluteApiUrl', () => {
  it('相对路径补占位 origin，绝对 URL 原样', () => {
    expect(toAbsoluteApiUrl('/api/events.mux')).toBe('http://dsh-bridge.local/api/events.mux')
    expect(toAbsoluteApiUrl('http://x/y')).toBe('http://x/y')
  })
})

describe('dsh:api-fetch', () => {
  it('payload→Request 映射与 Response→FetchResult 快照', async () => {
    const contents = makeContents()
    const calls: Array<{ input: string; init?: RequestInit }> = []
    const { ipc, handlers } = makeFakeIpc()
    registerIpcBridge({
      getContents: () => contents as never,
      fetch: async (input, init) => {
        calls.push({ input: String(input), init })
        return new Response('{"ok":1}', { status: 201, headers: { 'x-h': 'v' } })
      },
    }, ipc)

    const payload: FetchPayload = { url: '/api/session.list', method: 'POST', headers: { a: 'b' }, body: '{}' }
    const result = await handlers.get('dsh:api-fetch')!(event(1), payload) as FetchResult
    expect(calls[0].input).toBe('http://dsh-bridge.local/api/session.list')
    expect(calls[0].init?.method).toBe('POST')
    expect(calls[0].init?.headers).toEqual({ a: 'b' })
    expect(calls[0].init?.body).toBe('{}')
    expect(result).toEqual({ status: 201, headers: { 'content-type': 'text/plain;charset=UTF-8', 'x-h': 'v' }, body: '{"ok":1}' })
  })

  it('SSE 分支：invoke 返回空壳，chunk 经 dsh:events-* 通道下行', async () => {
    const contents = makeContents()
    const sse = makeSseStream()
    const { ipc, handlers } = makeFakeIpc()
    registerIpcBridge({
      getContents: () => contents as never,
      fetch: async () => new Response(sse.stream, { headers: sseHeaders }),
    }, ipc)

    const result = await handlers.get('dsh:api-fetch')!(event(1), { url: '/api/events.mux' })
    expect(result).toEqual({ status: 200, headers: {}, body: '' })

    sse.push('data: one\n\n')
    sse.push('data: two\n\n')
    await tick()
    expect(contents.sent).toEqual([
      { channel: 'dsh:events-mux', chunk: 'data: one\n\n' },
      { channel: 'dsh:events-mux', chunk: 'data: two\n\n' },
    ])
  })
})

describe('dsh:events-open 与通道顶替（A1）', () => {
  it('路径映射：events.host → dsh:events-host', async () => {
    const contents = makeContents()
    const sse = makeSseStream()
    const { ipc, handlers } = makeFakeIpc()
    registerIpcBridge({
      getContents: () => contents as never,
      fetch: async () => new Response(sse.stream, { headers: sseHeaders }),
    }, ipc)

    await handlers.get('dsh:events-open')!(event(1), '/api/events.host')
    sse.push('x')
    await tick()
    expect(contents.sent[0]?.channel).toBe('dsh:events-host')
  })

  it('二次 open 顶替旧 reader：旧流被 cancel，只有新流下行', async () => {
    const contents = makeContents()
    const first = makeSseStream()
    const second = makeSseStream()
    const streams = [first, second]
    const { ipc, handlers } = makeFakeIpc()
    registerIpcBridge({
      getContents: () => contents as never,
      fetch: async () => new Response(streams.shift()!.stream, { headers: sseHeaders }),
    }, ipc)

    const open = () => handlers.get('dsh:events-open')!(event(1), '/api/events.mux')
    await open()
    first.push('data: old\n\n')
    await tick()
    expect(contents.sent).toHaveLength(1)

    // 渲染端重载/重连：同通道第二次开流。
    await open()
    await tick()
    expect(first.isCancelled()).toBe(true)
    expect(second.isCancelled()).toBe(false)

    // 新流 chunk 正常下行，且没有重复帧（旧 pump 已终止）。
    second.push('data: new\n\n')
    await tick()
    expect(contents.sent.map(s => s.chunk)).toEqual(['data: old\n\n', 'data: new\n\n'])
  })

  it('流自然结束（done）后释放通道，后续开流不受影响', async () => {
    const contents = makeContents()
    const first = makeSseStream()
    const second = makeSseStream()
    const streams = [first, second]
    const { ipc, handlers } = makeFakeIpc()
    registerIpcBridge({
      getContents: () => contents as never,
      fetch: async () => new Response(streams.shift()!.stream, { headers: sseHeaders }),
    }, ipc)

    const open = () => handlers.get('dsh:events-open')!(event(1), '/api/events.mux')
    await open()
    first.push('a')
    first.close()
    await tick()
    expect(contents.sent).toHaveLength(1)

    // 旧 pump 已因 done 终止并从活动表移除：再开新流正常下行。
    await open()
    second.push('b')
    await tick()
    expect(contents.sent.map(s => s.chunk)).toEqual(['a', 'b'])
  })

  it('cancelAllEventStreams 取消全部活动 reader（窗口销毁语义）', async () => {
    const contents = makeContents()
    const sse = makeSseStream()
    const { ipc, handlers } = makeFakeIpc()
    const handle = registerIpcBridge({
      getContents: () => contents as never,
      fetch: async () => new Response(sse.stream, { headers: sseHeaders }),
    }, ipc)

    await handlers.get('dsh:events-open')!(event(1), '/api/events.mux')
    await tick()
    handle.cancelAllEventStreams()
    await tick()
    expect(sse.isCancelled()).toBe(true)
  })
})

describe('sender 校验', () => {
  it('拒绝非主窗口 webContents 的调用', async () => {
    const contents = makeContents(1)
    const { ipc, handlers } = makeFakeIpc()
    registerIpcBridge({
      getContents: () => contents as never,
      fetch: async () => new Response('x'),
    }, ipc)

    await expect(handlers.get('dsh:api-fetch')!(event(2), { url: '/api/x' }))
      .rejects.toThrow('untrusted ipc sender')
    await expect(handlers.get('dsh:events-open')!(event(99), '/api/events.mux'))
      .rejects.toThrow('untrusted ipc sender')
  })

  it('窗口不存在时同样拒绝', async () => {
    const { ipc, handlers } = makeFakeIpc()
    registerIpcBridge({
      getContents: () => undefined,
      fetch: async () => new Response('x'),
    }, ipc)
    await expect(handlers.get('dsh:api-fetch')!(event(1), { url: '/api/x' }))
      .rejects.toThrow('untrusted ipc sender')
  })
})
