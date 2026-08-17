/**
 * 桌面端 host runtime：编程式启动 dsh 插件树。
 *
 * 这是整个桌面应用中唯一 import dsh 运行时的位置。启动序列以上游
 * `apps/cli/src/profile-boot.ts` 为行为基准：heal 模块回退目录 → 加载
 * profile（bundle 层 + 用户 patch 层）→ 重写空根配置 → `boot()` 在
 * prepare 阶段提供 launch environment 与 cmdline，然后挂载整棵树。
 *
 * ESM 项目无全局 require，`createRequire` 仅用于解析 dsh 包的
 * package.json 作为 bundle 解析锚点。
 */

import { cpSync, existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { Logger, type Context } from '@deepseek-ai/cordis'
import type { DataDirs } from './paths.js'

const require = createRequire(import.meta.url)

/** 上游 prepareProfile 写入的空根配置：整棵树全部由 patch 层组合而来。 */
const PROFILE_ROOT_FILENAME = 'cordis.yml'
const PROFILE_ROOT_CONFIG = `# dsh profile root — an empty entry list. The tree is composed as patches:
# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
[]
`

export interface HostHandle {
  /** 优雅关闭：fiber 级联 dispose；超时强退由调用方看门狗负责。 */
  dispose(): Promise<void>
  /** 已启动的 cordis 根 Context（桥接层取 ctx.apiProxy 用）。 */
  ctx: Context
}

/** dsh 插件树日志重定向的 sink（cordis logger 消息已格式化）。 */
export type DshLogSink = (type: 'error' | 'info' | 'warn' | 'debug', name: string, text: string) => void

/**
 * 预置随应用分发的 desktop profile 到 DSH_HOME/profiles/desktop。
 *
 * 每次启动全量重同步源目录（cpSync 覆写）：profile 内容归应用所有——
 * 用户自定义层是 $DSH_HOME/cordis.patch.yml（home 层），不受影响——
 * 升级后的新文件（如 plugins/ 下的桌面插件）与 patch 行才能落到既有
 * 安装上。target 侧的 node_modules 不在源目录中，不会被触碰。
 * 随后确保桌面插件在 profile 的 node_modules 里可解析（见 ensureProfilePluginLink）。
 */
export function provisionDesktopProfile(dirs: DataDirs, sourceProfileDir: string): void {
  const target = join(dirs.profilesDir, 'desktop')
  mkdirSync(dirs.profilesDir, { recursive: true })
  cpSync(sourceProfileDir, target, { recursive: true })
  ensureProfilePluginLink(target)
}

/** 随 profile 分发的桌面插件（目录名 → 包名）：profile 本地依赖的唯一分发通道。 */
const PROFILE_PLUGINS: ReadonlyArray<readonly [dir: string, name: string]> = [
  ['credentials-safe-storage', 'dsh-desktop-credentials-safe-storage'],
]

/**
 * 在 profile 目录的 node_modules 里为每个随包分发的桌面插件建符号链接
 * （幂等，每次启动自愈）。Loader 以 profile 目录为 baseUrl 解析插件包名，
 * Node 的 node_modules 查找先命中这里、再上溯 healProfilesModuleFallback
 * 维护的 $DSH_HOME/profiles/node_modules 回退目录；因此不需要在运行时跑
 * pnpm install（离线可用，无失败分支）。链接用相对目标，DSH_HOME 迁移不破。
 * 插件的传递依赖（cordis、dsh-credentials、schemastery 等）经上溯的回退
 * 目录解析——那里是安装树依赖闭包的符号链接集，与 host 同一份 realpath。
 */
export function ensureProfilePluginLink(profileDir: string): void {
  for (const [pluginDir, packageName] of PROFILE_PLUGINS) {
    const pluginSource = join(profileDir, 'plugins', pluginDir)
    if (!existsSync(join(pluginSource, 'package.json'))) continue
    const modulesDir = join(profileDir, 'node_modules')
    mkdirSync(modulesDir, { recursive: true })
    const link = join(modulesDir, packageName)
    const relativeTarget = join('..', 'plugins', pluginDir)
    let stat: import('node:fs').Stats | undefined
    try {
      stat = lstatSync(link)
    } catch {
      stat = undefined
    }
    if (stat !== undefined) {
      if (stat.isSymbolicLink()) {
        if (readlinkSync(link) === relativeTarget) continue
        rmSync(link)
      } else {
        // 实体目录/文件占位（如历史残留）：换成受管符号链接。
        rmSync(link, { recursive: true, force: true })
      }
    }
    symlinkSync(relativeTarget, link, 'junction')
  }
}

/** dsh-app-boot 的类型视角（运行时在 startHost 内动态导入）。 */
type AppBoot = typeof import('@deepseek-ai/dsh-app-boot')

/**
 * 镜像 CLI 的 shipped preset root 注入（apps/cli/src/profile-boot.ts 的
 * SHIPPED_PRESET_ROOT overlay）：随包分发的预设根只有宿主自己能解析，
 * 必须以 id 定向 overlay 追加；可写根在 dsh-agent-presets 自身，缺失时
 * 仅丢 shipped 预设。行 id / config 键 / roots 形状与 CLI 逐字一致。
 * @param appBoot - dsh-app-boot 动态导入产物（composeEntries 取行索引）。
 * @param patches - 已组合的 patch 栈（就地追加 overlay）。
 * @param onLog - 跳过原因诊断行。
 */
function appendShippedPresetOverlay(
  appBoot: AppBoot,
  patches: Parameters<AppBoot['composeEntries']>[0][number],
  onLog: (m: string) => void,
): void {
  const rows = new Map<string, { config?: unknown }>()
  for (const row of appBoot.composeEntries([patches])) {
    if (typeof row.id === 'string') rows.set(row.id, row)
  }
  const existing = rows.get('agent-presets')
  if (existing === undefined) return
  let presetRoot: string
  try {
    presetRoot = join(dirname(require.resolve('@deepseek-ai/dsh/package.json')), 'config', 'agent-presets')
  } catch (e) {
    onLog(`shipped preset root skipped: @deepseek-ai/dsh unresolvable (${String(e)})`)
    return
  }
  if (!existsSync(presetRoot)) {
    onLog(`shipped preset root skipped: ${presetRoot} not found`)
    return
  }
  patches.push({
    id: 'agent-presets',
    config: {
      ...(existing.config ?? {}) as Record<string, unknown>,
      roots: [{ path: presetRoot, trust: 'system' }],
    },
  })
}

/**
 * 启动 dsh 插件树。
 *
 * 前置契约：桌面凭据插件经 `globalThis.__dshDesktopSafeStorage` 获取 OS
 * 加密能力（由主进程在调用前注入 Electron safeStorage；插件本体不得
 * import electron）。本函数不新增任何 dsh 之外的接线，注入点在调用方。
 * @param dirs - 桌面端数据目录（dshHome 作为 $DSH_HOME）。
 * @param onLog - 启动/关闭诊断行输出。
 * @param dshLogSink - 插件树日志重定向（cordis logger exporter 接缝）；
 * 省略时插件树日志仅进 cordis 内置环形缓冲。
 * @returns 已 settle 的根 Context 与 dispose 句柄。
 */
export async function startHost(dirs: DataDirs, onLog: (m: string) => void, dshLogSink?: DshLogSink): Promise<HostHandle> {
  process.env.DSH_HOME = dirs.dshHome
  mkdirSync(dirs.dshHome, { recursive: true })

  // dsh-app-boot 主入口同时导出 profile 子模块的全部 API（发布的 exports
  // 映射没有 `./profile` 子路径）。
  const appBoot = await import('@deepseek-ai/dsh-app-boot')
  const { resolveDshHome } = await import('@deepseek-ai/dsh-home-paths')
  const { DSH_LAUNCH_ENVIRONMENT_KEY } = await import('@deepseek-ai/dsh-launch-environment')
  const { provideCmdline } = await import('@deepseek-ai/dsh-cmdline')

  // 上游 INSTALL_ANCHOR 语义：dsh 安装自身的 package.json，作为 bundle
  // 解析的第一锚点与模块回退闭包的 BFS 起点。
  const installAnchor = require.resolve('@deepseek-ai/dsh/package.json')
  const home = resolveDshHome(dirs.dshHome, process.env)

  const environment = appBoot.loadLayeredEnv('dsh-desktop')
  appBoot.healProfilesModuleFallback(installAnchor, home)
  const profile = appBoot.loadProfile('dsh-desktop', 'desktop', installAnchor, home)

  // boot 会重写根配置；根必须始终是空列表，否则 Loader 的树回写会把
  // 组合出的行烘焙进文件，下次启动重复插入每个 bundle 行。
  const rootConfig = join(profile.dir, PROFILE_ROOT_FILENAME)
  writeFileSync(rootConfig, PROFILE_ROOT_CONFIG)

  const homePatches = appBoot.loadOptionalPatches('dsh-desktop', join(home, appBoot.PROFILE_PATCH_FILENAME)) ?? []
  const patches = structuredClone([
    ...profile.layers.flatMap(layer => layer.patches),
    ...profile.patches,
    ...homePatches,
  ])
  // shipped 预设根 overlay（镜像 CLI）：守卫内置，缺失仅 warn 不阻断启动。
  appendShippedPresetOverlay(appBoot, patches, onLog)

  // fail-loud：晚到的插件 init rejection 变成带标签的致命错误。
  const holder: { current?: Context } = {}
  const uninstallFailLoud = appBoot.installFailLoud('dsh-desktop', process, async () => {
    await holder.current?.fiber.dispose()
  })

  const ctx = await appBoot.boot('dsh-desktop', rootConfig, patches, (hostCtx) => {
    holder.current = hostCtx
    // 任何配置树条目挂载之前：所有启动期环境值从同一不可变快照解析。
    hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, environment)
    // 嵌入式宿主没有命令行：空参数列表 + 有界退出请求。
    provideCmdline(hostCtx, {
      args: [],
      exit: code => onLog(`exit requested: ${code}`),
    })
    // dsh 插件树日志重定向：cordis logger 的 exporter 接缝（随根 fiber
    // 级联 dispose）。levels.default=3 放行全部严重度（默认阈值 1 会
    // 丢掉 warn/debug）；格式化用 Logger.format 无色配置，日志文件无 ANSI。
    if (dshLogSink !== undefined) {
      const sink = dshLogSink
      hostCtx.logger.exporter({
        colors: 0,
        levels: { default: 3 },
        export: (message) => {
          try {
            sink(message.type, message.name, Logger.format({ colors: 0, export: () => {} }, message))
          } catch {
            // 日志重定向永远不得破坏插件树运行。
          }
        },
      })
    }
  })
  holder.current = ctx
  onLog('host started')

  return {
    ctx,
    async dispose() {
      try {
        await ctx.fiber.dispose()
      } finally {
        uninstallFailLoud()
        onLog('host disposed')
      }
    },
  }
}
