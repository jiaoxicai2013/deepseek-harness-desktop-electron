# Changelog

本项目格式参考 Keep a Changelog；版本号跟随壳层自身（独立于 dsh 运行时版本）。

## [0.1.0] - 2026-08-17

### 基线

首个可发布基线：Electron 封装 deepseek-harness，锁定 dsh 运行时
`0.1.0-rc.6`（全部 `@deepseek-ai/dsh-*` 依赖与
`patches/@deepseek-ai__dsh-client-connection@0.1.0-rc.6.patch` 均绑定该
版本；升级 rc 需按 patch 头部注释的重做步骤移植 IPC 传输注入）。

影响面说明：

- 传输层：渲染端 API/事件流经 IPC 桥（`dsh:api-fetch` /
  `dsh:events-mux` / `dsh:events-host` / `dsh:events-open`），替代上游
  loopback HTTP/WebSocket；`dsh://` 协议提供前端静态资源、boot manifest
  与插件 client bundle。
- 凭据：`credentials-local`（明文）被桌面 safe-storage provider 替换，
  密文经 Electron safeStorage 加密落盘。
- 影响面边界：上游 webserver 行仍启动并监听 127.0.0.1:3080（disable 会
  破坏启动，见 README 已知限制）；其余 dsh 行为与上游 `web` profile
  一致。

### 包含

- 主进程装配：窗口/托盘/错误页（含一键重启运行时）/优雅退出守卫。
- SSE 事件流通道顶替（渲染端重连不叠加 pump）。
- 安全加固：错误页 HTML 转义、外链协议白名单、`dsh://` 路径穿越边界、
  凭据存储原子写 + 损坏现场保留（fail loud）。
- 启动级凭据守卫：credentials 席位非桌面 provider 时 fail loud。
- dsh 插件树日志重定向至 `logs/dsh.log`。
- 测试：单测 + 集成 32 项，E2E 7 项（引导/设置/错误页重启/二次启动）。
