# Changelog

本文件记录 InkVoice 的版本演进。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。

---

## 0.3.0 (2026-12-26)

- **独立白板 MCP Server 与 Agent 双向协作闭环**：
  - 新增零 `turnId` 依赖的独立白板 MCP 服务（`POST /mcp` Streamable HTTP 与 `inkvoice mcp` stdio CLI 桥接），Claude Desktop、Claude Code、Codex CLI、Cursor 等任意 MCP 客户端可直接向正在打开的浏览器白板实时作画（`canvas_draw` / `canvas_diagram` / `canvas_edit` / `canvas_board` / `board_list`）。
  - 新增一键接入三件套：`inkvoice setup`（纯 Node 自动检测并无损写入 Codex CLI / Claude Code / Claude Desktop / Cursor MCP 配置，支持 `--dry-run` / `--uninstall`）、仓库根目录 `AGENTS.md` 一键安装指引，以及标准 Agent Skill（`skills/inkvoice-whiteboard/SKILL.md`）。
  - 新增 `canvas_snapshot` 与 `canvas_wait_for_user` 工具及 `inkvoice://whiteboard/active`、`inkvoice://whiteboard/active.svg` 只读 MCP 资源：支持浏览器在线时抓拍实时 PNG + 用户标注 + 结构化 JSON 并自动落盘 `.inkvoice/exports/`，离线时自动退回纯 Node 无头 SVG 渲染；白板顶部新增交互式审阅横幅（「完成并交给 Agent」），用户圈注修改后一键交回给 Agent。
- **Canvas V2 权威分层白板引擎**：
  - 全新 `CanvasSceneV2` 场景模型与结构化工具集及 `/api/whiteboard/v2/*` 权威状态接口，支持自动迁移 v1 白板数据与跨会话上下文边界清理。
  - 支持命名画框（`frameId`）与语义图层（`layerId`）幂等替换、`patch_strokes` 精准删除/替换单条笔迹、用户锁定保护、`INK/2` 流式预览以及前端零重绘/零卸载增量运笔回放。
  - 同步在 `@inkvoice/sdk/shared`、`@inkvoice/sdk/server` 与 `@inkvoice/sdk/whiteboard` 导出 Canvas V2 协议、服务端状态/流式预览助手与渲染组件。
- **首版开源深度瘦身**：
  - 彻底移除记忆系统（`src/gateway/memory/*`、`/api/memories*`、`memory.*` 工具与设置页冗余模型槽位）、设置页遗留「提示词与风格 / 工作区管理」面板、本地工作区上下文扫描与磁盘文件浏览器、旧全局审批收件箱以及未使用的多 Agent / Skills 写路由；设置中心收敛为 5 个核心分区（通用与外观、白板与笔迹、语音交互、模型与引擎、语音服务）。
  - 清理遗留看板 CSS 与前端按路由懒加载拆分（`SettingsPage` / `LoginPage`）：前端生产 CSS 从 `535.76 kB` 降至 `159.42 kB`（gzip `87.20 kB → 28.62 kB`），主包 JS 从 `805.34 kB` 降至 `680.23 kB`（`SettingsPage` 懒加载分块 `90.21 kB`）。
  - 深度精简 `src/gateway/store.ts`（`10,566 → 3,067` 行，-71%，新建数据库仅创建 14 张核心表且无缝兼容已有 `.inkvoice/inkvoice.db`）、`src/gateway/prompts/` 与 `src/shared/types.ts`、`src/shared/contracts.ts`。
- **模型能力探测与兼容性增强**：
  - 新增 OpenAI 兼容提供商 `/v1/models` 与错误反馈自动学习思考强度（reasoning effort）能力，增强 Responses API / Chat Completions 兼容回退，并支持全局 `HTTP_PROXY` / `HTTPS_PROXY`（自动绕过回环本地服务）。
- **网关稳定性、安全加固与开源发布准备**：
  - 修复 `SIGINT` / `SIGTERM` 退出挂死问题，完善 WebSocket/SSE、SQLite 与 Edge TTS 连接池优雅关机；新增全局错误处理，将 Zod 校验与非法 JSON 请求规范返回 `HTTP 400`。
  - 非回环地址监听（如 `0.0.0.0`）默认强制要求开启登录鉴权（可通过 `--allow-unauthenticated` / `INKVOICE_ALLOW_UNAUTHENTICATED_REMOTE=1` 在可信反向代理场景显式放行）；新增登录失败 IP 限流、`POST /api/auth/logout` 与 HTTPS `Secure` Cookie；移除公开 `/api/health` 中的内部 `dbPath` 路径暴露。
  - 补齐 `services/sherpa-tts` 配置模板与使用/许可边界文档，优化 `bin/inkvoice.mjs` 未构建时的友好提示。

## 0.2.1 (2026-12-23)

- **零本地服务开箱即用与纯 Node.js Edge TTS**：
  - 将 Edge TTS 完整重写为**纯 Node.js** 实现（基于 MIT 协议 `ws` + `https-proxy-agent`，彻底移除 Python `edge-tts` 依赖），默认即用免费语音合成，并在检测到本机 `ffmpeg` 时自动启用低延迟 PCM16 流式播报。
  - 语音识别（ASR）新增 Bearer `apiKey` 支持、云端/本地智能健康检测与设置页一键快捷预设（**Groq `whisper-large-v3-turbo` 免费高速** / **硅基流动 `SenseVoiceSmall` 国内直连** / **OpenAI** / **本地 FunASR**）。
  - 新增 OpenAI 兼容 TTS（`/v1/audio/speech`），默认 TTS 切换为 `edgetts`；将可选本地自托管 GPU TTS 引擎与本地 CLI 探测面板折叠收纳，减少首次配置负担。
- **开源发行准备与独立品牌化**：
  - 正式采用 MIT License（Copyright (c) 2026 zhaoxiao），补齐小赖字体（Xiaolai SC）完整上游 SIL OFL 1.1 原文（`licenses/XIAOLAI-OFL.txt`），并在构建与服务端路由输出 `/ink-fonts/OFL.txt`、`/ink-fonts/XIAOLAI-OFL.txt`、`/ink-fonts/XIAOLAI-WRAPPER-LICENSE.txt`、`/ink-data/ARPHICPL.TXT` 与 `/ink-licenses.json`。
  - 移除硬编码第三方中转默认配置，改为标准 OpenAI 兼容默认模板，并新增根目录 `.env.example`。
  - 新增本地回环 `Host` / `Origin` 安全防护（防范 DNS Rebinding 与跨站请求/WebSocket 劫持），并对 `/api/settings/models` 与 `/api/audio/settings` 返回的 API Key 自动脱敏。
  - 重构独立设置中心（通用、白板、语音交互、模型与引擎、工作区、提示词），统一环境变量与本地存储命名至 `INKVOICE_*` / `inkvoice.*`。
- **修复白板检测不到麦克风时错误提示常驻**：后台唤醒待命遇到 `NotFoundError` / `DevicesNotFoundError` 时静默待机并在 `devicechange` 接入麦克风后自动恢复；前台播报与主动通知不再占用麦克风；手动触发语音遇无麦错误时提示 5 秒后自动收起，并在设备接入或改用文字提交时立即清除。

## 0.2.0 (2026-12-23)

- **完整独立产品架构**：整合独立前端（`/`、`/voice`、`/settings`、`/login`）、独立 Fastify 后端（默认端口 `4318`、独立 `.inkvoice/inkvoice.db` SQLite）、独立 CLI（`bin/inkvoice.mjs`）及核心白板、协同文档、记忆、检索与审批工具。
- **统一 `@inkvoice/sdk` 导出**：提供 `./shared`、`./server`、`./voice`、`./whiteboard`、`./settings` 与 `./styles/ink.css` 导出入口，并通过 `configureInkVoiceApi` 与 `VoiceHomeHostExtension` 支持外部宿主扩展。

## 0.1.8 (2026-12-23)

- 统一实时会话、按住说话、候选确认、唤醒、暂停与播放时钟；朗读失败时保留文字，不静默切换设备音色。
- 讨论记录按会话、话题分页恢复；语音提交保留开口时的白板现场。

## 0.1.7 (2026-12-22)

- 新增语音快速开启、本地识别模型支持、Edge 试听及本地语音工作流；支持直连本机 CLI 引擎模型列表。

## 0.1.2 (2026-12-22)

- 完善手绘白板、纸笔材质、Markdown 文档卡片与导出；选区操作改为跟随节点的横向工具条。
