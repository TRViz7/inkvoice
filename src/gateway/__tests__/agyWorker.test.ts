import { describe, expect, it, vi } from "vitest";
import { AgyWorkerAdapter, applyAgySettings, parseAgyCatalog } from "../workers/agyWorker.js";
import { runtimeCliFixture } from "./runtimeCliFixture.js";

const session = {
  sessionId: "agy-session",
  configOptions: [
    { id: "model", currentValue: "gemini-4-neon", options: ["gemini-4-neon", "claude-opus-5-5", "gemini-pro-orchestrator-neon"].map((value) => ({ value })) },
    { id: "thought_level", currentValue: "xhigh", options: ["high", "xhigh"].map((value) => ({ value })) },
    { id: "mode", currentValue: "default", options: ["default", "accept-edits", "auto", "plan"].map((value) => ({ value })) }
  ],
  models: {
    availableModels: ["gemini-4-neon-high", "gemini-4-neon-xhigh", "claude-opus-5-5-high", "claude-opus-5-5-low",
      "claude-opus-5-5-medium", "gemini-pro-orchestrator-neon"].map((modelId) => ({ modelId }))
  }
};

describe("AGY native runtime capabilities", () => {
  it('steers a live voice prompt on the same ACP connection without cancelling it', async () => {
    const cli = runtimeCliFixture(`
      switch (request.method) {
        case 'initialize': rpc(request.id, {protocolVersion: 1, agentCapabilities: {}}); break;
        case 'session/new': rpc(request.id, ${JSON.stringify(session)}); break;
        case 'session/prompt':
          if (request.params.prompt[0].text === 'draw') globalThis.initial = request.id;
          else {
            rpc(globalThis.initial, { stopReason: 'end_turn' });
            setTimeout(() => rpc(request.id, { stopReason: 'end_turn' }), 20);
          }
          break;
      }
    `);
    vi.stubEnv('INKVOICE_AGY_BIN', cli.binary);
    try {
      const adapter = new AgyWorkerAdapter();
      let ready!: () => void;
      const started = new Promise<void>(resolve => { ready = resolve; });
      const turn = adapter.runTurn('voice', { cwd: cli.cwd, prompt: 'draw', sessionId: null, onPromptSubmitted: ready }, () => {}, async () => 'deny');
      await started;
      expect(await adapter.steerVoice('voice', 'add Redis')).toBe(true);
      await turn;
      expect(await adapter.steerVoice('voice', 'late')).toBe(false);
      expect(cli.requests().map(r => r.method)).toEqual(['initialize', 'session/new', 'session/prompt', 'session/prompt']);
      expect(cli.requests().at(-1)?.params?.sessionId).toBe('agy-session');
    } finally {
      vi.unstubAllEnvs();
      cli.cleanup();
    }
  });

  it("maps per-model thinking, exact non-reasoning models, and native execution modes", () => {
    const catalog = parseAgyCatalog(session);
    expect(catalog.models.map((model) => model.thinkingOptions.map(({ value }) => value))).toEqual([
      ["high", "xhigh"], ["low", "medium", "high"], []
    ]);
    expect(catalog.defaultModelId).toBe("gemini-4-neon");
    expect(catalog.defaultThinkingValue).toBe("xhigh");
    expect(catalog.extraOptions[0]?.options.map(({ value }) => value)).toEqual(["default", "accept-edits", "auto", "plan"]);
  });

  it("closes a discovery session and sets model, thought level and mode before prompting", async () => {
    const cli = runtimeCliFixture(`
      const session = ${JSON.stringify(session)};
      switch (request.method) {
        case 'initialize': rpc(request.id, { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {}, resume: {} } } }); break;
        case 'session/new': case 'session/resume': case 'session/set_config_option': rpc(request.id, session); break;
        case 'session/close': rpc(request.id, {}); break;
        case 'session/prompt': rpc(request.id, { stopReason: 'end_turn' }); break;
      }
    `);
    vi.stubEnv("INKVOICE_AGY_BIN", cli.binary);
    try {
      const adapter = new AgyWorkerAdapter();
      await expect(adapter.getCapabilities(cli.cwd)).resolves.toMatchObject({ defaultModelId: "gemini-4-neon" });
      await adapter.runTurn("worker", {
        cwd: cli.cwd, prompt: "hello", sessionId: "agy-session", modelId: "gemini-4-neon",
        thinkingEffort: "xhigh", mode: "plan", mcp: { url: "http://127.0.0.1/mcp/runtime", token: "scoped" }
      }, () => {}, async () => "deny");
      const requests = cli.requests();
      expect(requests.map(({ method }) => method)).toEqual([
        "initialize", "session/new", "session/close", "initialize", "session/resume",
        "session/set_config_option", "session/set_config_option", "session/set_config_option", "session/prompt"
      ]);
      expect(requests.slice(5, 8).map(({ params }) => [params?.configId, params?.value])).toEqual([
        ["model", "gemini-4-neon"], ["thought_level", "xhigh"], ["mode", "plan"]
      ]);
      expect(requests[4].params?.mcpServers).toEqual([
        { type: "http", name: "inkvoice", url: "http://127.0.0.1/mcp/runtime", headers: [{ name: "Authorization", value: "Bearer scoped" }] }
      ]);
    } finally {
      vi.unstubAllEnvs();
      cli.cleanup();
    }
  });

  it("skips a thought level missing after a model change", async () => {
    const set = vi.fn(async () => session);
    await applyAgySettings(session, { modelId: "gemini-4-neon", thinkingEffort: "low", mode: "plan" }, set);
    expect(set.mock.calls).toEqual([["model", "gemini-4-neon"], ["mode", "plan"]]);
  });

  it("normalizes combined model+effort IDs to base model ID when configOptions lists base models", async () => {
    const set = vi.fn(async () => session);
    await applyAgySettings(session, { modelId: "gemini-4-neon-xhigh", thinkingEffort: null, mode: "default" }, set);
    expect(set.mock.calls).toEqual([["model", "gemini-4-neon"], ["thought_level", "xhigh"], ["mode", "default"]]);
  });

  it("retries once on a fresh AGY connection when startup model catalog is empty due to proxy/network timeout", async () => {
    const cli = runtimeCliFixture(`
      const fs = require('node:fs');
      const session = ${JSON.stringify(session)};
      const attemptFile = process.cwd() + '/agy-attempt.txt';
      const readAttempt = () => (fs.existsSync(attemptFile) ? Number(fs.readFileSync(attemptFile, 'utf8')) : 0);
      switch (request.method) {
        case 'initialize':
          fs.writeFileSync(attemptFile, String(readAttempt() + 1));
          rpc(request.id, { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {}, resume: {} } } });
          break;
        case 'session/new':
        case 'session/resume':
          if (readAttempt() === 1) {
            rpc(request.id, { sessionId: 'agy-session', configOptions: [], models: { availableModels: [] } });
          } else {
            rpc(request.id, session);
          }
          break;
        case 'session/set_config_option':
          if (readAttempt() === 1) {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32602, message: 'Unknown model ID: gemini-4-neon' } }) + '\\n');
          } else {
            rpc(request.id, session);
          }
          break;
        case 'session/prompt':
          rpc(request.id, { stopReason: 'end_turn' });
          break;
      }
    `);
    vi.stubEnv("INKVOICE_AGY_BIN", cli.binary);
    try {
      const adapter = new AgyWorkerAdapter();
      await adapter.runTurn("worker-retry", {
        cwd: cli.cwd, prompt: "hello", sessionId: null, modelId: "gemini-4-neon",
        thinkingEffort: "xhigh", mode: "default"
      }, () => {}, async () => "deny");
      expect(cli.requests().filter(({ method }) => method === "initialize")).toHaveLength(2);
      expect(cli.requests().filter(({ method }) => method === "session/prompt")).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
      cli.cleanup();
    }
  });

  it("reports a clear network/catalog error when AGY returns Unknown model ID with an empty model catalog", async () => {
    const emptySession = { sessionId: "agy-session", configOptions: [], models: { availableModels: [] } };
    const set = vi.fn(async () => {
      throw new Error("AGY: Unknown model ID: gemini-4-neon");
    });
    await expect(
      applyAgySettings(emptySession, { modelId: "gemini-4-neon", thinkingEffort: "high", mode: "default" }, set)
    ).rejects.toThrow(/failed to load available models/i);
  });

  it("reuses a keep-alive AGY connection across turns and skips repeated handshake and unchanged config RPCs", async () => {
    const cli = runtimeCliFixture(`
      const session = ${JSON.stringify(session)};
      switch (request.method) {
        case 'initialize': rpc(request.id, { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {}, resume: {} } } }); break;
        case 'session/new': case 'session/resume': case 'session/set_config_option': rpc(request.id, session); break;
        case 'session/prompt': rpc(request.id, { stopReason: 'end_turn' }); break;
      }
    `);
    vi.stubEnv("INKVOICE_AGY_BIN", cli.binary);
    const adapter = new AgyWorkerAdapter({ idleTimeoutMs: 60_000, maxIdleConnections: 4 });
    try {
      await adapter.runTurn("run-1", {
        keepAliveKey: "sess-1", cwd: cli.cwd, prompt: "first", sessionId: "agy-session",
        modelId: "gemini-4-neon", thinkingEffort: "xhigh", mode: "plan",
        mcp: { url: "http://127.0.0.1/mcp/runtime", token: "scoped" }
      }, () => {}, async () => "deny");

      await adapter.runTurn("run-2", {
        keepAliveKey: "sess-1", cwd: cli.cwd, prompt: "second", sessionId: "agy-session",
        modelId: "gemini-4-neon", thinkingEffort: "xhigh", mode: "plan",
        mcp: { url: "http://127.0.0.1/mcp/runtime", token: "scoped" }
      }, () => {}, async () => "deny");

      await adapter.runTurn("run-3", {
        keepAliveKey: "sess-1", cwd: cli.cwd, prompt: "third", sessionId: "agy-session",
        modelId: "gemini-4-neon", thinkingEffort: "xhigh", mode: "auto",
        mcp: { url: "http://127.0.0.1/mcp/runtime", token: "scoped" }
      }, () => {}, async () => "deny");

      const requests = cli.requests();
      expect(requests.map(({ method }) => method)).toEqual([
        "initialize", "session/resume",
        "session/set_config_option", "session/set_config_option", "session/set_config_option",
        "session/prompt",
        "session/prompt",
        "session/set_config_option",
        "session/prompt"
      ]);
      expect(requests[7].params).toEqual({ sessionId: "agy-session", configId: "mode", value: "auto" });
    } finally {
      adapter.closeAll();
      vi.unstubAllEnvs();
      cli.cleanup();
    }
  });

  it("evicts idle AGY connections after idleTimeoutMs", async () => {
    const cli = runtimeCliFixture(`
      const session = ${JSON.stringify(session)};
      switch (request.method) {
        case 'initialize': rpc(request.id, { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {}, resume: {} } } }); break;
        case 'session/new': case 'session/resume': case 'session/set_config_option': rpc(request.id, session); break;
        case 'session/prompt': rpc(request.id, { stopReason: 'end_turn' }); break;
      }
    `);
    vi.stubEnv("INKVOICE_AGY_BIN", cli.binary);
    const adapter = new AgyWorkerAdapter({ idleTimeoutMs: 40, maxIdleConnections: 4 });
    try {
      await adapter.runTurn("run-1", {
        keepAliveKey: "sess-idle", cwd: cli.cwd, prompt: "first", sessionId: "agy-session"
      }, () => {}, async () => "deny");

      await new Promise((resolve) => setTimeout(resolve, 90));

      await adapter.runTurn("run-2", {
        keepAliveKey: "sess-idle", cwd: cli.cwd, prompt: "second", sessionId: "agy-session"
      }, () => {}, async () => "deny");

      expect(cli.requests().filter(({ method }) => method === "initialize")).toHaveLength(2);
    } finally {
      adapter.closeAll();
      vi.unstubAllEnvs();
      cli.cleanup();
    }
  });
});
