import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type SupportedMcpClient = "antigravity" | "codex" | "claude-code" | "claude-desktop" | "cursor";

export interface McpSetupOptions {
  clients?: SupportedMcpClient[] | "all";
  serverUrl?: string;
  boardId?: string;
  dryRun?: boolean;
  uninstall?: boolean;
  installSkills?: boolean;
  homeDir?: string;
  platform?: NodeJS.Platform;
  appDataDir?: string;
  nodeExecPath?: string;
  binPath?: string;
  repoRoot?: string;
}

export interface ClientSetupResult {
  client: SupportedMcpClient;
  label: string;
  configPath: string;
  detected: boolean;
  status: "configured" | "removed" | "skipped" | "unchanged";
  skillPath?: string;
  skillStatus?: "installed" | "removed" | "skipped";
  note?: string;
}

export interface McpSetupSummary {
  dryRun: boolean;
  uninstall: boolean;
  serverUrl: string;
  binPath: string;
  nodeExecPath: string;
  results: ClientSetupResult[];
}

const DEFAULT_SERVER_URL = "http://127.0.0.1:4318";
const ALL_CLIENTS: SupportedMcpClient[] = ["antigravity", "codex", "claude-code", "claude-desktop", "cursor"];
const SKILL_DIR_NAME = "inkvoice-whiteboard";

function defaultRepoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Handles both src/gateway/mcpSetup.ts and dist/server/gateway/mcpSetup.js
  const candidateDist = resolve(here, "../../..");
  if (existsSync(join(candidateDist, "bin", "inkvoice.mjs"))) return candidateDist;
  const candidateSrc = resolve(here, "../..");
  if (existsSync(join(candidateSrc, "bin", "inkvoice.mjs"))) return candidateSrc;
  return process.cwd();
}

export function buildInkVoiceMcpArgs(binPath: string, serverUrl: string, boardId?: string): string[] {
  const args = [binPath, "mcp"];
  const normalizedUrl = serverUrl.trim().replace(/\/+$/, "");
  if (normalizedUrl && normalizedUrl !== DEFAULT_SERVER_URL) {
    args.push("--url", normalizedUrl);
  }
  const trimmedBoard = boardId?.trim();
  if (trimmedBoard) {
    args.push("--board", trimmedBoard);
  }
  return args;
}

export function buildInkVoiceHttpMcpUrl(serverUrl: string, boardId?: string): string {
  const normalizedUrl = (serverUrl.trim() || DEFAULT_SERVER_URL).replace(/\/+$/, "");
  const endpoint = normalizedUrl.endsWith("/mcp") ? normalizedUrl : `${normalizedUrl}/mcp`;
  const trimmedBoard = boardId?.trim();
  if (!trimmedBoard) return endpoint;
  const separator = endpoint.includes("?") ? "&" : "?";
  return `${endpoint}${separator}boardId=${encodeURIComponent(trimmedBoard)}`;
}

function tomlEscapeString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Idempotently upsert or remove the `[mcp_servers.inkvoice]` table in a TOML file
 * while preserving every other section, comment, and formatting outside that table.
 */
export function patchCodexConfigToml(
  existingToml: string,
  entry: { command: string; args: string[] } | null
): { next: string; changed: boolean } {
  const normalized = existingToml.replace(/\r\n/g, "\n");
  const lines = normalized.length ? normalized.split("\n") : [];

  const isInkVoiceSectionHeader = (line: string) =>
    /^\s*\[\s*mcp_servers\.inkvoice(?:\s*\.\s*[^\]]+)?\s*\]\s*(?:#.*)?$/.test(line);
  const isAnyTableHeader = (line: string) => /^\s*\[/.test(line);

  const keptLines: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (isAnyTableHeader(line)) {
      skipping = isInkVoiceSectionHeader(line);
    }
    if (!skipping) {
      keptLines.push(line);
    }
  }

  // Collapse excess trailing blank lines
  while (keptLines.length > 0 && keptLines[keptLines.length - 1].trim() === "") {
    keptLines.pop();
  }

  if (!entry) {
    const next = keptLines.length ? `${keptLines.join("\n")}\n` : "";
    return { next, changed: next !== existingToml };
  }

  const block = [
    "[mcp_servers.inkvoice]",
    `command = ${tomlEscapeString(entry.command)}`,
    `args = [${entry.args.map(tomlEscapeString).join(", ")}]`
  ];

  const merged = keptLines.length ? [...keptLines, "", ...block] : block;
  const next = `${merged.join("\n")}\n`;
  return { next, changed: next !== existingToml };
}

function patchJsonMcpFile(
  existingText: string | null,
  entry: Record<string, unknown> | null
): { next: string; changed: boolean } {
  let root: Record<string, unknown> = {};
  if (existingText && existingText.trim()) {
    const parsed = JSON.parse(existingText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Existing JSON config root must be an object.");
    }
    root = parsed as Record<string, unknown>;
  }

  const existingServers =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? ({ ...(root.mcpServers as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  if (!entry) {
    if (!("inkvoice" in existingServers)) {
      return { next: existingText ?? "", changed: false };
    }
    delete existingServers.inkvoice;
    root.mcpServers = existingServers;
  } else {
    existingServers.inkvoice = entry;
    root.mcpServers = existingServers;
  }

  const next = `${JSON.stringify(root, null, 2)}\n`;
  return { next, changed: next !== (existingText ?? "") };
}

function resolveClientTarget(
  client: SupportedMcpClient,
  home: string,
  platform: NodeJS.Platform,
  appDataDir?: string
): { label: string; configPath: string; detectPaths: string[]; skillDir?: string } {
  switch (client) {
    case "antigravity":
      return {
        label: "Antigravity",
        configPath: join(home, ".gemini", "config", "mcp_config.json"),
        detectPaths: [
          join(home, ".gemini", "config"),
          join(home, ".gemini", "antigravity"),
          join(home, ".gemini", "antigravity-cli")
        ],
        skillDir: join(home, ".gemini", "config", "skills", SKILL_DIR_NAME)
      };
    case "codex":
      return {
        label: "Codex CLI",
        configPath: join(home, ".codex", "config.toml"),
        detectPaths: [join(home, ".codex")],
        skillDir: join(home, ".codex", "skills", SKILL_DIR_NAME)
      };
    case "claude-code":
      return {
        label: "Claude Code CLI",
        configPath: join(home, ".claude.json"),
        detectPaths: [join(home, ".claude.json"), join(home, ".claude")],
        skillDir: join(home, ".claude", "skills", SKILL_DIR_NAME)
      };
    case "claude-desktop": {
      let baseDir: string;
      if (platform === "darwin") {
        baseDir = join(home, "Library", "Application Support", "Claude");
      } else if (platform === "win32") {
        baseDir = join(appDataDir || join(home, "AppData", "Roaming"), "Claude");
      } else {
        baseDir = join(home, ".config", "Claude");
      }
      return {
        label: "Claude Desktop",
        configPath: join(baseDir, "claude_desktop_config.json"),
        detectPaths: [baseDir]
      };
    }
    case "cursor":
      return {
        label: "Cursor",
        configPath: join(home, ".cursor", "mcp.json"),
        detectPaths: [join(home, ".cursor")]
      };
  }
}

export function runMcpSetup(options: McpSetupOptions = {}): McpSetupSummary {
  const home = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  const appDataDir = options.appDataDir ?? process.env.APPDATA;
  const repoRoot = options.repoRoot ?? defaultRepoRoot();
  const binPath = options.binPath ?? join(repoRoot, "bin", "inkvoice.mjs");
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const serverUrl = (options.serverUrl?.trim() || DEFAULT_SERVER_URL).replace(/\/+$/, "");
  const dryRun = Boolean(options.dryRun);
  const uninstall = Boolean(options.uninstall);
  const installSkills = options.installSkills !== false;
  const explicitClients = options.clients && options.clients !== "all" ? options.clients : null;
  const targetClients = explicitClients ?? ALL_CLIENTS;

  const args = buildInkVoiceMcpArgs(binPath, serverUrl, options.boardId);
  const httpMcpUrl = buildInkVoiceHttpMcpUrl(serverUrl, options.boardId);
  const sourceSkillFile = join(repoRoot, "skills", SKILL_DIR_NAME, "SKILL.md");
  const sourceSkillContent = existsSync(sourceSkillFile) ? readFileSync(sourceSkillFile, "utf8") : null;

  const results: ClientSetupResult[] = [];

  for (const client of targetClients) {
    const target = resolveClientTarget(client, home, platform, appDataDir);
    const detected = target.detectPaths.some((p) => existsSync(p));
    const shouldWrite = Boolean(explicitClients) || detected;

    if (!shouldWrite) {
      results.push({
        client,
        label: target.label,
        configPath: target.configPath,
        detected: false,
        status: "skipped",
        note: "Client config directory not found (pass --client " + client + " to create it)."
      });
      continue;
    }

    const exists = existsSync(target.configPath);
    const existingText = exists ? readFileSync(target.configPath, "utf8") : null;
    let patch: { next: string; changed: boolean };

    if (client === "antigravity") {
      patch = patchJsonMcpFile(existingText, uninstall ? null : { url: httpMcpUrl });
    } else if (client === "codex") {
      patch = patchCodexConfigToml(existingText ?? "", uninstall ? null : { command: nodeExecPath, args });
    } else if (client === "claude-code") {
      patch = patchJsonMcpFile(
        existingText,
        uninstall ? null : { type: "stdio", command: nodeExecPath, args }
      );
    } else {
      patch = patchJsonMcpFile(existingText, uninstall ? null : { command: nodeExecPath, args });
    }

    if (patch.changed && !dryRun) {
      mkdirSync(dirname(target.configPath), { recursive: true });
      writeFileSync(target.configPath, patch.next, "utf8");
    }

    const status: ClientSetupResult["status"] = uninstall
      ? patch.changed
        ? "removed"
        : "unchanged"
      : patch.changed
        ? "configured"
        : "unchanged";

    let skillPath: string | undefined;
    let skillStatus: ClientSetupResult["skillStatus"];
    if (installSkills && target.skillDir) {
      const destSkillFile = join(target.skillDir, "SKILL.md");
      skillPath = destSkillFile;
      if (uninstall) {
        if (existsSync(target.skillDir)) {
          if (!dryRun) rmSync(target.skillDir, { recursive: true, force: true });
          skillStatus = "removed";
        } else {
          skillStatus = "skipped";
        }
      } else if (sourceSkillContent) {
        const currentSkill = existsSync(destSkillFile) ? readFileSync(destSkillFile, "utf8") : null;
        if (currentSkill !== sourceSkillContent) {
          if (!dryRun) {
            mkdirSync(target.skillDir, { recursive: true });
            writeFileSync(destSkillFile, sourceSkillContent, "utf8");
          }
          skillStatus = "installed";
        } else {
          skillStatus = "installed";
        }
      }
    }

    results.push({
      client,
      label: target.label,
      configPath: target.configPath,
      detected,
      status,
      ...(skillPath ? { skillPath, skillStatus } : {})
    });
  }

  return {
    dryRun,
    uninstall,
    serverUrl,
    binPath,
    nodeExecPath,
    results
  };
}

function parseClientArg(raw: string | undefined): SupportedMcpClient[] | "all" {
  if (!raw || raw.trim().toLowerCase() === "all") return "all";
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const valid: SupportedMcpClient[] = [];
  for (const part of parts) {
    if (part === "claude") {
      valid.push("claude-code");
    } else if (part === "agy") {
      valid.push("antigravity");
    } else if (ALL_CLIENTS.includes(part as SupportedMcpClient)) {
      valid.push(part as SupportedMcpClient);
    } else {
      throw new Error(`Unknown client "${part}". Supported: all, ${ALL_CLIENTS.join(", ")}`);
    }
  }
  return [...new Set(valid)];
}

export function runMcpSetupCli(argv: string[]): number {
  const readFlag = (names: string[]): string | undefined => {
    for (let i = 0; i < argv.length; i += 1) {
      const tok = argv[i];
      for (const name of names) {
        if (tok === name && argv[i + 1]) return argv[i + 1];
        if (tok.startsWith(`${name}=`)) return tok.slice(name.length + 1);
      }
    }
    return undefined;
  };

  const hasFlag = (names: string[]) => names.some((n) => argv.includes(n));
  const clients = parseClientArg(readFlag(["--client", "-c"]));
  const serverUrl = readFlag(["--url", "-u"]) ?? process.env.INKVOICE_MCP_URL ?? DEFAULT_SERVER_URL;
  const boardId = readFlag(["--board", "-b"]) ?? process.env.INKVOICE_MCP_BOARD_ID;
  const homeDir = readFlag(["--home"]);
  const dryRun = hasFlag(["--dry-run"]);
  const uninstall = hasFlag(["--uninstall", "--remove"]);
  const installSkills = !hasFlag(["--no-skills"]);
  const asJson = hasFlag(["--json"]);

  const summary = runMcpSetup({
    clients,
    serverUrl,
    boardId,
    ...(homeDir ? { homeDir: resolve(homeDir) } : {}),
    dryRun,
    uninstall,
    installSkills
  });

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  }

  const modeLabel = `${uninstall ? "Uninstall" : "Setup"}${dryRun ? " (dry-run)" : ""}`;
  console.log(`\nInkVoice MCP ${modeLabel}`);
  console.log(`  Server URL : ${summary.serverUrl}`);
  console.log(`  Bridge CLI : ${summary.nodeExecPath} ${summary.binPath} mcp\n`);

  let touched = 0;
  for (const r of summary.results) {
    const icon =
      r.status === "configured" || r.status === "removed"
        ? "✓"
        : r.status === "unchanged"
          ? "•"
          : "–";
    console.log(`  ${icon} ${r.label.padEnd(16)} [${r.status}]  ${r.configPath}`);
    if (r.skillPath && r.skillStatus && r.skillStatus !== "skipped") {
      console.log(`    ↳ skill [${r.skillStatus}]  ${r.skillPath}`);
    }
    if (r.note) {
      console.log(`    ↳ ${r.note}`);
    }
    if (r.status === "configured" || r.status === "unchanged" || r.status === "removed") {
      touched += 1;
    }
  }

  if (!uninstall) {
    if (touched === 0) {
      console.log(
        `\nNo supported MCP client directories were auto-detected. Run with an explicit target, e.g.:\n` +
          `  node ${summary.binPath} setup --client antigravity\n` +
          `  node ${summary.binPath} setup --client codex\n` +
          `  node ${summary.binPath} setup --client claude-code\n` +
          `  node ${summary.binPath} setup --client cursor\n`
      );
    } else {
      console.log(
        `\nNext steps:\n` +
          `  1. Start InkVoice whiteboard server:  npm start  (or: node ${summary.binPath} start)\n` +
          `  2. Open your browser at:              ${summary.serverUrl}\n` +
          `  3. Reload MCP or start a new session in Antigravity / Codex / Claude / Cursor, then ask your agent to draw on the whiteboard!\n`
      );
    }
  }

  return 0;
}

// Execute when invoked directly via `bin/inkvoice.mjs setup`
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain || process.env.INKVOICE_RUN_SETUP_CLI === "1") {
  const idx = process.argv.indexOf("setup");
  const cliArgs = idx >= 0 ? process.argv.slice(idx + 1) : process.argv.slice(2);
  process.exitCode = runMcpSetupCli(cliArgs);
}
