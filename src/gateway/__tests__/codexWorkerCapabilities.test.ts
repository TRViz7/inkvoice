import { expect, it, vi } from "vitest";
import { CodexWorkerAdapter } from "../workers/codexWorker.js";
import { runtimeCliFixture } from "./runtimeCliFixture.js";

it('addresses voice steering to the live native turn and rejects late updates', async () => {
  const cli = runtimeCliFixture(`
    switch (request.method) {
      case 'initialize': rpc(request.id, {}); break;
      case 'thread/start': rpc(request.id, { thread: { id: 'thread' } }); break;
      case 'turn/start': rpc(request.id, { turn: { id: 'native' } }); break;
      case 'turn/steer':
        rpc(request.id, { turnId: 'native' });
        send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'native', status: 'completed' } } });
        process.stdin.destroy();
        break;
    }
  `);
  vi.stubEnv('INKVOICE_CODEX_BIN', cli.binary);
  try {
    const adapter = new CodexWorkerAdapter();
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const turn = adapter.start('voice', { cwd: cli.cwd, prompt: 'draw' }, event => {
      if (event.item.title === 'Worker prompt') ready();
    });
    await started;
    expect(await adapter.steerVoice('voice', 'add Redis')).toBe(true);
    await turn;
    expect(await adapter.steerVoice('voice', 'late')).toBe(false);
    expect(cli.requests().at(-1)).toMatchObject({ method: 'turn/steer', params: {
      threadId: 'thread', expectedTurnId: 'native', input: [{ type: 'text', text: 'add Redis' }]
    } });
  } finally {
    vi.unstubAllEnvs();
    cli.cleanup();
  }
});

it("uses one Codex connection for catalog, config and model selection", async () => {
  const cli = runtimeCliFixture(`
    const efforts = ['low', 'high', 'ultra'].map(reasoningEffort => ({ reasoningEffort }));
    switch (request.method) {
      case 'initialize': rpc(request.id, {}); break;
      case 'model/list':
        rpc(request.id, request.params.cursor
          ? { data: [{ id: 'codex-native', model: 'raw-native', supportedReasoningEfforts: efforts, defaultReasoningEffort: 'high' }] }
          : { data: [{ id: 'hidden', hidden: true }, { id: 'first', isDefault: true }], nextCursor: 'page' });
        break;
      case 'config/read': rpc(request.id, { config: { model: 'raw-native', model_reasoning_effort: 'ultra' } }); break;
      case 'thread/start': rpc(request.id, { thread: { id: 'thread' } }); break;
      case 'turn/start':
        rpc(request.id, { turn: { id: 'turn' } });
        send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } });
        process.stdin.destroy();
        break;
    }
  `);
  vi.stubEnv("INKVOICE_CODEX_BIN", cli.binary);
  try {
    const adapter = new CodexWorkerAdapter();
    const caps = await adapter.getCapabilities();
    expect(caps.models.map(({ id }) => id)).toEqual(["first", "codex-native"]);
    expect(caps.models[1].thinkingOptions.map(({ value }) => value)).toEqual(["low", "high", "ultra"]);
    expect(caps).toMatchObject({ defaultModelId: "codex-native", defaultThinkingValue: "ultra" });
    await adapter.start("worker", {
      cwd: cli.cwd, prompt: "hello", model: "codex-native", reasoningEffort: "ultra",
      mcp: { url: "http://127.0.0.1/mcp/runtime", token: "scoped" }
    }, () => {});
    const requests = cli.requests();
    expect(requests.filter(({ method }) => method === "initialize")).toHaveLength(1);
    expect(requests.find(({ method }) => method === "thread/start")?.params).toMatchObject({
      model: "codex-native",
      config: {
        "mcp_servers.inkvoice_runtime": {
          url: "http://127.0.0.1/mcp/runtime",
          http_headers: { Authorization: "Bearer scoped" }
        }
      }
    });
    expect(requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({ model: "codex-native", effort: "ultra" });
  } finally {
    vi.unstubAllEnvs();
    cli.cleanup();
  }
});

it("emits the first Codex message delta immediately and skips redundant thread/resume on the same live process", async () => {
  const cli = runtimeCliFixture(`
    let turns = 0;
    switch (request.method) {
      case 'initialize': rpc(request.id, {}); break;
      case 'thread/start': rpc(request.id, { thread: { id: 'thread-fast' } }); break;
      case 'thread/resume': rpc(request.id, { thread: { id: request.params.threadId } }); break;
      case 'turn/start':
        turns += 1;
        const turnId = 'turn-' + turns;
        rpc(request.id, { turn: { id: turnId } });
        send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-fast', turnId, delta: '你' } });
        send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-fast', turnId, delta: '好' } });
        send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-fast', turnId, delta: '！' } });
        send({ method: 'turn/completed', params: { threadId: 'thread-fast', turn: { id: turnId, status: 'completed' } } });
        if (turns === 2) process.stdin.destroy();
        break;
    }
  `);
  vi.stubEnv("INKVOICE_CODEX_BIN", cli.binary);
  try {
    const adapter = new CodexWorkerAdapter();
    const firstTurnDeltas: string[] = [];
    const first = await adapter.start("run-1", {
      cwd: cli.cwd, prompt: "hi", model: "codex-native",
      mcp: { url: "http://127.0.0.1/mcp/runtime", token: "scoped" }
    }, (event) => {
      if (event.item.kind === "message" && event.item.title === "Worker message" && event.item.detail) {
        firstTurnDeltas.push(event.item.detail);
      }
    });
    expect(first.threadId).toBe("thread-fast");
    expect(firstTurnDeltas[0]).toBe("你");
    expect(firstTurnDeltas.join("")).toBe("你好！");

    await adapter.start("run-2", {
      cwd: cli.cwd, threadId: "thread-fast", prompt: "second", model: "codex-native",
      mcp: { url: "http://127.0.0.1/mcp/runtime", token: "scoped" }
    }, () => {});

    const methods = cli.requests().map(({ method }) => method);
    expect(methods.filter((method) => method === "thread/start")).toHaveLength(1);
    expect(methods.filter((method) => method === "thread/resume")).toHaveLength(0);
    expect(methods.filter((method) => method === "turn/start")).toHaveLength(2);
  } finally {
    vi.unstubAllEnvs();
    cli.cleanup();
  }
});

it("avoids merging runtime HTTP url onto an existing stdio mcp_servers.inkvoice entry and disables the duplicate", async () => {
  const cli = runtimeCliFixture(`
    switch (request.method) {
      case 'initialize': rpc(request.id, {}); break;
      case 'model/list': rpc(request.id, { data: [{ id: 'codex-native', model: 'codex-native', isDefault: true }] }); break;
      case 'config/read':
        rpc(request.id, {
          config: {
            model: 'codex-native',
            mcp_servers: {
              inkvoice: { command: 'node', args: ['/path/to/bin/inkvoice.mjs', 'mcp'] }
            }
          }
        });
        break;
      case 'thread/start': rpc(request.id, { thread: { id: 'thread-isolated' } }); break;
      case 'turn/start':
        rpc(request.id, { turn: { id: 'turn-isolated' } });
        send({ method: 'turn/completed', params: { threadId: 'thread-isolated', turn: { id: 'turn-isolated', status: 'completed' } } });
        process.stdin.destroy();
        break;
    }
  `);
  vi.stubEnv("INKVOICE_CODEX_BIN", cli.binary);
  try {
    const adapter = new CodexWorkerAdapter();
    await adapter.getCapabilities();
    await adapter.start("worker-isolated", {
      cwd: cli.cwd,
      prompt: "draw a box",
      model: "codex-native",
      mcp: { url: "http://127.0.0.1:4318/mcp/runtime", token: "scoped" }
    }, () => {});
    const startParams = cli.requests().find(({ method }) => method === "thread/start")?.params as Record<string, unknown>;
    const cfg = startParams?.config as Record<string, unknown>;
    expect(cfg).toMatchObject({
      "mcp_servers.inkvoice_runtime": {
        url: "http://127.0.0.1:4318/mcp/runtime",
        http_headers: { Authorization: "Bearer scoped" },
        required: true
      },
      "mcp_servers.inkvoice.enabled": false
    });
    expect(cfg["mcp_servers.inkvoice"]).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    cli.cleanup();
  }
});

it("keeps the turn alive through retryable Reconnecting error notifications and completes normally", async () => {
  const cli = runtimeCliFixture(`
    switch (request.method) {
      case 'initialize': rpc(request.id, {}); break;
      case 'thread/start': rpc(request.id, { thread: { id: 'thread-retry' } }); break;
      case 'turn/start':
        rpc(request.id, { turn: { id: 'turn-retry' } });
        send({ method: 'error', params: { threadId: 'thread-retry', turnId: 'turn-retry', error: { message: 'Reconnecting... 1/5' }, willRetry: true } });
        send({ method: 'error', params: { threadId: 'thread-retry', turnId: 'turn-retry', error: { message: 'Reconnecting... 2/5' }, willRetry: true } });
        send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-retry', turnId: 'turn-retry', delta: 'Recovered cleanly!' } });
        send({ method: 'turn/completed', params: { threadId: 'thread-retry', turn: { id: 'turn-retry', status: 'completed' } } });
        process.stdin.destroy();
        break;
    }
  `);
  vi.stubEnv("INKVOICE_CODEX_BIN", cli.binary);
  try {
    const adapter = new CodexWorkerAdapter();
    const statuses: string[] = [];
    const result = await adapter.start("worker-retry", {
      cwd: cli.cwd,
      prompt: "draw",
      model: "codex-native"
    }, (event) => {
      if (event.item.title === "Codex reconnecting" && event.item.detail) {
        statuses.push(event.item.detail);
      }
    });
    expect(statuses).toEqual(["Reconnecting... 1/5", "Reconnecting... 2/5"]);
    expect(result.finalMessage).toBe("Recovered cleanly!");
  } finally {
    vi.unstubAllEnvs();
    cli.cleanup();
  }
});
