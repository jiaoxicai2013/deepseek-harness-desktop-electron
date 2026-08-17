/**
 * vitest 单测环境的 electron 最小桩：主进程 API 在纯 Node 不可用，
 * 仅满足被测模块的静态 import（桥接单测通过注入假 ipc/contents 驱动，
 * 不依赖这里的实现行为）。
 */
export const ipcMain = {
  handle(): void {},
  removeHandler(): void {},
}
