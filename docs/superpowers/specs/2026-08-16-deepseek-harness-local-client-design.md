# deepseek-harness 本地客户端封装设计

- 日期：2026-08-16
- 状态：已获用户批准
- 上游项目：https://github.com/deepseek-ai/deepseek-harness（`dsh`，v0.1.0-rc.5，MIT，developer preview）
- 本地克隆：`/Users/mac/code/ai/dp-harness/deepseek-harness`（调研用途，不作为实现基础）

## 1. 背景与目标

deepseek-harness（`dsh`）是 TypeScript/Node.js 的编码 Agent 运行时（Agent Harness），基于 vendored Cordis 元框架的插件化架构，自带薄 CLI 启动器与本地 Web UI（React，`127.0.0.1:3080`）。上游架构已有 host/client 双构建面分层，且 `docs/subsystems/web-server.md` 明确预留 Electron 桌面形态（`file://` 加载前端 + IPC 桥替代 HTTP 服务器）。

本项目目标：将 dsh 重构封装为一个**本地桌面客户端应用**，满足：

1. 清晰的本地用户界面（桌面 GUI）；
2. 核心业务逻辑与 UI 的解耦；
3. 本地配置、数据存储与依赖管理；
4. 本地环境下的稳定运行与易用性。

**非目标（YAGNI）**：不新增业务功能与新 UI 页面；不 fork/修改上游源码；不接入自动更新服务与代码签名（预留钩子）；不暴露任何网络服务面。

## 2. 已确认的关键决策

| 决策点 | 结论 |
|---|---|
| UI 形态 | Electron 桌面应用，主进程内嵌 dsh host 运行时（官方预留的 file:// + IPC 路径） |
| 目标平台 | macOS + Linux + Windows 三平台 |
| 上游策略 | npm 依赖精确锁版本，不改上游源码，通过官方 profile/patch 组合机制定制 |
| 凭据存储 | OS 系统钥匙串（Electron `safeStorage`：Keychain / DPAPI / libsecret），配置不落明文 |
| 功能范围 | 纯封装 + 易用性（启动引导、托盘、日志、崩溃恢复），不做新功能开发 |
| 数据目录 | OS 标准应用数据目录（与 CLI 用户的 `~/.dsh` 隔离） |
| 分发方式 | 本地构建三平台安装器（dmg / NSIS / AppImage+deb），不接自动更新 |

## 3. 总体架构

新建独立子目录 `dsh-desktop/`（pnpm 项目），与上游源码零耦合：

```
dsh-desktop/
├── electron/                  # 主进程（host 面）
│   ├── main.ts                # 应用生命周期、单实例锁、窗口/托盘管理
│   ├── host-runtime.ts        # 启动锁定版本 @deepseek-ai/dsh 的 Cordis 插件树
│   ├── paths.ts               # OS 标准数据目录解析（DSH_HOME、会话 root、日志）
│   ├── bridge/ipc.ts          # IPC 桥：转发渲染进程 RPC 调用至 dsh host（替代 HTTP）
│   └── credentials/keychain-provider.ts  # 钥匙串 CredentialProvider
├── desktop-profile/           # 桌面定制层：profile/bundle/patch YAML
├── preload/                   # contextBridge 暴露 RPC 面（contextIsolation 开）
├── renderer/                  # 官方 Web UI 构建产物（file:// 直读，不自研 UI）
├── scripts/build.mjs          # 一键构建三平台安装器
├── electron-builder.yml       # 打包配置
└── package.json               # 精确锁定 dsh 与 Electron 版本
```

### 3.1 集成架构（方案 A：主进程内嵌）

- Electron 主进程直接启动 dsh Cordis 插件树（`host-runtime.ts` 为唯一启动入口）；
- 渲染进程经 `file://` 加载官方 Web UI 构建产物；
- IPC 桥替代上游 HTTP 服务器，**零网络面**（无端口、无鉴权负担）；
- dsh 崩溃由外壳层捕获，展示错误页并支持一键重启运行时。

选择理由：贴合上游官方预留桌面形态；功能面完整；无端口暴露。Node 版本约束（dsh 要求 `^22.19 || >=24`）通过选用内置 Node ≥22.19 的 Electron 稳定线满足，实施时实测验证。

## 4. UI 与核心逻辑解耦（桥接层）

尊重上游 host/client 双面边界，客户端只做**传输层替换**：

1. **渲染进程不感知运行时**：Web UI 原本经 `/api` 调 Typert RPC 网关；`PreloadBridge`（`contextBridge` 暴露，`nodeIntegration` 关）将 UI 的 fetch/RPC 调用经 `ipcMain`/`ipcRenderer` invoke 转发至主进程内 dsh host。
2. **业务逻辑全部留在 dsh 插件树**：Agent 循环、工具执行、会话持久化不复制不重写；桌面端仅以注入插件方式（钥匙串 Provider、持久化配置）影响行为。
3. **契约对齐**：Typert 网关构建期生成 Host/Client 类型契约，桥接层按生成契约实现转发，保证接口零漂移。
4. **上游版本隔离**：对 dsh 包的所有 import 收敛在 `electron/host-runtime.ts` 与 `desktop-profile/` 两处；上游破坏性变更时仅改这两处。

三者各自独立可替换：UI（官方 Web 前端产物）/ 桥接（preload + IPC）/ 核心逻辑（dsh 插件树）。

## 5. 配置、数据存储与凭据

### 5.1 目录规划（`paths.ts` 统一解析）

| 内容 | 位置 |
|---|---|
| 配置根（`DSH_HOME`） | macOS `~/Library/Application Support/dsh-desktop`；Windows `%APPDATA%/dsh-desktop`；Linux `~/.local/share/dsh-desktop` |
| 会话日志 | 数据目录 `sessions/`（JSONL 持久化 root 显式接线），保留上游 `--<cwd>--/<id>/` 布局 |
| 应用日志 | 数据目录 `logs/`，按大小滚动 |

### 5.2 配置来源与优先级

出厂 desktop profile（随应用分发，只读）→ `settings.yaml` 用户设置（支持外部编辑热发布）→ 应用内设置页（官方 Web UI 自带）。用户无需手改文件即可完成首次配置。

### 5.3 凭据

- 首次启动引导（复用官方 onboarding 流）收集 DeepSeek API Key；
- 经 `safeStorage` 加密写入系统钥匙串；桌面 CredentialProvider 每次请求实时解析；
- 配置中永不落明文密钥；钥匙串不可用（如无头 Linux）回退到加密文件并明确提示。

### 5.4 日志

应用自身日志（启动、桥接错误）与 dsh 内部日志（经上游 logger 重定向）统一写入 `logs/`，便于诊断。

## 6. 依赖管理与打包分发

1. **依赖策略**：独立 pnpm 项目；`@deepseek-ai/dsh` 及相关包以精确版本锁定（无 `^`），`pnpm-lock.yaml` 入库；Electron 选内置 Node ≥22.19 的稳定线（实施时实测兼容）。
2. **打包规则**：electron-builder；dsh 及 workspace 依赖经 `files`/`asarUnpack` 纳入 asar；原生/可执行件（`landlock-run`、macOS sandbox-exec 脚本等）按 `asarUnpack` 解包保持可执行权限；按目标平台裁剪 `optionalDependencies` 平台件。
3. **安装器**：macOS `.dmg`、Windows NSIS `.exe`、Linux `AppImage` + `.deb`；`scripts/build.mjs --platform` 一键产出。代码签名与公证不在本期（构建配置预留钩子）；未签名安装器首次运行放行步骤写入安装说明。
4. **版本治理**：应用版本与 dsh 版本解耦，关于页同时展示；`CHANGELOG.md` 记录每次 dsh bump 影响面。

## 7. 稳定性与易用性

- **单实例锁**：二次启动聚焦已有窗口。
- **优雅退出**：flush 会话日志、撤销插件副作用后关闭。
- **运行时容错**：host 异常捕获 → 错误页 + 一键重启运行时（不杀应用）；未捕获异常落 `logs/` 并弹诊断面板（附日志路径）。
- **易用性**：复用官方 onboarding；托盘图标（显示/隐藏、退出）；窗口状态持久化；冷启动 ≤5 秒进入可用界面。

## 8. 测试策略

| 层 | 工具 | 覆盖 |
|---|---|---|
| 单元 | vitest | 桥接层序列化/转发、paths 解析、钥匙串 Provider 加密与回退 |
| 集成 | vitest + mock 模型适配器 | dsh 插件树 + IPC 桥全链路（发消息→工具调用→会话持久化），不依赖真实 API |
| E2E | Playwright + Electron | 首次引导、会话收发、设置修改、退出重启数据保留 |
| 手动清单 | — | 三平台安装器安装/首次启动/钥匙串写入核对 |

## 9. 验收标准

1. 三平台均可构建出安装器并安装启动；
2. 首次引导完成后即可正常对话（需真实 API Key 或 mock）；
3. 会话持久化于应用数据目录，退出重启后历史会话可恢复；
4. API Key 不以明文出现在任何配置文件/目录中；
5. 上游 dsh 版本升级仅需修改 `host-runtime.ts` / `desktop-profile/` 与锁版本，无需触碰桥接层与渲染产物。

## 10. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 上游 v0.1 API 不稳定（官方明示破坏性变更） | 精确锁版本 + 薄适配层隔离；CHANGELOG 记录 bump 影响 |
| Electron 内置 Node 版本与 dsh 约束（`^22.19 \|\| >=24`）不匹配 | 选型阶段实测；不匹配则升级 Electron 稳定线 |
| asar 打包破坏可执行件/动态加载 | `asarUnpack` 白名单 + 三平台冒烟测试 |
| dsh 会话格式 `SESSION_FORMAT_VERSION=0` 无迁移承诺 | 文档明示风险；数据目录与 CLI 隔离避免交叉污染 |
| 平台沙箱差异（Linux landlock / macOS sandbox-exec / Windows） | 平台件按目标平台裁剪；Windows 沙箱行为以上游默认回退为准并记入已知限制 |
| 未签名安装器的系统拦截 | 安装说明提供手动放行步骤；签名钩子预留 |
