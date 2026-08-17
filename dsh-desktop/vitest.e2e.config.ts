import { defineConfig } from 'vitest/config'

/**
 * E2E 专用配置：真实启动 Electron（Playwright _electron），与单测/集成
 * 配置分离——主 vitest.config.ts 的 include（tests/**\/*.test.ts）不含
 * *.e2e.ts，普通 `pnpm test` 不会触发 E2E。
 * 运行：pnpm exec vitest run -c vitest.e2e.config.ts
 */
export default defineConfig({
  test: {
    include: ['tests/e2e/**/*.e2e.ts'],
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
})
