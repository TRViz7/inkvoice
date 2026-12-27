import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayEvent, InkVoiceToolName, TranscriptEvent, TranscriptEventInput } from "../../shared/types.js";
import { ConversationRuntime } from "../conversationRuntime.js";
import { publishTranscript, subscribeCanvasPreview, subscribeFolioPreview, subscribeTranscript } from "../transcriptBus.js";
import { receiveInkReview } from '../inkReview.js';
import { runProductAgent, type ProductAgentRunInput, type ProductAgentRunResult } from "../productAgent.js";
import { createStore, projectMessagesFromEvents, type InkVoiceStore } from "../store.js";
import { readBoardCanvasState } from "../canvasStore.js";
import { executeToolRequest } from "../tools.js";
import { CodexWorkerAdapter, normalizeCodexJsonEvent } from "../workers/codexWorker.js";
import { AgyWorkerAdapter } from "../workers/agyWorker.js";
import { PiWorkerAdapter } from "../workers/piWorker.js";

let stores: InkVoiceStore[] = [];
let tempDirs: string[] = [];

afterEach(() => {
  for (const store of stores) store.close();
  stores = [];
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("conversation runtime", () => {
  it('streams a feature map and finishes the sketch in a single model round', async () => {
    const { store, runtime } = createHarness(undefined, 'http://127.0.0.1:8787');
    const { session } = store.getOrCreateGlobalVoiceSession({boardId:store.getBoard()!.id})!;
    const frames: number[] = [];
    const stop = subscribeFolioPreview(session.id, ({folio}) => frames.push(folio.ink!.steps.length));
    const agy = vi.spyOn(AgyWorkerAdapter.prototype, 'runTurn').mockImplementation(async (_, input, emit) => {
      expect(input.prompt).toContain('INK/1 ["map","new"]');
      emit({type:'session', sessionId:'sketch-map'});
      emit({type:'assistant.delta', delta:'INK/1 ["map","new"]\n["box","a","定时任务"]\n'});
      expect(frames).toEqual([1]);
      emit({type:'assistant.delta', delta:'["box","b","触发","a","单次或周期"]\n{"title":"调度","say":"先确定触发方式。"}'});
    });
    try {
      const { turn } = runtime.submitUserMessage(session.id, {message:'我想加一个定时任务功能', runtimeMode:'agy',
        modelId:'agy-native', inkMode:'sketch', responseMode:'voice'});
      await waitFor(() => store.getTurn(turn.id)?.status === 'completed');
      expect(agy).toHaveBeenCalledTimes(1);
      expect(frames.at(-1)).toBe(2);
      expect(store.getToolCallsForTurn(turn.id)).toMatchObject([{name:'folio.present', status:'success',
        input:{ink:{style:'sketch', steps:[{id:'a'}, {from:'a', detail:'单次或周期'}]}}}]);
      const text = store.getTranscriptEvents(session.id).flatMap(e => e.type === 'assistant_text_delta' ? [e.delta] : []);
      expect(text.join('')).toBe('先确定触发方式。');
    } finally {
      agy.mockRestore();
      stop();
    }
  });

  it('shows real ink before commit and reviews the single saved drawing in the same AGY session', async () => {
    const { store, runtime } = createHarness(undefined, 'http://127.0.0.1:8787');
    const { session } = store.getOrCreateGlobalVoiceSession({boardId:store.getBoard()!.id})!;
    const frames: number[] = [];
    const stop = subscribeCanvasPreview(session.id, ({scene}) => {
      frames.push(scene.frames.main?.layers.base?.strokes.length ?? 0);
    });
    const release = subscribeTranscript(session.id, event => {
      if (event.type === 'tool_call_done') queueMicrotask(() => queueMicrotask(() => {
        receiveInkReview(event.toolCallId, { issues: [], image: 'data:image/png;base64,iVBORw0KGgo=' });
      }));
    });
    const agy = vi.spyOn(AgyWorkerAdapter.prototype, 'runTurn');
    try {
      agy.mockImplementationOnce(async (id, input, emit) => {
        expect(input.prompt).toContain('INK/2');
        emit({type:'session',sessionId:'sheet-session'});
        emit({type:'assistant.delta',delta:'INK/2 {"frameId":"main","viewBox":[0,0,180,120],"style":"wash","title":"Study"}\n{"d":"M14 30 Q22 41 50 28","stroke":"#1a1a1a","strokeWidth":3,"opacity":0.75,"pressure":[0.1,1,0]}\n'});
        expect(frames).toEqual([1]);
        expect(store.getToolCallsForTurn(id)).toHaveLength(0);
        emit({type:'assistant.delta',delta:'{"d":"M18 28 L30 15","stroke":"#1a1a1a","strokeWidth":1}\n{"done":true,"title":"Study"}'});
      }).mockImplementationOnce(async (_id, input, emit) => {
        expect(input).toMatchObject({sessionId:'sheet-session', image:'iVBORw0KGgo=', modelId:'agy-native',thinkingEffort:'high'});
        emit({type:'assistant.delta',delta:'Done.'});
      });
      const {turn} = runtime.submitUserMessage(session.id, {message:'Draw a sketch', runtimeMode:'agy',
        modelId:'agy-native',thinkingEffort:'high',inkMode:'wash',responseMode:'voice'});
      await waitFor(() => store.getTurn(turn.id)?.status === 'completed');
      expect(frames.at(-1)).toBe(2);
      const calls = store.getToolCallsForTurn(turn.id);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({name:'canvas.draw',status:'success',input:{frameId:'main',layerId:'base',style:'wash',title:'Study'}});
      const speech = store.getTranscriptEvents(session.id).flatMap(e => e.type === 'assistant_text_delta' ? [e.delta] : []);
      expect(speech.join('')).toBe('Done.');
    } finally {
      agy.mockRestore();
      stop();
      release();
    }
  });

  it("keeps native model preferences isolated from InkVoice settings and other runtimes", async () => {
    const codex = vi.spyOn(CodexWorkerAdapter.prototype, "start").mockResolvedValue({ threadId: "thread", turnId: "codex-turn", finalMessage: "ok" });
    const pi = vi.spyOn(PiWorkerAdapter.prototype, "runTurn").mockResolvedValue({
      finalMessage: "ok", streamedAssistantText: false, sessionFile: null, sessionId: null, sessionName: null, usage: null, rawState: null
    });
    const agy = vi.spyOn(AgyWorkerAdapter.prototype, "runTurn").mockResolvedValue();
    try {
      const { store, runtime } = createHarness();
      const session = getOrCreateTestSession(store, store.getBoard()!.id);
      expect(() => runtime.submitUserMessage(session.id, { message: "hello", runtimeMode: "inkvoice", modelId: "codex-native" })).toThrow("Model is not configured.");
      expect(() => runtime.submitUserMessage(session.id, { message: "hello", runtimeMode: "inkvoice", thinkingEffort: "ultra" })).toThrow();
      const cases = [
        { runtimeMode: "codex", modelId: "codex-native", thinkingEffort: "ultra" },
        { runtimeMode: "agy", modelId: "agy-native", thinkingEffort: "high", runtimeOptions: { mode: "plan" } },
        { runtimeMode: "pi", modelId: "native/pi-model", thinkingEffort: "off" },
        { runtimeMode: "codex" }
      ] as const;
      for (const input of cases) {
        const result = runtime.submitUserMessage(session.id, { message: "hello", ...input });
        await waitFor(() => store.getTurn(result.turn.id)?.status === "completed");
      }
      expect(codex.mock.calls[1]?.[1]).toMatchObject({ model: "codex-native", reasoningEffort: "ultra" });
      expect(agy.mock.calls[0]?.[1]).toMatchObject({ modelId: "agy-native", thinkingEffort: "high", mode: "plan" });
      expect(pi.mock.calls[0]?.[1]).toMatchObject({ modelId: "native/pi-model", thinkingEffort: "off" });
      expect(store.getSession(session.id)).toMatchObject({
        preferredModelId: null, thinkingEffort: null,
        runtimePreferences: {
          codex: { modelId: "codex-native", thinkingEffort: "ultra" },
          agy: { modelId: "agy-native", thinkingEffort: "high", runtimeOptions: { mode: "plan" } },
          pi: { modelId: "native/pi-model", thinkingEffort: "off" }
        }
      });
    } finally {
      codex.mockRestore();
      agy.mockRestore();
      pi.mockRestore();
    }
  });

  it("scopes CLI tools to the active board, honours approval, and enforces AGY plan mode", async () => {
    const agy = vi.spyOn(AgyWorkerAdapter.prototype, "runTurn");
    try {
      const { store, runtime } = createHarness(undefined, "http://127.0.0.1:8787");
      const board = store.getBoard()!;
      const otherBoard = store.createBoard("Other", "")!;
      const session = getOrCreateTestSession(store, board.id);
      const agent = store.getAgent(session.agentId)!;
      store.updateAgent(agent.id, { permissions: { approvalRequiredTools: ["agent.ask_user"] } });
      let finish = () => {};
      agy.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
      const turn = runtime.submitUserMessage(session.id, { message: "Ask one question", runtimeMode: "agy" }).turn;
      const token = agy.mock.calls[0]?.[1].mcp?.token ?? null;
      const tools = runtime.runtimeMcpScope(token)!;
      expect(runtime.runtimeMcpScope("invalid")).toBeNull();
      expect(tools.list().some((tool) => tool.name === "agent_ask_user")).toBe(true);
      await expect(tools.call("board_get_board", { boardId: otherBoard.id })).rejects.toThrow("Unsupported argument");
      const ask = tools.call("agent_ask_user", { question: "Which layout do you prefer?" });
      await waitFor(() => store.getTurn(turn.id)?.status === "awaiting_approval");
      expect(store.getAwaitingUserEvents()).toHaveLength(0);
      const approval = store.getApprovalRequestsForSession(session.id).find((item) => item.status === "pending")!;
      await runtime.resumeAfterApproval(approval.id, "approve");
      expect(await ask).toMatchObject({ isError: false });
      expect(store.getAwaitingUserEvents().map(({ body }) => body)).toEqual(["Which layout do you prefer?"]);
      finish();
      await waitFor(() => store.getTurn(turn.id)?.status === "completed");
      expect(runtime.runtimeMcpScope(token)).toBeNull();

      const planned = runtime.submitUserMessage(session.id, { message: "Plan", runtimeOptions: { mode: "plan" } }).turn;
      const readOnly = runtime.runtimeMcpScope(token)!;
      expect(readOnly.list().some((tool) => tool.name === "agent_ask_user")).toBe(false);
      expect(await readOnly.call("agent_ask_user", { question: "Blocked" })).toMatchObject({ isError: true });
      expect(await readOnly.call("board_get_board", {})).toMatchObject({ isError: false });
      finish();
      await waitFor(() => store.getTurn(planned.id)?.status === "completed");
    } finally {
      agy.mockRestore();
    }
  });

  it('keeps voice advice separate from execution and hides reference material from the transcript', async () => {
    const run = vi.fn(async (_input: ProductAgentRunInput) => fakeResult([messageItem('先从多选图片开始。')]));
    const { store, runtime } = createHarness(run);
    const { session } = store.getOrCreateGlobalVoiceSession({ boardId: store.getBoard()!.id })!;
    const message = '继续讨论情绪板，白板该如何表现与创建？';
    const { turn } = runtime.submitUserMessage(session.id, { message, runtimeMode: 'inkvoice', responseMode: 'voice', inkMode: 'sketch',
      voiceDiscussion: { question: '上次的方向是什么？', answer: '多张图对比。' } });
    await waitFor(() => store.getTurn(turn.id)?.status === 'completed');
    expect(run.mock.calls[0][0].toolsEnabled).toBe(false);
    expect(run.mock.calls[0][0].message).toContain('多张图对比。');
    expect(store.getMessagesForSession(session.id).find(m => m.role === 'user')?.parts).toEqual([{ type: 'text', text: message }]);
  });

  it("passes voice response mode to the agent without changing the transcript", async () => {
    let capturedInput: ProductAgentRunInput | null = null;
    const { store, runtime } = createHarness(async (input) => {
      capturedInput = input;
      return fakeResult([messageItem("可以，我们接着说。")]);
    });
    const board = store.getBoard();
    const session = getOrCreateTestSession(store, board!.id);

    runtime.submitUserMessage(session.id, { message: "继续刚才的话题", mode: "chat", responseMode: "voice" });
    await waitFor(() => store.getTurnsForSession(session.id)[0]?.status === "completed");

    expect(capturedInput).toMatchObject({ message: "继续刚才的话题", responseMode: "voice" });
    const userMessage = store.getMessagesForSession(session.id).find((message) => message.role === "user");
    expect(userMessage?.parts).toEqual([{ type: "text", text: "继续刚才的话题" }]);
  });

  it("stores ordinary chat as transcript events without creating cards", async () => {
    const { store, runtime, events } = createHarness();
    const board = store.getBoard();
    const session = getOrCreateTestSession(store, board!.id);

    runtime.submitUserMessage(session.id, { message: "你好，今天状态怎么样？", mode: "chat" });
    await waitFor(() => store.getTurnsForSession(session.id)[0]?.status === "completed");

    expect(store.getTranscriptEvents(session.id).map((event) => event.type)).toEqual([
      "user_message",
      "assistant_message_start",
      "reasoning_summary",
      "assistant_text_delta",
      "assistant_message_done",
      "turn_done"
    ]);
    expect(events.some((event) => event.type === "transcript.event")).toBe(true);
    expect(sessionSeqs(store.getTranscriptEvents(session.id))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("streams reasoning ahead of assistant text without duplicating it at turn end", async () => {
    const { store, runtime } = createHarness(createStreamedReasoningFakeRunner());
    const board = store.getBoard();
    const session = getOrCreateTestSession(store, board!.id);

    runtime.submitUserMessage(session.id, { message: "你好", mode: "chat" });
    await waitFor(() => store.getTurnsForSession(session.id)[0]?.status === "completed");

    expect(store.getTranscriptEvents(session.id).map((event) => event.type)).toEqual([
      "user_message",
      "assistant_message_start",
      "reasoning_summary_delta",
      "reasoning_summary_delta",
      "reasoning_summary_done",
      "assistant_text_delta",
      "assistant_message_done",
      "turn_done"
    ]);

    const assistant = store.getMessagesForSession(session.id).find((message) => message.role === "assistant");
    expect(assistant?.parts).toEqual([
      { type: "reasoning_summary", text: "先看一下会话状态。\n\n然后回复用户。" },
      { type: "text", text: "收到。" }
    ]);
  });

  it("projects messages by transcript sequence when timestamps tie", () => {
    const createdAt = "2026-07-23T02:54:06.815Z";
    const messages = projectMessagesFromEvents([
      {
        id: "z-user-event",
        seq: 36,
        sessionId: "session-test",
        turnId: "turn-test",
        boardId: "board-test",
        type: "user_message",
        text: "你帮我把这张卡片执行了吧",
        refs: [],
        createdAt
      },
      {
        id: "assistant-start-event",
        seq: 37,
        sessionId: "session-test",
        turnId: "turn-test",
        boardId: "board-test",
        type: "assistant_message_start",
        messageId: "a-assistant-message",
        agentId: "agent-test",
        createdAt
      }
    ]);

    expect(messages.map((message) => message.id)).toEqual(["z-user-event", "a-assistant-message"]);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  it("keeps terminal turn errors visible when replaying history after assistant done", () => {
    const createdAt = "2026-07-28T07:39:46.581Z";
    const messages = projectMessagesFromEvents([
      {
        id: "user-event",
        seq: 1,
        sessionId: "session-test",
        turnId: "turn-test",
        boardId: "board-test",
        type: "user_message",
        text: "查看日志",
        refs: [],
        createdAt
      },
      {
        id: "assistant-start-event",
        seq: 2,
        sessionId: "session-test",
        turnId: "turn-test",
        boardId: "board-test",
        type: "assistant_message_start",
        messageId: "assistant-message",
        agentId: "agent-test",
        createdAt
      },
      {
        id: "assistant-done-event",
        seq: 3,
        sessionId: "session-test",
        turnId: "turn-test",
        boardId: "board-test",
        type: "assistant_message_done",
        messageId: "assistant-message",
        createdAt
      },
      {
        id: "turn-failed-event",
        seq: 4,
        sessionId: "session-test",
        turnId: "turn-test",
        boardId: "board-test",
        type: "turn_failed",
        error: "Your input exceeds the context window of this model.",
        createdAt
      }
    ]);

    const assistant = messages.find((message) => message.id === "assistant-message");
    expect(assistant?.status).toBe("failed");
    expect(assistant?.parts).toContainEqual({ type: "error", message: "Your input exceeds the context window of this model." });
  });

  it("keeps the main agent globally scoped when updated", () => {
    const { store } = createHarness();
    const mainAgent = store.getProductMainAgent();
    const secondBoard = store.createBoard("Second board", "");

    const updated = store.updateAgent(mainAgent!.id, { boardId: secondBoard!.id });

    expect(updated?.boardId).toBeNull();
  });

  it("keeps the main agent identity when renamed across restarts", () => {
    const { store, dbPath } = createHarness();
    const mainAgent = store.getProductMainAgent();

    const renamed = store.updateAgent(mainAgent!.id, { name: "星期六" });
    expect(renamed?.isProductMain).toBe(true);

    store.close();
    stores = stores.filter((item) => item !== store);
    const restartedStore = createStore(dbPath);
    stores.push(restartedStore);

    const agents = restartedStore.getAgents();
    expect(agents.filter((agent) => agent.isProductMain)).toHaveLength(1);
    expect(agents).toHaveLength(1);
    expect(restartedStore.getProductMainAgent()?.name).toBe("星期六");
  });

  it("preserves main agent behavior settings across restarts", () => {
    const { store, dbPath } = createHarness();
    const mainAgent = store.getProductMainAgent();
    const customToolIds: InkVoiceToolName[] = ["board.list_boards"];

    const updated = store.updateAgent(mainAgent!.id, {
      systemPrompt: "Custom main agent prompt.",
      outputContract: "Custom output contract.",
      toolIds: customToolIds
    });
    expect(updated?.systemPrompt).toBe("Custom main agent prompt.");
    expect(updated?.outputContract).toBe("Custom output contract.");
    expect(updated?.toolIds).toEqual(customToolIds);

    store.close();
    stores = stores.filter((item) => item !== store);
    const restartedStore = createStore(dbPath);
    stores.push(restartedStore);

    const restartedMainAgent = restartedStore.getProductMainAgent();
    expect(restartedMainAgent?.systemPrompt).toBe("Custom main agent prompt.");
    expect(restartedMainAgent?.outputContract).toBe("Custom output contract.");
    expect(restartedMainAgent?.toolIds).toEqual(customToolIds);
  });

  it("persists whiteboard mutations through tool call transcript events", async () => {
    const { store, runtime } = createHarness();
    const board = store.getBoard();
    const session = getOrCreateTestSession(store, board!.id);

    runtime.submitUserMessage(session.id, { message: "请实现一个客户反馈收集表单", mode: "auto" });
    await waitFor(() => store.getTurnsForSession(session.id)[0]?.status === "completed");

    const canvas = readBoardCanvasState(store, board!.id);
    expect(canvas.hasActivePage).toBe(true);
    expect(canvas.activeScene.title).toContain("实现一个客户反馈收集表单");
    const eventTypes = store.getTranscriptEvents(session.id).map((event) => event.type);
    expect(eventTypes).toContain("tool_call_start");
    expect(eventTypes).toContain("tool_call_done");
    expect(store.getToolCallsForBoard(board!.id)[0].turnId).toBe(store.getTurnsForSession(session.id)[0].id);
  });

  it("keeps model-authored pre-tool text before tool transcript events", async () => {
    const { store, runtime } = createHarness(createPreToolTextFakeRunner());
    const board = store.getBoard();
    const session = getOrCreateTestSession(store, board!.id);

    runtime.submitUserMessage(session.id, { message: "请记录客户反馈偏好", mode: "auto" });
    await waitFor(() => store.getTurnsForSession(session.id)[0]?.status === "completed");

    const events = store.getTranscriptEvents(session.id);
    expect(events.map((event) => event.type)).toEqual([
      "user_message",
      "assistant_message_start",
      "assistant_text_delta",
      "tool_call_start",
      "tool_call_done",
      "assistant_text_delta",
      "assistant_message_done",
      "turn_done"
    ]);
    expect(events.filter((event) => event.type === "tool_call_start")).toHaveLength(1);
    expect(events.filter((event) => event.type === "assistant_text_delta").map((event) => event.delta)).toEqual(["我先保存记录。", "\n已保存记录。"]);
    expect(store.getToolCallsForTurn(store.getTurnsForSession(session.id)[0].id)).toHaveLength(1);
  });

  it("records tool failure after tool start without breaking transcript sequence", async () => {
    const { store, runtime } = createHarness();
    const { turn } = createRunningTurn(store, runtime);

    const result = await executeToolRequest(
      store,
      { name: "agent.ask_user", input: {} },
      { turnId: turn.id, agentId: turn.agentId },
      () => {},
      (event) => runtime.appendTranscript(event)
    );

    expect(result.toolCall.status).toBe("failed");
    const events = store.getTranscriptEvents(turn.sessionId);
    expect(events.map((event) => event.type)).toEqual(["assistant_message_start", "tool_call_start", "tool_call_failed"]);
    expect(sessionSeqs(events)).toEqual([1, 2, 3]);
  });

  it("pauses SDK tool approvals and resumes the model after approval", async () => {
    const { store, runtime } = createHarness(createApprovalFakeRunner());
    const board = store.getBoard();
    const session = getOrCreateTestSession(store, board!.id);

    runtime.submitUserMessage(session.id, { message: "记住 approved later", mode: "auto" });
    await waitFor(() => store.getTurnsForSession(session.id)[0]?.status === "awaiting_approval");

    const turn = store.getTurnsForSession(session.id)[0];
    const approval = store.getApprovalRequestsForBoard(board!.id).find((item) => item.turnId === turn.id && item.status === "pending");
    expect(approval).toBeTruthy();
    expect(store.getAgentRunState(turn.id)?.stateJson).toBe("approval-state");

    await runtime.resumeAfterApproval(approval!.id, "approve");
    await waitFor(() => store.getTurn(turn.id)?.status === "completed");

    const transcriptTypes = store.getTranscriptEvents(session.id).map((event) => event.type);
    expect(transcriptTypes).toContain("approval_requested");
    expect(transcriptTypes).toContain("approval_resolved");
    expect(transcriptTypes).toContain("tool_call_done");
    expect(transcriptTypes.at(-1)).toBe("turn_done");
    expect(readBoardCanvasState(store, turn.boardId).activeScene.title).toBe("approved later");
  });

  it("skips tool approval prompts in auto approval mode", async () => {
    const { store, runtime } = createHarness(createApprovalModeAwareFakeRunner());
    const board = store.getBoard();
    const session = getOrCreateTestSession(store, board!.id);

    runtime.submitUserMessage(session.id, { message: "请自动记录这个决定", mode: "auto", approvalMode: "auto" });
    await waitFor(() => store.getTurnsForSession(session.id)[0]?.status === "completed");

    const turn = store.getTurnsForSession(session.id)[0];
    expect(store.getApprovalRequestsForBoard(board!.id)).toHaveLength(0);
    expect(readBoardCanvasState(store, turn.boardId).activeScene.title).toBe("auto approved");
    expect(store.getTranscriptEvents(session.id).map((event) => event.type)).not.toContain("approval_requested");
  });

  it("recovers expired approval turns when the gateway requests recovery", () => {
    const { store, runtime, dbPath } = createHarness();
    const { turn } = createRunningTurn(store, runtime);
    const toolCall = store.startToolCall({
      sessionId: turn.sessionId,
      turnId: turn.id,
      boardId: turn.boardId,
      agentId: turn.agentId,
      name: "canvas.board",
      toolInput: { action: "new_page", title: "never approved" }
    });
    if (!toolCall) throw new Error("tool call not created");
    store.transitionTurn(turn.id, "awaiting_approval");
    const approval = store.createApprovalRequest({
      sessionId: turn.sessionId,
      turnId: turn.id,
      boardId: turn.boardId,
      agentId: turn.agentId,
      toolCallId: toolCall.id,
      title: "Approve stale board action",
      body: "This approval is stale.",
      payload: { toolName: "canvas.board" },
      expiresAt: new Date(Date.now() - 1000).toISOString()
    });
    if (!approval) throw new Error("approval not created");

    store.close();
    stores = stores.filter((item) => item !== store);
    const reopened = createStore(dbPath);
    stores.push(reopened);
    reopened.recoverExpiredApprovalTurns();

    expect(reopened.getApprovalRequest(approval.id)?.status).toBe("expired");
    expect(reopened.getTurn(turn.id)?.status).toBe("cancelled");
    expect(reopened.getTranscriptEvents(turn.sessionId).map((event) => event.type)).toEqual([
      "assistant_message_start",
      "approval_resolved",
      "turn_failed"
    ]);
  });

  it("does not accept assistant deltas after cancellation", () => {
    const { store, runtime } = createHarness();
    const { turn, assistantMessageId } = createRunningTurn(store, runtime);

    runtime.cancelTurn(turn.id);

    expect(store.getTurn(turn.id)?.status).toBe("cancelled");
    expect(() =>
      runtime.appendTranscript({
        type: "assistant_text_delta",
        sessionId: turn.sessionId,
        turnId: turn.id,
        boardId: turn.boardId,
        messageId: assistantMessageId,
        delta: "late"
      })
    ).toThrow(/terminal turn/);
  });

  it("allocates session seq without duplicates or holes", async () => {
    const { store, runtime } = createHarness();
    const { turn } = createRunningTurn(store, runtime);

    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        Promise.resolve().then(() =>
          runtime.appendTranscript({
            type: "reasoning_summary",
            sessionId: turn.sessionId,
            turnId: turn.id,
            boardId: turn.boardId,
            text: `step ${index}`
          })
        )
      )
    );

    const events = store.getTranscriptEvents(turn.sessionId);
    expect(sessionSeqs(events)).toEqual(Array.from({ length: events.length }, (_, index) => index + 1));
    expect(events).toHaveLength(21);
  });

  it("can replay afterSeq with subscription buffering and seq de-duplication", () => {
    const { store, runtime } = createHarness();
    const { turn } = createRunningTurn(store, runtime);
    const buffered: TranscriptEvent[] = [];
    const unsubscribe = subscribeTranscript(turn.sessionId, (event) => buffered.push(event));

    const liveEvent = runtime.appendTranscript({
      type: "reasoning_summary",
      sessionId: turn.sessionId,
      turnId: turn.id,
      boardId: turn.boardId,
      text: "arrived during replay"
    });
    publishTranscript(liveEvent);

    const replay = store.getTranscriptEvents(turn.sessionId, 0);
    const merged = mergeReplayAndBuffered(replay, buffered);
    unsubscribe();

    expect(merged.map((event) => event.seq)).toEqual([1, 2]);
  });

  it("keeps concurrent sessions scoped to their own turns and transcript sequences", async () => {
    const { store, runtime } = createHarness();
    const board = store.getBoard();
    const firstSession = getOrCreateTestSession(store, board!.id);
    const secondSession = store.createSession({ boardId: board!.id, title: "Second session" });
    if (!secondSession) throw new Error("second session not created");

    runtime.submitUserMessage(firstSession.id, { message: "请实现导入客户列表", mode: "auto" });
    runtime.submitUserMessage(secondSession.id, { message: "请实现导出报告", mode: "auto" });
    await waitFor(() => store.getTurnsForSession(firstSession.id)[0]?.status === "completed");
    await waitFor(() => store.getTurnsForSession(secondSession.id)[0]?.status === "completed");

    const firstEvents = store.getTranscriptEvents(firstSession.id);
    const secondEvents = store.getTranscriptEvents(secondSession.id);
    expect(firstEvents.every((event) => event.sessionId === firstSession.id)).toBe(true);
    expect(secondEvents.every((event) => event.sessionId === secondSession.id)).toBe(true);
    expect(sessionSeqs(firstEvents)).toEqual(Array.from({ length: firstEvents.length }, (_, index) => index + 1));
    expect(sessionSeqs(secondEvents)).toEqual(Array.from({ length: secondEvents.length }, (_, index) => index + 1));

    const firstTurn = store.getTurnsForSession(firstSession.id)[0];
    const secondTurn = store.getTurnsForSession(secondSession.id)[0];
    const firstToolCalls = store.getToolCallsForTurn(firstTurn.id);
    const secondToolCalls = store.getToolCallsForTurn(secondTurn.id);
    expect(firstToolCalls).toHaveLength(1);
    expect(secondToolCalls).toHaveLength(1);
    expect(firstToolCalls[0].turnId).toBe(firstTurn.id);
    expect(secondToolCalls[0].turnId).toBe(secondTurn.id);
  });

  it("pages older session messages without dropping the recent window", () => {
    const { store, runtime } = createHarness();
    const board = store.getBoard();
    const session = getOrCreateTestSession(store, board!.id);

    for (let index = 1; index <= 6; index += 1) {
      const agent = store.getProductMainAgent();
      const turn = store.createTurn({ sessionId: session.id, boardId: board!.id, agentId: agent!.id, userMessageId: `user-${index}` });
      if (!turn) throw new Error("turn not created");
      const running = store.transitionTurn(turn.id, "running");
      if (!running) throw new Error("turn not running");
      const assistantMessageId = `assistant-${index}`;
      runtime.appendTranscript({
        type: "user_message",
        sessionId: session.id,
        turnId: running.id,
        boardId: board!.id,
        text: `message ${index}`,
        refs: []
      });
      runtime.appendTranscript({
        type: "assistant_message_start",
        sessionId: session.id,
        turnId: running.id,
        boardId: board!.id,
        messageId: assistantMessageId,
        agentId: running.agentId
      });
      runtime.appendTranscript({
        type: "assistant_text_delta",
        sessionId: session.id,
        turnId: running.id,
        boardId: board!.id,
        messageId: assistantMessageId,
        delta: `reply ${index}`
      });
      runtime.appendTranscript({
        type: "assistant_message_done",
        sessionId: session.id,
        turnId: running.id,
        boardId: board!.id,
        messageId: assistantMessageId
      });
      store.transitionTurn(running.id, "completed");
    }

    const recent = store.sessionMessages(session.id, 4);
    expect(recent?.hasMoreBefore).toBe(true);
    expect(recent?.messages.map(messageText)).toEqual(["message 5", "reply 5", "message 6", "reply 6"]);

    const older = store.sessionMessages(session.id, 4, recent!.oldestSeq);
    expect(older?.hasMoreBefore).toBe(true);
    expect(older?.messages.map(messageText)).toEqual(["message 3", "reply 3", "message 4", "reply 4"]);
  });

  it("deletes session transcript, tool call, approval, and agent run state records cleanly", () => {
    const { store, runtime } = createHarness();
    const board = store.getBoard();
    const agent = store.getProductMainAgent();
    const session = getOrCreateTestSession(store, board!.id);
    if (!agent) throw new Error("fixture not created");
    const turn = store.createTurn({ sessionId: session.id, boardId: board!.id, agentId: agent.id, userMessageId: "user-delete" });
    if (!turn) throw new Error("turn not created");
    const runningTurn = store.transitionTurn(turn.id, "running");
    if (!runningTurn) throw new Error("turn not running");

    runtime.appendTranscript({ type: "user_message", sessionId: session.id, turnId: runningTurn.id, boardId: board!.id, text: "delete me", refs: [] });
    runtime.appendTranscript({
      type: "assistant_message_start",
      sessionId: session.id,
      turnId: runningTurn.id,
      boardId: board!.id,
      messageId: "assistant-delete",
      agentId: agent.id
    });
    const toolCall = store.startToolCall({
      sessionId: session.id,
      turnId: runningTurn.id,
      boardId: board!.id,
      cardId: null,
      agentId: agent.id,
      name: "canvas.board",
      toolInput: { action: "new_page", title: "Updated" }
    });
    if (!toolCall) throw new Error("tool call not created");
    store.completeToolCall(toolCall.id, { ok: true });
    const approval = store.createApprovalRequest({
      sessionId: session.id,
      turnId: runningTurn.id,
      boardId: board!.id,
      agentId: agent.id,
      toolCallId: toolCall.id,
      title: "Approval",
      body: "Approve update"
    });
    if (!approval) throw new Error("approval not created");
    store.saveAgentRunState(runningTurn.id, "{}", 0);
    store.transitionTurn(runningTurn.id, "completed");

    const deleted = store.deleteSession(session.id);

    expect(deleted?.id).toBe(session.id);
    expect(store.getSession(session.id)).toBeNull();
    expect(store.getTurnsForSession(session.id)).toEqual([]);
    expect(store.getTranscriptEvents(session.id)).toEqual([]);
    expect(store.getToolCallsForTurn(runningTurn.id)).toEqual([]);
    expect(store.getApprovalRequestsForSession(session.id)).toEqual([]);
    expect(store.getAgentRunState(runningTurn.id)).toBeNull();
  });

  it("refuses to delete sessions with active conversation work", () => {
    const { store } = createHarness();
    const board = store.getBoard();
    const agent = store.getProductMainAgent();
    const session = getOrCreateTestSession(store, board!.id);
    if (!agent) throw new Error("agent not created");
    const turn = store.createTurn({ sessionId: session.id, boardId: board!.id, agentId: agent.id, userMessageId: "active-user" });
    if (!turn) throw new Error("turn not created");
    const runningTurn = store.transitionTurn(turn.id, "running");
    if (!runningTurn) throw new Error("turn not running");

    expect(() => store.deleteSession(session.id)).toThrow(/active conversation work/);
  });

  it("turns max-turn exhaustion into a recoverable assistant summary", async () => {
    const { store, runtime } = createHarness(async () => {
      const error = new Error("Max turns (10) exceeded");
      error.name = "MaxTurnsExceededError";
      throw error;
    });
    const board = store.getBoard();
    const session = getOrCreateTestSession(store, board!.id);

    const result = runtime.submitUserMessage(session.id, { message: "查看上一次对话日志", mode: "auto" });
    await waitFor(() => store.getTurn(result.turn.id)?.status === "completed");

    const assistant = store.getMessagesForSession(session.id).find((message) => message.role === "assistant");
    expect(messageText(assistant!)).toContain("已达到自动执行步数上限");
    expect(messageText(assistant!)).not.toContain("Max turns (10) exceeded");
    expect(store.getTranscriptEvents(session.id).map((event) => event.type)).not.toContain("turn_failed");
  });

});

describe("codex worker normalization", () => {
  it("reads item type and text from the nested `item` payload (real Codex shape)", () => {
    const message = normalizeCodexJsonEvent({
      type: "item.completed",
      item: { id: "item_1", type: "agent_message", text: "hello" }
    });
    expect(message).toMatchObject({ type: "item.completed" });
    expect(message.item).toMatchObject({ kind: "message", detail: "hello", status: "completed" });

    const command = normalizeCodexJsonEvent({
      type: "item.completed",
      item: { id: "item_0", type: "command_execution", command: "/bin/bash -lc 'echo hi'", aggregated_output: "hi\n", exit_code: 0, status: "completed" }
    });
    expect(command.item).toMatchObject({
      kind: "command",
      title: "/bin/bash -lc 'echo hi'",
      detail: "hi\n",
      status: "completed"
    });

    const started = normalizeCodexJsonEvent({
      type: "item.started",
      item: { id: "item_0", type: "command_execution", command: "npm test", status: "in_progress" }
    });
    expect(started).toMatchObject({ type: "item.started" });
    expect(started.item).toMatchObject({ kind: "command", title: "npm test", status: "running" });
  });

  it("marks a command with a non-zero exit code as failed", () => {
    const failed = normalizeCodexJsonEvent({
      type: "item.completed",
      item: { type: "command_execution", command: "false", aggregated_output: "", exit_code: 1, status: "completed" }
    });
    expect(failed.item).toMatchObject({ kind: "command", status: "failed" });
  });

  it("still supports flat legacy payloads", () => {
    expect(normalizeCodexJsonEvent({ type: "item.started", item_type: "command_execution", command: "npm test" }).item).toMatchObject({
      kind: "command",
      title: "npm test",
      status: "running"
    });
    expect(normalizeCodexJsonEvent({ type: "turn.failed", message: "boom" })).toMatchObject({
      type: "turn.failed",
      error: "boom"
    });
  });

  it("emits the first streamed delta immediately and coalesces subsequent rapid deltas before turn completion", async () => {
    let firstDeltaPersistedImmediately = false;
    let deltaCountBeforeDone = 0;
    let targetSessionId = "";
    const { store, runtime } = createHarness(async (input) => {
      input.onAssistantTextDelta?.("首");
      const afterFirst = store.getTranscriptEvents(targetSessionId)
        .filter((e): e is TranscriptEvent & { type: "assistant_text_delta" } => e.type === "assistant_text_delta");
      firstDeltaPersistedImmediately = afterFirst.length === 1 && afterFirst[0].delta === "首";

      for (const ch of ["字", "速", "度", "很", "快"]) {
        input.onAssistantTextDelta?.(ch);
      }
      deltaCountBeforeDone = store.getTranscriptEvents(targetSessionId)
        .filter((e) => e.type === "assistant_text_delta").length;

      return { ...fakeResult([messageItem("首字速度很快")]), streamedAssistantText: true };
    });

    const board = store.getBoard()!;
    const session = getOrCreateTestSession(store, board.id);
    targetSessionId = session.id;
    const submitted = runtime.submitUserMessage(session.id, { message: "测试流式合并", runtimeMode: "inkvoice" });
    await waitFor(() => store.getTurn(submitted.turn.id)?.status === "completed");

    const deltaEvents = store.getTranscriptEventsForTurn(session.id, submitted.turn.id)
      .filter((e): e is TranscriptEvent & { type: "assistant_text_delta" } => e.type === "assistant_text_delta");

    expect(firstDeltaPersistedImmediately).toBe(true);
    expect(deltaCountBeforeDone).toBe(1);
    expect(deltaEvents.map((e) => e.delta)).toEqual(["首", "字速度很快"]);
  });
});

describe("main agent provider", () => {
  it("requires apiKey from model settings", async () => {
    await expect(
      runProductAgent({
        boardId: "board-test",
        agentId: "agent-test",
        message: "hello",
        mode: "chat",
        references: [],
        requiresApproval: () => false,
        tool: async () => {
          throw new Error("Tool should not run.");
        }
      })
    ).rejects.toThrow(/model settings/);
  });
});

function createHarness(productAgentRunner: (input: ProductAgentRunInput) => Promise<ProductAgentRunResult> = createDefaultFakeRunner(), runtimeMcpBaseUrl?: string) {
  const dir = mkdtempSync(join(tmpdir(), "inkvoice-test-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "inkvoice.db");
  const store = createStore(dbPath);
  stores.push(store);
  const events: Array<GatewayEvent | { type: string; payload: unknown }> = [];
  const runtime = new ConversationRuntime(store, (event) => events.push(event), productAgentRunner, runtimeMcpBaseUrl);
  return { store, runtime, events, dbPath };
}

function getOrCreateTestSession(store: InkVoiceStore, boardId: string) {
  const existing = store.getSessions(boardId)[0];
  if (existing) return existing;
  const session = store.createSession({ boardId, title: "Test session" });
  if (!session) throw new Error("test session not created");
  return session;
}

function createDefaultFakeRunner() {
  return async (input: ProductAgentRunInput): Promise<ProductAgentRunResult> => {
    if (input.mode === "chat" || !/(实现|创建|新增|添加|导入|导出|表单)/.test(input.message)) {
      return fakeResult([
        reasoningItem("Classified the user message as chat."),
        messageItem("收到。")
      ]);
    }

    const title = input.message.replace(/^(请|帮我)\s*/, "").slice(0, 80);
    const toolResult = await input.tool({
      name: "canvas.board",
      input: {
        action: "new_page",
        title
      }
    });

    return fakeResult([messageItem(toolResult.output?.pageId ? `已保存记录：${title}。` : `已处理：${title}。`)]);
  };
}

function createPreToolTextFakeRunner() {
  const sdkCallId = "sdk-canvas-board";
  return async (input: ProductAgentRunInput): Promise<ProductAgentRunResult> => {
    const title = input.message.replace(/^(请|帮我)\s*/, "").slice(0, 80);
    const toolInput = {
      action: "new_page",
      title
    };

    input.onAssistantTextDelta?.("我先保存记录。");
    const pendingToolCallId = input.ensurePendingToolCallForSdkCall?.({
      sdkCallId,
      sdkToolName: "canvas_board",
      toolName: "canvas.board",
      input: toolInput,
      cardId: null,
      rawItem: { type: "function_call", callId: sdkCallId, name: "canvas_board", arguments: JSON.stringify(toolInput) }
    });
    const toolResult = await input.tool({ name: "canvas.board", input: toolInput }, { sdkCallId, pendingToolCallId });
    input.onAssistantTextDelta?.("\n已保存记录。");

    return {
      waitingForApproval: false,
      stateJson: "pre-tool-text-state",
      sdkItems: [messageItem("我先保存记录。"), toolCallItem("canvas_board", sdkCallId, toolInput), messageItem("\n已保存记录。")],
      approvals: [],
      toolCallIdBySdkCallId: toolResult.toolCallId ? { [sdkCallId]: toolResult.toolCallId } : {},
      finalOutput: "已保存记录。",
      streamedAssistantText: true,
      usage: null
    };
  };
}

function createStreamedReasoningFakeRunner() {
  return async (input: ProductAgentRunInput): Promise<ProductAgentRunResult> => {
    // Two summary parts within one reasoning item must collapse into a single summary block.
    input.onReasoningDelta?.("先看一下");
    input.onReasoningDelta?.("会话状态。");
    input.onReasoningDelta?.("\n\n");
    input.onReasoningDelta?.("然后回复用户。");
    input.onReasoningDone?.();
    input.onAssistantTextDelta?.("收到。");

    return {
      waitingForApproval: false,
      stateJson: "streamed-reasoning-state",
      sdkItems: [reasoningItem("先看一下会话状态。"), messageItem("收到。")],
      approvals: [],
      toolCallIdBySdkCallId: {},
      finalOutput: "收到。",
      streamedAssistantText: true,
      streamedReasoning: true,
      usage: null
    };
  };
}

function createApprovalFakeRunner() {
  const sdkCallId = "sdk-canvas-board";
  return async (input: ProductAgentRunInput): Promise<ProductAgentRunResult> => {
    if (!input.resumeStateJson) {
      return {
        waitingForApproval: true,
        stateJson: "approval-state",
        sdkItems: [
          toolCallItem("canvas_board", sdkCallId, { action: "new_page", title: "approved later" }),
          toolApprovalItem("canvas_board", sdkCallId, { action: "new_page", title: "approved later" })
        ],
        approvals: [
          {
            sdkCallId,
            sdkToolName: "canvas_board",
            toolName: "canvas.board",
            input: { action: "new_page", title: "approved later" },
            cardId: null,
            rawItem: { type: "function_call", callId: sdkCallId, name: "canvas_board", arguments: JSON.stringify({ action: "new_page", title: "approved later" }) }
          }
        ],
        toolCallIdBySdkCallId: {},
        finalOutput: "",
        usage: null
      };
    }

    const pendingToolCallId = input.pendingToolCallIdForSdkCall?.(sdkCallId);
    const toolResult = await input.tool(
      { name: "canvas.board", input: { action: "new_page", title: "approved later" } },
      { sdkCallId, pendingToolCallId }
    );
    return {
      waitingForApproval: false,
      stateJson: "approval-state-complete",
      sdkItems: [
        toolCallItem("canvas_board", sdkCallId, { action: "new_page", title: "approved later" }),
        toolApprovalItem("canvas_board", sdkCallId, { action: "new_page", title: "approved later" }),
        messageItem(toolResult.status === "success" ? "已记录。" : "工具执行失败。")
      ],
      approvals: [],
      toolCallIdBySdkCallId: toolResult.toolCallId ? { [sdkCallId]: toolResult.toolCallId } : {},
      finalOutput: "已记录。",
      usage: null
    };
  };
}

function createApprovalModeAwareFakeRunner() {
  const sdkCallId = "sdk-canvas-board-auto";
  return async (input: ProductAgentRunInput): Promise<ProductAgentRunResult> => {
    if (input.approvalMode !== "auto") {
      return createApprovalFakeRunner()(input);
    }

    const toolResult = await input.tool(
      { name: "canvas.board", input: { action: "new_page", title: "auto approved" } },
      { sdkCallId }
    );

    return {
      waitingForApproval: false,
      stateJson: "approval-mode-auto-state",
      sdkItems: [
        toolCallItem("memory_write", sdkCallId, { boardId: input.boardId, key: "approval-mode", value: "auto approved" }),
        messageItem(toolResult.status === "success" ? "已自动记录。" : "自动记录失败。")
      ],
      approvals: [],
      toolCallIdBySdkCallId: toolResult.toolCallId ? { [sdkCallId]: toolResult.toolCallId } : {},
      finalOutput: "已自动记录。",
      usage: null
    };
  };
}

function createWorkerStatusFakeRunner(workerRunId: () => string | null) {
  const sdkCallId = "sdk-worker-status";
  return async (input: ProductAgentRunInput): Promise<ProductAgentRunResult> => {
    const toolInput = {
      boardId: input.boardId,
      workerRunId: workerRunId()
    };
    const pendingToolCallId = input.ensurePendingToolCallForSdkCall?.({
      sdkCallId,
      sdkToolName: "worker_codex_status",
      toolName: "worker.codex_status",
      input: toolInput,
      cardId: null,
      rawItem: { type: "function_call", callId: sdkCallId, name: "worker_codex_status", arguments: JSON.stringify(toolInput) }
    });
    const toolResult = await input.tool({ name: "worker.codex_status", input: toolInput }, { sdkCallId, pendingToolCallId });
    return {
      waitingForApproval: false,
      stateJson: "worker-status-state",
      sdkItems: [
        toolCallItem("worker_codex_status", sdkCallId, toolInput),
        messageItem(toolResult.output?.summary ? String(toolResult.output.summary) : "状态已读取。")
      ],
      approvals: [],
      toolCallIdBySdkCallId: toolResult.toolCallId ? { [sdkCallId]: toolResult.toolCallId } : {},
      finalOutput: "状态已读取。",
      usage: null
    };
  };
}

function fakeResult(sdkItems: Record<string, unknown>[]): ProductAgentRunResult {
  return {
    waitingForApproval: false,
    stateJson: "fake-state",
    sdkItems,
    approvals: [],
    toolCallIdBySdkCallId: {},
    finalOutput: "",
    usage: null
  };
}

function messageItem(text: string) {
  return {
    type: "message_output_item",
    rawItem: {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text }]
    }
  };
}

function reasoningItem(text: string) {
  return {
    type: "reasoning_item",
    rawItem: {
      type: "reasoning",
      summary: [{ type: "summary_text", text }]
    }
  };
}

function toolCallItem(name: string, callId: string, input: Record<string, unknown>) {
  return {
    type: "tool_call_item",
    rawItem: {
      type: "function_call",
      callId,
      name,
      arguments: JSON.stringify(input)
    }
  };
}

function toolApprovalItem(name: string, callId: string, input: Record<string, unknown>) {
  return {
    type: "tool_approval_item",
    rawItem: {
      type: "function_call",
      callId,
      name,
      arguments: JSON.stringify(input)
    }
  };
}

function createRunningTurn(store: InkVoiceStore, runtime: ConversationRuntime) {
  const board = store.getBoard();
  const session = getOrCreateTestSession(store, board!.id);
  const agent = store.getProductMainAgent();
  const turn = store.createTurn({ sessionId: session.id, boardId: board!.id, agentId: agent!.id, userMessageId: "test-user-message" });
  if (!turn) throw new Error("turn not created");
  const running = store.transitionTurn(turn.id, "running");
  if (!running) throw new Error("turn not running");
  const assistantMessageId = "assistant-test";
  runtime.appendTranscript({
    type: "assistant_message_start",
    sessionId: running.sessionId,
    turnId: running.id,
    boardId: running.boardId,
    messageId: assistantMessageId,
    agentId: running.agentId
  });
  return { turn: running, assistantMessageId };
}

function sessionSeqs(events: TranscriptEvent[]) {
  return events.map((event) => event.seq);
}

function mergeReplayAndBuffered(replay: TranscriptEvent[], buffered: TranscriptEvent[]) {
  const seen = new Set<number>();
  const merged: TranscriptEvent[] = [];
  for (const event of replay) {
    seen.add(event.seq);
    merged.push(event);
  }
  for (const event of buffered.sort((left, right) => left.seq - right.seq)) {
    if (seen.has(event.seq)) continue;
    seen.add(event.seq);
    merged.push(event);
  }
  return merged.sort((left, right) => left.seq - right.seq);
}

function messageText(message: { parts: Array<{ type: string; text?: string; message?: string }> }) {
  return message.parts
    .map((part) => (typeof part.text === "string" ? part.text : typeof part.message === "string" ? part.message : ""))
    .filter(Boolean)
    .join("");
}

async function waitFor(predicate: () => boolean) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 1000) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
