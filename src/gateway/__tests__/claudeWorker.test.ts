import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildClaudeCatalog, ClaudeWorkerAdapter, parseClaudeControlCatalog, type ClaudeWorkerEvent } from "../workers/claudeWorker.js";

function createFakeClaudeCli(scriptBody: string) {
  const dir = mkdtempSync(join(tmpdir(), "inkvoice-claude-cli-"));
  const binary = join(dir, "fake-claude");
  const logFile = join(dir, "invocations.jsonl");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let stdinText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdinText += c; });
process.stdin.on("end", () => {
  let mcpConfig = null;
  const mcpIdx = args.indexOf("--mcp-config");
  if (mcpIdx >= 0 && args[mcpIdx + 1] && fs.existsSync(args[mcpIdx + 1])) {
    mcpConfig = JSON.parse(fs.readFileSync(args[mcpIdx + 1], "utf8"));
  }
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdinText, mcpConfig, claudecodeEnv: process.env.CLAUDECODE ?? null }) + "\\n");
  ${scriptBody}
});
`;
  writeFileSync(binary, script, "utf8");
  chmodSync(binary, 0o755);
  return {
    cwd: dir,
    binary,
    invocations: () =>
      readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { args: string[]; stdinText: string; mcpConfig: unknown; claudecodeEnv: string | null }),
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

describe("ClaudeWorkerAdapter", () => {
  it("detects Claude Code CLI version, auth status, and live concrete models from control_request initialize", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "inkvoice-claude-cfg-"));
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ model: "opus", effortLevel: "max" }), "utf8");
    const cli = createFakeClaudeCli(`
      if (args[0] === "--version") {
        console.log("2.1.358 (Claude Code)");
        process.exit(0);
      }
      if (args[0] === "auth" && args[1] === "status") {
        console.log(JSON.stringify({ loggedIn: true, authMethod: "oauth_token" }));
        process.exit(0);
      }
      if (args.includes("--input-format")) {
        console.log(JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: "inkvoice-init",
            response: {
              models: [
                { value: "default", resolvedModel: "claude-opus-5-6", displayName: "Default", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
                { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
                { value: "sonnet", resolvedModel: "claude-sonnet-5-6", displayName: "Sonnet", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
                { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] }
              ]
            }
          }
        }));
        process.exit(0);
      }
    `);
    vi.stubEnv("INKVOICE_CLAUDE_BIN", cli.binary);
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    vi.stubEnv("ANTHROPIC_MODEL", "");
    try {
      const adapter = new ClaudeWorkerAdapter();
      const caps = await adapter.getCapabilities(cli.cwd);
      expect(caps.defaultModelId).toBe("claude-opus-5-6");
      expect(caps.defaultThinkingValue).toBe("max");
      expect(caps.models.map((m) => m.id)).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]);
    } finally {
      vi.unstubAllEnvs();
      cli.cleanup();
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("reports unavailable when Claude Code CLI is installed but not signed in and has no API key", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "inkvoice-claude-cfg-"));
    const cli = createFakeClaudeCli(`
      if (args[0] === "--version") {
        console.log("2.1.358 (Claude Code)");
        process.exit(0);
      }
      if (args[0] === "auth" && args[1] === "status") {
        console.log(JSON.stringify({ loggedIn: false }));
        process.exit(0);
      }
    `);
    vi.stubEnv("INKVOICE_CLAUDE_BIN", cli.binary);
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    try {
      const adapter = new ClaudeWorkerAdapter();
      await expect(adapter.getCapabilities(cli.cwd)).rejects.toThrow(/not signed in/i);
    } finally {
      vi.unstubAllEnvs();
      cli.cleanup();
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("streams assistant text, thinking, and scoped HTTP MCP tool deltas cleanly", async () => {
    const cli = createFakeClaudeCli(`
      const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      emit({ type: "system", subtype: "init", session_id: "sess-claude-1" });
      emit({ type: "stream_event", session_id: "sess-claude-1", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Plan diagram" } } });
      emit({ type: "stream_event", session_id: "sess-claude-1", event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu-1", name: "mcp__inkvoice_runtime__canvas_draw", input: {} } } });
      emit({ type: "stream_event", session_id: "sess-claude-1", event: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\\"frameId\\":\\"main\\"}" } } });
      emit({ type: "stream_event", session_id: "sess-claude-1", event: { type: "content_block_stop", index: 1 } });
      emit({ type: "stream_event", session_id: "sess-claude-1", event: { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Done drawing." } } });
      emit({ type: "result", subtype: "success", is_error: false, session_id: "sess-claude-1", result: "Done drawing." });
      process.exit(0);
    `);
    vi.stubEnv("INKVOICE_CLAUDE_BIN", cli.binary);
    vi.stubEnv("CLAUDECODE", "1");
    try {
      const adapter = new ClaudeWorkerAdapter();
      const events: ClaudeWorkerEvent[] = [];
      let submitted = false;
      const result = await adapter.runTurn(
        "run-claude-1",
        {
          cwd: cli.cwd,
          prompt: "Draw an architecture diagram",
          sessionId: null,
          modelId: "sonnet",
          thinkingEffort: "high",
          skipPermissionPrompts: true,
          onPromptSubmitted: () => { submitted = true; },
          mcp: { url: "http://127.0.0.1:4318/mcp/runtime", token: "secret-tok" }
        },
        (ev) => events.push(ev)
      );

      expect(submitted).toBe(true);
      expect(result).toEqual({ sessionId: "sess-claude-1", finalMessage: "Done drawing." });
      expect(events.some((e) => e.type === "session" && e.sessionId === "sess-claude-1")).toBe(true);
      expect(events.some((e) => e.type === "reasoning.delta" && e.delta === "Plan diagram")).toBe(true);
      expect(events.some((e) => e.type === "tool.start" && e.name === "mcp__inkvoice_runtime__canvas_draw")).toBe(true);
      expect(events.some((e) => e.type === "tool.delta" && e.partialJson.includes("frameId"))).toBe(true);
      expect(events.some((e) => e.type === "tool.finish" && e.rawJson === '{"frameId":"main"}')).toBe(true);
      expect(events.some((e) => e.type === "assistant.delta" && e.delta === "Done drawing.")).toBe(true);

      const inv = cli.invocations()[0]!;
      expect(inv.claudecodeEnv).toBeNull();
      expect(inv.args).toContain("--strict-mcp-config");
      expect(inv.args).toContain("--allowedTools");
      expect(inv.args).toContain("mcp__inkvoice_runtime__*");
      expect(inv.args).toContain("--model");
      expect(inv.args).toContain("sonnet");
      expect(inv.args).toContain("--effort");
      expect(inv.args).toContain("high");
      expect(inv.mcpConfig).toEqual({
        mcpServers: {
          inkvoice_runtime: {
            type: "http",
            url: "http://127.0.0.1:4318/mcp/runtime",
            headers: { Authorization: "Bearer secret-tok" }
          }
        }
      });
    } finally {
      vi.unstubAllEnvs();
      cli.cleanup();
    }
  });

  it("prepends custom configured model IDs in buildClaudeCatalog and merges extra API models in parseClaudeControlCatalog", () => {
    const catalog = buildClaudeCatalog({ model: "claude-sonnet-4-6", effortLevel: "medium" });
    expect(catalog.defaultModelId).toBe("claude-sonnet-4-6");
    expect(catalog.defaultThinkingValue).toBe("medium");
    expect(catalog.models.map((m) => m.id)).toContain("claude-opus-4-6");

    const parsed = parseClaudeControlCatalog(
      [
        { value: "default", resolvedModel: "claude-sonnet-4-6" },
        { value: "sonnet", resolvedModel: "claude-sonnet-4-6", displayName: "Sonnet", supportedEffortLevels: ["low", "high"] }
      ],
      {},
      ["claude-opus-4-6", "claude-sonnet-4-6"]
    );
    expect(parsed?.models.map((m) => m.id)).toEqual(["claude-sonnet-4-6", "claude-opus-4-6"]);
  });
});
