/**
 * E2E：Playwright _electron 真实启动构建产物 `electron .`。
 *
 * 隔离策略：main.ts 支持 `DSH_DESKTOP_USER_DATA` 环境变量覆盖 userData
 * （在 resolveDataDirs 与单实例锁之前生效），E2E 全程使用 mkdtemp 出的
 * 临时目录，不触碰用户真实数据；afterAll 删除。
 *
 * 断言链：
 *   ① 首屏加载（document.title 含 DeepSeek，即官方 UI 经 dsh:// 加载）；
 *   ② window.dshBridge 已暴露；
 *   ③ 首次引导：dummy key 保存后进入主界面（加密凭据文件落盘证据）；
 *   ④ 设置页可打开；
 *   ⑤ 错误页：转义注入 + 一键重启运行时（dsh:restart-host 全链路）；
 *   ⑥ 关闭后 <userData>/dsh/sessions 目录存在，二次启动正常加载。
 *
 * 会话收发需真实 API Key，不在自动化内覆盖（见 README 手动验证清单）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
/** 纯 Node 侧 require('electron') 返回 Electron 可执行文件绝对路径。 */
const electronPath: string = require('electron')

let userData = ''
let app: ElectronApplication
let page: Page

function launchApp(): Promise<ElectronApplication> {
  return _electron.launch({
    executablePath: electronPath,
    args: ['.'],
    cwd: projectRoot,
    env: { ...process.env, DSH_DESKTOP_USER_DATA: userData },
  })
}

/** 等待官方 UI 加载完成：dsh://app/ 页面的 document.title 含 DeepSeek。 */
async function waitForUiReady(win: Page): Promise<void> {
  await win.waitForLoadState('domcontentloaded')
  await win.waitForFunction(() => /DeepSeek/i.test(document.title), undefined, { timeout: 90_000 })
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'dsh-desktop-e2e-'))
  // 先构建再启动：E2E 跑的是 out/ 下的 tsc 产物（main: out/electron/main.js）。
  execFileSync('pnpm', ['run', 'build'], { cwd: projectRoot, stdio: 'inherit' })
  app = await launchApp()
  page = await app.firstWindow()
  await waitForUiReady(page)
}, 240_000)

afterAll(async () => {
  await app?.close().catch(() => {})
  if (userData) rmSync(userData, { recursive: true, force: true })
})

describe('dsh-desktop E2E', () => {
  it('首屏加载官方 UI（dsh:// 协议 + onboarding 就绪）', async () => {
    expect(await page.title()).toMatch(/DeepSeek/i)
    // URL 证据：页面来自 dsh://app/，而非 data: 错误页或外部 http。
    expect(page.url()).toMatch(/^dsh:\/\/app\//)
    // 首屏文案证据：无 Key 状态应出现引导/工作区内容（以实测 DOM 为准，
    // body 已渲染出可观文本即非错误页）。
    const bodyText = await page.evaluate(() => document.body?.innerText ?? '')
    expect(bodyText.length).toBeGreaterThan(20)
  })

  it('window.dshBridge 已暴露', async () => {
    const shape = await page.evaluate(() => {
      const b = (window as unknown as { dshBridge?: Record<string, unknown> }).dshBridge
      return b ? { type: typeof b, keys: Object.keys(b) } : undefined
    })
    expect(shape).toBeDefined()
    expect(shape!.type).toBe('object')
    expect(shape!.keys.length).toBeGreaterThan(0)
  })

  it('userData 被覆盖到临时目录（隔离证据）', async () => {
    const actual = await app.evaluate(({ app: a }) => a.getPath('userData'))
    expect(actual).toBe(userData)
  })

  it('首次引导完成：dummy key 保存后进入主界面', async () => {
    // 内测声明（首次启动出现）：点“继续”跳过。
    const disclaimer = page.getByRole('button', { name: '继续' })
    if (await disclaimer.isVisible().catch(() => false)) {
      await disclaimer.click()
    }
    // API Key 引导：输入框非搜索框，以复合选择器定位（上游混淆类名不稳定，
    // 不用 class 选择器）。
    const keyInput = page
      .locator('input[type="password"], input[placeholder*="密钥"], input[placeholder*="API"], input[placeholder*="key" i]')
      .first()
    await keyInput.waitFor({ state: 'visible', timeout: 30_000 })
    await keyInput.fill('sk-e2e-dummy-not-a-real-key')
    await page.getByRole('button', { name: '保存并继续' }).click()

    // 主界面证据：引导面板消失，会话输入框出现。
    await page.getByRole('button', { name: '保存并继续' }).waitFor({ state: 'hidden', timeout: 30_000 })
    await page.locator('textarea[placeholder="选择一个工作区开始"]').waitFor({ state: 'visible', timeout: 30_000 })
    expect(await page.evaluate(() => document.body.innerText)).not.toContain('添加一个 API Key')
    // 凭据落盘证据：桌面 safe-storage provider 的加密存储文件存在。
    expect(existsSync(join(userData, 'dsh', '.credentials.enc.json'))).toBe(true)
  })

  it('设置页可打开', async () => {
    await page.getByRole('button', { name: '设置' }).click()
    await page.getByText('通用设置').waitFor({ state: 'visible', timeout: 15_000 })
    expect(await page.evaluate(() => document.body.innerText)).toContain('模型')
    // 关闭设置面板，不污染后续用例状态。
    await page.getByRole('button', { name: '关闭' }).click().catch(() => {})
  })

  it('错误页：转义注入 + 一键重启运行时（C1 全链路）', async () => {
    // 导航到壳层错误页，消息含脚本注入载荷。
    const payload = 'boom <script>document.title="pwned"</script>'
    await page.evaluate((m) => {
      location.href = `dsh://app/error?m=${encodeURIComponent(m)}`
    }, payload)
    await page.waitForFunction(() => document.getElementById('dsh-restart') !== null, undefined, { timeout: 15_000 })

    // 转义证据：消息以原文显示在 <pre>，未被解析为节点；页面仅自身一个 script。
    const pre = await page.evaluate(() => document.querySelector('pre')?.textContent ?? '')
    expect(pre).toBe(payload)
    expect(await page.evaluate(() => document.title)).not.toBe('pwned')
    expect(await page.evaluate(() => document.querySelectorAll('script').length)).toBe(1)

    // 点“重启运行时”：主进程 shutdown → 重新 boot → 重载 dsh://app/。
    await page.click('#dsh-restart')
    await waitForUiReady(page)
    expect(page.url()).toMatch(/^dsh:\/\/app\//)
    expect(await page.title()).toMatch(/DeepSeek/i)
    // 重启后引导状态保持（key 已存）：主界面输入框在。
    await page.locator('textarea[placeholder="选择一个工作区开始"]').waitFor({ state: 'visible', timeout: 30_000 })
  })

  it('关闭后 <userData>/dsh/sessions 存在，二次启动正常加载', async () => {
    await app.close()
    expect(existsSync(join(userData, 'dsh', 'sessions'))).toBe(true)

    // 二次启动：同一 userData，应用正常加载（会话恢复的目录证据）。
    app = await launchApp()
    page = await app.firstWindow()
    await waitForUiReady(page)
    expect(await page.title()).toMatch(/DeepSeek/i)
    expect(existsSync(join(userData, 'dsh', 'sessions'))).toBe(true)
  })
})
