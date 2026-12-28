<div align="center">

# InkVoice

**给你的 AI Agent 配一块实时手绘白板 — 逐笔落笔成图、浏览器直接圈改、通过 MCP 交回 Agent。**

<p>
  <a href="https://trviz7.github.io/inkvoice/?lang=zh"><b>▶ 在线体验 Live Showcase</b></a> ·
  <a href="#发给-antigravity--codex--claude-code-一键安装推荐"><b>一键安装</b></a> ·
  <a href="./README.md">English</a> ·
  <b>简体中文</b>
</p>

<p>
  <a href="https://trviz7.github.io/inkvoice/?demo=inkvoice-mascot&lang=zh">
    <img src="./docs/showcase/inkvoice-mascot.webp" alt="InkVoice 语音白板助手 — AI 通过 InkVoice MCP 逐笔实时绘制" width="700" />
  </a>
  <br />
  <sub>AI 通过 InkVoice Canvas V2 逐笔实时绘制 · <a href="https://trviz7.github.io/inkvoice/?lang=zh"><b>打开免安装 Live Showcase（11 幅作品逐笔重播）→</b></a></sub>
</p>

</div>

InkVoice 是一个轻量、开源的手绘白板与 MCP 服务：既可以直接接入你本机已有的 **Antigravity、Codex CLI、Claude Code、Claude Desktop、Cursor**（**零 API Key、零语音配置，装好即画**），也自带独立网页工作台、可选实时语音交互与 `@inkvoice/sdk`。

Agent 在白板上实时落笔成图 → 你在浏览器白板上直接拖拽、涂改、圈注、写备注 → 点击 **「完成并交给 Agent」**（或由 Agent 调用 `canvas_snapshot`），把最新画面（多模态 PNG 截图 + 结构化场景 JSON + SVG + 本地导出路径）交回给 Agent 继续工作。

## 真实画作与逐笔运笔展示（附复现提示词）

以下全部为 AI 通过 InkVoice Canvas V2 工具实时绘制的真实作品（完整保留原始笔顺动画、笔锋压感、水墨晕染与淡彩铺底，源文件位于 [`examples/`](./examples)）。虽然平时由 AI 自动选择最合适的风格，但如果你想精准复现某种笔触与画风，直接把每张作品下方的复现提示词发给 AI 即可：

<table>
  <tr>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/ink-wash-landscape.webp" alt="雨歇江山 · 水墨晕染逐笔绘制演示" width="100%" /></p>
      <b>雨歇江山 · 水墨晕染（<code>wash</code>）</b><br />
      <sub><a href="./examples/ink-wash-landscape.inkvoice.json">源文件 JSON</a> · <a href="./docs/showcase/ink-wash-landscape.png">高清成品 PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=ink-wash-landscape&lang=zh">在线重播</a></sub>
      <blockquote><b>复现提示词：</b>画一幅中国水墨山水画《雨歇江山》：采用 wash 水墨风格，远山用低透明度淡墨晕染并留白出山腰云雾，中景画错落墨山与水岸树影，江面画一叶孤舟与淡淡水波倒影，右上角竖排题写「雨歇江山」并落一枚朱砂方印。</blockquote>
    </td>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/bamboo-shadow.webp" alt="竹影 · 东方水墨写意逐笔绘制演示" width="100%" /></p>
      <b>竹影 · 墨竹写意 + 淡影留白（<code>ink</code> · 人文科技纸）</b><br />
      <sub><a href="./examples/bamboo-shadow.inkvoice.json">源文件 JSON</a> · <a href="./docs/showcase/bamboo-shadow.png">高清成品 PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=bamboo-shadow&lang=zh">在线重播</a></sub>
      <blockquote><b>复现提示词：</b>画一幅极简东方水墨写意《竹影》：画面留白为主，从左下向右上方斜出一竿墨竹，用带笔锋压感的深青墨笔触写出细劲竹节与尖锐修长的竹叶，背后以极低透明度的淡墨叠画一层若有若无的墙面竹影，右下角点一片随风飘落的孤叶并盖一枚小巧朱砂方印。</blockquote>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/calligraphy-wordmark.webp" alt="Parlio 艺术字标 · 钢笔压感与水彩扫晕逐笔绘制演示" width="100%" /></p>
      <b>Parlio 艺术字标 · 钢笔压感 + 水彩底晕（<code>pen</code> + <code>wash</code>）</b><br />
      <sub><a href="./examples/calligraphy-wordmark.inkvoice.json">源文件 JSON</a> · <a href="./docs/showcase/calligraphy-wordmark.png">高清成品 PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=calligraphy-wordmark&lang=zh">在线重播</a></sub>
      <blockquote><b>复现提示词：</b>设计一个手写连笔艺术字标「parlio」：主字用带压感粗细变化的钢笔笔触（pen + pressure）写出流畅连笔与起收锋，i 字母上方点一抹朱砂火苗点缀，背景叠加淡青灰水彩扫晕（wash）和两道纤细暖金装饰弧线，右下角配小方印。</blockquote>
    </td>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/pelican-bicycle-iphone.webp" alt="iPhone 锁屏 · 鹈鹕骑单车彩绘逐笔绘制演示" width="100%" /></p>
      <b>鹈鹕骑单车 · 彩绘插画与 UI（<code>precision</code> + <code>wash</code>）</b><br />
      <sub><a href="./examples/pelican-bicycle-iphone.inkvoice.json">源文件 JSON</a> · <a href="./docs/showcase/pelican-bicycle-iphone.png">高清成品 PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=pelican-bicycle-iphone&lang=zh">在线重播</a></sub>
      <blockquote><b>复现提示词：</b>画一部竖屏 iPhone 锁屏界面，壁纸是「一只鹈鹕骑着复古单车沿着海岸线骑行」的彩绘插画：上方保留灵动岛与 8:20 锁屏时钟，背景用 wash 淡彩铺出蓝天、白云、远海与沙滩，前景用精细钢笔描边搭配色块分层绘制鹈鹕、车架与辐条。</blockquote>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/isometric-gear.webp" alt="直齿圆柱齿轮 · 正等轴测 CAD 手绘逐笔绘制演示" width="100%" /></p>
      <b>直齿圆柱齿轮 · 机械压感 CAD（<code>fountain</code> + <code>pencil</code> · 人文科技纸）</b><br />
      <sub><a href="./examples/isometric-gear.inkvoice.json">源文件 JSON</a> · <a href="./docs/showcase/isometric-gear.png">高清成品 PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=isometric-gear&lang=zh">在线重播</a></sub>
      <blockquote><b>复现提示词：</b>用正等轴测视角画一个直齿圆柱齿轮的机械手绘 CAD 工程图：用带轻压感的钢笔（fountain/pen）勾勒完整 3D 外齿廓、齿厚立面、中央轮毂、减重孔与带键槽的内孔，再用淡色铅笔（pencil）补全轴测中心线与分度圆参考线。</blockquote>
    </td>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/isometric-smartphone.webp" alt="智能手机正等轴测 · 工业线稿与上色渲染对照逐笔绘制演示" width="100%" /></p>
      <b>智能手机正等轴测 · 工业线稿 + 渲染对照（<code>precision</code> + <code>wash</code>）</b><br />
      <sub><a href="./examples/isometric-smartphone.inkvoice.json">源文件 JSON</a> · <a href="./docs/showcase/isometric-smartphone.png">高清成品 PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=isometric-smartphone&lang=zh">在线重播</a></sub>
      <blockquote><b>复现提示词：</b>画一张智能手机的正等轴测工业设计对照图：左侧先用精准工业线稿画出手机斜视角机身、圆角中框、屏幕与尺寸标注，右侧并排绘制同一视角的上色渲染版（金属边框、深邃屏幕高光与玻璃层次）。</blockquote>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/sketch-retro-pc-cottage.webp" alt="复古电脑与小屋 · 铅笔素描加淡彩晕染逐笔绘制演示" width="100%" /></p>
      <b>复古电脑与小屋 · 铅笔素描 + 淡彩晕染（<code>sketch</code> + <code>wash</code>）</b><br />
      <sub><a href="./examples/sketch-retro-pc-cottage.inkvoice.json">源文件 JSON</a> · <a href="./docs/showcase/sketch-retro-pc-cottage.png">高清成品 PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=sketch-retro-pc-cottage&lang=zh">在线重播</a></sub>
      <blockquote><b>复现提示词：</b>在白板上左右并排画两幅温暖的铅笔淡彩手绘插画：左边是一台带 CRT 显示器、立式主机、键盘和鼠标的复古台式电脑并标注部件名，右边是一座冒着炊烟的小木屋与栅栏；用 pencil 铅笔柔和勾线，再叠加低饱和度暖黄与浅褐 wash 轻晕上色。</blockquote>
    </td>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/mcp-architecture.webp" alt="InkVoice MCP 实时协作架构逐笔绘制演示" width="100%" /></p>
      <b>MCP 实时协作架构（<code>canvas_diagram</code> · 人文科技纸）</b><br />
      <sub><a href="./examples/mcp-architecture.inkvoice.json">源文件 JSON</a> · <a href="./docs/showcase/mcp-architecture.png">高清成品 PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=mcp-architecture&lang=zh">在线重播</a></sub>
      <blockquote><b>复现提示词：</b>用架构图（canvas_diagram）画出 InkVoice MCP 实时协作闭环：上方分区「Agent 实时绘图链路」包含 AI Agents → MCP 网关 → Canvas V2；下方分区「人机协同修改闭环」包含手绘白板 → 人类圈注 → 快照交回，并连回 AI Agents 形成多模态闭环。</blockquote>
    </td>
  </tr>
</table>

<details>
<summary>查看更多案例源文件（助手插画提示词 / 复杂流程图 / 室内草图）、Live Showcase 界面与本地导入说明</summary>

<p align="center">
  <a href="https://trviz7.github.io/inkvoice/?demo=isometric-gear&lang=zh">
    <img src="./docs/showcase/showcase-ui.png" alt="InkVoice Live Showcase 交互式回放界面" width="100%" />
  </a>
</p>

- **更多内置源文件（[`examples/`](./examples) 共 11 套完整作品）**：
  - **InkVoice 语音白板助手**（[`inkvoice-mascot.inkvoice.json`](./examples/inkvoice-mascot.inkvoice.json) · [成品 PNG](./docs/showcase/inkvoice-mascot.png) · [在线重播](https://trviz7.github.io/inkvoice/?demo=inkvoice-mascot&lang=zh)）
    > 画一个可爱的 AI 语音白板助手机器人半身角色插画：戴着蓝色耳麦、屏幕脸上露出弯弯笑眼、身穿深蓝西装外套、右手握着钢笔划出蓝色弧线与星光，背后叠加柔和的浅蓝圆形 wash 光晕，外轮廓用清晰钢笔描边，底部居中标注「InkVoice · 语音白板助手」。
  - **用户登录认证全流程（16 节点 18 连线）**（[`auth-flowchart.inkvoice.json`](./examples/auth-flowchart.inkvoice.json) · [在线重播](https://trviz7.github.io/inkvoice/?demo=auth-flowchart&lang=zh)）
    > 用流程图（canvas_diagram）画出完整的用户登录认证流程：包含提交账号密码、服务端核验、失败次数检查与重试/限流分支、短信验证码发送与有效期校验分支，以及通过后建立会话进入首页；两条重试线分别回到各自输入框且不穿线。
  - **梳妆台室内正等轴测铅笔草图**（[`isometric-vanity.inkvoice.json`](./examples/isometric-vanity.inkvoice.json) · [在线重播](https://trviz7.github.io/inkvoice/?demo=isometric-vanity&lang=zh)）
    > 用铅笔素描（sketch）风格画一张木质梳妆台的正等轴测室内家具草图：包含椭圆形台面镜、带双抽屉的桌体、圆凳与台面上的瓶罐摆件，保留轻松自然的手绘铅笔线条与结构辅助线。
- **在白板中无损导入重播**：启动 InkVoice 后点击左上角 **白板历史 → 导入**，选择 [`examples/`](./examples) 下任意 `.inkvoice.json`，即可无损缩放、切换 **人文科技** 等纸笔材质、调节倍速重播每一笔或继续手绘修改。
- **零后端纯静态 Live Showcase**：可直接打开 [trviz7.github.io/inkvoice](https://trviz7.github.io/inkvoice/?lang=zh) 免安装体验全部 11 幅作品逐笔重播（[`showcase.html`](./showcase.html) + [`.github/workflows/pages.yml`](./.github/workflows/pages.yml)），支持中英文一键切换与左下角一键复制复现提示词。本地运行 `npm run build:showcase` 生成 `dist/showcase/`，运行 `npm run record:showcase` 可一键重新录制 `docs/showcase/` 中的动图与成品图。

</details>

## 发给 Antigravity / Codex / Claude Code 一键安装（推荐）

不用自己改任何配置文件。直接把下面这段话发给 **Antigravity / Codex / Claude Code / Cursor**，它会自动克隆并读取 [AGENTS.md](./AGENTS.md) 完成安装、构建、注册 MCP 与 Skill、启动白板服务并画一张验证图：

```text
请帮我安装并接入 InkVoice 白板（仓库：https://github.com/TRViz7/inkvoice）：
按照仓库根目录的 AGENTS.md 完成依赖安装、构建、运行 `node ./bin/inkvoice.mjs setup` 自动注册 MCP 与 Skill、在后台启动白板服务（127.0.0.1:4318），并画一张测试图验证，完成后告诉我浏览器打开地址。
```

如果你想自己手动跑，也是两条命令完成自动注册：

```bash
npm install && npm run build
npm run setup     # 自动检测并写入 Antigravity / Codex / Claude Code / Claude Desktop / Cursor 的 MCP 与 Skill 配置
npm start         # 启动白板服务，浏览器打开 http://127.0.0.1:4318
```

> `npm run setup` 支持 `--client antigravity|codex|claude-code|claude-desktop|cursor|all`、`--home <目录>`（WSL2 跨配置 Windows 客户端）、`--dry-run`（仅预览不写入）、`--no-skills` 与 `--uninstall`（一键干净卸载）。

## 核心特性

- **开箱接入外部 AI Agent（Standalone Whiteboard MCP）**：内置零配置 `POST /mcp`（Streamable HTTP）与 `inkvoice mcp`（stdio 桥接），无需会话绑定即可让 Antigravity / Claude / Codex / Cursor 直接向浏览器中的白板实时绘图表与架构草图，并通过 `canvas_snapshot` / `canvas_wait_for_user` 将用户修改后的画面交回给 Agent。
- **Canvas V2 权威分层手绘白板**：基于 `CanvasSceneV2` 分层场景模型与结构化绘图工具（`canvas_draw` / `canvas_diagram` / `canvas_edit` / `canvas_board`），支持命名画框与语义图层幂等更新、`patch_strokes` 精准局部修改、零重绘流式运笔动画、内置手写字体与笔顺数据（Excalifont / 小赖字体 / Hanzi Writer Data）、多种纸笔材质与历史回放。
- **按需开启的轻量语音链路（默认关闭，零额外占用）**：默认以纯白板 MCP 模式启动（ASR / TTS 均为关闭，不下载模型、不占内存）；需要网页语音对话时，可在 `/settings` 一键下载启用**内置轻量本地 ASR（SenseVoiceSmall INT8 · 纯 CPU 约 270 MB · 无需 Python/显卡/ffmpeg，空闲自动卸载释放内存）**，或选用 Groq / 硅基流动 / OpenAI 云端预设，搭配内置免费纯 Node.js Edge TTS；同时完整保留可选自托管 GPU 伴侣服务（`services/funasr` / `cosyvoice` / `kittentts` / `sherpa-tts`）。
- **轻量独立部署 & `@inkvoice/sdk`**：纯 SQLite 独立存储（默认 `.inkvoice/inkvoice.db`），无冗余记忆/看板模块；同时单一源码导出 `@inkvoice/sdk`，方便将白板与语音引擎嵌入其他应用。

## 环境要求

- Node.js `>= 20.19.0`（核心白板、MCP 服务与内置 Edge TTS 均为**纯 Node.js**，无需 Python 或本地语音服务）
- 可选：系统安装 `ffmpeg` 时，Edge TTS 自动启用低延迟 PCM16 流式播报；未安装时自动以纯 Node.js MP3 合成播报。

## 快速开始

```bash
cp .env.example .env
npm install
npm run build
npm start
```

默认监听 `http://127.0.0.1:4318`，打开浏览器即可看到实时手绘白板。

如果你希望在白板页面内直接与内置 Agent 对话，可前往 `/settings`：
1. 在「模型与引擎」填入 OpenAI 兼容模型 API Key（或使用本机已登录的 Codex / AGY / Pi CLI）。
2. 在「语音服务」（默认关闭，零额外占用）按需开启：可一键下载内置轻量离线 **SenseVoiceSmall INT8（~270 MB，无需 Python/GPU）**（或运行 `node ./bin/inkvoice.mjs asr install --with-tts`），也可选择 **Groq / 硅基流动**云端预设，配合内置免费纯 Node.js **Edge TTS** 开始实时语音对话。

开发模式与测试：

```bash
npm run dev
npm run typecheck
npm test
```

## 接入你的 AI Agent（MCP 协议）

### 方式 A：一键自动注册（推荐）

```bash
# 自动检测本机已安装的 Antigravity / Codex CLI / Claude Code / Claude Desktop / Cursor
# 无损写入 inkvoice MCP 配置，并同步安装 skills/inkvoice-whiteboard/SKILL.md
node ./bin/inkvoice.mjs setup

# 预览变更 / 指定客户端 / WSL2 配置 Windows Antigravity / 卸载
node ./bin/inkvoice.mjs setup --dry-run
node ./bin/inkvoice.mjs setup --client antigravity
node ./bin/inkvoice.mjs setup --client antigravity --home /mnt/c/Users/<Windows用户名>
node ./bin/inkvoice.mjs setup --uninstall
```

### 方式 B：手动配置 MCP

保持 InkVoice 在后台运行（`npm start`，默认 `http://127.0.0.1:4318`），并在浏览器打开白板页面，然后任选以下方式接入：

### 1. Claude Desktop / Cursor（stdio MCP）

在 Claude Desktop（`claude_desktop_config.json`）或 Cursor（`.cursor/mcp.json`）中添加：

```json
{
  "mcpServers": {
    "inkvoice": {
      "command": "node",
      "args": ["/absolute/path/to/inkvoice/bin/inkvoice.mjs", "mcp"]
    }
  }
}
```

如果服务运行在非默认地址，可追加 `"--url", "http://127.0.0.1:4318"`（以及可选 `"--board", "<workspaceId>"`）。

### 2. Claude Code CLI

```bash
claude mcp add inkvoice -- node /absolute/path/to/inkvoice/bin/inkvoice.mjs mcp
```

### 3. Codex CLI

```bash
codex mcp add inkvoice -- node /absolute/path/to/inkvoice/bin/inkvoice.mjs mcp
```

### 4. 支持 Streamable HTTP 的 MCP 客户端直连

直接配置 MCP Server URL：

```text
http://127.0.0.1:4318/mcp
```

### 可用 MCP 工具与画完交回闭环

| 工具 / 资源 | 说明 |
| --- | --- |
| `canvas_draw` | 在命名画框/图层中绘制结构化图形、连线与标注，实时同步至已打开的浏览器白板 |
| `canvas_diagram` | 按声明式节点与边自动排版生成流程图、架构图、状态图等 |
| `canvas_edit` | 对已有画框/图层执行增量追加、改文案、锁定、删除或 `patch_strokes` 手术式微调 |
| `canvas_board` | 列出页面（`list_pages`）、切换页面（`select_page`）、新建页（`new_page`）、清屏（`clear`）或查看当前场景结构（`inspect`） |
| `canvas_snapshot` | 抓取当前白板实时画面，返回**多模态 PNG 图片**（浏览器在线时实时截图；离线时自动用纯 Node 无头渲染 SVG 兜底）、结构化 JSON 清单、用户标注与落盘路径（`.inkvoice/exports/*.png` / `.svg`） |
| `canvas_wait_for_user` | 在浏览器白板顶部弹出审阅横幅并等待用户圈注/修改；用户点击 **「完成并交给 Agent」** 后，立即将最终 PNG + 备注 + 结构化清单返回给 Agent |
| `board_list` | 列出当前可用白板工作区 |
| `inkvoice://whiteboard/active` | 只读 MCP Resource，返回当前活跃白板页面及 `CanvasSceneV2` JSON |
| `inkvoice://whiteboard/active.svg` | 只读 MCP Resource，返回当前活跃白板的无头 SVG 矢量图 |

## CLI 与环境变量

```bash
# 启动 Web 与 MCP 网关
node ./bin/inkvoice.mjs start --dir /path/to/workspace --port 4318 --host 127.0.0.1 --data-dir /path/to/data

# 启动 stdio MCP 桥接（供 Claude / Codex / Cursor 拉起）
node ./bin/inkvoice.mjs mcp --url http://127.0.0.1:4318
```

常用环境变量（完整列表见 [.env.example](./.env.example)）：

- `INKVOICE_PORT`：服务端口（默认 `4318`）
- `INKVOICE_HOST`：监听地址（默认 `127.0.0.1`）
- `INKVOICE_DATA_DIR`：独立数据目录（默认 `.inkvoice`，存放 `inkvoice.db` 与白板导出 `exports/`）
- `INKVOICE_WORKSPACE_DIR`：默认工作区路径（默认当前工作目录）
- `INKVOICE_PROXY_URL` / `INKVOICE_USE_ENV_PROXY` / `INKVOICE_NO_PROXY`：出站代理配置。**InkVoice 自身默认直连**（不会静默劫持终端的 `HTTP_PROXY`/`HTTPS_PROXY`，同时不影响 `agy` / `codex` 子进程继承终端代理）；如需走代理，可显式设置 `INKVOICE_PROXY_URL`、`INKVOICE_USE_ENV_PROXY=1`，或在设置页为单个 API 供应商独立配置「出站代理」
- `INKVOICE_AUTH_ENABLED` / `INKVOICE_AUTH_USERNAME` / `INKVOICE_AUTH_PASSWORD`：可选登录鉴权（本机回环默认关闭；**非回环地址监听时默认强制要求开启鉴权**，若部署在自带鉴权的 HTTPS 反向代理后方才可通过 `--allow-unauthenticated` 或 `INKVOICE_ALLOW_UNAUTHENTICATED_REMOTE=1` 显式放行）

云端免费语音方案（Groq / 硅基流动 / OpenAI / Edge TTS / Azure / MiniMax）与可选本地语音伴侣服务（FunASR / CosyVoice / KittenTTS / Sherpa-ONNX）配置说明见 [docs/local-speech.md](./docs/local-speech.md)，可选本地伴侣适配器脚本位于 `services/`。

> **Edge TTS 免责提示**：内置纯 Node.js Edge TTS 客户端直接连接微软在线朗读 WebSocket 接口，仅供个人与开发体验使用，不代表微软官方服务授权或可用性承诺；生产或稳定商用请使用 Azure Speech（含永久免费 F0 额度）、OpenAI TTS、MiniMax 或本地开源 TTS 引擎。

## 安全说明

- InkVoice 默认仅监听 `127.0.0.1`，并对回环服务启用 `Host` 与跨站 `Origin` 校验，防止 DNS Rebinding 与跨站 WebSocket/API 调用。
- 若绑定非回环地址（如 `--host 0.0.0.0`），程序默认拒绝在无鉴权状态下启动；开启 `INKVOICE_AUTH_ENABLED=1` 后内置登录接口提供 IP 失败限流、登出接口（`POST /api/auth/logout`）并在 HTTPS / 反向代理下自动启用 `Secure` Cookie。
- 设置接口（`/api/settings/models` 与 `/api/audio/settings`）返回已保存的 API Key 时自动脱敏，不回传明文密钥。更多安全说明见 [SECURITY.md](./SECURITY.md)。

## 打包与接入 `@inkvoice/sdk`

```bash
npm run pack:sdk
# 输出：dist/inkvoice-sdk-0.3.0.tgz
```

导出入口：
- `@inkvoice/sdk`：版本常量、`configureInkVoiceApi` / `createInkVoiceApi`、`VoiceHomePage`、`VoiceSettingsForm`
- `@inkvoice/sdk/shared`：语音配置 Schema/类型、Canvas V2 协议/校验/Reducer/v1 迁移、白板协议、几何/布局/笔迹纯函数
- `@inkvoice/sdk/server`：`LocalSpeechService`、`EdgeTtsWorkerClient`、`canvasStore`、`canvasStreamPreview`、`voiceFrontline`、`voiceTurn`、`voiceFolioPreview`、`inkTurn`、`inkStream`、`inkShell`、`inkMap`、`inkReview`、`registerInkAssetRoutes`
- `@inkvoice/sdk/voice`：`useConversationSpeech`、`useVoiceDictation`、`useVoiceWake`、打断/候选/电平/延迟/标签页互斥与语音草稿工具
- `@inkvoice/sdk/whiteboard`：`VoiceHomePage`、全部 `voiceSkins/*`（含 `canvasSceneV2` 与 `canvasDiffPlayback`）、`MenuButton`、`ModelMenus`、`Markdown`、`VoiceSubtitle`、`OpenSessionsProvider`
- `@inkvoice/sdk/settings`：`VoiceSettingsForm`
- `@inkvoice/sdk/styles/ink.css`：白板完整样式表

## 目录结构

```text
AGENTS.md                 供 Codex / Claude Code / Cursor 自动执行的一键安装说明书
bin/inkvoice.mjs          独立 CLI 入口（start / setup / mcp）
examples/                 精选真实案例 .inkvoice.json（可直接导入白板无损重播）
docs/showcase/            README 展示用逐笔运笔动图（WebP）与高清成品图（PNG）
showcase.html             零后端纯静态交互式回放页入口（支持 GitHub Pages 自动部署）
skills/                   标准 Agent Skill（skills/inkvoice-whiteboard/SKILL.md）
licenses/                 随包分发的第三方字体完整许可原文
scripts/build-sdk.mjs     @inkvoice/sdk 打包脚本
scripts/record-showcase.mjs  无头 Chromium + ffmpeg 自动录制逐笔动图脚本
services/                 可选本地语音伴侣适配器（funasr / cosyvoice / kittentts / sherpa-tts）
docs/local-speech.md      云端与本地语音服务配置文档
src/shared/               共享白板、语音与工具契约
src/gateway/              独立 Fastify 后端、SQLite 存储、独立白板 MCP 服务与纯 Node 语音服务
src/web/                  独立前端应用与可复用白板/语音/设置组件
src/sdk/                  @inkvoice/sdk 公开导出入口
```

## 许可与致谢

- 本项目原创代码采用 [MIT License](./LICENSE)（Copyright (c) 2026 zhaoxiao）。
- 随包字体（Excalifont、小赖字体 Xiaolai SC）、笔顺数据（Hanzi Writer Data）及其他第三方依赖均受各自原始许可证约束，完整声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) 与 [third-party-assets-manifest.json](./third-party-assets-manifest.json)（运行后也可通过 `/ink-licenses.json`、`/ink-fonts/OFL.txt`、`/ink-fonts/XIAOLAI-OFL.txt`、`/ink-data/ARPHICPL.TXT` 查看）。
