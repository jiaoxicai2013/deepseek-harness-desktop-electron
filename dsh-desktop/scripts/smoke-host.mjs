/**
 * host-runtime 启动冒烟：临时 DSH_HOME 下 provision desktop profile，
 * 编程式启动 dsh 插件树并优雅关闭。
 */
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { resolveDataDirs } from '../out/electron/paths.js'
import { provisionDesktopProfile, startHost } from '../out/electron/host-runtime.js'

const dirs = resolveDataDirs(join(tmpdir(), `dsh-desktop-smoke-${Date.now()}`))
provisionDesktopProfile(dirs, fileURLToPath(new URL('../desktop-profile/', import.meta.url)))
const handle = await startHost(dirs, console.log)
console.log('SMOKE host-started ctx=' + Boolean(handle.ctx))
await handle.dispose()
console.log('SMOKE host-disposed')
process.exit(0)
