import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { patchCodexConfigToml, runMcpSetup } from "../mcpSetup.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.length = 0;
});

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "inkvoice-setup-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("inkvoice setup (one-shot MCP & skill auto-configuration)", () => {
  it("preserves existing Codex config.toml entries while idempotently upserting and removing [mcp_servers.inkvoice]", () => {
    const initial = [
      'model = "gpt-5.4"',
      "",
      "[mcp_servers.other]",
      'command = "npx"',
      'args = ["-y", "other-mcp"]',
      ""
    ].join("\n");

    const added = patchCodexConfigToml(initial, {
      command: "/usr/bin/node",
      args: ["/opt/inkvoice/bin/inkvoice.mjs", "mcp"]
    });
    expect(added.changed).toBe(true);
    expect(added.next).toContain('[mcp_servers.other]');
    expect(added.next).toContain('[mcp_servers.inkvoice]');
    expect(added.next).toContain('command = "/usr/bin/node"');
    expect(added.next).toContain('args = ["/opt/inkvoice/bin/inkvoice.mjs", "mcp"]');

    // Re-running with the same entry is idempotent
    const second = patchCodexConfigToml(added.next, {
      command: "/usr/bin/node",
      args: ["/opt/inkvoice/bin/inkvoice.mjs", "mcp"]
    });
    expect(second.changed).toBe(false);

    // Uninstalling cleanly removes only inkvoice and preserves [mcp_servers.other]
    const removed = patchCodexConfigToml(added.next, null);
    expect(removed.changed).toBe(true);
    expect(removed.next).not.toContain("mcp_servers.inkvoice");
    expect(removed.next).toContain("[mcp_servers.other]");
    expect(removed.next).toContain('model = "gpt-5.4"');
  });

  it("auto-detects installed clients, merges configs safely, installs skills, and cleanly uninstalls", () => {
    const home = makeTempHome();
    const repoRoot = makeTempHome();
    mkdirSync(join(repoRoot, "bin"), { recursive: true });
    mkdirSync(join(repoRoot, "skills", "inkvoice-whiteboard"), { recursive: true });
    writeFileSync(join(repoRoot, "skills", "inkvoice-whiteboard", "SKILL.md"), "---\nname: inkvoice-whiteboard\n---\nSkill body\n");

    // Simulate Codex, Claude Code, and Cursor already installed on the machine (no Claude Desktop)
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), 'model = "o3"\n');
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ theme: "dark", mcpServers: { existing: { command: "echo", args: ["hi"] } } }, null, 2)
    );
    mkdirSync(join(home, ".cursor"), { recursive: true });

    const binPath = join(repoRoot, "bin", "inkvoice.mjs");
    const summary = runMcpSetup({
      homeDir: home,
      platform: "linux",
      repoRoot,
      binPath,
      nodeExecPath: "/usr/local/bin/node",
      serverUrl: "http://127.0.0.1:4318"
    });

    const byClient = new Map(summary.results.map((r) => [r.client, r]));
    expect(byClient.get("codex")?.status).toBe("configured");
    expect(byClient.get("claude-code")?.status).toBe("configured");
    expect(byClient.get("cursor")?.status).toBe("configured");
    expect(byClient.get("claude-desktop")?.status).toBe("skipped");

    // Verify existing Claude Code keys & servers were preserved
    const claudeJson = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    expect(claudeJson.theme).toBe("dark");
    expect(claudeJson.mcpServers.existing).toEqual({ command: "echo", args: ["hi"] });
    expect(claudeJson.mcpServers.inkvoice).toEqual({
      type: "stdio",
      command: "/usr/local/bin/node",
      args: [binPath, "mcp"]
    });

    // Verify skills installed for Codex and Claude Code
    expect(existsSync(join(home, ".codex", "skills", "inkvoice-whiteboard", "SKILL.md"))).toBe(true);
    expect(existsSync(join(home, ".claude", "skills", "inkvoice-whiteboard", "SKILL.md"))).toBe(true);
    expect(byClient.get("antigravity")?.status).toBe("skipped");

    // Dry-run uninstall does not modify disk
    const dryUninstall = runMcpSetup({
      homeDir: home,
      platform: "linux",
      repoRoot,
      binPath,
      uninstall: true,
      dryRun: true
    });
    expect(dryUninstall.results.find((r) => r.client === "codex")?.status).toBe("removed");
    expect(existsSync(join(home, ".codex", "skills", "inkvoice-whiteboard", "SKILL.md"))).toBe(true);

    // Real uninstall removes MCP entries and installed skills cleanly
    const realUninstall = runMcpSetup({
      homeDir: home,
      platform: "linux",
      repoRoot,
      binPath,
      uninstall: true
    });
    expect(realUninstall.results.find((r) => r.client === "codex")?.status).toBe("removed");
    expect(realUninstall.results.find((r) => r.client === "claude-code")?.status).toBe("removed");
    expect(existsSync(join(home, ".codex", "skills", "inkvoice-whiteboard"))).toBe(false);
    expect(existsSync(join(home, ".claude", "skills", "inkvoice-whiteboard"))).toBe(false);

    const claudeAfter = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    expect(claudeAfter.mcpServers.existing).toEqual({ command: "echo", args: ["hi"] });
    expect(claudeAfter.mcpServers.inkvoice).toBeUndefined();
  });

  it("creates target config when an explicit --client is requested even if not yet present", () => {
    const home = makeTempHome();
    const repoRoot = makeTempHome();
    const binPath = join(repoRoot, "bin", "inkvoice.mjs");
    const res = runMcpSetup({
      clients: ["claude-desktop"],
      homeDir: home,
      platform: "darwin",
      repoRoot,
      binPath,
      nodeExecPath: "/opt/homebrew/bin/node",
      serverUrl: "http://127.0.0.1:5000"
    });
    expect(res.results).toHaveLength(1);
    expect(res.results[0].status).toBe("configured");
    const cfg = JSON.parse(readFileSync(res.results[0].configPath, "utf8"));
    expect(cfg.mcpServers.inkvoice).toEqual({
      command: "/opt/homebrew/bin/node",
      args: [binPath, "mcp", "--url", "http://127.0.0.1:5000"]
    });
  });

  it("auto-detects Antigravity, writes Streamable HTTP mcp_config.json + skill, preserves other servers, and uninstalls cleanly", () => {
    const home = makeTempHome();
    const repoRoot = makeTempHome();
    mkdirSync(join(repoRoot, "bin"), { recursive: true });
    mkdirSync(join(repoRoot, "skills", "inkvoice-whiteboard"), { recursive: true });
    writeFileSync(
      join(repoRoot, "skills", "inkvoice-whiteboard", "SKILL.md"),
      "---\nname: inkvoice-whiteboard\n---\nAntigravity skill\n"
    );

    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { "cua-driver": { command: "cua-driver.exe", args: ["mcp"] } } }, null, 2)
    );

    const binPath = join(repoRoot, "bin", "inkvoice.mjs");
    const summary = runMcpSetup({
      homeDir: home,
      platform: "win32",
      repoRoot,
      binPath,
      serverUrl: "http://127.0.0.1:4318",
      boardId: "ws-demo"
    });

    const agy = summary.results.find((r) => r.client === "antigravity");
    expect(agy?.detected).toBe(true);
    expect(agy?.status).toBe("configured");
    expect(agy?.skillStatus).toBe("installed");

    const cfg = JSON.parse(readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8"));
    expect(cfg.mcpServers["cua-driver"]).toEqual({ command: "cua-driver.exe", args: ["mcp"] });
    expect(cfg.mcpServers.inkvoice).toEqual({ url: "http://127.0.0.1:4318/mcp?boardId=ws-demo" });
    expect(existsSync(join(home, ".gemini", "config", "skills", "inkvoice-whiteboard", "SKILL.md"))).toBe(true);

    const removed = runMcpSetup({
      clients: ["antigravity"],
      homeDir: home,
      platform: "win32",
      repoRoot,
      binPath,
      uninstall: true
    });
    expect(removed.results[0].status).toBe("removed");
    expect(existsSync(join(home, ".gemini", "config", "skills", "inkvoice-whiteboard"))).toBe(false);
    const cfgAfter = JSON.parse(readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8"));
    expect(cfgAfter.mcpServers["cua-driver"]).toEqual({ command: "cua-driver.exe", args: ["mcp"] });
    expect(cfgAfter.mcpServers.inkvoice).toBeUndefined();
  });
});
