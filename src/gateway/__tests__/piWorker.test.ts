import { describe, expect, it, vi } from "vitest";
import { projectMessagesFromEvents } from "../store.js";
import { PiWorkerAdapter, normalizePiRawEvent, type PiRawMessage } from "../workers/piWorker.js";
import { runtimeCliFixture } from "./runtimeCliFixture.js";

it("discovers Pi models and sets the native model and thinking level before the prompt", async () => {
  const cli = runtimeCliFixture(`
    const model = { provider: 'native', id: 'model', name: 'Pi model', reasoning: true, contextWindow: 123,
      thinkingLevelMap: { off: 'none', minimal: null, low: 'low', medium: 'medium', max: null } };
    const data = request.type === 'get_state' ? { model, thinkingLevel: 'low' }
      : request.type === 'get_available_models' ? { models: [model, { provider: 'native', id: 'plain', reasoning: false }] }
      : request.type === 'get_last_assistant_text' ? { text: 'ok' } : {};
    send({ type: 'response', id: request.id, command: request.type, success: true, data });
    if (request.type === 'prompt') send({ type: 'agent_settled' });
    if (request.type === 'get_last_assistant_text') process.stdin.destroy();
  `);
  vi.stubEnv("INKVOICE_PI_BIN", cli.binary);
  try {
    const adapter = new PiWorkerAdapter();
    const caps = await adapter.getCapabilities(cli.cwd);
    expect(caps).toMatchObject({ defaultModelId: "native/model", defaultThinkingValue: "low" });
    expect(caps.models[0].thinkingOptions.map(({ value }) => value)).toEqual(["off", "low", "medium"]);
    expect(caps.models[1].thinkingOptions).toEqual([]);
    await adapter.runTurn("session", { cwd: cli.cwd, modelId: "native/model", thinkingEffort: "none", prompt: "hello" }, () => {});
    expect(cli.requests().filter(({ type }) => ["set_model", "set_thinking_level", "prompt"].includes(String(type)))).toMatchObject([
      { type: "set_model", provider: "native", modelId: "model" },
      { type: "set_thinking_level", level: "off" },
      { type: "prompt", message: "hello" }
    ]);
  } finally {
    vi.unstubAllEnvs();
    cli.cleanup();
  }
});

describe("pi worker event normalization", () => {
  it("does not persist tool call argument deltas as worker events", () => {
    const raw: PiRawMessage = {
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_delta",
        contentIndex: 2,
        delta: "文",
        partial: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "planning" },
            { type: "toolCall", name: "write", arguments: { path: "docs/plan.md", content: "长文档内容" } }
          ]
        }
      }
    };

    expect(normalizePiRawEvent(raw)).toEqual([]);

    // Conversely, folio_present toolcall_delta MUST emit toolcall.delta so whiteboard streaming starts immediately
    const folioRaw: PiRawMessage = {
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_delta",
        contentIndex: 1,
        delta: "{\"kind\":\"whiteboard\"",
        partial: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "drawing" },
            { type: "toolCall", id: "fc-1", name: "mcp__inkvoice__folio_present", arguments: { kind: "whiteboard" } }
          ]
        }
      }
    };
    expect(normalizePiRawEvent(folioRaw)).toEqual([
      expect.objectContaining({
        type: "toolcall.delta",
        toolCallId: "fc-1",
        toolName: "mcp__inkvoice__folio_present",
        delta: "{\"kind\":\"whiteboard\""
      })
    ]);
  });

  it("keeps tool call boundaries and real tool execution events", () => {
    expect(
      normalizePiRawEvent({
        type: "message_update",
        assistantMessageEvent: {
          type: "toolcall_end",
          contentIndex: 2,
          toolCall: {
            type: "toolCall",
            name: "write",
            arguments: { path: "docs/plan.md", content: "final content" }
          }
        }
      })
    ).toEqual([
      expect.objectContaining({
        type: "worker.event",
        item: expect.objectContaining({ kind: "file_change", title: "docs/plan.md", status: "completed", detail: undefined })
      })
    ]);

    expect(
      normalizePiRawEvent({
        type: "message_update",
        assistantMessageEvent: {
          type: "toolcall_end",
          contentIndex: 3,
          toolCall: {
            type: "toolCall",
            id: "call-bash",
            name: "bash",
            arguments: { command: "git status --short --branch" }
          },
          partial: { role: "assistant", content: [] }
        }
      })
    ).toEqual([
      expect.objectContaining({
        type: "worker.event",
        item: expect.objectContaining({ kind: "command", title: "git status --short --branch", status: "completed", detail: undefined })
      })
    ]);

    expect(
      normalizePiRawEvent({
        type: "tool_execution_start",
        toolName: "write",
        args: { path: "docs/plan.md", content: "final content" }
      })
    ).toEqual([
      expect.objectContaining({
        type: "worker.event",
        item: expect.objectContaining({ kind: "file_change", title: "docs/plan.md", status: "running" })
      })
    ]);
  });

  it("skips persisted Pi tool call deltas when projecting conversation messages", () => {
    const createdAt = "2026-07-29T16:41:37.315Z";
    const messages = projectMessagesFromEvents([
      {
        id: "assistant-start",
        seq: 1,
        sessionId: "session",
        turnId: "turn",
        boardId: "board",
        type: "assistant_message_start",
        messageId: "assistant-message",
        agentId: "agent",
        createdAt
      },
      {
        id: "delta-event",
        seq: 2,
        sessionId: "session",
        turnId: "turn",
        boardId: "board",
        type: "worker_run_event",
        workerRunId: "worker-run",
        item: {
          kind: "artifact",
          title: "Tool call",
          status: "running",
          detail: "x",
          metadata: {
            type: "message_update",
            assistantMessageEvent: { type: "toolcall_delta", delta: "x", partial: { content: ["x"] } }
          }
        },
        createdAt
      },
      {
        id: "execution-event",
        seq: 3,
        sessionId: "session",
        turnId: "turn",
        boardId: "board",
        type: "worker_run_event",
        workerRunId: "worker-run",
        item: {
          kind: "file_change",
          title: "docs/plan.md",
          status: "completed",
          detail: "Successfully wrote docs/plan.md",
          metadata: { type: "tool_execution_end", toolName: "write" }
        },
        createdAt
      }
    ]);

    expect(messages[0].parts).toEqual([
      {
        type: "worker_event",
        workerRunId: "worker-run",
        item: {
          kind: "file_change",
          title: "docs/plan.md",
          status: "completed",
          detail: "Successfully wrote docs/plan.md",
          metadata: { type: "tool_execution_end", toolName: "write" }
        }
      }
    ]);
  });

  it("skips redundant setup RPCs on reused Pi sessions and evicts excess idle clients", async () => {
    const cli = runtimeCliFixture(`
      const model = { provider: 'native', id: 'model', name: 'Pi model', reasoning: true, contextWindow: 123,
        thinkingLevelMap: { off: 'none', low: 'low', medium: 'medium' } };
      const data = request.type === 'get_state' ? { model, thinkingLevel: 'low', sessionFile: '/tmp/pi-s1.jsonl', sessionId: 'pi-s1' }
        : request.type === 'get_available_models' ? { models: [model] }
        : request.type === 'get_last_assistant_text' ? { text: 'ok' } : {};
      send({ type: 'response', id: request.id, command: request.type, success: true, data });
      if (request.type === 'prompt') send({ type: 'agent_settled' });
    `);
    vi.stubEnv("INKVOICE_PI_BIN", cli.binary);
    const adapter = new PiWorkerAdapter({ idleTimeoutMs: 60_000, maxIdleClients: 1 });
    try {
      await adapter.runTurn("sess-a", {
        cwd: cli.cwd, sessionName: "Chat A", modelId: "native/model", thinkingEffort: "low", prompt: "first"
      }, () => {});
      await adapter.runTurn("sess-a", {
        cwd: cli.cwd, sessionPath: "/tmp/pi-s1.jsonl", sessionName: "Chat A", modelId: "native/model", thinkingEffort: "low", prompt: "second"
      }, () => {});

      const firstAndSecondTypes = cli.requests().map(({ type }) => String(type));
      expect(firstAndSecondTypes.filter((t) => t === "set_model")).toHaveLength(1);
      expect(firstAndSecondTypes.filter((t) => t === "set_thinking_level")).toHaveLength(1);
      expect(firstAndSecondTypes.filter((t) => t === "set_session_name")).toHaveLength(1);
      expect(firstAndSecondTypes.filter((t) => t === "switch_session")).toHaveLength(0);
      expect(firstAndSecondTypes.filter((t) => t === "prompt")).toHaveLength(2);

      // Opening a second session evicts the first idle client because maxIdleClients = 1.
      await adapter.runTurn("sess-b", {
        cwd: cli.cwd, modelId: "native/model", thinkingEffort: "low", prompt: "other"
      }, () => {});
      await adapter.runTurn("sess-a", {
        cwd: cli.cwd, modelId: "native/model", thinkingEffort: "low", prompt: "reconnected"
      }, () => {});

      expect(cli.requests().filter(({ type }) => type === "set_model")).toHaveLength(3);
    } finally {
      adapter.closeAll();
      vi.unstubAllEnvs();
      cli.cleanup();
    }
  });
});
