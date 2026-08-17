/**
 * 桌面壳主进程装配：窗口 / 托盘 / 错误恢复 / 优雅退出。
 *
 * 启动序列：单实例锁 → `registerDshScheme()`（必须在 whenReady 前）→
 * 窗口与托盘 → `bootHost()`（provision profile + startHost + ipc 桥）→
 * `dsh://app/` 加载官方前端。任何一步失败落到壳层错误页
 * （`dsh://app/error`，与官方前端同源，preload 可用）：重试按钮重新请求
 * `dsh://app/`（manifest 按请求现算），重启按钮经 `dsh:restart-host`
 * 完整 shutdown + 重新 boot host 后再加载。
 *
 * boot manifest 与插件 bundle 同源：二者都取自已启动 host 的
 * `clientModules` 服务（上游 `@deepseek-ai/dsh-client-modules` 的
 * `ClientModuleRegistry`）——manifest 的 entry rev 即
 * `sha1(bundle).slice(0,12)`，与 `clientPath(id)` 指向的同一文件对应，
 * 复刻上游 webserver tapIndex + /plugins 路由的组合行为。
 */

import { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage, safeStorage, shell } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { createLogger } from './logger.js'
import { resolveDataDirs } from './paths.js'
import { clampWindowState, type WindowState } from './window-state.js'
import { provisionDesktopProfile, startHost, type HostHandle } from './host-runtime.js'
import { registerDshProtocol, registerDshScheme } from './protocol.js'
import { registerIpcBridge, type IpcBridgeHandle } from './bridge/ipc.js'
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
// dsh 插件树日志独立滚动文件（cordis logger exporter 重定向，见 host-runtime）。
const dshLog = createLogger(dirs.logsDir, 'dsh')
const require = createRequire(import.meta.url)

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

/**
 * connection 服务（HostConnectionService）的桌面侧最小结构视角。
 * 上游 d.ts 的 HostConnectionHandle 只暴露 rpc；createSharedFetchHandler
 * 是实现类的公开方法（编译产物 lib/index.js 同名同形），此处按结构面取用。
 * FetchHandler 契约：fetch(request: Request) → Promise<Response>。
 */
interface SharedFetchCapable {
  createSharedFetchHandler?(
    channel: '/api',
    fallback: { fetch(request: Request): Promise<Response> },
  ): { fetch(request: Request): Promise<Response> }
}

let host: HostHandle | undefined
let win: BrowserWindow | undefined
let tray: Tray | undefined
let bridge: IpcBridgeHandle | undefined
/** 退出流程一次性守卫：防 before-quit / restart 并发双重 dispose。 */
let shuttingDown = false
/** 最近一次 boot 失败信息：窗口重建时决定加载错误页还是应用页。 */
let lastBootError: string | undefined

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
    // 含最大化状态：恢复时先按 bounds 建窗再 maximize，双屏迁移不破。
    writeFileSync(dirs.windowStateFile, JSON.stringify({ ...win.getBounds(), isMaximized: win.isMaximized() }))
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

/** 已锁定 dsh 运行时版本（关于页展示用）：读安装锚点的 package.json。 */
function readDshRuntimeVersion(): string | undefined {
  try {
    return (require('@deepseek-ai/dsh/package.json') as { version?: string }).version
  } catch {
    return undefined
  }
}

/**
 * Linux 窗口图标：随包分发的 extraResources icon.png（electron-builder
 * `build/icon.png → Resources/icon.png`）。mac/win 图标由安装包自身
 * 承载（icns/ico），不走此路径；文件缺失（如开发态）静默回退默认图标。
 */
function linuxWindowIcon(): Electron.NativeImage | undefined {
  if (process.platform !== 'linux') return undefined
  const iconPath = join(process.resourcesPath, 'icon.png')
  return existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : undefined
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
  host = await startHost(dirs, log.info, (type, name, text) => {
    // dsh 插件树日志 → logs/dsh.log（同一滚动策略）。
    const line = `[${name}] ${text}`
    if (type === 'error') dshLog.error(line)
    else if (type === 'warn') dshLog.warn(line)
    else dshLog.info(line)
  })
  const ctx = host.ctx as unknown as {
    apiProxy?: unknown
    connection?: unknown
    credentials?: { constructor: { name: string } }
    get?: (name: string) => unknown
  }
  if (!ctx.apiProxy) throw new Error('ctx.apiProxy missing — apiproxy plugin not active')
  // 启动级凭据守卫：credentials 席位必须由桌面 safe-storage 插件持有。
  // 上游行 id 改名会让 patch 的 disable/insert 静默跳过、退回明文
  // provider——此处 fail loud 进错误页，绝不静默降级。
  let credentials: { constructor: { name: string } } | undefined
  try {
    credentials = ctx.credentials ?? (ctx.get?.('credentials') as typeof credentials)
  } catch {
    credentials = undefined
  }
  if (credentials?.constructor.name !== 'SafeStorageCredentialProvider') {
    throw new Error(
      `credentials seat not owned by desktop safe-storage provider (got `
      + `${credentials?.constructor.name ?? 'nothing'}) — profile patch skipped?`,
    )
  }
  // IPC 桥载体：apiProxy 直连只是 fallback——Typert Gateway 认领的端点
  // （pluginInventory/*、dynamicCordisRunner/* 等）挂在 connection 服务的
  // /api 拦截链上，绕过它这些端点全部 404。取共享 handler（apiProxy 作
  // fallback）交给桥；服务/方法缺失或抛错时回退原行为（existsSync 级守卫）。
  const apiProxyHandler = toFetchHandler(ctx.apiProxy as never)
  let bridgeFetch: typeof fetch = apiProxyHandler.fetch
  try {
    const connection = (ctx.connection ?? ctx.get?.('connection')) as SharedFetchCapable | undefined
    if (connection && typeof connection.createSharedFetchHandler === 'function') {
      const shared = connection.createSharedFetchHandler('/api', apiProxyHandler)
      // 上游 FetchHandler 只收 Request；桥的 fetch 契约是 (input, init)。
      bridgeFetch = (input, init) => shared.fetch(new Request(input as RequestInfo, init))
      log.info('ipc bridge: shared /api handler (connection interceptors + apiProxy fallback)')
    } else {
      log.warn('ipc bridge: connection service unavailable — apiProxy only (gateway endpoints 404)')
    }
  } catch (e) {
    log.warn(`ipc bridge: shared handler setup failed (${String(e)}) — apiProxy only`)
  }
  // 诊断增强：非 2xx 响应记一行（apiProxy 对未知端点静默 404，无日志不可诊）。
  const routedFetch = bridgeFetch
  bridge = registerIpcBridge({
    getContents: () => win?.webContents,
    fetch: async (input, init) => {
      const res = await routedFetch(input, init)
      if (!res.ok) {
        const urlText = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
        log.warn(`bridge non-2xx: ${String(res.status)} ${urlText}`)
      }
      return res
    },
  })
  log.info('ipc bridge registered')
}

/**
 * 启动失败的兜底页：dsh:// 同源错误页（preload 可用 → 重启按钮经
 * dshBridge.restartHost 走主进程）。消息经协议层 escapeHtml 注入，
 * 任意错误文本不能升级为脚本。
 */
function showErrorPage(msg: string): void {
  if (!win || win.isDestroyed()) return
  const params = new URLSearchParams({ m: msg, log: log.file })
  void win.loadURL(`dsh://app/error?${params.toString()}`)
    .catch(e => log.warn(`error page load failed: ${String(e)}`))
}

/** 主窗口创建（首次与 activate/second-instance 重建共用）。 */
function createWindow(): BrowserWindow {
  const state = clampWindowState(loadWindowState(), { width: 1280, height: 860 })
  const icon = linuxWindowIcon()
  const w = new BrowserWindow({
    ...state,
    ...(icon ? { icon } : {}),
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  if (state.isMaximized) w.maximize()
  win = w
  w.on('close', saveWindowState)
  // 窗口销毁：取消全部活动 SSE reader（A1 生命周期收口）。
  w.webContents.on('destroyed', () => bridge?.cancelAllEventStreams())
  w.webContents.setWindowOpenHandler(({ url }) => {
    // 外链协议白名单：仅 http/https/mailto 交给系统浏览器，其余静默拒绝。
    try {
      const proto = new URL(url).protocol
      if (proto === 'http:' || proto === 'https:' || proto === 'mailto:') void shell.openExternal(url)
    } catch {
      // 非法 URL：deny 且不外发。
    }
    return { action: 'deny' }
  })
  return w
}

/** 按当前 host 状态为新窗口加载正确页面。 */
function loadInitialPage(): void {
  if (host) {
    void win?.loadURL('dsh://app/').catch(e => showErrorPage(String(e)))
  } else if (lastBootError !== undefined) {
    showErrorPage(lastBootError)
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) {
      createWindow()
      loadInitialPage()
    } else {
      win.restore()
      win.show()
      win.focus()
    }
  })

  // registerSchemesAsPrivileged 必须在 app.whenReady() 之前。
  registerDshScheme()

  app.whenReady().then(async () => {
    // macOS 开发态 Dock 图标：electron . 运行时 bundle icns 不生效，指向
    // 源码树 build/icon.png；打包态由 bundle icns 自动生效，不重复设置。
    if (process.platform === 'darwin' && !app.isPackaged) {
      const devIconPath = join(import.meta.dirname, '../../build/icon.png')
      if (existsSync(devIconPath)) {
        const img = nativeImage.createFromPath(devIconPath)
        if (!img.isEmpty()) app.dock?.setIcon(img)
      }
    }
    const runtimeVersion = readDshRuntimeVersion()
    app.setAboutPanelOptions({
      applicationName: 'DeepSeek Harness Desktop',
      applicationVersion: app.getVersion(),
      ...(runtimeVersion ? { copyright: `runtime: dsh ${runtimeVersion}` } : {}),
    })
    registerDshProtocol(() => buildBootManifest() as unknown as Record<string, unknown>, loadPluginClientBundle)

    const mainWindow = createWindow()

    // 一键重启运行时（错误页按钮）：完整 shutdown → 重置守卫 → 重新
    // boot → 重载应用页；boot 失败保持错误页并回传原因给渲染端。
    // sender 校验与桥同款：仅主窗口 webContents 可触发。
    ipcMain.handle('dsh:restart-host', async (e) => {
      if (!win || win.isDestroyed() || e.sender.id !== win.webContents.id) {
        throw new Error('untrusted ipc sender')
      }
      bridge?.cancelAllEventStreams()
      await shutdown()
      host = undefined
      shuttingDown = false
      try {
        await bootHost()
        lastBootError = undefined
        await win?.loadURL('dsh://app/')
      } catch (err) {
        log.error(String(err))
        lastBootError = String(err)
        showErrorPage(lastBootError)
        throw err
      }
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
      lastBootError = undefined
      await mainWindow.loadURL('dsh://app/')
    } catch (e) {
      log.error(String(e))
      lastBootError = String(e)
      showErrorPage(lastBootError)
    }
    process.on('uncaughtException', (e) => {
      log.error(String(e?.stack ?? e))
      showErrorPage(String(e))
    })
  })

  async function shutdown(): Promise<void> {
    // 一次性守卫：before-quit / restart / 托盘退出并发只 dispose 一次。
    if (!host || shuttingDown) return
    shuttingDown = true
    const h = host
    // 看门狗 race；dispose 的迟到 rejection 一律吞掉（防未处理 rejection）。
    await Promise.race([
      Promise.resolve(h.dispose()).catch(() => {}),
      new Promise((r) => setTimeout(r, SHUTDOWN_TIMEOUT_MS)),
    ])
  }

  app.on('before-quit', (e) => {
    e.preventDefault()
    void shutdown().finally(() => app.exit(0))
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('activate', () => {
    // macOS 语义：dock 点击时窗口已销毁则重建（而非只 show）。
    if (!win || win.isDestroyed()) {
      createWindow()
      loadInitialPage()
    } else {
      win.show()
    }
  })
}
