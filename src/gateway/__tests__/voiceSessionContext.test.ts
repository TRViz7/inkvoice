import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationRuntime } from "../conversationRuntime.js";
import type { ProductAgentRunInput, ProductAgentRunResult } from "../productAgent.js";
import { createStore, type InkVoiceStore } from "../store.js";
import {
  GLOBAL_VOICE_SESSION_KEY,
  evaluateVoiceContextBoundary,
  isDifferentLocalDay,
  localCalendarDayKey,
  type VoiceContextPolicy
} from "../voiceContextService.js";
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
  now?: () => Date;
  policy?: Partial<VoiceContextPolicy>;
  productAgentRunner?: (input: ProductAgentRunInput) => Promise<ProductAgentRunResult>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "inkvoice-voice-context-"));
  tempDirs.push(dir);
  const store = createStore(join(dir, "inkvoice.db"));
  stores.push(store);

  const board = store.getBoard()!;
  store.updateBoard(board.id, { workingDirectory: dir });

  const productCalls: ProductAgentRunInput[] = [];
  const defaultRunner = async (input: ProductAgentRunInput): Promise<ProductAgentRunResult> => {
    productCalls.push(input);
    const reply = `voice-reply:${input.message.slice(0, 48)}`;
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

  const events: Array<{ type: string; payload: unknown }> = [];
  const runtime = new ConversationRuntime(
    store,
    (event) => events.push(event as { type: string; payload: unknown }),
    options?.productAgentRunner ?? defaultRunner,
    undefined,
    {
      policy: options?.policy,
      now: options?.now
    }
  );

  return {
    store,
    runtime,
    board: store.getBoard(board.id)!,
    productCalls,
    events,
    dir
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

describe("global fixed voice session reuse and cleanup", () => {
  it("reuses a single global fixed voice session under repeated and concurrent calls", async () => {
    const { store, board } = createHarness();
    const boardB = store.createBoard("Second board", "", true, board.workingDirectory)!;

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        Promise.resolve().then(() =>
          store.getOrCreateGlobalVoiceSession({
            boardId: idx % 2 === 0 ? board.id : boardB.id,
            runtimeMode: "inkvoice"
          })
        )
      )
    );

    const ids = new Set(results.map((item) => item?.session.id));
    expect(ids.size).toBe(1);
    const createdCount = results.filter((item) => item?.created).length;
    expect(createdCount).toBe(1);

    const voiceSession = results[0]!.session;
    expect(voiceSession.sessionKey).toBe(GLOBAL_VOICE_SESSION_KEY);
    expect(voiceSession.entrypoint).toBe("voice");
    expect(store.getAllSessions().filter((item) => item.entrypoint === "voice").length).toBe(1);

    // Switching target board reuses the exact same session id while updating its active board context
    const switched = store.getOrCreateGlobalVoiceSession({ boardId: boardB.id })!;
    expect(switched.session.id).toBe(voiceSession.id);
    expect(switched.created).toBe(false);
    expect(switched.session.boardId).toBe(boardB.id);
  });

  it("adopts legacy non-empty voice history and safely prunes only strictly-empty legacy Voice home sessions", () => {
    const { store, runtime, board } = createHarness();

    const emptyLegacy1 = store.createSession({ boardId: board.id, title: "Voice home", entrypoint: "voice" })!;
    const emptyLegacy2 = store.createSession({ boardId: board.id, title: "Voice home", entrypoint: "voice" })!;
    const nonEmptyLegacy = store.createSession({ boardId: board.id, title: "Voice home", entrypoint: "voice" })!;
    const regularChat = store.createSession({ boardId: board.id, title: "Normal chat", entrypoint: "conversation" })!;

    runtime.submitUserMessage(nonEmptyLegacy.id, { message: "Keep this voice history", runtimeMode: "inkvoice", responseMode: "voice" });

    const resolved = store.getOrCreateGlobalVoiceSession({ boardId: board.id })!;
    expect(resolved.session.id).toBe(nonEmptyLegacy.id);
    expect(resolved.session.sessionKey).toBe(GLOBAL_VOICE_SESSION_KEY);
    expect(resolved.hasHistory).toBe(true);

    // Empty legacy Voice home sessions were pruned; normal chat and adopted history session remain untouched
    expect(store.getSession(emptyLegacy1.id)).toBeNull();
    expect(store.getSession(emptyLegacy2.id)).toBeNull();
    expect(store.getSession(nonEmptyLegacy.id)).not.toBeNull();
    expect(store.getSession(regularChat.id)).not.toBeNull();
  });

  it("routes multi-board voice submissions to the requested target board while reusing one fixed voice session", async () => {
    const { store, runtime, board, productCalls } = createHarness();
    const boardB = store.createBoard("Board B", "", true, board.workingDirectory)!;

    const voice = store.getOrCreateGlobalVoiceSession({ boardId: board.id })!.session;
    const t1 = runtime.submitUserMessage(voice.id, { boardId: board.id, message: "Check board A", runtimeMode: "inkvoice", responseMode: "voice" }).turn;
    await waitFor(() => store.getTurn(t1.id)?.status === "completed");

    const t2 = runtime.submitUserMessage(voice.id, { boardId: boardB.id, message: "Check board B", runtimeMode: "inkvoice", responseMode: "voice" }).turn;
    await waitFor(() => store.getTurn(t2.id)?.status === "completed");

    expect(productCalls[0].boardId).toBe(board.id);
    expect(productCalls[1].boardId).toBe(boardB.id);
    expect(store.getSession(voice.id)?.boardId).toBe(boardB.id);
    expect(store.getAllSessions().filter((item) => item.entrypoint === "voice").length).toBe(1);
  });
});

describe("voice context boundary pure helpers", () => {
  it("computes local calendar day keys consistently across timezones", () => {
    expect(localCalendarDayKey("2026-12-11T15:59:00.000Z", "Asia/Shanghai")).toBe("2026-12-11");
    expect(localCalendarDayKey("2026-12-11T16:01:00.000Z", "Asia/Shanghai")).toBe("2026-12-12");
    expect(isDifferentLocalDay("2026-12-11T15:59:00.000Z", "2026-12-11T16:01:00.000Z", "Asia/Shanghai")).toBe(true);
    expect(isDifferentLocalDay("2026-12-11T01:00:00.000Z", "2026-12-11T15:59:00.000Z", "Asia/Shanghai")).toBe(false);
  });

  it("evaluates none on empty or fresh segments", () => {
    const decision = evaluateVoiceContextBoundary({
      session: {
        contextBoundarySeq: 0,
        contextResetAt: null,
        contextSummary: null,
        contextSummaryUpdatedAt: null,
        contextSummaryThroughSeq: 0
      },
      events: [],
      now: new Date("2026-12-11T10:00:00.000Z"),
      policy: { timeZone: "Asia/Shanghai" }
    });
    expect(decision.action).toBe("none");
  });
});

describe("voice automatic cross-day reset, rolling compaction, and manual reset", () => {
  it('keeps whiteboards scoped to their workspace without selecting an old sheet after a reset', async () => {
    const { store, runtime, board } = createHarness();
    const voice = store.getOrCreateGlobalVoiceSession({ boardId: board.id })!.session;
    const turn = runtime.submitUserMessage(voice.id, { message: 'One topic', runtimeMode: 'inkvoice', responseMode: 'voice' }).turn;
    await waitFor(() => store.getTurn(turn.id)?.status === 'completed');
    const pages = [{ id: 'sheet', kind: 'whiteboard', ink: { steps: [] } }];
    const saved = JSON.stringify({ pages, active: 'sheet' });
    const previous = store.getInkDesk(board.id);
    expect(store.saveInkDesk(board.id, previous.topic, previous.revision, saved)).toBe(true);
    runtime.resetSessionContext(voice.id);
    const next = store.getInkDesk(board.id);
    expect(JSON.parse(next.payload!)).toEqual({ pages, active: null });
    expect(store.saveInkDesk(board.id, previous.topic, next.revision, saved)).toBe(false);
    expect(store.saveInkDesk(board.id, next.topic, next.revision, JSON.stringify({ pages: [], active: null }))).toBe(true);
    expect(store.saveInkDesk(board.id, next.topic, next.revision, saved)).toBe(false);
    expect(JSON.parse(store.getInkDesk(board.id).payload!).pages).toEqual([]);
  });

  it("automatically cuts a fresh context on cross-day voice turns for both built-in inkvoice and CLI runtimes", async () => {
    const today = new Date();
    const yesterdayIso = new Date(today.getTime() - 24 * 60 * 60 * 1000).toISOString();
    let currentTime = new Date(yesterdayIso);
    const codexStart = vi
      .spyOn(CodexWorkerAdapter.prototype, "start")
      .mockResolvedValueOnce({
        threadId: "codex-thread-day-1",
        turnId: "codex-turn-1",
        finalMessage: "Day 1 codex answer"
      })
      .mockResolvedValueOnce({
        threadId: "codex-thread-day-2",
        turnId: "codex-turn-2",
        finalMessage: "Day 2 codex answer"
      });

    const { store, runtime, board, productCalls } = createHarness({
      now: () => currentTime,
      policy: { timeZone: "Asia/Shanghai" }
    });

    const voice = store.getOrCreateGlobalVoiceSession({ boardId: board.id })!.session;

    // Day 1: run one inkvoice turn and one codex turn
    const day1InkVoice = runtime.submitUserMessage(voice.id, {
      message: "Yesterday secret token ALPHA-77",
      runtimeMode: "inkvoice",
      responseMode: "voice"
    }).turn;
    await waitFor(() => store.getTurn(day1InkVoice.id)?.status === "completed");

    const day1Codex = runtime.submitUserMessage(voice.id, {
      message: "Remember ALPHA-77 in Codex too",
      runtimeMode: "codex",
      responseMode: "voice"
    }).turn;
    await waitFor(() => store.getTurn(day1Codex.id)?.status === "completed");

    // Backdate Day 1 transcript events to yesterday so SQLite created_at reflects Day 1
    const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
    db.prepare("UPDATE transcript_events SET created_at = ? WHERE session_id = ?").run(yesterdayIso, voice.id);

    // Move clock to today (next local calendar day)
    currentTime = today;

    // First turn on Day 2 using inkvoice -> triggers cross-day boundary, feeds ZERO Day 1 history
    const day2InkVoice = runtime.submitUserMessage(voice.id, {
      message: "Good morning, what is on today's board?",
      runtimeMode: "inkvoice",
      responseMode: "voice"
    }).turn;
    await waitFor(() => store.getTurn(day2InkVoice.id)?.status === "completed");

    const updatedSession = store.getSession(voice.id)!;
    expect(updatedSession.contextBoundarySeq).toBeGreaterThan(0);
    expect(updatedSession.contextResetAt).toBe(currentTime.toISOString());
    expect(updatedSession.contextSummary).toBeNull();

    // Built-in inkvoice received NO yesterday context
    const day2InkVoiceCall = productCalls[productCalls.length - 1];
    expect(day2InkVoiceCall.conversationContext).toEqual([]);
    expect(day2InkVoiceCall.contextSummary).toBeNull();

    // Verify a lightweight context_boundary divider was inserted in transcript history without deleting Day 1 history
    const allMessages = store.sessionMessages(voice.id, 50)!.messages;
    expect(allMessages.some((msg) => msg.parts.some((p) => p.type === "text" && p.text.includes("ALPHA-77")))).toBe(true);
    expect(allMessages.some((msg) => msg.parts.some((p) => p.type === "context_boundary" && p.reason === "cross_day"))).toBe(true);

    // Next turn on Day 2 using Codex -> MUST NOT resume Day 1's codex-thread-day-1!
    const day2Codex = runtime.submitUserMessage(voice.id, {
      message: "Check deployment status",
      runtimeMode: "codex",
      responseMode: "voice"
    }).turn;
    await waitFor(() => store.getTurn(day2Codex.id)?.status === "completed");

    expect(codexStart).toHaveBeenCalledTimes(2);
    const day2CodexOpts = codexStart.mock.calls[1][1];
    expect(day2CodexOpts.threadId).toBeUndefined();
    expect(day2CodexOpts.prompt).not.toContain("ALPHA-77");
    expect(day2CodexOpts.prompt).toContain("Good morning, what is on today's board?");
  });

  it("triggers rolling compaction on long same-day chat by turn threshold and hands off summary + recent turns to a fresh CLI session", async () => {
    const now = new Date();
    let codexCount = 0;
    const codexStart = vi.spyOn(CodexWorkerAdapter.prototype, "start").mockImplementation(async (_runId, input) => {
      codexCount += 1;
      const threadId = input.threadId ?? `codex-thread-${codexCount}`;
      return {
        threadId,
        turnId: `codex-turn-${codexCount}`,
        finalMessage: `codex-answer-${codexCount}`
      };
    });

    const { store, runtime, board } = createHarness({
      now: () => now,
      policy: {
        maxTurnsPerSegment: 4,
        keepRecentTurns: 2,
        timeZone: "Asia/Shanghai"
      }
    });

    const voice = store.getOrCreateGlobalVoiceSession({ boardId: board.id })!.session;

    // Run 4 same-day turns on Codex (all within thread-1)
    for (let i = 1; i <= 4; i += 1) {
      const turn = runtime.submitUserMessage(voice.id, {
        message: `Topic turn ${i}: milestone detail M${i}`,
        runtimeMode: "codex",
        responseMode: "voice"
      }).turn;
      await waitFor(() => store.getTurn(turn.id)?.status === "completed");
    }

    // Turns 2..4 reused thread-1
    expect(codexStart.mock.calls[0][1].threadId).toBeUndefined();
    expect(codexStart.mock.calls[1][1].threadId).toBe("codex-thread-1");
    expect(codexStart.mock.calls[2][1].threadId).toBe("codex-thread-1");
    expect(codexStart.mock.calls[3][1].threadId).toBe("codex-thread-1");

    // Turn 5 hits maxTurnsPerSegment (4) -> compacts turns 1..2 into summary, keeps turns 3..4 verbatim,
    // starts a FRESH Codex thread (threadId: undefined) carrying summary + turns 3..4!
    const turn5 = runtime.submitUserMessage(voice.id, {
      message: "Topic turn 5: continue after compaction",
      runtimeMode: "codex",
      responseMode: "voice"
    }).turn;
    await waitFor(() => store.getTurn(turn5.id)?.status === "completed");

    const compactedSession = store.getSession(voice.id)!;
    expect(compactedSession.contextBoundarySeq).toBeGreaterThan(0);
    expect(compactedSession.contextSummary).toBeTruthy();
    expect(compactedSession.contextSummary).toContain("M1");
    expect(compactedSession.contextSummary).toContain("M2");
    expect(compactedSession.contextSummaryThroughSeq).toBeGreaterThan(0);
    expect(compactedSession.contextSummaryThroughSeq!).toBeLessThan(compactedSession.contextBoundarySeq!);

    const turn5Opts = codexStart.mock.calls[4][1];
    expect(turn5Opts.threadId).toBeUndefined();
    expect(turn5Opts.prompt).toContain("Summary of earlier turns");
    expect(turn5Opts.prompt).toContain("M1");
    expect(turn5Opts.prompt).toContain("M3");
    expect(turn5Opts.prompt).toContain("M4");

    // Turn 6 resumes the NEW fresh thread (codex-thread-5) cleanly without double-compacting!
    const boundaryAfterTurn5 = compactedSession.contextBoundarySeq;
    const turn6 = runtime.submitUserMessage(voice.id, {
      message: "Topic turn 6: quick follow-up",
      runtimeMode: "codex",
      responseMode: "voice"
    }).turn;
    await waitFor(() => store.getTurn(turn6.id)?.status === "completed");

    expect(store.getSession(voice.id)?.contextBoundarySeq).toBe(boundaryAfterTurn5);
    expect(codexStart.mock.calls[5][1].threadId).toBe("codex-thread-5");

    // Transcript history retains compaction divider and all original turns
    const history = store.sessionMessages(voice.id, 100)!.messages;
    expect(history.some((m) => m.parts.some((p) => p.type === "context_boundary" && p.reason === "compaction"))).toBe(true);
  });

  it("triggers rolling compaction when context token usage exceeds 65% of model context window", async () => {
    const now = new Date();
    let turnNum = 0;
    const calls: ProductAgentRunInput[] = [];
    const { store, runtime, board } = createHarness({
      now: () => now,
      policy: {
        maxTurnsPerSegment: 20,
        maxContextRatio: 0.65,
        keepRecentTurns: 1,
        defaultContextWindow: 10_000,
        timeZone: "Asia/Shanghai"
      },
      productAgentRunner: async (input) => {
        calls.push(input);
        turnNum += 1;
        const reply = `inkvoice-reply-${turnNum}`;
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
          usage: turnNum === 2 ? { inputTokens: 7_000, outputTokens: 200, totalTokens: 7_200 } : { inputTokens: 1_200, outputTokens: 100, totalTokens: 1_300 }
        };
      }
    });

    // Ensure configured model contextWindow matches 10_000 (or null so defaultContextWindow applies)
    const editable = store.getEditableModelConfig();
    editable.models.providers[0].models[0].contextWindow = 10_000;
    store.updateModelConfig(editable);

    const voice = store.getOrCreateGlobalVoiceSession({ boardId: board.id })!.session;

    const t1 = runtime.submitUserMessage(voice.id, { message: "First heavy context turn", runtimeMode: "inkvoice", responseMode: "voice" }).turn;
    await waitFor(() => store.getTurn(t1.id)?.status === "completed");

    const t2 = runtime.submitUserMessage(voice.id, { message: "Second heavy context turn", runtimeMode: "inkvoice", responseMode: "voice" }).turn;
    await waitFor(() => store.getTurn(t2.id)?.status === "completed");

    // Turn 3 sees usage 7_200 / 10_000 = 72% >= 65% -> compacts turn 1 into summary and keeps turn 2 verbatim
    const t3 = runtime.submitUserMessage(voice.id, { message: "Third turn after ratio compaction", runtimeMode: "inkvoice", responseMode: "voice" }).turn;
    await waitFor(() => store.getTurn(t3.id)?.status === "completed");

    const session = store.getSession(voice.id)!;
    expect(session.contextSummary).toContain("First heavy context turn");
    expect(calls[2].contextSummary).toContain("First heavy context turn");
    expect(calls[2].conversationContext?.some((item) => item.text.includes("Second heavy context turn"))).toBe(true);
    expect(calls[2].conversationContext?.some((item) => item.text.includes("First heavy context turn"))).toBe(false);
  });

  it("supports manual context reset without creating a new session or deleting history, and is idempotent & guarded while streaming", async () => {
    const agyRun = vi
      .spyOn(AgyWorkerAdapter.prototype, "runTurn")
      .mockImplementationOnce(async (_runId, _input, onEvent) => {
        onEvent({ type: "session", sessionId: "agy-session-1" });
        onEvent({ type: "assistant.delta", delta: "AGY reply 1" });
        return { sessionId: "agy-session-1", finalMessage: "AGY reply 1" };
      })
      .mockImplementationOnce(async (_runId, _input, onEvent) => {
        onEvent({ type: "session", sessionId: "agy-session-2" });
        onEvent({ type: "assistant.delta", delta: "AGY reply 2" });
        return { sessionId: "agy-session-2", finalMessage: "AGY reply 2" };
      });
    const piRun = vi
      .spyOn(PiWorkerAdapter.prototype, "runTurn")
      .mockResolvedValueOnce({
        sessionFile: "/tmp/pi-1.jsonl",
        sessionId: "pi-1",
        sessionName: "Voice home",
        finalMessage: "Pi reply 1",
        streamedAssistantText: false,
        rawState: {}
      })
      .mockResolvedValueOnce({
        sessionFile: "/tmp/pi-2.jsonl",
        sessionId: "pi-2",
        sessionName: "Voice home",
        finalMessage: "Pi reply 2",
        streamedAssistantText: false,
        rawState: {}
      });

    let releaseBlockingTurn: (() => void) | null = null;
    let blockNextInkVoice = false;
    const calls: ProductAgentRunInput[] = [];
    const { store, runtime, board } = createHarness({
      productAgentRunner: async (input) => {
        calls.push(input);
        if (blockNextInkVoice) {
          blockNextInkVoice = false;
          await new Promise<void>((resolve) => {
            releaseBlockingTurn = resolve;
          });
        }
        input.onAssistantTextDelta?.(`ok:${input.message}`);
        return {
          waitingForApproval: false,
          stateJson: "{}",
          sdkItems: [],
          approvals: [],
          toolCallIdBySdkCallId: {},
          finalOutput: `ok:${input.message}`,
          streamedAssistantText: true,
          streamedReasoning: false,
          usage: null
        };
      }
    });

    const voice = store.getOrCreateGlobalVoiceSession({ boardId: board.id })!.session;

    // Run turns across inkvoice, agy, and pi
    const t1 = runtime.submitUserMessage(voice.id, { message: "Old secret ZEBRA-9", runtimeMode: "inkvoice", responseMode: "voice" }).turn;
    await waitFor(() => store.getTurn(t1.id)?.status === "completed");

    const tAgy1 = runtime.submitUserMessage(voice.id, { message: "AGY turn 1", runtimeMode: "agy", responseMode: "voice" }).turn;
    await waitFor(() => store.getTurn(tAgy1.id)?.status === "completed");

    const tPi1 = runtime.submitUserMessage(voice.id, { message: "Pi turn 1", runtimeMode: "pi", responseMode: "voice" }).turn;
    await waitFor(() => store.getTurn(tPi1.id)?.status === "completed");

    // Manual reset while streaming must be rejected
    blockNextInkVoice = true;
    const streamingTurn = runtime.submitUserMessage(voice.id, { message: "Hold open", runtimeMode: "inkvoice", responseMode: "voice" }).turn;
    expect(() => runtime.resetSessionContext(voice.id)).toThrow(/active/i);
    releaseBlockingTurn?.();
    await waitFor(() => store.getTurn(streamingTurn.id)?.status === "completed");

    // Manual reset when idle succeeds, inserts divider, keeps same session & full history
    const reset1 = runtime.resetSessionContext(voice.id)!;
    expect(reset1.resetApplied).toBe(true);
    expect(reset1.session.id).toBe(voice.id);
    expect(reset1.boundaryEvent?.type).toBe("context_boundary");
    expect(reset1.session.contextBoundarySeq).toBe(reset1.boundaryEvent?.seq);
    expect(reset1.session.contextSummary).toBeNull();

    // Second consecutive reset with no new turns is idempotent (no duplicate divider)
    const reset2 = runtime.resetSessionContext(voice.id)!;
    expect(reset2.resetApplied).toBe(false);
    expect(reset2.boundaryEvent).toBeNull();

    // Next inkvoice turn gets clean context (no ZEBRA-9)
    const afterInkVoice = runtime.submitUserMessage(voice.id, { message: "Fresh topic", runtimeMode: "inkvoice", responseMode: "voice" }).turn;
    await waitFor(() => store.getTurn(afterInkVoice.id)?.status === "completed");
    expect(calls[calls.length - 1].conversationContext).toEqual([]);
    expect(calls[calls.length - 1].contextSummary).toBeNull();

    // Next AGY & Pi turns start fresh native sessions (sessionId: null, sessionPath: null)
    const afterAgy = runtime.submitUserMessage(voice.id, { message: "Fresh AGY topic", runtimeMode: "agy", responseMode: "voice" }).turn;
    await waitFor(() => store.getTurn(afterAgy.id)?.status === "completed");
    expect(agyRun.mock.calls[1][1].sessionId).toBeNull();

    const afterPi = runtime.submitUserMessage(voice.id, { message: "Fresh Pi topic", runtimeMode: "pi", responseMode: "voice" }).turn;
    await waitFor(() => store.getTurn(afterPi.id)?.status === "completed");
    expect(piRun.mock.calls[1][1].sessionPath).toBeNull();

    // Still only 1 voice session and old history is preserved in sessionMessages
    expect(store.getAllSessions().filter((item) => item.entrypoint === "voice").length).toBe(1);
    const messages = store.sessionMessages(voice.id, 100)!.messages;
    expect(messages.some((m) => m.parts.some((p) => p.type === "text" && p.text.includes("ZEBRA-9")))).toBe(true);
    expect(messages.some((m) => m.parts.some((p) => p.type === "context_boundary" && p.reason === "manual"))).toBe(true);
  });
});
