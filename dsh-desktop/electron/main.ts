/**
 * 桌面壳主进程装配：窗口 / 托盘 / 错误恢复 / 优雅退出。
 *
 * 启动序列：单实例锁 → `registerDshScheme()`（必须在 whenReady 前）→
 * 窗口与托盘 → `bootHost()`（provision profile + startHost + ipc 桥）→
 * `dsh://app/` 加载官方前端。任何一步失败落到内嵌错误页（含重试按钮，
 * 重试即重新请求 `dsh://app/`，manifest 按请求现算，故 host 修复后可恢复）。
 *
 * boot manifest 与插件 bundle 同源：二者都取自已启动 host 的
 * `clientModules` 服务（上游 `@deepseek-ai/dsh-client-modules` 的
 * `ClientModuleRegistry`）——manifest 的 entry rev 即
 * `sha1(bundle).slice(0,12)`，与 `clientPath(id)` 指向的同一文件对应，
 * 复刻上游 webserver tapIndex + /plugins 路由的组合行为。
 */

import { app, BrowserWindow, Menu, Tray, nativeImage, safeStorage, shell } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLogger } from './logger.js'
import { resolveDataDirs } from './paths.js'
import { clampWindowState, type WindowState } from './window-state.js'
import { provisionDesktopProfile, startHost, type HostHandle } from './host-runtime.js'
import { registerDshProtocol, registerDshScheme } from './protocol.js'
import { registerIpcBridge } from './bridge/ipc.js'
import type { SafeStorageLike } from './credentials/safe-storage-provider.js'
import { toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'

declare global {
  // eslint-disable-next-line no-var -- 跨模块全局注入接缝，var 才能挂 globalThis
  /**
   * 桌面凭据插件的 OS 加密能力注入点：插件是随 profile 分发的纯 Node
   * 包，不得 import electron；主进程在 bootHost 前把 safeStorage 挂上。
   */
  var __dshDesktopSafeStorage: SafeStorageLike | undefined
}

/** 优雅关闭看门狗：dispose 超时后强退进程。 */
const SHUTDOWN_TIMEOUT_MS = 5000

// E2E 隔离接缝：环境变量覆盖 userData 必须在 resolveDataDirs 与单实例锁
// 之前生效；生产路径不设该变量，行为不变。
if (process.env.DSH_DESKTOP_USER_DATA) {
  app.setPath('userData', process.env.DSH_DESKTOP_USER_DATA)
}

const dirs = resolveDataDirs(app.getPath('userData'))
const log = createLogger(dirs.logsDir)

/** 上游 WebBootGraph 的桌面侧结构视角（wire 契约见 dsh-client-modules）。 */
interface BootGraphEntry {
  id: string
  url: string
  rev: string
  inject?: string[]
  immediately?: boolean
}
interface BootGraph {
  rev: string
  entries: BootGraphEntry[]
}

/** clientModules 服务（ClientModuleRegistry）的桌面侧结构视角。 */
interface ClientModules {
  graph(): BootGraph
  clientPath(id: string): string | undefined
}

let host: HostHandle | undefined
let win: BrowserWindow | undefined
let tray: Tray | undefined

/**
 * 取已启动 host 的 client 插件表服务。服务由 client-modules 插件在子
 * context 上 provide，但 cordis 服务解析走共享 store，根 ctx 可见；
 * 属性访问失败时回退显式 `get()`（二者同经 reflect 解析）。
 */
function getClientModules(): ClientModules | undefined {
  if (!host) return undefined
  const ctx = host.ctx as unknown as {
    clientModules?: ClientModules
    get?: (name: string) => unknown
  }
  return ctx.clientModules ?? (ctx.get?.('clientModules') as ClientModules | undefined)
}

/**
 * 组合 `window.__DSH_BOOT__`：直接返回 clientModules 服务的 composed
 * graph（rev = sha1(JSON(entries)).slice(0,12)，与上游 compose 逐字一致）。
 * host 未就绪时返回空 graph 并记日志——协议 handler 内 throw 会变成
 * 不可控的主进程异常，空 manifest 让渲染端以自身契约报错（可诊断）。
 */
function buildBootManifest(): BootGraph {
  const modules = getClientModules()
  if (!modules) {
    log.error('boot manifest requested without clientModules service')
    return { rev: '', entries: [] }
  }
  return modules.graph()
}

/**
 * 按 entry id 读取插件 client bundle（`exports["./client"]` 产物）。
 * 与 manifest 同源：路径来自同一 registry 的 clientPath，rev 即该文件的
 * sha1 短哈希，保证 entry.url 的 rev 与返回内容一致。
 * @param id - entry id（包名，可能含 scope 斜杠）。
 * @returns bundle 内容；未知 id 或文件不可读时 undefined（协议层 404）。
 */
function loadPluginClientBundle(id: string): Buffer | undefined {
  const path = getClientModules()?.clientPath(id)
  if (path === undefined) return undefined
  try {
    return readFileSync(path)
  } catch (e) {
    log.warn(`plugin bundle unreadable: ${id}: ${String(e)}`)
    return undefined
  }
}

function loadWindowState(): WindowState | undefined {
  try {
    return JSON.parse(readFileSync(dirs.windowStateFile, 'utf8')) as WindowState
  } catch {
    return undefined
  }
}

function saveWindowState(): void {
  if (!win || win.isDestroyed()) return
  try {
    writeFileSync(dirs.windowStateFile, JSON.stringify(win.getBounds()))
  } catch (e) {
    log.warn(`window state save failed: ${String(e)}`)
  }
}

/**
 * 随应用分发的 desktop profile 源目录：打包布局在 out/ 同级
 * （`../desktop-profile`），开发布局在项目根（`../../desktop-profile`）。
 */
function profileSourceDir(): string {
  const packaged = join(import.meta.dirname, '../desktop-profile')
  return existsSync(join(packaged, 'package.json')) ? packaged : join(import.meta.dirname, '../../desktop-profile')
}

/** provision profile + 启动插件树 + 装配 ipc 桥（ctx.apiProxy → fetch 载体）。 */
async function bootHost(): Promise<void> {
  // 凭据插件的 OS 加密能力注入：必须在 startHost（插件树挂载）之前。
  // Electron 的 safeStorage 结构与 SafeStorageLike 兼容（三个同名方法）。
  globalThis.__dshDesktopSafeStorage = safeStorage
  // 会话持久化根目录启动即存在：session-persistence 惰性写入，目录证据
  // 不应依赖是否已建会话（重启恢复断言的基础）。
  mkdirSync(dirs.sessionsRoot, { recursive: true })
  provisionDesktopProfile(dirs, profileSourceDir())
  host = await startHost(dirs, log.info)
  const ctx = host.ctx as { apiProxy?: unknown }
  if (!ctx.apiProxy) throw new Error('ctx.apiProxy missing — apiproxy plugin not active')
  registerIpcBridge({
    getContents: () => win?.webContents,
    fetch: toFetchHandler(ctx.apiProxy as never).fetch,
  })
  log.info('ipc bridge registered')
}

/** 启动失败的兜底页：展示错误与日志路径，重试重新走 dsh://app/。 */
function showErrorPage(msg: string): void {
  win?.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    `<body style="font-family:sans-serif;padding:40px"><h2>运行时错误</h2><pre>${msg}</pre>` +
    `<button onclick="location.href='dsh://app/'">重试</button><p>日志：${log.file}</p></body>`,
  ))
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    win?.show()
    win?.focus()
  })

  // registerSchemesAsPrivileged 必须在 app.whenReady() 之前。
  registerDshScheme()

  app.whenReady().then(async () => {
    app.setAboutPanelOptions({
      applicationName: 'DeepSeek Harness Desktop',
      applicationVersion: app.getVersion(),
    })
    registerDshProtocol(() => buildBootManifest() as unknown as Record<string, unknown>, loadPluginClientBundle)

    win = new BrowserWindow({
      ...clampWindowState(loadWindowState(), { width: 1280, height: 860 }),
      webPreferences: {
        preload: join(import.meta.dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    win.on('close', saveWindowState)
    win.webContents.setWindowOpenHandler(({ url }) => {
      void shell.openExternal(url)
      return { action: 'deny' }
    })

    tray = new Tray(nativeImage.createEmpty())
    tray.setToolTip('DeepSeek Harness Desktop')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示/隐藏', click: () => (win?.isVisible() ? win?.hide() : win?.show()) },
      { type: 'separator' },
      { label: '退出', click: () => { win?.destroy(); app.quit() } },
    ]))

    try {
      await bootHost()
      await win.loadURL('dsh://app/')
    } catch (e) {
      log.error(String(e))
      showErrorPage(String(e))
    }
    process.on('uncaughtException', (e) => {
      log.error(String(e?.stack ?? e))
      showErrorPage(String(e))
    })
  })

  async function shutdown(): Promise<void> {
    if (!host) return
    await Promise.race([host.dispose(), new Promise((r) => setTimeout(r, SHUTDOWN_TIMEOUT_MS))])
  }

  app.on('before-quit', (e) => {
    e.preventDefault()
    void shutdown().finally(() => app.exit(0))
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('activate', () => {
    win?.show()
  })
}
