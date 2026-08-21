# DeepSeek Harness Desktop（dsh-desktop）

Electron 桌面壳：把 [deepseek-harness](../deepseek-harness)（dsh 插件树 + 官方 Web 前端）
封装为本地桌面应用。host 以编程式方式在主进程内启动（无独立服务进程），
渲染端经 `dsh://` 自定义协议加载官方前端，API/事件流经 IPC 桥
（`window.dshBridge`）往返主进程内的 apiProxy。

- 运行时锁定：`@deepseek-ai/dsh 0.1.0-rc.6`（见 `package.json` 与
  `patches/`，其中对 `@deepseek-ai/dsh-client-connection` 的 patch 注入
  IPC 传输 `IpcApiClient`）。
- 凭据：API Key 等密文只以 OS 加密密文落盘（Electron safeStorage），
  不落明文（`$DSH_HOME/.credentials.enc.json`）。

## 开发运行

前置：Node ≥ 24、pnpm。

```sh
pnpm install          # 安装依赖（含 patches/ 下的 dsh-client-connection patch）
pnpm run build        # 清空 out/ 后双 tsc（主进程 ESM + preload CJS）
pnpm start            # build + electron .
```

## 测试

```sh
pnpm exec vitest run                            # 单测 + 集成（不起 Electron）
pnpm exec vitest run -c vitest.e2e.config.ts    # E2E（真实启动 Electron，隔离 userData）
```

## 打包

```sh
node scripts/build.mjs --platform darwin   # dmg（--platform win32 / linux）
# 或：pnpm run dist（按当前平台）
```

产物在 `release/`。打包面只含 `out/electron`、`out/preload`、`desktop-profile`、
`package.json` 与依赖树（asar 关闭：host 启动期需要在安装树建符号链接）。

应用图标资产位于 `build/`（`icon.icns` / `icon.ico` / `icons/*.png`），
由 `electron-builder.yml` 按平台引用；`build/icon.png` 另以 extraResources
随包分发（Linux 运行时窗口图标）。源图为 `build/icon-source.png`
（1024x1024 全幅方形），更换后运行 `node scripts/gen-icons.mjs` 重新生成全套资产。

## 未签名安装器首次放行步骤

本项目不附带签名/公证。首次打开会被系统拦截，按平台放行：

- **macOS（dmg，Gatekeeper）**：拖入 Applications 后，不要直接双击——
  在 Finder 中对应用图标 **右键 → 打开**（或 `系统设置 → 隐私与安全性 →
  仍要打开`）。命令行替代：
  `xattr -dr com.apple.quarantine "/Applications/DeepSeek Harness Desktop.app"`。
- **Windows（NSIS，SmartScreen）**：运行安装程序时 SmartScreen 提示
  "已保护你的电脑" → 点 **更多信息 → 仍要运行**；首次启动应用若再弹
  SmartScreen，同样选择"仍要运行"。
- **Linux（AppImage/deb）**：AppImage 无签名拦截，`chmod +x *.AppImage`
  后直接运行；deb 用 `sudo apt install ./xxx.deb`（或 `dpkg -i`）。
  若发行版提示来源不受信任，确认包来源后继续安装即可。

## 数据目录

userData 下（Electron 标准位置）：

- macOS：`~/Library/Application Support/dsh-desktop/`
- Windows：`%APPDATA%/dsh-desktop/`
- Linux：`~/.config/dsh-desktop/`

布局：

- `dsh/`：dsh 运行时 home（$DSH_HOME）——`profiles/desktop`（随应用同步，
  勿手改）、`sessions/`（会话持久化）、`.credentials.enc.json`（OS 加密凭据）。
  用户 patch 层可放 `dsh/cordis.patch.yml`（下次启动生效）。
- `logs/`：`app.log`（壳层）与 `dsh.log`（dsh 插件树）滚动日志（各 1MB×5）。
- `window-state.json`：窗口位置/尺寸/最大化状态。

## 已知限制

- **loopback 3080 保留**：桌面壳实际不使用上游 webserver（前端由 `dsh://`
  协议提供、API/事件走 IPC 桥），但实测 disable `webserver` 行会导致启动
  失败——`dsh-client-connection` 行等待 webserver 提供的 `webServer`/
  `webRuntime` 服务而永久 pending。故保留 127.0.0.1:3080 监听；移除需要
  上游解耦该依赖（见 `desktop-profile/cordis.patch.yml` 内 NOTE）。
- **沙箱回退**：agent 子进程的 OS 级隔离（landlock）仅 Linux 可用；
  macOS/Windows 上沙箱原生件被排除打包，回退为无 OS 隔离执行。
- **settings 外部编辑重启生效**：外部编辑用户 patch 层
  （`dsh/cordis.patch.yml`）或环境层配置后，需重启应用才生效。
- **真实对话需 API Key**：引导页/设置中配置 DeepSeek API Key 后才能
  发起真实模型对话；无 Key 时 UI 其余功能可浏览。

## 手动验证清单（自动化未覆盖）

- 会话收发：配置真实 DeepSeek API Key → 新建会话 → 发送消息并确认模型
  回复流式渲染（E2E 仅用 dummy key 走通引导，不发真实请求）。
- 工作区选择、附件、子代理等交互面。
