import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'
export default defineConfig({
  test: { include: ['tests/**/*.test.ts'] },
  resolve: {
    alias: {
      // 单测环境无 Electron 主进程：被测模块静态 import 'electron' 时
      // 落在最小桩上（真实行为由注入的假 ipc/contents 驱动）。
      electron: fileURLToPath(new URL('./tests/stubs/electron.ts', import.meta.url)),
    },
  },
})
