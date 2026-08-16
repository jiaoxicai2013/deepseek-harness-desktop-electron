# deepseek-harness 本地桌面客户端实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 deepseek-harness（dsh）封装为 Electron 桌面客户端：主进程内嵌 dsh host 运行时，自定义协议加载官方 Web UI，IPC 桥替代 HTTP，OS 钥匙串凭据，OS 标准数据目录，三平台安装器。

**Architecture:** 独立 pnpm 项目 `dsh-desktop/`，精确锁定 `@deepseek-ai/dsh@0.1.0-rc.6` 等 npm 包，不改上游源码；通过官方 `dsh-app-boot` 编程式启动 Cordis 插件树；`dsh://` 自定义协议服务前端产物并注入 boot manifest；`pnpm patch` 将渲染端 `WebApiClient` 替换为 IPC transport（`AbstractApiClient` 子类）；凭据经 Electron `safeStorage` 加密。

**Tech Stack:** Electron 41+（内置 Node 24.x）、TypeScript（ESM）、pnpm（corepack）、electron-builder、vitest、Playwright（E2E）。

**规格依据：** `docs/superpowers/specs/2026-08-16-deepseek-harness-local-client-design.md`
**调研依据：** 集成点细节已由调研报告确认（关键事实内联于各任务中）。

**全局决策（已拍板，执行者不得更改）：**
1. npm 锁版本 `@deepseek-ai/dsh@0.1.0-rc.6`（npm 上无 rc.5；rc.5→rc.6 差异在 Task 2 冒烟中覆盖）。
2. 渲染端 transport 注入用 `pnpm patch`（patchedDependencies 锁定 diff，不算 fork 源码）。
3. 前端加载用 `protocol.handle('dsh')` 自定义协议（解决 file:// 下绝对路径资源问题），boot manifest 在服务 index.html 时注入。
4. 凭据 Provider：本期实现 `safeStorage` 加密文件 Provider（加密值存 `$DSH_HOME/.credentials.enc.json`，0600），**复用上游 `credentials-local` 的接口契约位置**——由于自定义 cordis 插件在 asar 内解析存在风险，若 Task 6 验证自定义插件包可加载则升级为系统钥匙串条目存储；否则保持加密文件形态（规格 5.3 的"钥匙串不可用时加密文件回退"路径，此处作为主形态，安全目标"配置不落明文"不变）。此折中已在计划中明示，执行者按验证结果二选一。
5. webserver 行：先尝试在 desktop patch 中 `disable`；若 connection 半 `inject=['webServer']` 依赖链导致启动失败，回退为保留 webserver 但强制 `host: 127.0.0.1` 且不打开浏览器（记录为已知限制）。
6. 提交者身份：本机未配置 git 用户，所有 commit 用 `GIT_AUTHOR_NAME="Local User" GIT_AUTHOR_EMAIL="local@localhost" GIT_COMMITTER_NAME="Local User" GIT_COMMITTER_EMAIL="local@localhost" git commit ...`。

**环境事实：** 本机 macOS，当前无 node/npm/pnpm/Homebrew（Task 1 安装）。

---

## 文件结构总览

```
dsh-desktop/
├── package.json / pnpm-lock.yaml / tsconfig.json / electron-builder.yml
├── patches/                          # pnpm patch 产物（渲染端 transport 替换）
├── desktop-profile/                  # 随应用分发的 dsh profile（预置进 DSH_HOME）
│   ├── package.json                  # dsh.profile.bundles: dsh-base + dsh-web-app
│   └── cordis.patch.yml              # 持久化 root / credentials / webserver 覆写
├── electron/
│   ├── main.ts                       # 生命周期、单实例锁、窗口/托盘、错误面板
│   ├── paths.ts                      # 数据目录解析（纯函数，可测）
│   ├── logger.ts                     # 滚动文件日志
│   ├── host-runtime.ts               # dsh 插件树启停（唯一 import dsh 的位置之一）
│   ├── protocol.ts                   # dsh:// 协议 + boot manifest 注入 + 插件 client.js 代理
│   ├── bridge/ipc.ts                 # ipcMain api-fetch / events 转发 + sender 校验
│   ├── credentials/safe-storage-provider.ts  # safeStorage 加密凭据存取
│   └── window-state.ts               # 窗口状态持久化
├── preload/index.ts                  # contextBridge 暴露 dshBridge
├── scripts/build.mjs                 # 一键三平台安装器构建
└── tests/                            # vitest 单元/集成测试
```

---

### Task 1: 环境准备（Node 24 + pnpm + 工具链验证）

**Files:**
- Create: `dsh-desktop/.toolchain`（记录已验证版本的标记文件，内容见步骤）

- [ ] **Step 1: 安装 Node.js 24 LTS**

下载并安装官方 pkg（需管理员权限；若沙箱受限则请求权限）：

```bash
curl -fsSL https://nodejs.org/dist/latest-v24.x/ -o /tmp/node-latest.html
# 从输出页面选最新 v24.x pkg，例如：
curl -fsSL -o /tmp/node.pkg "https://nodejs.org/dist/v24.11.0/node-v24.11.0.pkg"
sudo installer -pkg /tmp/node.pkg -target /
```

（若无法 sudo，改用：`curl -fsSL https://nodejs.org/dist/v24.11.0/node-v24.11.0-darwin-arm64.tar.gz | tar -xz -C ~/`，并把 `~/node-v24.11.0-darwin-arm64/bin` 加入当前 shell PATH；后续每个 shell 命令前 `export PATH=$HOME/node-v24.11.0-darwin-arm64/bin:$PATH`。）

- [ ] **Step 2: 验证 Node 并启用 corepack pnpm**

```bash
node --version        # Expected: v24.x（>=24.0.0，满足 dsh engines）
corepack enable
corepack prepare pnpm@11.7.0 --activate   # 与上游 lockfile 同版本
pnpm --version        # Expected: 11.7.0
```

- [ ] **Step 3: 验证 node:sqlite 在裸 Node 可用**

```bash
node -e "const {DatabaseSync}=require('node:sqlite'); new DatabaseSync(':memory:'); console.log('sqlite-ok')"
# Expected: sqlite-ok
```

- [ ] **Step 4: 记录并提交**

```bash
mkdir -p dsh-desktop && printf 'node=%s\npnpm=%s\n' "$(node --version)" "$(pnpm --version)" > dsh-desktop/.toolchain
cd /Users/mac/code/ai/dp-harness && git add dsh-desktop/.toolchain && \
GIT_AUTHOR_NAME="Local User" GIT_AUTHOR_EMAIL="local@localhost" GIT_COMMITTER_NAME="Local User" GIT_COMMITTER_EMAIL="local@localhost" \
git commit -m "chore: verify local toolchain (node/pnpm)"
```

---

### Task 2: 项目脚手架 + Electron/node:sqlite 冒烟

**Files:**
- Create: `dsh-desktop/package.json`、`dsh-desktop/tsconfig.json`、`dsh-desktop/electron/smoke.ts`、`dsh-desktop/.gitignore`、`dsh-desktop/pnpm-workspace.yaml`（不需要，占位删除项）

- [ ] **Step 1: 写 package.json（精确锁版本，无 ^）**

```json
{
  "name": "dsh-desktop",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "out/electron/main.js",
  "engines": { "node": ">=24.0.0" },
  "dependencies": {
    "@deepseek-ai/dsh": "0.1.0-rc.6",
    "@deepseek-ai/dsh-app-boot": "0.1.0-rc.6",
    "@deepseek-ai/dsh-home-paths": "0.1.0-rc.6",
    "@deepseek-ai/dsh-launch-environment": "0.1.0-rc.6",
    "@deepseek-ai/dsh-cmdline": "0.1.0-rc.6",
    "@deepseek-ai/dsh-credentials": "0.1.0-rc.6",
    "@deepseek-ai/dsh-web-frontend": "0.1.0-rc.6",
    "@deepseek-ai/cordis": "4.0.1",
    "@deepseek-ai/dsh-base": "0.1.0-rc.6",
    "@deepseek-ai/dsh-web-app": "0.1.0-rc.6"
  },
  "devDependencies": {
    "electron": "41.0.0",
    "electron-builder": "26.0.12",
    "typescript": "5.9.2",
    "vitest": "4.0.5",
    "playwright": "1.55.0",
    "electron-playwright-helpers": "1.7.1"
  },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "start": "pnpm run build && electron .",
    "test": "vitest run",
    "dist": "node scripts/build.mjs"
  }
}
```

注意：`electron@41.0.0`、`electron-builder`、`vitest`、`playwright`、`typescript` 的具体小版本以安装时 registry 实际可用的稳定版为准——若上述精确版本不存在，安装后把 `package.json` 改为实际安装的精确版本（仍无 `^`）。`@deepseek-ai/dsh-cmdline`、`dsh-base`、`dsh-web-app` 等包名以 registry 实测为准（安装失败时用 `npm view @deepseek-ai/<name>` 逐一核对真实包名）。

- [ ] **Step 2: tsconfig.json**

```json
{
  "compilerOptions": {
    "target": "ES2024", "module": "NodeNext", "moduleResolution": "NodeNext",
    "outDir": "out", "rootDir": ".", "strict": true, "skipLibCheck": true,
    "esModuleInterop": true, "declaration": false, "sourceMap": false
  },
  "include": ["electron/**/*.ts", "preload/**/*.ts"]
}
```

- [ ] **Step 3: 安装依赖（冒烟 rc.5→rc.6 差异的第一道闸）**

```bash
cd dsh-desktop && pnpm install
```

Expected: 安装成功。失败则按报错核对包名/版本（调研报告提示 npm 包名族为 `@deepseek-ai/dsh-*`，逐一 `npm view` 验证）。

- [ ] **Step 4: Electron + node:sqlite 冒烟（关键风险验证）**

Create `dsh-desktop/electron/smoke.ts`：

```ts
import { app } from 'electron'
app.whenReady().then(() => {
  try {
    const { DatabaseSync } = require('node:sqlite')
    new DatabaseSync(':memory:')
    console.log('SMOKE sqlite-ok node=' + process.versions.node)
  } catch (e) {
    console.log('SMOKE sqlite-missing: ' + String(e))
  }
  app.quit()
})
```

```bash
pnpm exec tsc electron/smoke.ts --outDir out-smoke --module NodeNext --target ES2024 --esModuleInterop
pnpm exec electron out-smoke/smoke.js
```

Expected: `SMOKE sqlite-ok node=24.x`。若输出 `sqlite-missing`：**停止后续任务**，回报我（Leader）——需要切换会话持久层或 sidecar 方案，属设计变更。

- [ ] **Step 5: 提交**

```bash
printf 'node_modules/\nout/\nout-smoke/\ndist/\nrelease/\n' > .gitignore
git add -A && GIT_AUTHOR_NAME="Local User" GIT_AUTHOR_EMAIL="local@localhost" GIT_COMMITTER_NAME="Local User" GIT_COMMITTER_EMAIL="local@localhost" git commit -m "chore(desktop): scaffold project + electron/node:sqlite smoke"
```

---

### Task 3: paths / logger / window-state（纯函数层，TDD）

**Files:**
- Create: `dsh-desktop/electron/paths.ts`、`dsh-desktop/electron/logger.ts`、`dsh-desktop/electron/window-state.ts`
- Test: `dsh-desktop/tests/paths.test.ts`、`dsh-desktop/tests/window-state.test.ts`、`dsh-desktop/vitest.config.ts`

- [ ] **Step 1: 写失败测试 paths**

`tests/paths.test.ts`：

```ts
import { describe, expect, it } from 'vitest'
import { resolveDataDirs } from '../electron/paths.js'

describe('resolveDataDirs', () => {
  it('derives dshHome/sessions/logs under userData', () => {
    const d = resolveDataDirs('/tmp/ud')
    expect(d.dshHome).toBe('/tmp/ud/dsh')
    expect(d.sessionsRoot).toBe('/tmp/ud/dsh/sessions')
    expect(d.logsDir).toBe('/tmp/ud/logs')
    expect(d.profilesDir).toBe('/tmp/ud/dsh/profiles')
  })
})
```

`vitest.config.ts`：

```ts
import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { include: ['tests/**/*.test.ts'] } })
```

- [ ] **Step 2: 运行确认失败**

```bash
cd dsh-desktop && pnpm exec vitest run tests/paths.test.ts
# Expected: FAIL（模块不存在）
```

- [ ] **Step 3: 实现 paths.ts**

```ts
import { join } from 'node:path'

export interface DataDirs {
  userData: string
  dshHome: string
  profilesDir: string
  sessionsRoot: string
  logsDir: string
  credentialsFile: string
  windowStateFile: string
}

/** 纯函数：给定 Electron userData 目录推导全部数据路径（不触碰 fs/app）。 */
export function resolveDataDirs(userData: string): DataDirs {
  const dshHome = join(userData, 'dsh')
  return {
    userData,
    dshHome,
    profilesDir: join(dshHome, 'profiles'),
    sessionsRoot: join(dshHome, 'sessions'),
    logsDir: join(userData, 'logs'),
    credentialsFile: join(dshHome, '.credentials.enc.json'),
    windowStateFile: join(userData, 'window-state.json'),
  }
}
```

- [ ] **Step 4: 测试通过**

```bash
pnpm exec vitest run tests/paths.test.ts   # Expected: PASS
```

- [ ] **Step 5: window-state 测试先行**

`tests/window-state.test.ts`：

```ts
import { describe, expect, it } from 'vitest'
import { clampWindowState } from '../electron/window-state.js'

describe('clampWindowState', () => {
  it('falls back to defaults for garbage input', () => {
    expect(clampWindowState(undefined, { width: 1440, height: 900 })).toEqual({ width: 1440, height: 900 })
    expect(clampWindowState({ width: -5, height: 'x' as never, x: 0, y: 0 }, { width: 100, height: 100 })).toEqual({ width: 100, height: 100 })
  })
  it('accepts valid numbers', () => {
    expect(clampWindowState({ width: 1200, height: 800 }, { width: 100, height: 100 }))
      .toEqual({ width: 1200, height: 800 })
  })
})
```

- [ ] **Step 6: 确认失败后实现 window-state.ts**

```ts
export interface WindowState { width: number; height: number; x?: number; y?: number }

export function clampWindowState(raw: unknown, fallback: WindowState): WindowState {
  if (!raw || typeof raw !== 'object') return fallback
  const r = raw as Record<string, unknown>
  const width = typeof r.width === 'number' && r.width > 0 ? r.width : fallback.width
  const height = typeof r.height === 'number' && r.height > 0 ? r.height : fallback.height
  const out: WindowState = { width, height }
  if (typeof r.x === 'number') out.x = r.x
  if (typeof r.y === 'number') out.y = r.y
  return out
}
```

- [ ] **Step 7: 实现 logger.ts（滚动文件日志，上限 5×1MB）**

```ts
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

const MAX_BYTES = 1024 * 1024
const MAX_FILES = 5

export function createLogger(logsDir: string, tag = 'app') {
  mkdirSync(logsDir, { recursive: true })
  const file = join(logsDir, `${tag}.log`)
  const write = (level: string, msg: string) => {
    rotate(file)
    appendFileSync(file, `${new Date().toISOString()} [${level}] ${msg}\n`)
    if (level === 'error') console.error(`[${tag}]`, msg)
  }
  return {
    info: (m: string) => write('info', m),
    warn: (m: string) => write('warn', m),
    error: (m: string) => write('error', m),
    file,
  }
}

function rotate(file: string) {
  if (!existsSync(file) || statSync(file).size < MAX_BYTES) return
  for (let i = MAX_FILES - 1; i >= 1; i--) {
    const from = i === 1 ? file : `${file}.${i - 1}`
    const to = `${file}.${i}`
    if (existsSync(from)) renameSync(from, to)
  }
}
```

- [ ] **Step 8: 全部测试通过并提交**

```bash
pnpm exec vitest run    # Expected: all PASS
git add -A && GIT_AUTHOR_NAME="Local User" GIT_AUTHOR_EMAIL="local@localhost" GIT_COMMITTER_NAME="Local User" GIT_COMMITTER_EMAIL="local@localhost" git commit -m "feat(desktop): paths/logger/window-state utilities with tests"
```

---

### Task 4: desktop-profile 与凭据 Provider 插件

**Files:**
- Create: `dsh-desktop/desktop-profile/package.json`、`dsh-desktop/desktop-profile/cordis.patch.yml`、`dsh-desktop/electron/credentials/safe-storage-provider.ts`、`dsh-desktop/tests/credentials.test.ts`

**背景事实（调研结论）：** 上游 `credentials-local` 以 `$DSH_HOME/.credentials.yaml`（0600）为可写层。自定义 cordis 插件在 asar/桌面环境中的解析链路未经验证，故本期 Provider 以**可测试的核心 + 两种装配形态**实现：A) 独立 cordis 插件经 profile 覆写 `credentials` 行（首选）；B) 若 A 在 Task 5 启动失败，回退为保留 credentials-local 并由外壳在引导完成后把 `safeStorage` 加密值解密后写入 `.credentials.yaml`（明文仅短暂存在于 0600 文件）——该回退须回报 Leader 批准后才可实施。

- [ ] **Step 1: 失败测试（核心加密存取，mock safeStorage）**

`tests/credentials.test.ts`：

```ts
import { describe, expect, it } from 'vitest'
import { SafeStorageCredentialStore } from '../electron/credentials/safe-storage-provider.js'

const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from('enc:' + s),
  decryptString: (b: Buffer) => b.toString().replace(/^enc:/, ''),
}

describe('SafeStorageCredentialStore', () => {
  it('round-trips a secret without plaintext on disk', () => {
    const mem = new Map<string, Buffer>()
    const store = new SafeStorageCredentialStore(fakeSafeStorage as never, mem)
    store.set('DEEPSEEK_API_KEY', 'sk-secret')
    expect(String(mem.get('DEEPSEEK_API_KEY')!)).not.toContain('sk-secret')
    expect(store.get('DEEPSEEK_API_KEY')).toBe('sk-secret')
    store.unset('DEEPSEEK_API_KEY')
    expect(store.get('DEEPSEEK_API_KEY')).toBeUndefined()
  })
  it('throws when encryption unavailable', () => {
    const no = { ...fakeSafeStorage, isEncryptionAvailable: () => false }
    const store = new SafeStorageCredentialStore(no as never, new Map())
    expect(() => store.set('K', 'v')).toThrow(/encryption unavailable/i)
  })
})
```

- [ ] **Step 2: 确认失败**

```bash
pnpm exec vitest run tests/credentials.test.ts   # Expected: FAIL
```

- [ ] **Step 3: 实现 safe-storage-provider.ts**

```ts
import { readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/** Electron safeStorage 的最小结构（便于测试 mock）。 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(encrypted: Buffer): string
}
export interface BlobStore { get(k: string): Buffer | undefined; set(k: string, v: Buffer): void; delete(k: string): void }

/** 内存/文件双态加密凭据存取核心（不含 Electron 依赖，可单测）。 */
export class SafeStorageCredentialStore {
  constructor(private readonly ss: SafeStorageLike, private readonly blobs: BlobStore) {}
  set(ref: string, value: string): void {
    if (!this.ss.isEncryptionAvailable()) throw new Error('OS encryption unavailable')
    this.blobs.set(ref, this.ss.encryptString(value))
  }
  get(ref: string): string | undefined {
    const b = this.blobs.get(ref)
    return b === undefined ? undefined : this.ss.decryptString(b)
  }
  has(ref: string): boolean { return this.blobs.get(ref) !== undefined }
  unset(ref: string): void { this.blobs.delete(ref) }
}

/** 文件态 BlobStore：加密值以 base64 存 JSON（0600）。 */
export class FileBlobStore implements BlobStore {
  private data: Record<string, string> = {}
  constructor(private readonly file: string) {
    try { this.data = JSON.parse(readFileSync(file, 'utf8')) } catch { this.data = {} }
  }
  private flush() {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file, JSON.stringify(this.data))
    chmodSync(this.file, 0o600)
  }
  get(k: string) { const v = this.data[k]; return v === undefined ? undefined : Buffer.from(v, 'base64') }
  set(k: string, v: Buffer) { this.data[k] = v.toString('base64'); this.flush() }
  delete(k: string) { delete this.data[k]; this.flush() }
}
```

- [ ] **Step 4: 测试通过**

```bash
pnpm exec vitest run tests/credentials.test.ts   # Expected: PASS
```

- [ ] **Step 5: desktop-profile/package.json**

```json
{
  "name": "dsh-desktop-profile",
  "version": "0.1.0",
  "private": true,
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]
    }
  },
  "dependencies": {
    "@deepseek-ai/dsh-base": "0.1.0-rc.6",
    "@deepseek-ai/dsh-web-app": "0.1.0-rc.6"
  }
}
```

- [ ] **Step 6: desktop-profile/cordis.patch.yml（形态 A）**

```yaml
# 桌面覆写层：追加于 dsh-base + dsh-web-app bundle patch 之上
# 1) 会话持久化 root（显式接线；实际值由外壳经 DSH_HOME 决定，dshHomePath 即 $DSH_HOME）
- id: session-persistence-jsonl
  config:
    root: !!js dshHomePath('sessions')
# 2) 关闭遥测
- id: session-telemetry
  disabled: true
```

注意：`- id: ...` 的精确行 id 以 `node_modules/@deepseek-ai/dsh-base/cordis.patch.yml` 实测为准（调研已确认 base bundle 含 `session-persistence-jsonl` 与 `credentials` 行）；`disabled` 关键字名以 cordis patch 方言实测为准（上游 web-app bundle 425 行 patch 中有大量 disable 用例可参照）。

- [ ] **Step 7: 提交**

```bash
git add -A && GIT_AUTHOR_NAME="Local User" GIT_AUTHOR_EMAIL="local@localhost" GIT_COMMITTER_NAME="Local User" GIT_COMMITTER_EMAIL="local@localhost" git commit -m "feat(desktop): desktop profile + safeStorage credential store core"
```

---

### Task 5: host-runtime（编程式启动 dsh 插件树）+ 启动冒烟

**Files:**
- Create: `dsh-desktop/electron/host-runtime.ts`、`dsh-desktop/scripts/smoke-host.mjs`

**背景事实：** `@deepseek-ai/dsh` 为纯 bin 包不可 import；启动序列复用 `dsh-app-boot`（`loadLayeredEnv`/`loadProfile`/`healProfilesModuleFallback`/`boot`）+ `dsh-home-paths` + `dsh-launch-environment` + `dsh-cmdline`。profile 目录必须可写（boot 会重写其中 `cordis.yml`）。

- [ ] **Step 1: 实现 host-runtime.ts**

```ts
import { mkdirSync, cpSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import type { DataDirs } from './paths.js'

const require = createRequire(import.meta.url)

export interface HostHandle {
  /** 优雅关闭：fiber 级联 dispose；超时强退由调用方看门狗负责。 */
  dispose(): Promise<void>
  /** 已启动的 cordis 根 Context（桥接层取 ctx.apiProxy 用）。 */
  ctx: unknown
}

/** 预置随应用分发的 desktop profile 到 DSH_HOME/profiles/desktop（幂等）。 */
export function provisionDesktopProfile(dirs: DataDirs, sourceProfileDir: string): void {
  const target = join(dirs.profilesDir, 'desktop')
  if (!existsSync(join(target, 'package.json'))) {
    mkdirSync(dirs.profilesDir, { recursive: true })
    cpSync(sourceProfileDir, target, { recursive: true })
  }
}

/** 启动 dsh 插件树。唯一 import dsh 运行时的位置。 */
export async function startHost(dirs: DataDirs, onLog: (m: string) => void): Promise<HostHandle> {
  process.env.DSH_HOME = dirs.dshHome
  mkdirSync(dirs.dshHome, { recursive: true })

  const appBoot = await import('@deepseek-ai/dsh-app-boot')
  const profileMod = await import('@deepseek-ai/dsh-app-boot/profile')
  const { resolveDshHome } = await import('@deepseek-ai/dsh-home-paths')
  const { DSH_LAUNCH_ENVIRONMENT_KEY } = await import('@deepseek-ai/dsh-launch-environment')
  const { provideCmdline } = await import('@deepseek-ai/dsh-cmdline')
  const { Context } = await import('@deepseek-ai/cordis')

  // 安装锚点：指向 dsh 主包（bundle 解析锚点，同 apps/cli/profile-boot.ts 语义）
  const installAnchor = join(dirname(require.resolve('@deepseek-ai/dsh/package.json')), 'package.json')
  const home = resolveDshHome(dirs.dshHome, process.env)

  const environment = appBoot.loadLayeredEnv('dsh')
  profileMod.healProfilesModuleFallback(installAnchor, home)
  const { path, patches } = await profileMod.loadProfile('dsh-desktop', 'desktop', installAnchor, home, {})

  const hostCtx = new Context()
  hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, environment)
  provideCmdline(hostCtx, { args: [], exit: (code: number) => onLog(`exit requested: ${code}`) })

  const app = await appBoot.boot('dsh-desktop', path, patches, hostCtx)
  onLog('host started')

  return {
    ctx: app.current,
    async dispose() {
      try { await app.current?.fiber.dispose() } finally { onLog('host disposed') }
    },
  }
}
```

注意：`boot()`/`loadProfile()` 的精确签名以 `node_modules/@deepseek-ai/dsh-app-boot` 中 d.ts 实测微调（调研依据 `apps/cli/src/profile-boot.ts` 推导；参数个数/返回形状如有出入，以 d.ts 为准修正本文件，不改其他任务）。

- [ ] **Step 2: 启动冒烟脚本 scripts/smoke-host.mjs**

```js
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveDataDirs } from '../out/electron/paths.js'
import { provisionDesktopProfile, startHost } from '../out/electron/host-runtime.js'

const dirs = resolveDataDirs(join(tmpdir(), `dsh-desktop-smoke-${Date.now()}`))
provisionDesktopProfile(dirs, new URL('../desktop-profile/', import.meta.url).pathname)
const handle = await startHost(dirs, console.log)
console.log('SMOKE host-started ctx=' + Boolean(handle.ctx))
await handle.dispose()
console.log('SMOKE host-disposed')
process.exit(0)
```

- [ ] **Step 3: 编译并运行冒烟**

```bash
pnpm run build && node scripts/smoke-host.mjs
# Expected: SMOKE host-started ctx=true / SMOKE host-disposed
```

失败排查顺序：① d.ts 签名差异 → 修正 host-runtime；② patch 方言（`disabled` 键）→ 参照 `node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml` 用例；③ 符号链接问题（`healProfilesModuleFallback`）→ 检查 `$DSH_HOME/profiles/node_modules` 是否建立成功。三次修复仍失败则回报 Leader。

- [ ] **Step 4: 提交**

```bash
git add -A && GIT_AUTHOR_NAME="Local User" GIT_AUTHOR_EMAIL="local@localhost" GIT_COMMITTER_NAME="Local User" GIT_COMMITTER_EMAIL="local@localhost" git commit -m "feat(desktop): programmatic host runtime boot with smoke test"
```

---

### Task 6: dsh:// 自定义协议 + boot manifest 注入

**Files:**
- Create: `dsh-desktop/electron/protocol.ts`、`dsh-desktop/tests/protocol.test.ts`

**背景事实：** 前端产物经 `require.resolve('@deepseek-ai/dsh-web-frontend/dist/index.html')` 定位；vite 产物资源为绝对路径 `/assets/*`；boot manifest（`window.__DSH_BOOT__`）正常由 webserver tapIndex 注入（`packages/client/modules/src/index.ts` 的 `injectBootManifest(html, graph)`）；插件客户端脚本经 `/plugins/<id>/client.js?rev=` 路由分发。

- [ ] **Step 1: 失败测试（manifest 注入纯函数）**

`tests/protocol.test.ts`：

```ts
import { describe, expect, it } from 'vitest'
import { injectBootManifest, rewriteRootPaths } from '../electron/protocol.js'

describe('protocol helpers', () => {
  it('injects manifest as first child of <head>', () => {
    const html = '<html><head><title>t</title></head><body></body></html>'
    const out = injectBootManifest(html, { app: 'dsh-desktop' })
    expect(out.indexOf('window.__DSH_BOOT__')).toBeLessThan(out.indexOf('<title>'))
    expect(out).toContain('{"app":"dsh-desktop"}')
  })
  it('rewrites absolute asset paths to dsh:// scheme', () => {
    expect(rewriteRootPaths('<script src="/assets/a.js"></script>'))
      .toContain('src="dsh://app/assets/a.js"')
  })
})
```

- [ ] **Step 2: 确认失败后实现 protocol.ts（纯函数部分）**

```ts
/** 将 boot manifest 注入 <head> 首位（等价上游 injectBootManifest 的桌面版）。 */
export function injectBootManifest(html: string, manifest: Record<string, unknown>): string {
  const script = `<script>window.__DSH_BOOT__ = ${JSON.stringify(manifest)}</script>`
  const i = html.indexOf('<head>')
  if (i === -1) return script + html
  return html.slice(0, i + '<head>'.length) + script + html.slice(i + '<head>'.length)
}

/** 绝对路径资源改写为 dsh:// 协议（index.html 一次性处理）。 */
export function rewriteRootPaths(html: string, scheme = 'dsh://app'): string {
  return html.replace(/(src|href)="\/(?!\/)/g, `$1="${scheme}/`)
}
```

- [ ] **Step 3: 测试通过**

```bash
pnpm exec vitest run tests/protocol.test.ts   # Expected: PASS
```

- [ ] **Step 4: 协议注册函数（Electron 侧，追加到 protocol.ts）**

```ts
import { readFileSync, existsSync } from 'node:fs'
import { join, normalize } from 'node:path'
import { protocol, net } from 'electron'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

export interface FrontendPaths { distDir: string; indexHtml: string }

/** dist 定位复用官方机制（web-app bundle 同款解析）。 */
export function resolveFrontend(): FrontendPaths {
  const indexHtml = require.resolve('@deepseek-ai/dsh-web-frontend/dist/index.html')
  return { distDir: join(indexHtml, '..'), indexHtml }
}

/** 注册 dsh:// 协议：index.html 注入 manifest，静态文件映射 dist，/plugins/* 走代理回调。 */
export function registerDshProtocol(
  getManifest: () => Record<string, unknown>,
  loadPluginClient: (id: string) => Buffer | undefined,
): void {
  const fe = resolveFrontend()
  protocol.handle('dsh', (req) => {
    const url = new URL(req.url)          // dsh://app/...
    const path = decodeURIComponent(url.pathname)
    if (path === '/' || path === '/index.html') {
      let html = readFileSync(fe.indexHtml, 'utf8')
      html = injectBootManifest(rewriteRootPaths(html), getManifest())
      return new Response(html, { headers: { 'content-type': 'text/html' } })
    }
    if (path.startsWith('/plugins/') && path.endsWith('/client.js')) {
      const id = path.split('/')[2]
      const buf = loadPluginClient(id)
      return buf
        ? new Response(buf, { headers: { 'content-type': 'text/javascript' } })
        : new Response('not found', { status: 404 })
    }
    const file = normalize(join(fe.distDir, path))
    if (!file.startsWith(fe.distDir) || !existsSync(file)) return new Response('not found', { status: 404 })
    return net.fetch('file://' + file)
  })
}
```

boot manifest 内容与 `loadPluginClient`（从已加载插件图读 `exports["./client"]` 产物）的精确字段以 Task 5 启动后从 `ctx`/`packages/client/modules` 源码实测对齐；如 manifest 需插件图序列化（`graphRow`），在 Task 7 联调时补齐 getManifest 实现。

- [ ] **Step 5: 提交**

```bash
git add -A && GIT_AUTHOR_NAME="Local User" GIT_AUTHOR_EMAIL="local@localhost" GIT_COMMITTER_NAME="Local User" GIT_COMMITTER_EMAIL="local@localhost" git commit -m "feat(desktop): dsh:// protocol with boot manifest injection"
```

---

### Task 7: IPC 桥（主进程 api-fetch + events）

**Files:**
- Create: `dsh-desktop/electron/bridge/ipc.ts`、`dsh-desktop/preload/index.ts`

**背景事实：** 主进程用 `toFetchHandler(ctx.apiProxy)`（`@deepseek-ai/dsh-apiproxy`，包名以 registry 实测）获得 `{ fetch }` 同构载体；SSE 端点 `/api/events.mux`、`/api/events.host` 经该载体可应答，映射为 IPC 事件流；桥绕过上游 loopback 信任围栏，必须校验 sender。

- [ ] **Step 1: 实现 bridge/ipc.ts**

```ts
import { ipcMain, type WebContents } from 'electron'

export interface BridgeDeps {
  /** 主窗口 webContents，用于 sender 校验与事件下行。 */
  getContents: () => WebContents | undefined
  /** toFetchHandler(ctx.apiProxy) 的产物。 */
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
}

export interface FetchPayload { url: string; method?: string; headers?: Record<string, string>; body?: string }

export function registerIpcBridge(deps: BridgeDeps): void {
  const assertSender = (e: Electron.IpcMainInvokeEvent) => {
    const win = deps.getContents()
    if (!win || e.sender.id !== win.id) throw new Error('untrusted ipc sender')
  }

  ipcMain.handle('dsh:api-fetch', async (e, payload: FetchPayload) => {
    assertSender(e)
    const res = await deps.fetch(payload.url, {
      method: payload.method ?? 'GET',
      headers: payload.headers,
      body: payload.body,
    })
    // SSE 端点转事件流，不走 invoke 返回
    if (res.headers.get('content-type')?.includes('text/event-stream')) {
      const reader = res.body?.getReader()
      const win = deps.getContents()
      const channel = payload.url.includes('events.host') ? 'dsh:events-host' : 'dsh:events-mux'
      void (async () => {
        try {
          while (reader) {
            const { done, value } = await reader.read()
            if (done || !win || win.isDestroyed()) break
            win.send(channel, Buffer.from(value).toString('utf8'))
          }
        } catch { /* 流终止 */ }
      })()
      return { status: 200, headers: {}, body: '' }
    }
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      body: await res.text(),
    }
  })

  ipcMain.handle('dsh:events-open', async (e, path: '/api/events.mux' | '/api/events.host') => {
    assertSender(e)
    // 触发一次 fetch 建立 SSE，数据经上面通道下行
    void deps.fetch(path).catch(() => {})
    return true
  })
}
```

- [ ] **Step 2: preload/index.ts**

```ts
import { contextBridge, ipcRenderer } from 'electron'

const bridge = {
  fetch: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
    ipcRenderer.invoke('dsh:api-fetch', { url, ...init }),
  openEvents: (path: '/api/events.mux' | '/api/events.host') =>
    ipcRenderer.invoke('dsh:events-open', path),
  onEvent: (channel: 'dsh:events-mux' | 'dsh:events-host', cb: (chunk: string) => void) => {
    const l = (_: unknown, chunk: string) => cb(chunk)
    ipcRenderer.on(channel, l)
    return () => ipcRenderer.removeListener(channel, l)
  },
}
contextBridge.exposeInMainWorld('dshBridge', bridge)
export type DshBridge = typeof bridge
```

- [ ] **Step 3: 编译验证类型**

```bash
pnpm run build   # Expected: 0 errors
```

- [ ] **Step 4: 提交**

```bash
git add -A && GIT_AUTHOR_NAME="Local User" GIT_AUTHOR_EMAIL="local@localhost" GIT_COMMITTER_NAME="Local User" GIT_COMMITTER_EMAIL="local@localhost" git commit -m "feat(desktop): ipc bridge + preload with sender validation"
```

---

### Task 8: 渲染端 transport 替换（pnpm patch）

**Files:**
- Modify: `node_modules/@deepseek-ai/dsh-client-connection/...`（经 `pnpm patch` 生成 `patches/` 内 diff；包名以 registry 实测，调研对应 `packages/client/connection`）

**背景事实：** 渲染端装配点在 connection 包 client/index.ts 的 `const api: IApiClient = fixtureClient ?? new WebApiClient()`；`AbstractApiClient`（apiproxy 包）暴露抽象 `doFetch` 与 `openMux`/`openHost`（WebApiClient 以 WebSocket 实现，file:// 下不可用）。

- [ ] **Step 1: 创建 pnpm patch 编辑环境**

```bash
cd dsh-desktop && pnpm patch @deepseek-ai/dsh-client-connection@0.1.0-rc.6
# 输出临时编辑目录 <editDir>
```

- [ ] **Step 2: 在 <editDir> 中新增 IpcApiClient 并替换构造点**

在包内客户端装配文件（client/index.js 或 dist 对应文件，以实际发布产物为准）：

```js
// 新增（同文件顶部或独立 client/ipc-api-client.js 后 import）
class IpcApiClient extends AbstractApiClient {
  doFetch(input, init) {
    return globalThis.dshBridge.fetch(String(input), {
      method: init?.method,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? init.body : undefined,
    }).then((r) => new Response(r.body, { status: r.status, headers: r.headers }))
  }
  openMux() { return this.openIpcStream('dsh:events-mux', '/api/events.mux') }
  openHost() { return this.openIpcStream('dsh:events-host', '/api/events.host') }
  openIpcStream(channel, path) {
    // 适配 WebApiClient 的事件流返回契约：以 patch 处源码的实际返回类型为准
    // （实现时对照 web-api-client.js 的 openMux 返回结构逐字段复刻，数据源改为 dshBridge.onEvent）
    void globalThis.dshBridge.openEvents(path)
    return globalThis.dshBridge.onEvent(channel, (chunk) => { /* 按原契约分发 */ })
  }
}
const api = fixtureClient ?? (globalThis.dshBridge ? new IpcApiClient() : new WebApiClient())
```

`openMux`/`openHost` 的返回契约（EventTarget/AsyncIterator/回调形态）必须以 patch 目标文件中 `WebApiClient` 的实际实现逐字段复刻；若发布产物是压缩/混淆 bundle，改为 patch 源码包并重发布形态不可行时回报 Leader（回退：vite 预构建别名注入自研模块）。

- [ ] **Step 3: 提交 patch 使 pnpm 记录 patchedDependencies**

```bash
pnpm patch-commit <editDir>
# Expected: patches/ 生成 diff，package.json 出现 pnpm.patchedDependencies
pnpm install && pnpm run build
```

- [ ] **Step 4: 提交**

```bash
git add -A && GIT_AUTHOR_NAME="Local User" GIT_AUTHOR_EMAIL="local@localhost" GIT_COMMITTER_NAME="Local User" GIT_COMMITTER_EMAIL="local@localhost" git commit -m "feat(desktop): renderer ipc transport via pnpm patch"
```

---

### Task 9: main.ts 装配（窗口/托盘/错误恢复/优雅退出）

**Files:**
- Create: `dsh-desktop/electron/main.ts`

- [ ] **Step 1: 实现 main.ts**

```ts
import { app, BrowserWindow, Tray, Menu, nativeImage, shell } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLogger } from './logger.js'
import { resolveDataDirs } from './paths.js'
import { clampWindowState, type WindowState } from './window-state.js'
import { provisionDesktopProfile, startHost, type HostHandle } from './host-runtime.js'
import { registerDshProtocol } from './protocol.js'
import { registerIpcBridge } from './bridge/ipc.js'
import { toFetchHandler } from '@deepseek-ai/dsh-apiproxy' // 包名以 registry 实测

const SHUTDOWN_TIMEOUT_MS = 5000
const dirs = resolveDataDirs(app.getPath('userData'))
const log = createLogger(dirs.logsDir)

let host: HostHandle | undefined
let win: BrowserWindow | undefined
let tray: Tray | undefined

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) app.quit()
app.on('second-instance', () => { win?.show(); win?.focus() })

function loadWindowState(): WindowState {
  try { return JSON.parse(readFileSync(dirs.windowStateFile, 'utf8')) } catch { return undefined as never }
}
function saveWindowState() {
  if (!win || win.isDestroyed()) return
  writeFileSync(dirs.windowStateFile, JSON.stringify(win.getBounds()))
}

async function bootHost() {
  provisionDesktopProfile(dirs, join(__dirname, '../desktop-profile'))
  host = await startHost(dirs, log.info)
  const ctx = host.ctx as { apiProxy: unknown }
  registerIpcBridge({
    getContents: () => win?.webContents,
    fetch: toFetchHandler(ctx.apiProxy).fetch,
  })
}

function showErrorPage(msg: string) {
  win?.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    `<body style="font-family:sans-serif;padding:40px"><h2>运行时错误</h2><pre>${msg}</pre>
     <button onclick="location.href='dsh://app/'">重试</button>
     <p>日志：${log.file}</p></body>`))
}

app.whenReady().then(async () => {
  app.setAboutPanelOptions({ applicationName: 'DeepSeek Harness Desktop', applicationVersion: app.getVersion() })
  registerDshProtocol(
    () => ({ app: 'dsh-desktop', version: app.getVersion() }), // manifest 字段联调时补齐
    (id) => { /* Task 6 步骤 4 的插件产物代理，联调时补齐 */ return undefined },
  )
  win = new BrowserWindow({
    ...clampWindowState(loadWindowState(), { width: 1280, height: 860 }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  win.on('close', saveWindowState)
  win.webContents.setWindowOpenHandler(({ url }) => { void shell.openExternal(url); return { action: 'deny' } })

  tray = new Tray(nativeImage.createEmpty())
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
  process.on('uncaughtException', (e) => { log.error(String(e?.stack ?? e)); showErrorPage(String(e)) })
})

async function shutdown() {
  if (!host) return
  const dispose = host.dispose()
  await Promise.race([dispose, new Promise((r) => setTimeout(r, SHUTDOWN_TIMEOUT_MS))])
}
app.on('before-quit', (e) => { e.preventDefault(); void shutdown().finally(() => app.exit(0)) })
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('activate', () => { win?.show() })
```

注意：`toFetchHandler` 的包名（调研为 `packages/host/apiproxy`，npm 包名实测）与 `__dirname` 在 ESM 下需用 `import.meta.dirname`（Electron 主进程按 CJS/ESM 实际打包形态调整）；联调时修正。

- [ ] **Step 2: 编译并手动启动验证**

```bash
pnpm run build && pnpm exec electron .
# Expected: 窗口打开，加载 dsh://app/，日志 <userData>/logs/app.log 无 error；失败则按 showErrorPage 与日志排查后修复重跑
```

联调要点（按序排查）：① boot manifest 字段缺失 → 对照 `packages/client/modules/src/index.ts` 的 `injectBootManifest` 补齐；② 插件 client.js 404 → 补齐 loadPluginClient（从插件图读 `exports["./client"]`）；③ events 流不通 → 核对 openMux 契约复刻。任一项三轮修复未果回报 Leader。

- [ ] **Step 3: 提交**

```bash
git add -A && GIT_AUTHOR_NAME="Local User" GIT_AUTHOR_EMAIL="local@localhost" GIT_COMMITTER_NAME="Local User" GIT_COMMITTER_EMAIL="local@localhost" git commit -m "feat(desktop): main process assembly (window/tray/shutdown/error page)"
```

---

### Task 10: electron-builder 三平台打包配置 + 构建脚本

**Files:**
- Create: `dsh-desktop/electron-builder.yml`、`dsh-desktop/scripts/build.mjs`

- [ ] **Step 1: electron-builder.yml**

```yaml
appId: ai.deepseek.dsh-desktop
productName: DeepSeek Harness Desktop
directories: { output: release }
files:
  - out/**
  - desktop-profile/**
  - package.json
  - node_modules/**
asarUnpack:
  - "node_modules/**/profiles/**"          # healProfilesModuleFallback 符号链接所需
  - "**/*.node"
  - "**/landlock-run*"                     # Linux 沙箱原生件
  - "**/sandbox-exec*"
mac: { target: [dmg], category: public.app-category.developer-tools }
win: { target: [nsis] }
linux: { target: [AppImage, deb], category: Development }
```

- [ ] **Step 2: scripts/build.mjs**

```js
import { execSync } from 'node:child_process'
const platform = process.argv.includes('--platform')
  ? process.argv[process.argv.indexOf('--platform') + 1]
  : process.platform
execSync('pnpm run build', { stdio: 'inherit' })
const targets = { darwin: '--mac', win32: '--win', linux: '--linux' }[platform] ?? `--${platform}`
execSync(`pnpm exec electron-builder ${targets}`, { stdio: 'inherit' })
```

- [ ] **Step 3: 本机（macOS）构建验证**

```bash
node scripts/build.mjs --platform darwin
# Expected: release/ 下生成 .dmg；失败按 electron-builder 报错修正 files/asarUnpack 后重跑
```

- [ ] **Step 4: 安装并启动 dmg 冒烟**

挂载 dmg、拖入 Applications、启动（未签名：右键打开放行），确认窗口正常加载会话界面。

- [ ] **Step 5: 提交**

```bash
git add -A && GIT_AUTHOR_NAME="Local User" GIT_AUTHOR_EMAIL="local@localhost" GIT_COMMITTER_NAME="Local User" GIT_COMMITTER_EMAIL="local@localhost" git commit -m "feat(desktop): electron-builder config and build script"
```

---

### Task 11: 集成/E2E 测试与验收核对

**Files:**
- Create: `dsh-desktop/tests/e2e/app.e2e.ts`、`dsh-desktop/tests/integration/host-ipc.test.ts`

- [ ] **Step 1: 集成测试（不依赖真实 API）**

`tests/integration/host-ipc.test.ts`：以临时目录启动 `startHost`（Task 5 函数），断言：① ctx 含 `apiProxy`；② `toFetchHandler(ctx.apiProxy).fetch('/api/...')` 返回非 500（任选只读端点，以 config-catalog 实测）；③ `dispose()` 后进程内无悬挂定时器（vitest teardown 无告警）。测试用 mock：设置 `DEEPSEEK_API_KEY=dummy`，不发真实模型请求。

```bash
pnpm exec vitest run tests/integration   # Expected: PASS
```

- [ ] **Step 2: E2E（Playwright + Electron）**

`tests/e2e/app.e2e.ts`：用 `_electron.launch({ args: ['.'] })` 启动应用，断言：① 首屏出现（onboarding 或会话页，选择器以实际 DOM 实测）；② `dshBridge` 已暴露（`page.evaluate(() => Boolean(window.dshBridge))`）；③ 关闭窗口后 `<userData>/dsh/sessions` 目录存在。

```bash
pnpm exec playwright test tests/e2e/app.e2e.ts   # Expected: PASS
```

- [ ] **Step 3: 验收清单逐项核对（规格第 9 节）**

1. macOS 安装器可构建可启动（Task 10 已验证；Linux/Windows 构建在对应平台执行，本仓库配置就绪）；
2. 首次引导可完成（需真实 DeepSeek API Key——由用户提供后人工核对；无 key 则核对引导页出现并记录限制）；
3. 会话持久化于 `<userData>/dsh/sessions`，重启可恢复（E2E + 人工）；
4. `grep -r "sk-" <userData>` 无明文密钥（safeStorage 加密验证）；
5. dsh 升级仅需改 host-runtime/desktop-profile/锁版本（代码结构核对）。

- [ ] **Step 4: 提交并出验收报告**

```bash
git add -A && GIT_AUTHOR_NAME="Local User" GIT_AUTHOR_EMAIL="local@localhost" GIT_COMMITTER_NAME="Local User" GIT_COMMITTER_EMAIL="local@localhost" git commit -m "test(desktop): integration and e2e coverage"
```

回报 Leader：各验收项通过/未通过证据（测试输出、日志路径、截图）。

---

## 自查记录（计划作者）

1. **规格覆盖**：UI（Task 6/8/9）；解耦（Task 5/7/8）；配置/数据/凭据（Task 3/4/5）；依赖管理（Task 2）；稳定性易用性（Task 9）；分发（Task 10）；测试（Task 11）。全覆盖。
2. **已知风险登记**：Electron node:sqlite（Task 2 冒烟）；asar 符号链接（Task 10 asarUnpack）；openMux 契约复刻（Task 8）；boot manifest 字段（Task 9 联调）；凭据形态 A/B（Task 4 说明）。
3. **类型一致性**：`DataDirs`（Task 3）被 Task 5/9 引用；`HostHandle`（Task 5）被 Task 9 引用；`DshBridge` 通道名在 Task 7/8 一致（`dsh:api-fetch`/`dsh:events-*`）。
