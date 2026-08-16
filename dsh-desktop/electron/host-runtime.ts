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

import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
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

/** 预置随应用分发的 desktop profile 到 DSH_HOME/profiles/desktop（幂等）。 */
export function provisionDesktopProfile(dirs: DataDirs, sourceProfileDir: string): void {
  const target = join(dirs.profilesDir, 'desktop')
  if (!existsSync(join(target, 'package.json'))) {
    mkdirSync(dirs.profilesDir, { recursive: true })
    cpSync(sourceProfileDir, target, { recursive: true })
  }
}

/**
 * 启动 dsh 插件树。
 * @param dirs - 桌面端数据目录（dshHome 作为 $DSH_HOME）。
 * @param onLog - 启动/关闭诊断行输出。
 * @returns 已 settle 的根 Context 与 dispose 句柄。
 */
export async function startHost(dirs: DataDirs, onLog: (m: string) => void): Promise<HostHandle> {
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
