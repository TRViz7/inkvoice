# AGENTS.md — One-Shot Setup & Usage Guide for AI Coding Agents

If a user sent you this repository (or asked you to install/connect **InkVoice** so you can draw on a live whiteboard), follow the exact deterministic runbook below. No LLM API key or voice configuration is required for MCP whiteboard usage — **ASR and TTS are OFF by default** (zero extra model downloads or background connections).

---

## One-Shot Install & MCP Registration Runbook

Execute these steps in order:

### 1. Check Node.js Version (`>= 20.19.0`)

```bash
node -v
```

If Node.js is older than `20.19.0`, switch to Node `>= 20.19.0` (e.g., via `nvm`/`fnm`) or ask the user before proceeding.

### 2. Install Dependencies & Build

From the InkVoice repository root:

```bash
npm install
npm run build
```

### 3. Auto-Register InkVoice MCP & Skill

Run the built-in idempotent setup command:

```bash
node ./bin/inkvoice.mjs setup
```

What this does automatically (safely preserving all existing client configs):
- Registers the `inkvoice` MCP server in every detected client on the machine:
  - **Antigravity** (`~/.gemini/config/mcp_config.json`, Streamable HTTP `http://127.0.0.1:4318/mcp`)
  - **Codex CLI** (`~/.codex/config.toml`, stdio bridge)
  - **Claude Code CLI** (`~/.claude.json`, stdio bridge)
  - **Claude Desktop** (`claude_desktop_config.json`, stdio bridge)
  - **Cursor** (`~/.cursor/mcp.json`, stdio bridge)
- Installs the `inkvoice-whiteboard` skill (`skills/inkvoice-whiteboard/SKILL.md`) into `~/.gemini/config/skills/`, `~/.codex/skills/`, and `~/.claude/skills/` when present.

If no client directory was auto-detected, target the active client explicitly:

```bash
node ./bin/inkvoice.mjs setup --client antigravity
# or: --client codex | --client claude-code | --client claude-desktop | --client cursor
# WSL2 -> Windows Antigravity:
node ./bin/inkvoice.mjs setup --client antigravity --home /mnt/c/Users/<WindowsUser>
```

Use `--dry-run` to preview changes, `--json` for structured output, or `--uninstall` to revert cleanly.

> **Optional lightweight local voice (only if the user explicitly asks for offline voice input/output):**
> By default, ASR & TTS stay OFF so whiteboard-only MCP usage has zero extra disk/RAM footprint. If the user asks to enable local offline speech recognition (SenseVoiceSmall INT8, ~270 MB, CPU-only, no Python/GPU/ffmpeg), run:
> ```bash
> node ./bin/inkvoice.mjs asr install --with-tts
> ```
> Or let the user click **Download & Enable** anytime inside `/settings?section=speech`.

### 4. Start the InkVoice Whiteboard Server

First check if InkVoice is already listening on `127.0.0.1:4318`:

- **macOS / Linux (bash/zsh):**
  ```bash
  curl -sf http://127.0.0.1:4318/api/health
  ```
- **Windows (PowerShell):**
  ```powershell
  Invoke-RestMethod http://127.0.0.1:4318/api/health
  ```

If not running, start it in the background (loopback-only, safe by default):

- **macOS / Linux:**
  ```bash
  nohup node ./bin/inkvoice.mjs start --port 4318 --host 127.0.0.1 > /tmp/inkvoice.log 2>&1 &
  ```
- **Windows (PowerShell):**
  ```powershell
  Start-Process -FilePath "node" -ArgumentList "./bin/inkvoice.mjs","start","--port","4318","--host","127.0.0.1" -WorkingDirectory (Get-Location) -WindowStyle Hidden
  ```

Wait 1–2 seconds and verify `http://127.0.0.1:4318/api/health` returns `{"ok":true,"product":"inkvoice",...}`.

### 5. Verify MCP Drawing End-to-End

Verify the Streamable HTTP MCP endpoint works immediately (even before the client reloads MCP):

- **macOS / Linux:**
  ```bash
  curl -sf -X POST http://127.0.0.1:4318/mcp \
    -H "Content-Type: application/json" \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"canvas_diagram","arguments":{"title":"InkVoice Ready","nodes":[{"id":"agent","label":"AI Agent","color":"blue"},{"id":"board","label":"InkVoice Whiteboard","color":"green"}],"edges":[{"from":"agent","to":"board","label":"MCP Live Draw"}]}}}'
  ```
- **Windows (PowerShell):**
  ```powershell
  $body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"canvas_diagram","arguments":{"title":"InkVoice Ready","nodes":[{"id":"agent","label":"AI Agent","color":"blue"},{"id":"board","label":"InkVoice Whiteboard","color":"green"}],"edges":[{"from":"agent","to":"board","label":"MCP Live Draw"}]}}}'
  Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:4318/mcp" -ContentType "application/json" -Body $body
  ```

### 6. Report Back to the User

Tell the user:
1. InkVoice is installed, built, and running at **`http://127.0.0.1:4318`**.
2. Which MCP client config(s) and skill paths were configured.
3. If the current Antigravity / Codex / Claude / Cursor session was already open before step 3, remind them to restart or reload MCP servers once so the new `inkvoice` tools (`canvas_draw`, `canvas_diagram`, `canvas_edit`, `canvas_board`, `canvas_snapshot`, `canvas_wait_for_user`) appear.

---

## Development & Verification (For Code Contributors)

```bash
npm run typecheck   # Web + Server + @inkvoice/sdk TypeScript checks
npm test            # Full Vitest suite
npm run build       # Build Web (dist/web), Server (dist/server), SDK (dist/sdk)
```

Key directories:
- `bin/inkvoice.mjs` — CLI entrypoint (`start`, `setup`, `mcp`)
- `src/gateway/whiteboardMcp.ts` — Standalone zero-`turnId` MCP server & handoff coordinator
- `src/gateway/mcpSetup.ts` — Multi-client MCP & skill auto-configurator
- `src/gateway/mcpStdio.ts` — Stdio JSON-RPC bridge to `POST /mcp`
- `src/shared/canvasV2/` — Authoritative Canvas V2 scene model, validation, and reducers
- `src/web/components/VoiceHomePage.tsx` — Live whiteboard UI & user handoff banner
- `skills/inkvoice-whiteboard/SKILL.md` — Reusable Agent Skill
