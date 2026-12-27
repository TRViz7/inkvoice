import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getBackgroundAgentRuntimeConfig, getMainAgentRuntimeConfig, getVoiceAgentRuntimeConfig } from "../config.js";
import { ConversationRuntime } from "../conversationRuntime.js";
import type { ProductAgentRunInput, ProductAgentRunResult } from "../productAgent.js";
import { createStore, type InkVoiceStore } from "../store.js";
import { AgyWorkerAdapter } from "../workers/agyWorker.js";
import { CodexWorkerAdapter } from "../workers/codexWorker.js";
import { PiWorkerAdapter } from "../workers/piWorker.js";

const stores: InkVoiceStore[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function createHarness(options?: {
  productAgentRunner?: (input: ProductAgentRunInput) => Promise<ProductAgentRunResult>;
  runtimeMcpBaseUrl?: string;
  withAgentsMd?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), "inkvoice-main-runtime-"));
  tempDirs.push(dir);
  const repoDir = join(dir, "repo");
  const dbPath = join(dir, "inkvoice.db");
  const store = createStore(dbPath);
  stores.push(store);

  const board = store.getBoard()!;
  if (options?.withAgentsMd) {
    const wsDir = mkdtempSync(join(dir, "ws-"));
    writeFileSync(join(wsDir, "AGENTS.md"), "# Workspace Policy\nAlways verify with typecheck.\n", "utf8");
    store.updateBoard(board.id, { workingDirectory: wsDir });
  } else {
    store.updateBoard(board.id, { workingDirectory: dir });
  }

  const productCalls: ProductAgentRunInput[] = [];
  const defaultRunner = async (input: ProductAgentRunInput): Promise<ProductAgentRunResult> => {
    productCalls.push(input);
    const reply = `inkvoice-reply:${input.message.slice(0, 40)}`;
    input.onAssistantTextDelta?.(reply);
    return {
      waitingForApproval: false,
      stateJson: "{}",
      sdkItems: [],
      approvals: [],
      toolCallIdBySdkCallId: {},
      finalOutput: reply,
      streamedAssistantText: true,
      streamedReasoning: false,
      usage: null
    };
  };

  let onEmit: ((event: { type: string; payload: unknown }) => void) | null = null;
  const runtime = new ConversationRuntime(
    store,
    (event) => onEmit?.(event as { type: string; payload: unknown }),
    options?.productAgentRunner ?? defaultRunner,
    options?.runtimeMcpBaseUrl
  );

  return {
    store,
    runtime,
    board: store.getBoard(board.id)!,
    productCalls,
    dir,
    repoDir,
    setOnEmit: (fn: (event: { type: string; payload: unknown }) => void) => {
      onEmit = fn;
    }
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 4_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition.");
}

function configureTwoInkVoiceModels(store: InkVoiceStore, patch?: {
  mainRuntime?: { mode: "inkvoice" | "pi" | "codex" | "agy"; modelId?: string | null; thinkingEffort?: string | null; skipPermissionPrompts?: boolean };
  backgroundRuntime?: { mode: "inkvoice" | "pi" | "codex" | "agy"; modelId?: string | null; thinkingEffort?: string | null; skipPermissionPrompts?: boolean } | null;
  voiceRuntime?: { mode: "inkvoice" | "pi" | "codex" | "agy"; modelId?: string | null; thinkingEffort?: string | null; skipPermissionPrompts?: boolean } | null;
}) {
  const current = store.getEditableModelConfig();
  const baseProvider = current.models.providers[0];
  const primaryModel = baseProvider.models[0];
  const secondaryModel = {
    ...primaryModel,
    id: `${baseProvider.id}:bg-fast`,
    label: "BG Fast",
    model: "bg-fast",
    thinking: { effort: "low" as const, summary: "auto" as const }
  };
  return store.updateModelConfig({
    models: {
      defaultModelId: primaryModel.id,
      providers: [
        {
          ...baseProvider,
          models: [primaryModel, secondaryModel]
        }
      ]
    },
    mainRuntime: patch?.mainRuntime ?? current.mainRuntime,
    backgroundRuntime: patch?.backgroundRuntime === undefined ? current.backgroundRuntime : patch.backgroundRuntime,
    voiceRuntime: patch?.voiceRuntime === undefined ? current.voiceRuntime : patch.voiceRuntime
  });
}

describe("peer main runtimes, orchestration boundary, and cross-runtime history handoff", () => {
  it("treats all 4 runtimes as peers without hijacking explicit inkvoice selection when mainRuntime is a CLI", async () => {
    const codex = vi.spyOn(CodexWorkerAdapter.prototype, "start").mockResolvedValue({
      threadId: "thread-1",
      turnId: "codex-turn-1",
      finalMessage: "codex-ok"
    });
    const { store, runtime, board, productCalls } = createHarness();
    configureTwoInkVoiceModels(store, {
      mainRuntime: { mode: "codex", modelId: "gpt-5.4", thinkingEffort: "high", skipPermissionPrompts: true }
    });

    // New session without explicit runtimeMode defaults to global mainRuntime ("codex")
    const defaultSession = store.createSession({ boardId: board.id, title: "Default CLI" })!;
    expect(defaultSession.runtimeMode).toBe("codex");

    // Explicitly selecting "inkvoice" runs built-in API Key agent and is NOT hijacked back to codex
    const inkVoiceTurn = runtime.submitUserMessage(defaultSession.id, {
      message: "Run with API key",
      runtimeMode: "inkvoice"
    }).turn;
    await waitFor(() => store.getTurn(inkVoiceTurn.id)?.status === "completed");
    expect(productCalls).toHaveLength(1);
    expect(codex).not.toHaveBeenCalled();
    expect(store.getSession(defaultSession.id)?.runtimeMode).toBe("inkvoice");
  });

  it("allows voice entrypoint turns to run on configured CLI runtime (e.g. agy) with Ink Folio and voice boundary instructions while still permitting explicit inkvoice voice turns", async () => {
    let capturedPrompt = "";
    let capturedSkip = false;
    const agy = vi.spyOn(AgyWorkerAdapter.prototype, "runTurn").mockImplementation(async (_runId, input, onEvent) => {
      capturedPrompt = input.prompt;
      capturedSkip = Boolean(input.skipPermissionPrompts);
      onEvent({ type: "session", sessionId: "agy-voice-session-1" });
      onEvent({ type: "assistant.delta", delta: "好的，已经帮你查好并排到桌上了。" });
    });
    const { store, runtime, board, productCalls } = createHarness();
    configureTwoInkVoiceModels(store, {
      mainRuntime: { mode: "agy", modelId: null, thinkingEffort: null, skipPermissionPrompts: true }
    });

    const voiceSession = store.createSession({
      boardId: board.id,
      title: "Voice home",
      entrypoint: "voice",
      runtimeMode: "agy"
    })!;
    expect(voiceSession.runtimeMode).toBe("agy");

    const agyTurn = runtime.submitUserMessage(voiceSession.id, {
      message: "帮我搜一下最近的开源语音工具",
      mode: "auto",
      runtimeMode: "agy",
      responseMode: "voice"
    }).turn;
    await waitFor(() => store.getTurn(agyTurn.id)?.status === "completed");

    expect(agy).toHaveBeenCalledTimes(1);
    expect(capturedSkip).toBe(true);
    expect(capturedPrompt).toContain("实时语音与白板模式");
    expect(capturedPrompt).toContain("canvas_draw");
    expect(capturedPrompt).toContain("search_web");

    const followup = runtime.submitUserMessage(voiceSession.id, {
      message: "再说一遍", runtimeMode: "agy", mode: "auto", responseMode: "voice"
    }).turn;
    await waitFor(() => store.getTurn(followup.id)?.status === "completed");
    expect(agy.mock.calls[1]?.[1].sessionId).toBe("agy-voice-session-1");
    expect(capturedPrompt).toContain("再说一遍");
    expect(capturedPrompt).toContain("实时语音：");
    expect(capturedPrompt).not.toContain("实时语音对话模式（语音工作台）");

    // Explicitly switching voice turn to "inkvoice" runs InkVoice built-in without hijacking back to AGY
    const inkVoiceVoiceTurn = runtime.submitUserMessage(voiceSession.id, {
      message: "改用内置接口回答",
      mode: "chat",
      runtimeMode: "inkvoice",
      responseMode: "voice"
    }).turn;
    await waitFor(() => store.getTurn(inkVoiceVoiceTurn.id)?.status === "completed");
    expect(productCalls).toHaveLength(1);
    expect(agy).toHaveBeenCalledTimes(2);
  });

  it("injects Main Agent orchestration boundary and MCP whiteboard tools into CLI prompts", async () => {
    const codex = vi.spyOn(CodexWorkerAdapter.prototype, "start").mockResolvedValue({
      threadId: "thread-orch",
      turnId: "codex-turn-orch",
      finalMessage: "done"
    });
    const { store, runtime, board } = createHarness({
      runtimeMcpBaseUrl: "http://127.0.0.1:8787"
    });
    const session = store.createSession({ boardId: board.id, runtimeMode: "codex" })!;
    const turn = runtime.submitUserMessage(session.id, {
      message: "Fix a bug in the router",
      runtimeMode: "codex"
    }).turn;
    await waitFor(() => store.getTurn(turn.id)?.status === "completed");

    const sentPrompt = codex.mock.calls[0]?.[1].prompt ?? "";
    expect(sentPrompt).toContain("Main Agent orchestration boundary");
    expect(sentPrompt).toContain("canvas_draw");

    const followup = runtime.submitUserMessage(session.id, { message: "Check this file", runtimeMode: "codex",
      references: [{ kind: "file", name: "router.ts", path: "src/router.ts" }] }).turn;
    await waitFor(() => store.getTurn(followup.id)?.status === "completed");
    const resumed = codex.mock.calls[1]![1];
    expect(resumed.prompt).toContain("src/router.ts");
    expect(resumed.prompt).not.toContain("canvas_draw");
    const fresh = resumed.promptForNewSession?.();
    expect(fresh).toContain("Fix a bug in the router");
    expect(fresh).toContain("canvas_draw");
    expect(fresh).toContain("src/router.ts");

    const direct = runtime.submitUserMessage(session.id, { message: "Fix it", taskExecutionMode: "direct" }).turn;
    await waitFor(() => store.getTurn(direct.id)?.status === "completed");
    expect(codex.mock.calls[2]?.[1].prompt).toContain("Main Agent direct CLI mode");
  });

  it("retains Pi instructions across gateway instances and refreshes changed settings", async () => {
    const pi = vi.spyOn(PiWorkerAdapter.prototype, "runTurn").mockResolvedValue({
      finalMessage: "done", streamedAssistantText: false, sessionFile: "/tmp/pi-session.jsonl", sessionId: "pi-1",
      sessionName: null, usage: null, rawState: null
    });
    const { store, runtime, board } = createHarness();
    const session = store.createSession({ boardId: board.id, runtimeMode: "pi" })!;
    store.updatePromptSettings({ customInstructions: "Keep it short." });
    const first = runtime.submitUserMessage(session.id, { message: "Hello" }).turn;
    await waitFor(() => store.getTurn(first.id)?.status === "completed");
    expect(pi.mock.calls[0]?.[1].prompt).toContain("Keep it short.");

    const restarted = new ConversationRuntime(store, () => {});
    const second = restarted.submitUserMessage(session.id, { message: "Continue" }).turn;
    await waitFor(() => store.getTurn(second.id)?.status === "completed");
    expect(pi.mock.calls[1]?.[1]).toMatchObject({ sessionPath: "/tmp/pi-session.jsonl", prompt: "Continue" });

    store.updatePromptSettings({ customInstructions: "Explain thoroughly." });
    const third = restarted.submitUserMessage(session.id, { message: "Why?" }).turn;
    await waitFor(() => store.getTurn(third.id)?.status === "completed");
    expect(pi.mock.calls[2]?.[1].prompt).toContain("Explain thoroughly.");
  });

  it("injects conversation history when switching into a CLI runtime (Case A & Case B) and skips redundant history on consecutive CLI turns", async () => {
    const codex = vi.spyOn(CodexWorkerAdapter.prototype, "start").mockImplementation(async (_runId, input) => ({
      threadId: input.threadId ?? "codex-thread-1",
      turnId: `codex-turn-${Math.random().toString(36).slice(2, 6)}`,
      finalMessage: "codex-handled"
    }));
    const agy = vi.spyOn(AgyWorkerAdapter.prototype, "runTurn").mockImplementation(async (_runId, _input, onEvent) => {
      onEvent({ type: "session", sessionId: "agy-sess-1" });
      onEvent({ type: "assistant.delta", delta: "agy-handled" });
    });

    const { store, runtime, board } = createHarness();
    const session = store.createSession({ boardId: board.id, runtimeMode: "inkvoice" })!;

    // Turn 1: InkVoice
    const t1 = runtime.submitUserMessage(session.id, { message: "Remember code word ALPHA-99", runtimeMode: "inkvoice" }).turn;
    await waitFor(() => store.getTurn(t1.id)?.status === "completed");

    // Turn 2: Switch to Codex (Case A: Codex has no native thread yet -> must receive Turn 1 history)
    const t2 = runtime.submitUserMessage(session.id, { message: "What was the code word?", runtimeMode: "codex" }).turn;
    await waitFor(() => store.getTurn(t2.id)?.status === "completed");
    const codexPrompt1 = codex.mock.calls[0]?.[1].prompt ?? "";
    expect(codexPrompt1).toContain("Conversation history from earlier turns in this session");
    expect(codexPrompt1).toContain("ALPHA-99");

    // Turn 3: Consecutive Codex turn (no intervening other-runtime messages -> should NOT re-inject history)
    const t3 = runtime.submitUserMessage(session.id, { message: "Follow up in codex", runtimeMode: "codex" }).turn;
    await waitFor(() => store.getTurn(t3.id)?.status === "completed");
    const codexPrompt2 = codex.mock.calls[1]?.[1].prompt ?? "";
    expect(codexPrompt2).toBe("Follow up in codex");

    // Turn 4: Switch to AGY (Case A for AGY -> receives prior history)
    const t4 = runtime.submitUserMessage(session.id, { message: "Now note BETA-42", runtimeMode: "agy" }).turn;
    await waitFor(() => store.getTurn(t4.id)?.status === "completed");
    const agyPrompt1 = agy.mock.calls[0]?.[1].prompt ?? "";
    expect(agyPrompt1).toContain("Conversation history from earlier turns in this session");
    expect(agyPrompt1).toContain("ALPHA-99");

    // Turn 5: Switch back to Codex (Case B: Codex resumes codex-thread-1, and Turn 4 happened in AGY -> must receive Turn 4 delta)
    const t5 = runtime.submitUserMessage(session.id, { message: "Back to codex", runtimeMode: "codex" }).turn;
    await waitFor(() => store.getTurn(t5.id)?.status === "completed");
    const codexPrompt3 = codex.mock.calls[2]?.[1].prompt ?? "";
    expect(codex.mock.calls[2]?.[1].threadId).toBe("codex-thread-1");
    expect(codexPrompt3).toContain("Conversation history from earlier turns in this session");
    expect(codexPrompt3).toContain("BETA-42");
    expect(codexPrompt3).toContain("agy-handled");
    expect(codexPrompt3).not.toContain("语言要求：");
  });
});

describe("independent background agent runtime configuration", () => {
  it("persists backgroundRuntime and falls back to mainRuntime when backgroundRuntime is null", () => {
    const { store } = createHarness();
    configureTwoInkVoiceModels(store, {
      mainRuntime: { mode: "codex", modelId: "gpt-5.4", thinkingEffort: "high", skipPermissionPrompts: false },
      backgroundRuntime: null
    });

    const fallbackCfg = store.getModelConfig();
    expect(fallbackCfg.backgroundRuntime).toBeNull();
    expect(getMainAgentRuntimeConfig(fallbackCfg)).toMatchObject({ mode: "codex", modelId: "gpt-5.4", thinkingEffort: "high" });
    expect(getBackgroundAgentRuntimeConfig(fallbackCfg)).toMatchObject({ mode: "codex", modelId: "gpt-5.4", thinkingEffort: "high" });

    configureTwoInkVoiceModels(store, {
      mainRuntime: { mode: "codex", modelId: "gpt-5.4", thinkingEffort: "high", skipPermissionPrompts: false },
      backgroundRuntime: { mode: "pi", modelId: "pi/fast-model", thinkingEffort: "medium", skipPermissionPrompts: true }
    });
    const customCfg = store.getModelConfig();
    expect(customCfg.backgroundRuntime).toMatchObject({
      mode: "pi",
      modelId: "pi/fast-model",
      thinkingEffort: "medium",
      skipPermissionPrompts: true
    });
    expect(getBackgroundAgentRuntimeConfig(customCfg).mode).toBe("pi");
  });
});

describe("cross-workspace recent sessions", () => {
  it("lists non-archived, non-background sessions across boards ordered by recency with preview and active turn flag", async () => {
    const { store, runtime, board } = createHarness();
    const boardB = store.createBoard("Second Workspace", "Another board")!;

    const s1 = store.createSession({ boardId: board.id, title: "Board A Chat", runtimeMode: "inkvoice" })!;
    const t1 = runtime.submitUserMessage(s1.id, { message: "Hello from board A", runtimeMode: "inkvoice" }).turn;
    await waitFor(() => store.getTurn(t1.id)?.status === "completed");

    // Background session should be excluded
    store.getOrCreateBoardBackgroundSession({ boardId: board.id, title: "BG hidden" });

    // Archived session should be excluded
    const archived = store.createSession({ boardId: boardB.id, title: "Archived Chat", runtimeMode: "codex" })!;
    store.updateSession(archived.id, { status: "archived" });

    // Second workspace session with an active running turn
    const s2 = store.createSession({ boardId: boardB.id, title: "Board B Chat", runtimeMode: "agy" })!;
    const activeTurn = store.createTurn({ sessionId: s2.id, boardId: boardB.id, agentId: s2.agentId, userMessageId: "u-active" })!;
    store.transitionTurn(activeTurn.id, "running");
    store.appendTranscriptEvent({
      type: "user_message",
      sessionId: s2.id,
      turnId: activeTurn.id,
      boardId: boardB.id,
      text: "Working on Board B feature",
      refs: []
    });
    store.touchSession(s2.id);

    const recent = store.getRecentSessions(30);
    expect(recent.map((item) => item.id)).toEqual([s2.id, s1.id]);
    expect(recent[0]).toMatchObject({
      id: s2.id,
      boardId: boardB.id,
      boardName: "Second Workspace",
      title: "Board B Chat",
      runtimeMode: "agy",
      hasActiveTurn: true,
      lastMessagePreview: "Working on Board B feature"
    });
    expect(recent[1]).toMatchObject({
      id: s1.id,
      boardId: board.id,
      boardName: board.name,
      runtimeMode: "inkvoice",
      hasActiveTurn: false
    });
    expect(recent[1].lastMessagePreview).toContain("inkvoice-reply:");
  });
});

describe("independent voice runtime toggle and strict fallback to mainRuntime", () => {
  it("persists voiceRuntime and strictly falls back to mainRuntime when voiceRuntime is null (no silent inkvoice drift)", () => {
    const { store } = createHarness();
    configureTwoInkVoiceModels(store, {
      mainRuntime: { mode: "codex", modelId: "gpt-5.4", thinkingEffort: "high", skipPermissionPrompts: false },
      voiceRuntime: null
    });

    const fallbackCfg = store.getModelConfig();
    expect(fallbackCfg.voiceRuntime).toBeNull();
    expect(getVoiceAgentRuntimeConfig(fallbackCfg)).toEqual({
      mode: "codex",
      modelId: "gpt-5.4",
      thinkingEffort: "high",
      skipPermissionPrompts: false
    });

    configureTwoInkVoiceModels(store, {
      mainRuntime: { mode: "codex", modelId: "gpt-5.4", thinkingEffort: "high", skipPermissionPrompts: false },
      voiceRuntime: { mode: "pi", modelId: "pi/voice-fast", thinkingEffort: "low", skipPermissionPrompts: true }
    });
    const independentCfg = store.getModelConfig();
    expect(independentCfg.voiceRuntime).toEqual({
      mode: "pi",
      modelId: "pi/voice-fast",
      thinkingEffort: "low",
      skipPermissionPrompts: true
    });
    expect(getVoiceAgentRuntimeConfig(independentCfg)).toEqual({
      mode: "pi",
      modelId: "pi/voice-fast",
      thinkingEffort: "low",
      skipPermissionPrompts: true
    });

    // Turning off independent voiceRuntime strictly reverts back to mainRuntime
    configureTwoInkVoiceModels(store, { voiceRuntime: null });
    const revertedCfg = store.getModelConfig();
    expect(revertedCfg.voiceRuntime).toBeNull();
    expect(getVoiceAgentRuntimeConfig(revertedCfg)).toEqual({
      mode: "codex",
      modelId: "gpt-5.4",
      thinkingEffort: "high",
      skipPermissionPrompts: false
    });
  });

  it("executes voice turns on independent voiceRuntime when ON and strictly reverts singleton voice_home session to mainRuntime when OFF", async () => {
    const codex = vi.spyOn(CodexWorkerAdapter.prototype, "start").mockResolvedValue({
      threadId: "codex-voice-thread-1",
      turnId: "codex-voice-turn-1",
      finalMessage: "codex-voice-ok"
    });
    const pi = vi.spyOn(PiWorkerAdapter.prototype, "runTurn").mockResolvedValue({
      finalMessage: "pi-voice-ok",
      streamedAssistantText: false,
      sessionFile: null,
      sessionId: null,
      sessionName: null,
      usage: null,
      rawState: null
    });

    const { store, runtime, board, productCalls } = createHarness();
    const saved = configureTwoInkVoiceModels(store, {
      mainRuntime: { mode: "inkvoice", modelId: null, thinkingEffort: "low", skipPermissionPrompts: false },
      voiceRuntime: null
    });
    const secondaryInkVoiceModelId = saved.models.providers[0].models[1].id;

    // 1. Voice switch OFF with mainRuntime = inkvoice (secondary model + low effort): voice strictly inherits mainRuntime
    configureTwoInkVoiceModels(store, {
      mainRuntime: { mode: "inkvoice", modelId: secondaryInkVoiceModelId, thinkingEffort: "low", skipPermissionPrompts: false },
      voiceRuntime: null
    });
    const voice = store.getOrCreateGlobalVoiceSession({ boardId: board.id })!.session;
    expect(voice.runtimeMode).toBe("inkvoice");
    const t1 = runtime.submitUserMessage(voice.id, {
      message: "Turn 1 follow main inkvoice",
      responseMode: "voice"
    }).turn;
    await waitFor(() => store.getTurn(t1.id)?.status === "completed");
    expect(productCalls).toHaveLength(1);
    expect(productCalls[0]?.model?.id).toBe(secondaryInkVoiceModelId);
    expect(productCalls[0]?.thinkingEffortOverride).toBe("low");

    // 2. Enable independent voiceRuntime = Pi while mainRuntime becomes Codex
    configureTwoInkVoiceModels(store, {
      mainRuntime: { mode: "codex", modelId: "gpt-5.4", thinkingEffort: "high", skipPermissionPrompts: false },
      voiceRuntime: { mode: "pi", modelId: "pi/voice-fast", thinkingEffort: "minimal", skipPermissionPrompts: true }
    });
    const syncedForPi = store.getSession(voice.id)!;
    expect(syncedForPi.runtimeMode).toBe("pi");
    expect(syncedForPi.preferredModelId).toBeNull();
    expect(syncedForPi.runtimePreferences).toEqual({});

    // Regular foreground session still uses mainRuntime (codex)
    const chatSession = store.createSession({ boardId: board.id, title: "Regular chat" })!;
    expect(chatSession.runtimeMode).toBe("codex");

    // Voice turn runs on independent Pi config
    const t2 = runtime.submitUserMessage(voice.id, {
      message: "Turn 2 independent pi",
      responseMode: "voice"
    }).turn;
    await waitFor(() => store.getTurn(t2.id)?.status === "completed");
    expect(pi).toHaveBeenCalledTimes(1);
    expect(pi.mock.calls[0]?.[1]).toMatchObject({
      modelId: "pi/voice-fast",
      thinkingEffort: "minimal",
      skipPermissionPrompts: true
    });

    // 3. Turn OFF independent voiceRuntime -> singleton voice_home strictly reverts to mainRuntime (codex) with zero stale Pi drift
    configureTwoInkVoiceModels(store, {
      voiceRuntime: null
    });
    const revertedSession = store.getSession(voice.id)!;
    expect(revertedSession.runtimeMode).toBe("codex");
    expect(revertedSession.runtimePreferences).toEqual({});

    const t3 = runtime.submitUserMessage(voice.id, {
      message: "Turn 3 back to main codex",
      responseMode: "voice"
    }).turn;
    await waitFor(() => store.getTurn(t3.id)?.status === "completed");
    expect(codex).toHaveBeenCalledTimes(1);
    expect(codex.mock.calls[0]?.[1]).toMatchObject({
      model: "gpt-5.4",
      reasoningEffort: "high",
      skipPermissionPrompts: false
    });
    // Cross-runtime continuity preserved: Codex receives prior voice history
    expect(codex.mock.calls[0]?.[1].prompt).toContain("Turn 2 independent pi");
  });
});
