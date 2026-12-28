<div align="center">

# InkVoice

**Give your AI Agent a live hand-drawn whiteboard — watch it sketch stroke-by-stroke, annotate in the browser, and hand the board back via MCP.**

<p>
  <a href="https://trviz7.github.io/inkvoice/?lang=en"><b>▶ Try Live Interactive Showcase</b></a> ·
  <a href="#one-shot-setup-via-antigravity--codex--claude-code--cursor-recommended"><b>Quick Setup</b></a> ·
  <b>English</b> ·
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://trviz7.github.io/inkvoice/?demo=inkvoice-mascot&lang=en">
    <img src="./docs/showcase/inkvoice-mascot.webp" alt="InkVoice Mascot — drawn live stroke-by-stroke by an AI agent" width="700" />
  </a>
  <br />
  <sub>Drawn live stroke-by-stroke by an AI agent via InkVoice Canvas V2 · <a href="https://trviz7.github.io/inkvoice/?lang=en"><b>Open Live Showcase (11 replayable works, zero install) →</b></a></sub>
</p>

</div>

InkVoice is a lightweight, open-source hand-drawn whiteboard and MCP server. Connect it directly to **Antigravity, Codex CLI, Claude Code, Claude Desktop, or Cursor** (**zero API keys, zero voice setup — install and draw immediately**), or use the built-in web workbench, optional real-time voice dialogue, and `@inkvoice/sdk`.

Your agent draws stroke-by-stroke on the live canvas → you drag, sketch, circle, and annotate right in the browser → click **"Done & Hand Back to Agent"** (or have the agent call `canvas_snapshot`) to return the updated board (multimodal PNG screenshot + structured scene JSON + SVG + local export path) back to your agent.

## Real Drawings & Stroke-by-Stroke Showcase (with Reproducible Prompts)

Every artwork below was drawn live by an AI agent via InkVoice Canvas V2 tools—preserving original stroke order, pen pressure, ink wash layering, and watercolor shading (source files in [`examples/`](./examples)). While agents choose an appropriate style automatically, you can reproduce any specific brushwork or aesthetic by sending the prompt beneath each piece:

<table>
  <tr>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/ink-wash-landscape.webp" alt="Ink Wash Landscape — stroke-by-stroke animation" width="100%" /></p>
      <b>Ink Wash Landscape (<code>wash</code>)</b><br />
      <sub><a href="./examples/ink-wash-landscape.inkvoice.json">Source JSON</a> · <a href="./docs/showcase/ink-wash-landscape.png">Full-Res PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=ink-wash-landscape&lang=en">Live Replay</a></sub>
      <blockquote><b>Prompt:</b> Draw a traditional Chinese ink-wash landscape titled "雨歇江山" in wash style: use low-opacity pale ink washes for distant mountains with blank negative space for valley mist, layered dark ink peaks and riverside trees in the midground, a lone boat with soft ripples on the river, vertical calligraphy in the top-right corner, and a small vermilion seal stamp.</blockquote>
    </td>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/bamboo-shadow.webp" alt="Bamboo Shadow — minimalist ink wash animation" width="100%" /></p>
      <b>Bamboo Shadow · Minimalist Ink &amp; Negative Space (<code>ink</code> · Humanist Tech Paper)</b><br />
      <sub><a href="./examples/bamboo-shadow.inkvoice.json">Source JSON</a> · <a href="./docs/showcase/bamboo-shadow.png">Full-Res PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=bamboo-shadow&lang=en">Live Replay</a></sub>
      <blockquote><b>Prompt:</b> Draw a minimalist Eastern ink-wash painting "Bamboo Shadow (竹影)": leave generous clean negative space, sweep a diagonal ink bamboo culm from bottom-left to top-right with crisp nodes and sharp slender leaves using pressure-sensitive deep teal-ink strokes, layer a faint low-opacity wall bamboo shadow behind it, and finish with a single drifting leaf and a small vermilion chop seal at bottom-right.</blockquote>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/calligraphy-wordmark.webp" alt="Parlio Calligraphy Wordmark — fountain pen pressure and watercolor wash" width="100%" /></p>
      <b>Parlio Wordmark · Pen Pressure + Watercolor Wash (<code>pen</code> + <code>wash</code>)</b><br />
      <sub><a href="./examples/calligraphy-wordmark.inkvoice.json">Source JSON</a> · <a href="./docs/showcase/calligraphy-wordmark.png">Full-Res PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=calligraphy-wordmark&lang=en">Live Replay</a></sub>
      <blockquote><b>Prompt:</b> Design a cursive handwritten calligraphy wordmark "parlio": write flowing connected letters with pressure-varied pen strokes (pen + pressure), dot the "i" with a vermilion flame accent, layer a soft slate-blue watercolor wash and two delicate warm-gold arcs behind it, and sign bottom-right with a small square seal.</blockquote>
    </td>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/pelican-bicycle-iphone.webp" alt="Pelican Riding a Bicycle iPhone Lock Screen — color illustration" width="100%" /></p>
      <b>Pelican on a Bicycle · Illustrated UI Mockup (<code>precision</code> + <code>wash</code>)</b><br />
      <sub><a href="./examples/pelican-bicycle-iphone.inkvoice.json">Source JSON</a> · <a href="./docs/showcase/pelican-bicycle-iphone.png">Full-Res PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=pelican-bicycle-iphone&lang=en">Live Replay</a></sub>
      <blockquote><b>Prompt:</b> Draw a vertical iPhone lock screen whose wallpaper is a coastal illustration of a pelican riding a vintage bicycle along the shoreline: include the Dynamic Island and an 8:20 lock-screen clock at the top, lay down sky, clouds, sea, and beach in soft wash layers, and draw the pelican, bike frame, and wheel spokes with crisp precision strokes and layered fills.</blockquote>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/isometric-gear.webp" alt="Isometric Spur Gear — CAD pen & pencil technical drawing" width="100%" /></p>
      <b>Isometric Spur Gear · Technical CAD Drawing (<code>fountain</code> + <code>pencil</code> · Humanist Tech Paper)</b><br />
      <sub><a href="./examples/isometric-gear.inkvoice.json">Source JSON</a> · <a href="./docs/showcase/isometric-gear.png">Full-Res PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=isometric-gear&lang=en">Live Replay</a></sub>
      <blockquote><b>Prompt:</b> Draw an isometric mechanical CAD illustration of a spur gear: use light-pressure fountain/pen strokes for the 3D outer involute teeth, face-width depth walls, central hub, lightening holes, and keyed bore, then add faint pencil isometric centerlines and pitch-circle construction lines.</blockquote>
    </td>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/isometric-smartphone.webp" alt="Isometric Smartphone — industrial wireframe and shaded render comparison" width="100%" /></p>
      <b>Isometric Smartphone · Wireframe vs. Shaded Render (<code>precision</code> + <code>wash</code>)</b><br />
      <sub><a href="./examples/isometric-smartphone.inkvoice.json">Source JSON</a> · <a href="./docs/showcase/isometric-smartphone.png">Full-Res PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=isometric-smartphone&lang=en">Live Replay</a></sub>
      <blockquote><b>Prompt:</b> Draw a side-by-side isometric industrial design comparison of a smartphone: precise orthographic wireframe on the left showing rounded chassis, display, and dimension callouts, paired with a shaded rendered version on the right with metallic bezel, deep screen highlights, and glass layers.</blockquote>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/sketch-retro-pc-cottage.webp" alt="Retro PC & Cottage — pencil sketch with light watercolor wash" width="100%" /></p>
      <b>Retro PC &amp; Cottage · Pencil Sketch + Soft Wash (<code>sketch</code> + <code>wash</code>)</b><br />
      <sub><a href="./examples/sketch-retro-pc-cottage.inkvoice.json">Source JSON</a> · <a href="./docs/showcase/sketch-retro-pc-cottage.png">Full-Res PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=sketch-retro-pc-cottage&lang=en">Live Replay</a></sub>
      <blockquote><b>Prompt:</b> Draw two warm pencil-and-wash illustrations side by side: on the left, a retro desktop computer with CRT monitor, tower, keyboard, mouse, and part labels; on the right, a cozy wooden cottage with chimney smoke and fence. Sketch softly with pencil lines and tint with muted warm yellow and light brown watercolor washes.</blockquote>
    </td>
    <td width="50%" valign="top">
      <p align="center"><img src="./docs/showcase/mcp-architecture.webp" alt="InkVoice MCP Architecture — live diagram playback" width="100%" /></p>
      <b>MCP Collaboration Loop (<code>canvas_diagram</code> · Humanist Tech Paper)</b><br />
      <sub><a href="./examples/mcp-architecture.inkvoice.json">Source JSON</a> · <a href="./docs/showcase/mcp-architecture.png">Full-Res PNG</a> · <a href="https://trviz7.github.io/inkvoice/?demo=mcp-architecture&lang=en">Live Replay</a></sub>
      <blockquote><b>Prompt:</b> Draw an architecture diagram (canvas_diagram) of the InkVoice MCP collaboration loop: top group "Agent Live Drawing Pipeline" with AI Agents → MCP Server → Canvas V2; bottom group "Human-in-the-Loop Feedback" with Whiteboard → Human Edits → Handoff looping back to AI Agents.</blockquote>
    </td>
  </tr>
</table>

<details>
<summary>More Examples (Mascot Prompt / Auth Flowchart / Isometric Vanity), Live Showcase UI &amp; Local Import</summary>

<p align="center">
  <a href="https://trviz7.github.io/inkvoice/?demo=isometric-gear&lang=en">
    <img src="./docs/showcase/showcase-ui.png" alt="InkVoice Live Showcase interactive replay interface" width="100%" />
  </a>
</p>

- **More built-in scene files (11 complete artworks in [`examples/`](./examples))**:
  - **InkVoice Mascot** ([`inkvoice-mascot.inkvoice.json`](./examples/inkvoice-mascot.inkvoice.json) · [Full-Res PNG](./docs/showcase/inkvoice-mascot.png) · [Live Replay](https://trviz7.github.io/inkvoice/?demo=inkvoice-mascot&lang=en))
    > Draw a friendly half-body AI whiteboard robot mascot wearing blue headphones, smiling crescent eyes on a screen face, and a navy blazer, holding a fountain pen sketching a blue arc and sparkles. Layer a soft circular sky-blue wash halo behind it, outline cleanly in ink, and add a centered caption below.
  - **User Auth Flowchart (16 nodes, 18 edges)** ([`auth-flowchart.inkvoice.json`](./examples/auth-flowchart.inkvoice.json) · [Live Replay](https://trviz7.github.io/inkvoice/?demo=auth-flowchart&lang=en))
    > Draw a complete user authentication flowchart (canvas_diagram) covering credential submission, server verification, failed-attempt checks with retry/rate-limit branches, SMS OTP dispatch and TTL validation, and session creation to home page, routing both retry edges cleanly back to their respective inputs without crossing.
  - **Isometric Wooden Vanity Sketch** ([`isometric-vanity.inkvoice.json`](./examples/isometric-vanity.inkvoice.json) · [Live Replay](https://trviz7.github.io/inkvoice/?demo=isometric-vanity&lang=en))
    > Draw an isometric interior furniture pencil sketch (sketch) of a wooden vanity table featuring an oval tabletop mirror, two drawers, a round stool, and tabletop jars, keeping natural hand-drawn graphite lines and light construction guides.
- **Lossless Local Import & Replay**: Start InkVoice, open **Board History → Import** at the top-left, and load any `.inkvoice.json` from [`examples/`](./examples) to zoom losslessly, switch paper/ink presets (including **Humanist Tech**), adjust playback speed, or keep sketching on top.
- **Zero-Backend Static Live Showcase**: Try all 11 works directly in the browser at [trviz7.github.io/inkvoice](https://trviz7.github.io/inkvoice/?lang=en) ([`showcase.html`](./showcase.html) + [`.github/workflows/pages.yml`](./.github/workflows/pages.yml)), complete with English/Chinese toggle and a one-click **Copy Prompt** card. Locally, run `npm run build:showcase` to build `dist/showcase/` or `npm run record:showcase` to re-record all animations and PNGs in `docs/showcase/`.

</details>

## One-Shot Setup via Antigravity / Codex / Claude Code / Cursor (Recommended)

No manual config edits needed. Send this single message to **Antigravity, Codex CLI, Claude Code, or Cursor**—it will clone the repo, follow [AGENTS.md](./AGENTS.md) to install, build, register MCP + Skill, start the server, and draw a verification diagram:

```text
Please install and connect the InkVoice whiteboard (repo: https://github.com/TRViz7/inkvoice):
Follow AGENTS.md in the repository root to install dependencies, build, run `node ./bin/inkvoice.mjs setup` to register the MCP server and skill, start the whiteboard server in the background on 127.0.0.1:4318, draw a test diagram to verify end-to-end, and share the browser URL when ready.
```

Prefer running it manually? Three commands do the whole setup:

```bash
npm install && npm run build
npm run setup     # Auto-detects & registers Antigravity / Codex / Claude Code / Claude Desktop / Cursor MCP & Skill
npm start         # Starts the whiteboard server at http://127.0.0.1:4318
```

> `npm run setup` supports `--client antigravity|codex|claude-code|claude-desktop|cursor|all`, `--home <dir>` (for WSL2 targeting Windows clients), `--dry-run`, `--no-skills`, and `--uninstall`.

## Key Features

- **Drop-In Standalone Whiteboard MCP**: Zero-config `POST /mcp` (Streamable HTTP) and `inkvoice mcp` (stdio bridge). No session binding required—Antigravity, Claude, Codex, and Cursor can draw diagrams and illustrations live onto your open browser whiteboard, then receive your edits back via `canvas_snapshot` and `canvas_wait_for_user`.
- **Authoritative Layered Canvas V2 Engine**: Built on `CanvasSceneV2` with structured tools (`canvas_draw`, `canvas_diagram`, `canvas_edit`, `canvas_board`), named frames and semantic layers, idempotent updates, surgical `patch_strokes` edits, jitter-free stroke-by-stroke pen animation, bundled handwritten fonts and stroke-order data (Excalifont / Xiaolai SC / Hanzi Writer Data), multiple paper/ink presets (including dot-free **Humanist Tech**), and board history replay.
- **On-Demand Lightweight Speech Pipeline (OFF by default, zero footprint)**: Starts in pure whiteboard-MCP mode with ASR & TTS disabled (zero extra downloads or RAM usage). When you want browser voice dialogue, open `/settings` to enable the **built-in offline local ASR (SenseVoiceSmall INT8 · CPU-only ~270 MB · no Python/GPU/ffmpeg, auto-unloads when idle)** or cloud presets (Groq / SiliconFlow / OpenAI) paired with built-in pure Node.js Edge TTS. Optional self-hosted GPU companion adapters (`services/funasr`, `cosyvoice`, `kittentts`, `sherpa-tts`) are also included.
- **Lightweight Standalone Runtime & `@inkvoice/sdk`**: Single-file SQLite storage (default `.inkvoice/inkvoice.db`) with zero bloated modules, plus `@inkvoice/sdk` exported from the same codebase so you can embed the whiteboard and speech engine in your own apps.

## Requirements

- Node.js `>= 20.19.0` (core whiteboard, MCP server, and built-in Edge TTS are **100% pure Node.js**—no Python or external speech daemon required).
- Optional: if `ffmpeg` is installed, Edge TTS automatically enables low-latency PCM16 streaming; otherwise it plays pure Node.js synthesized MP3 seamlessly.

## Quick Start

```bash
cp .env.example .env
npm install
npm run build
npm start
```

InkVoice listens on `http://127.0.0.1:4318` by default. Open it in your browser to start drawing.

To chat directly with a built-in agent inside the web page, visit `/settings`:
1. Under **Models & Engines**, add an OpenAI-compatible API key (or use locally authenticated Codex / AGY / Pi CLIs).
2. Under **Speech** (OFF by default), optionally enable one-click local offline **SenseVoiceSmall INT8 (~270 MB, CPU-only)** (or run `node ./bin/inkvoice.mjs asr install --with-tts`), or configure **Groq / SiliconFlow** alongside free built-in **Edge TTS**.

Development & verification:

```bash
npm run dev
npm run typecheck
npm test
```

## Connect Your AI Agent (MCP)

### Option A: Automatic Registration (Recommended)

```bash
# Auto-detect installed Antigravity / Codex CLI / Claude Code / Claude Desktop / Cursor
# Safely merges inkvoice MCP config and installs skills/inkvoice-whiteboard/SKILL.md
node ./bin/inkvoice.mjs setup

# Preview / target one client / WSL2 -> Windows Antigravity / clean uninstall
node ./bin/inkvoice.mjs setup --dry-run
node ./bin/inkvoice.mjs setup --client antigravity
node ./bin/inkvoice.mjs setup --client antigravity --home /mnt/c/Users/<WindowsUser>
node ./bin/inkvoice.mjs setup --uninstall
```

### Option B: Manual MCP Configuration

Keep InkVoice running (`npm start`, default `http://127.0.0.1:4318`) and open the whiteboard in your browser, then connect via any option below:

#### 1. Claude Desktop / Cursor (stdio MCP)

Add to `claude_desktop_config.json` (Claude Desktop) or `.cursor/mcp.json` (Cursor):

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

If running on a custom host/port, append `"--url", "http://127.0.0.1:4318"` (and optionally `"--board", "<workspaceId>"`).

#### 2. Claude Code CLI

```bash
claude mcp add inkvoice -- node /absolute/path/to/inkvoice/bin/inkvoice.mjs mcp
```

#### 3. Codex CLI

```bash
codex mcp add inkvoice -- node /absolute/path/to/inkvoice/bin/inkvoice.mjs mcp
```

#### 4. Streamable HTTP Clients (e.g. Antigravity)

Point your MCP client directly at:

```text
http://127.0.0.1:4318/mcp
```

### Available MCP Tools & Human-in-the-Loop Handoff

| Tool / Resource | Description |
| --- | --- |
| `canvas_draw` | Draw structured strokes, shapes, curves, washes, and labels inside named frames/layers with live stroke animation in the browser |
| `canvas_diagram` | Auto-layout flowcharts, architecture diagrams, and state machines from declarative nodes, groups, and edges |
| `canvas_edit` | Incrementally append, relabel, lock, delete, or apply surgical `patch_strokes` edits to existing frames/layers |
| `canvas_board` | List pages (`list_pages`), switch pages (`select_page`), create pages (`new_page`), clear (`clear`), or inspect current scene structure (`inspect`) |
| `canvas_snapshot` | Capture the live board and return a **multimodal PNG** (live browser render when connected; pure Node.js headless SVG fallback when offline), structured JSON manifest, user annotations, and exported file paths (`.inkvoice/exports/*.png` / `.svg`) |
| `canvas_wait_for_user` | Show a review banner on the browser whiteboard and pause until the user finishes circling/annotating and clicks **"Done & Hand Back to Agent"**, immediately returning the final PNG + notes + manifest |
| `board_list` | List available whiteboard workspaces |
| `inkvoice://whiteboard/active` | Read-only MCP resource returning the active page and `CanvasSceneV2` JSON |
| `inkvoice://whiteboard/active.svg` | Read-only MCP resource returning headless SVG vector markup of the active board |

## CLI & Environment Variables

```bash
# Start Web + MCP server
node ./bin/inkvoice.mjs start --dir /path/to/workspace --port 4318 --host 127.0.0.1 --data-dir /path/to/data

# Start stdio MCP bridge (launched by Claude / Codex / Cursor)
node ./bin/inkvoice.mjs mcp --url http://127.0.0.1:4318
```

Key environment variables (see [.env.example](./.env.example) for the full list):

- `INKVOICE_PORT`: Server port (default `4318`)
- `INKVOICE_HOST`: Bind address (default `127.0.0.1`)
- `INKVOICE_DATA_DIR`: Standalone data directory (default `.inkvoice`, stores `inkvoice.db` and `exports/`)
- `INKVOICE_WORKSPACE_DIR`: Default workspace directory (default current working directory)
- `INKVOICE_PROXY_URL` / `INKVOICE_USE_ENV_PROXY` / `INKVOICE_NO_PROXY`: Outbound proxy controls. **InkVoice connects directly by default** (without hijacking terminal `HTTP_PROXY`/`HTTPS_PROXY`, while preserving terminal proxy inheritance for `agy`/`codex` subprocesses). Set `INKVOICE_PROXY_URL`, `INKVOICE_USE_ENV_PROXY=1`, or per-provider proxy settings in `/settings` when needed.
- `INKVOICE_AUTH_ENABLED` / `INKVOICE_AUTH_USERNAME` / `INKVOICE_AUTH_PASSWORD`: Optional login auth (off on loopback; **enforced by default on non-loopback binds**, unless explicitly bypassed behind an authenticating HTTPS reverse proxy via `--allow-unauthenticated` or `INKVOICE_ALLOW_UNAUTHENTICATED_REMOTE=1`).

See [docs/local-speech.md](./docs/local-speech.md) for cloud speech providers (Groq / SiliconFlow / OpenAI / Edge TTS / Azure / MiniMax) and optional self-hosted local speech companion adapters under `services/` (FunASR / CosyVoice / KittenTTS / Sherpa-ONNX).

> **Edge TTS Notice**: The built-in pure Node.js Edge TTS client connects to Microsoft's online read-aloud WebSocket endpoint for personal/dev convenience and carries no official SLA or commercial license from Microsoft. For production workloads, use Azure Speech (includes a free F0 tier), OpenAI TTS, MiniMax, or a local open-source TTS engine.

## Security

- Binds to `127.0.0.1` by default with strict `Host` and cross-origin `Origin` validation to guard against DNS Rebinding and cross-site API/WebSocket abuse.
- Refuses unauthenticated non-loopback binds (`--host 0.0.0.0`) by default; when `INKVOICE_AUTH_ENABLED=1`, includes per-IP login rate limiting, logout (`POST /api/auth/logout`), and automatic `Secure` cookies behind HTTPS / reverse proxies.
- Settings endpoints (`/api/settings/models`, `/api/audio/settings`) mask saved API keys and never return plaintext secrets. See [SECURITY.md](./SECURITY.md) for details.

## Packaging & `@inkvoice/sdk`

```bash
npm run pack:sdk
# Output: dist/inkvoice-sdk-0.3.0.tgz
```

Subpath exports:
- `@inkvoice/sdk`: version constant, `configureInkVoiceApi` / `createInkVoiceApi`, `VoiceHomePage`, `VoiceSettingsForm`
- `@inkvoice/sdk/shared`: speech config schemas/types, Canvas V2 protocol/validation/reducer/v1 migration, whiteboard protocol, pure geometry/layout/stroke utilities
- `@inkvoice/sdk/server`: `LocalSpeechService`, `EdgeTtsWorkerClient`, `canvasStore`, `canvasStreamPreview`, `voiceFrontline`, `voiceTurn`, `voiceFolioPreview`, `inkTurn`, `inkStream`, `inkShell`, `inkMap`, `inkReview`, `registerInkAssetRoutes`
- `@inkvoice/sdk/voice`: `useConversationSpeech`, `useVoiceDictation`, `useVoiceWake`, barge-in/level/latency/tab-lock and voice draft helpers
- `@inkvoice/sdk/whiteboard`: `VoiceHomePage`, all `voiceSkins/*` (including `canvasSceneV2` & `canvasDiffPlayback`), `MenuButton`, `ModelMenus`, `Markdown`, `VoiceSubtitle`, `OpenSessionsProvider`
- `@inkvoice/sdk/settings`: `VoiceSettingsForm`
- `@inkvoice/sdk/styles/ink.css`: complete whiteboard stylesheet

## Directory Structure

```text
AGENTS.md                 Deterministic one-shot install & MCP setup runbook for AI coding agents
bin/inkvoice.mjs          Standalone CLI entrypoint (start / setup / mcp / asr)
examples/                 Curated real .inkvoice.json artworks (lossless import & replay)
docs/showcase/            Stroke-by-stroke WebP animations and full-res PNGs for README
showcase.html             Zero-backend static Live Showcase entrypoint (GitHub Pages ready)
skills/                   Reusable Agent Skill (skills/inkvoice-whiteboard/SKILL.md)
licenses/                 Bundled third-party font license texts
scripts/build-sdk.mjs     @inkvoice/sdk build & pack script
scripts/record-showcase.mjs  Headless Chromium + ffmpeg showcase recorder
services/                 Optional local speech companion adapters (funasr / cosyvoice / kittentts / sherpa-tts)
docs/local-speech.md      Cloud & local speech configuration guide
src/shared/               Shared Canvas V2, speech, and tool contracts
src/gateway/              Standalone Fastify backend, SQLite store, Whiteboard MCP server & pure-Node speech services
src/web/                  Standalone web workbench & reusable whiteboard/voice/settings UI
src/sdk/                  @inkvoice/sdk public exports
```

## License & Attributions

- Original source code is licensed under the [MIT License](./LICENSE) (Copyright (c) 2026 zhaoxiao).
- Bundled fonts (Excalifont, Xiaolai SC), stroke-order data (Hanzi Writer Data), and third-party dependencies remain subject to their respective upstream licenses. Full details are in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) and [third-party-assets-manifest.json](./third-party-assets-manifest.json) (also served at runtime via `/ink-licenses.json`, `/ink-fonts/OFL.txt`, `/ink-fonts/XIAOLAI-OFL.txt`, and `/ink-data/ARPHICPL.TXT`).
