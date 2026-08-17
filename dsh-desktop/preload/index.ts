/**
 * Preload 脚本：以 contextBridge 暴露最小 IPC 桥面 `window.dshBridge`。
 *
 * 暴露四条能力：api invoke、开 SSE 流、订阅 SSE chunk、重启 host
 * 运行时（错误页一键恢复用）。不暴露 ipcRenderer 本身，渲染端
 * 无法触达其它 ipc 通道。
 *
 * 编译注意：preload 在 Electron sandbox 下必须为 CommonJS，由
 * `tsconfig.preload.json` 以 CJS 单独编译到 `out/preload/`（主
 * tsconfig 输出 ESM，不包含本文件）。
 * @module
 */

import { contextBridge, ipcRenderer } from 'electron'

/** 渲染端可见的桥 API（与主进程 FetchPayload 形状对齐）。 */
const bridge = {
  fetch: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
    ipcRenderer.invoke('dsh:api-fetch', { url, ...init }),
  openEvents: (path: '/api/events.mux' | '/api/events.host') =>
    ipcRenderer.invoke('dsh:events-open', path),
  onEvent: (channel: 'dsh:events-mux' | 'dsh:events-host', cb: (chunk: string) => void) => {
    const l = (_: unknown, chunk: string) => cb(chunk)
    ipcRenderer.on(channel, l)
    return () => {
      ipcRenderer.removeListener(channel, l)
    }
  },
  /** 重启 host 运行时（主进程 shutdown + 重新 boot + 重载页面）。 */
  restartHost: () => ipcRenderer.invoke('dsh:restart-host'),
}

contextBridge.exposeInMainWorld('dshBridge', bridge)

/** 渲染端类型入口：`window.dshBridge` 的静态类型。 */
export type DshBridge = typeof bridge
