#!/usr/bin/env node
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const command = args[0] && !args[0].startsWith("-") ? args[0] : "start";

function readFlag(names) {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    for (const name of names) {
      if (token === name && args[index + 1]) return args[index + 1];
      if (token.startsWith(`${name}=`)) return token.slice(name.length + 1);
    }
  }
  return undefined;
}

if (command === "--help" || command === "-h" || command === "help" || args.includes("--help") || args.includes("-h")) {
  console.log(`InkVoice — Voice-first whiteboard for AI agents

Usage:
  inkvoice start [options]   Start the InkVoice web & MCP gateway server
  inkvoice mcp [options]     Run stdio MCP server bridge for Claude / Codex / Cursor
  inkvoice setup [options]   Auto-register InkVoice MCP & Skill in Antigravity / Codex / Claude / Cursor
  inkvoice asr <action>      Manage optional built-in lightweight local ASR (status | install | remove)

Start Options:
  --port <port>              HTTP/WebSocket server port (default: 4318)
  --host <host>              Bind host (default: 127.0.0.1)
  --dir <path>               Default workspace directory (default: current directory)
  --data-dir <path>          SQLite data directory (default: .inkvoice)
  --allow-unauthenticated    Allow non-loopback bind without built-in auth (reverse proxy only)

MCP Bridge Options:
  --url <url>                InkVoice server base URL (default: http://127.0.0.1:4318)
  --board <boardId>          Optional default workspace ID for MCP tool calls

Setup Options:
  --client <list>            Target clients: all | antigravity | codex | claude-code | claude-desktop | cursor
  --url <url>                InkVoice server base URL (default: http://127.0.0.1:4318)
  --board <boardId>          Optional default workspace ID
  --home <path>              Override target user home directory (e.g. /mnt/c/Users/<Name> from WSL)
  --no-skills                Skip installing the inkvoice-whiteboard SKILL.md
  --local-asr                Also download & enable built-in lightweight local ASR (~270 MB, CPU-only)
  --with-tts                 When used with --local-asr, also enable built-in Edge TTS
  --dry-run                  Preview config changes without writing files
  --uninstall                Remove InkVoice MCP config and installed skills
  --json                     Print structured JSON output

Local ASR Options (inkvoice asr <status|install|remove>):
  --with-tts                 Also enable built-in Edge TTS when running "asr install"
  --no-enable                Download model files without enabling local ASR in settings
  --json                     Print structured JSON output
`);
  process.exit(0);
}

if (command === "setup") {
  process.env.INKVOICE_RUN_SETUP_CLI = "1";
  const setupUrl = new URL("../dist/server/gateway/mcpSetup.js", import.meta.url);
  const setupEntry = fileURLToPath(setupUrl);
  if (!existsSync(setupEntry)) {
    console.error(`InkVoice build artifacts not found at ${setupEntry}. Run "npm run build" first.`);
    process.exit(1);
  }
  await import(setupUrl.href);
  if (args.includes("--local-asr") && !args.includes("--dry-run") && !args.includes("--uninstall")) {
    const asrUrl = new URL("../dist/server/gateway/localAsrCli.js", import.meta.url);
    const asrEntry = fileURLToPath(asrUrl);
    if (!existsSync(asrEntry)) {
      console.error(`InkVoice build artifacts not found at ${asrEntry}. Run "npm run build" first.`);
      process.exit(1);
    }
    const { runLocalAsrCli } = await import(asrUrl.href);
    const asrArgs = ["install"];
    if (args.includes("--with-tts") || args.includes("--enable-tts")) asrArgs.push("--with-tts");
    if (args.includes("--json")) asrArgs.push("--json");
    const code = await runLocalAsrCli(asrArgs);
    if (code !== 0) process.exit(code);
  }
} else if (command === "asr") {
  process.env.INKVOICE_RUN_ASR_CLI = "1";
  const asrUrl = new URL("../dist/server/gateway/localAsrCli.js", import.meta.url);
  const asrEntry = fileURLToPath(asrUrl);
  if (!existsSync(asrEntry)) {
    console.error(`InkVoice build artifacts not found at ${asrEntry}. Run "npm run build" first.`);
    process.exit(1);
  }
  await import(asrUrl.href);
} else if (command === "mcp") {
  const url = readFlag(["--url", "-u"]);
  const board = readFlag(["--board", "-b"]);
  if (url) process.env.INKVOICE_MCP_URL = url;
  if (board) process.env.INKVOICE_MCP_BOARD_ID = board;
  const mcpUrl = new URL("../dist/server/gateway/mcpStdio.js", import.meta.url);
  const mcpEntry = fileURLToPath(mcpUrl);
  if (!existsSync(mcpEntry)) {
    console.error(`InkVoice build artifacts not found at ${mcpEntry}. Run "npm run build" first.`);
    process.exit(1);
  }
  await import(mcpUrl.href);
} else if (command !== "start") {
  console.error(`Unknown command: ${command}. Use "inkvoice start", "inkvoice setup", "inkvoice asr", "inkvoice mcp", or "inkvoice --help".`);
  process.exit(1);
} else {
  const port = readFlag(["--port", "-p"]);
  const host = readFlag(["--host", "-H"]);
  const dir = readFlag(["--dir", "-d"]);
  const dataDir = readFlag(["--data-dir"]);
  const allowUnauthenticated = args.includes("--allow-unauthenticated");

  if (port) process.env.INKVOICE_PORT = port;
  if (host) process.env.INKVOICE_HOST = host;
  if (dir) process.env.INKVOICE_WORKSPACE_DIR = resolve(dir);
  if (dataDir) process.env.INKVOICE_DATA_DIR = resolve(dataDir);
  if (allowUnauthenticated) process.env.INKVOICE_ALLOW_UNAUTHENTICATED_REMOTE = "1";

  const entryUrl = new URL("../dist/server/gateway/main.js", import.meta.url);
  const entry = fileURLToPath(entryUrl);
  if (!existsSync(entry)) {
    console.error(`InkVoice build artifacts not found at ${entry}. Run "npm run build" first.`);
    process.exit(1);
  }
  await import(entryUrl.href);
}
