import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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

function createHarness(productAgentRunner?: (input: ProductAgentRunInput) => Promise<ProductAgentRunResult>) {
  const dir = mkdtempSync(join(tmpdir(), "inkvoice-approval-hotswitch-"));
  tempDirs.push(dir);
  const store = createStore(join(dir, "inkvoice.db"));
  stores.push(store);
  const board = store.getBoard()!;
  store.updateBoard(board.id, { workingDirectory: dir });
  const events: Array<{ type: string; payload: unknown }> = [];
  const runtime = new ConversationRuntime(
    store,
    (event) => events.push(event as { type: string; payload: unknown }),
    productAgentRunner
  );
  return { store, runtime, board: store.getBoard(board.id)!, events };
}

async function waitFor(condition: () => boolean, timeoutMs = 4_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition.");
}

describe("Main Agent approval hot-switch, one-click approve+auto, native resume & global default", () => {
  it("inherits global default auto-approve for new sessions without overwriting active per-session overrides", async () => {
    const observedModes: Array<string | undefined> = [];
    const { store, runtime, board } = createHarness(async (input) => {
      observedModes.push(input.getApprovalMode?.() ?? input.approvalMode);
      return {
        waitingForApproval: false,
        stateJson: "{}",
        sdkItems: [],
        approvals: [],
        toolCallIdBySdkCallId: {},
        finalOutput: "ok",
        usage: null
      };
    });

    // Enable global default auto-approve for Main Agent (InkVoice mode)
    const editable = store.getEditableModelConfig();
    store.updateModelConfig({
      ...editable,
      mainRuntime: {
        mode: "inkvoice",
        modelId: null,
        thinkingEffort: null,
        skipPermissionPrompts: true
      }
    });

    // New session inherits global auto-approve
    const sessionA = store.createSession({ boardId: board.id, title: "Session A" })!;
    const turnA1 = runtime.submitUserMessage(sessionA.id, { message: "First turn on A" }).turn;
    await waitFor(() => store.getTurn(turnA1.id)?.status === "completed");
    expect(observedModes[0]).toBe("auto");
    expect(store.getSession(sessionA.id)?.runtimePreferences?.inkvoice?.skipPermissionPrompts).toBe(true);

    // Override Session A to ask mode
    await runtime.setSessionApprovalMode(sessionA.id, { skipPermissionPrompts: false, runtimeMode: "inkvoice" });
    expect(store.getSession(sessionA.id)?.runtimePreferences?.inkvoice?.skipPermissionPrompts).toBe(false);

    // Flip global default again -> must NOT overwrite Session A
    store.updateModelConfig({
      ...store.getEditableModelConfig(),
      mainRuntime: {
        mode: "inkvoice",
        modelId: null,
        thinkingEffort: null,
        skipPermissionPrompts: true
      }
    });
    const turnA2 = runtime.submitUserMessage(sessionA.id, { message: "Second turn on A" }).turn;
    await waitFor(() => store.getTurn(turnA2.id)?.status === "completed");
    expect(observedModes[1]).toBe("ask");

    // Another new session still inherits global default = true
    const sessionB = store.createSession({ boardId: board.id, title: "Session B" })!;
    const turnB1 = runtime.submitUserMessage(sessionB.id, { message: "First turn on B" }).turn;
    await waitFor(() => store.getTurn(turnB1.id)?.status === "completed");
    expect(observedModes[2]).toBe("auto");
  });

  it("supports one-click approve + switch to auto-approve in InkVoice runtime and handles concurrent resolves idempotently", async () => {
    let runCount = 0;
    let liveModeDuringResume: string | undefined;
    let toolExecutions = 0;
    const { store, runtime, board } = createHarness(async (input) => {
      runCount += 1;
      if (runCount === 1) {
        const callId = "sdk-call-1";
        input.ensurePendingToolCallForSdkCall?.({
          sdkCallId: callId,
          sdkToolName: "canvas_board",
          toolName: "canvas.board",
          input: { action: "new_page", title: "k1" },
          cardId: null,
          rawItem: {}
        });
        return {
          waitingForApproval: true,
          stateJson: JSON.stringify({ step: 1 }),
          sdkItems: [],
          approvals: [
            {
              sdkCallId: callId,
              sdkToolName: "memory_write",
              toolName: "memory.write",
              input: { boardId: board.id, key: "k1", value: "v1" },
              cardId: null,
              rawItem: {}
            }
          ],
          toolCallIdBySdkCallId: {},
          finalOutput: "",
          usage: null
        };
      }
      liveModeDuringResume = input.getApprovalMode?.() ?? input.approvalMode;
      toolExecutions += 1;
      return {
        waitingForApproval: false,
        stateJson: "{}",
        sdkItems: [],
        approvals: [],
        toolCallIdBySdkCallId: {},
        finalOutput: "Done after auto-approve",
        usage: null
      };
    });

    const session = store.createSession({ boardId: board.id, title: "One-click auto" })!;
    const turn = runtime.submitUserMessage(session.id, {
      message: "Create a card",
      runtimeMode: "inkvoice",
      approvalMode: "ask"
    }).turn;
    await waitFor(() => store.getTurn(turn.id)?.status === "awaiting_approval");

    const approval = store.getPendingApprovalRequests(10).find((item) => item.turnId === turn.id)!;
    expect(approval).toBeTruthy();

    // Fire two concurrent resolves (one with enableAutoApprove, one duplicate click)
    const [first, second] = await Promise.all([
      runtime.resumeAfterApproval(approval.id, "approve", undefined, { enableAutoApprove: true }),
      runtime.resumeAfterApproval(approval.id, "approve", undefined, { enableAutoApprove: true })
    ]);

    expect(first?.status).toBe("approved");
    expect(first?.autoApproveEnabled).toBe(true);
    expect(second?.alreadyResolved).toBe(true);
    expect(toolExecutions).toBe(1);
    expect(liveModeDuringResume).toBe("auto");
    expect(store.getSession(session.id)?.runtimePreferences?.inkvoice?.skipPermissionPrompts).toBe(true);
    await waitFor(() => store.getTurn(turn.id)?.status === "completed");
  });

  it("hot-switches AGY from ask->auto live (auto-approving pending) and auto->ask via seamless native session restart without replaying completed tools", async () => {
    const { store, runtime, board } = createHarness();
    const calls: Array<{ sessionId: string | null; skipPermissionPrompts?: boolean; prompt: string }> = [];
    let releaseFirstTurn: ((decision: "approve" | "deny" | null) => void) | null = null;
    let rejectRestartedTurn: ((err: Error) => void) | null = null;
    let firstTurnDoneResolve: (() => void) | null = null;

    // 1) AGY ask -> auto live switch (no restart, pending approval auto-approved)
    vi.spyOn(AgyWorkerAdapter.prototype, "runTurn").mockImplementation(async (_runId, input, onEvent, onPermission) => {
      calls.push({ sessionId: input.sessionId, skipPermissionPrompts: input.skipPermissionPrompts, prompt: input.prompt });
      onEvent({ type: "session", sessionId: input.sessionId ?? "agy-native-sess-1" });
      input.onPromptSubmitted?.();

      if (calls.length === 1) {
        const decision = await onPermission({ title: "Run shell", tool: { command: "ls" } });
        releaseFirstTurn?.(decision);
        onEvent({ type: "worker.event", item: { kind: "command", title: "Run ls", status: "completed", detail: "ls" } });
        // Now wait until we test auto -> ask restart
        await new Promise<void>((resolve, reject) => {
          firstTurnDoneResolve = resolve;
          rejectRestartedTurn = reject;
        });
        return;
      }

      // Second call after restart should resume native sessionId with skipPermissionPrompts=false
      onEvent({ type: "assistant.delta", delta: "Resumed in ask mode" });
    });

    vi.spyOn(AgyWorkerAdapter.prototype, "cancel").mockImplementation(() => {
      rejectRestartedTurn?.(new Error("AGY turn cancelled."));
    });

    const session = store.createSession({ boardId: board.id, title: "AGY hot switch" })!;
    const turn = runtime.submitUserMessage(session.id, {
      message: "Inspect repository",
      runtimeMode: "agy",
      skipPermissionPrompts: false
    }).turn;

    await waitFor(() => store.getTurn(turn.id)?.status === "awaiting_approval");
    const decisionPromise = new Promise<"approve" | "deny" | null>((resolve) => {
      releaseFirstTurn = resolve;
    });

    // Hot-toggle ask -> auto while blocked on approval
    const toAuto = await runtime.setSessionApprovalMode(session.id, {
      skipPermissionPrompts: true,
      runtimeMode: "agy"
    });
    expect(toAuto?.skipPermissionPrompts).toBe(true);
    expect(toAuto?.restarted).toBe(false);
    expect(toAuto?.autoApprovedIds.length).toBe(1);
    expect(await decisionPromise).toBe("approve");

    // Finish first turn cleanly
    firstTurnDoneResolve?.();
    await waitFor(() => store.getTurn(turn.id)?.status === "completed");
    expect(calls).toHaveLength(1);

    // 2) Now start a turn with skipPermissionPrompts=true (--dangerously-skip-permissions) and hot-switch back to ask (false)
    calls.length = 0;
    let activeReject: ((err: Error) => void) | null = null;
    vi.spyOn(AgyWorkerAdapter.prototype, "runTurn").mockImplementation(async (_runId, input, onEvent) => {
      calls.push({ sessionId: input.sessionId, skipPermissionPrompts: input.skipPermissionPrompts, prompt: input.prompt });
      onEvent({ type: "session", sessionId: input.sessionId ?? "agy-native-sess-1" });
      input.onPromptSubmitted?.();

      if (calls.length === 1) {
        onEvent({ type: "worker.event", item: { kind: "command", title: "Ran git status", status: "completed", detail: "git status" } });
        await new Promise<void>((_resolve, reject) => {
          activeReject = reject;
        });
        return;
      }
      onEvent({ type: "assistant.delta", delta: "Continued safely after restart" });
    });
    vi.spyOn(AgyWorkerAdapter.prototype, "cancel").mockImplementation(() => {
      activeReject?.(new Error("AGY turn cancelled."));
    });

    const turn2 = runtime.submitUserMessage(session.id, {
      message: "Continue task in auto mode",
      runtimeMode: "agy"
    }).turn;
    await waitFor(() => calls.length === 1 && store.getTranscriptEventsForTurn(session.id, turn2.id).some((e) => e.type === "worker_run_event" && e.item.title === "Ran git status"));

    const toAsk = await runtime.setSessionApprovalMode(session.id, {
      skipPermissionPrompts: false,
      runtimeMode: "agy"
    });
    expect(toAsk?.skipPermissionPrompts).toBe(false);
    expect(toAsk?.restarted).toBe(true);

    await waitFor(() => store.getTurn(turn2.id)?.status === "completed");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.skipPermissionPrompts).toBe(true);
    expect(calls[1]?.skipPermissionPrompts).toBe(false);
    expect(calls[1]?.sessionId).toBe("agy-native-sess-1");
    expect(calls[1]?.prompt).toContain("DO NOT replay");
    expect(calls[1]?.prompt).toContain("Ran git status");
    expect(calls[1]?.prompt).not.toContain("Continue task in auto mode");
    expect(store.getSession(session.id)?.runtimeSessions?.agy?.sessionId).toBe("agy-native-sess-1");
  });

  it("hot-switches Codex auto->ask by interrupting never-policy turn and resuming threadId with on-request", async () => {
    const { store, runtime, board } = createHarness();
    const calls: Array<{ threadId?: string; skipPermissionPrompts?: boolean; prompt: string }> = [];
    let rejectFirst: ((err: Error) => void) | null = null;

    vi.spyOn(CodexWorkerAdapter.prototype, "start").mockImplementation(async (_runId, input, onEvent) => {
      calls.push({ threadId: input.threadId, skipPermissionPrompts: input.skipPermissionPrompts, prompt: input.prompt });
      const threadId = input.threadId ?? "codex-thread-99";
      onEvent({
        type: "thread.started",
        item: { kind: "status", title: "Codex thread ready", status: "running", detail: threadId, metadata: { threadId } }
      });
      input.onPromptSubmitted?.();

      if (calls.length === 1) {
        onEvent({
          type: "item.completed",
          item: { kind: "command", title: "npm run typecheck", status: "completed", detail: "ok" }
        });
        await new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }

      onEvent({
        type: "item.completed",
        item: { kind: "message", title: "Worker message", status: "completed", detail: "Resumed codex in ask mode" }
      });
      return { threadId, turnId: "codex-turn-2", finalMessage: "Resumed codex in ask mode" };
    });

    vi.spyOn(CodexWorkerAdapter.prototype, "cancel").mockImplementation(async () => {
      rejectFirst?.(new Error("Codex turn interrupted."));
      return true;
    });

    const session = store.createSession({ boardId: board.id, title: "Codex hot switch" })!;
    const turn = runtime.submitUserMessage(session.id, {
      message: "Check build",
      runtimeMode: "codex",
      skipPermissionPrompts: true
    }).turn;

    await waitFor(() => calls.length === 1 && store.getTranscriptEventsForTurn(session.id, turn.id).some((e) => e.type === "worker_run_event" && e.item.title === "npm run typecheck"));

    const switched = await runtime.setSessionApprovalMode(session.id, {
      skipPermissionPrompts: false,
      runtimeMode: "codex"
    });
    expect(switched?.restarted).toBe(true);

    await waitFor(() => store.getTurn(turn.id)?.status === "completed");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.skipPermissionPrompts).toBe(true);
    expect(calls[1]?.skipPermissionPrompts).toBe(false);
    expect(calls[1]?.threadId).toBe("codex-thread-99");
    expect(calls[1]?.prompt).toContain("npm run typecheck");
    expect(calls[1]?.prompt).toContain("DO NOT replay");
    expect(store.getSession(session.id)?.runtimeSessions?.codex?.threadId).toBe("codex-thread-99");
  });

  it("hot-switches Pi live via adapter setSkipPermissionPrompts without process restart", async () => {
    const { store, runtime, board } = createHarness();
    const setSkipSpy = vi.spyOn(PiWorkerAdapter.prototype, "setSkipPermissionPrompts");
    let finishPiTurn: (() => void) | null = null;

    vi.spyOn(PiWorkerAdapter.prototype, "runTurn").mockImplementation(async (_sessionKey, input, onEvent) => {
      onEvent({ type: "session", sessionFile: "/tmp/pi-session.json", sessionId: "pi-sess-1" });
      input.onPromptSubmitted?.();
      await new Promise<void>((resolve) => {
        finishPiTurn = resolve;
      });
      return {
        finalMessage: "Pi done",
        streamedAssistantText: false,
        sessionFile: "/tmp/pi-session.json",
        sessionId: "pi-sess-1",
        sessionName: "Pi test",
        usage: null,
        rawState: null
      };
    });

    const session = store.createSession({ boardId: board.id, title: "Pi hot switch" })!;
    const turn = runtime.submitUserMessage(session.id, {
      message: "Run pi task",
      runtimeMode: "pi",
      skipPermissionPrompts: true
    }).turn;

    await waitFor(() => Boolean(finishPiTurn));

    const switched = await runtime.setSessionApprovalMode(session.id, {
      skipPermissionPrompts: false,
      runtimeMode: "pi"
    });
    expect(switched?.restarted).toBe(false);
    expect(setSkipSpy).toHaveBeenCalledWith(session.id, false);

    finishPiTurn?.();
    await waitFor(() => store.getTurn(turn.id)?.status === "completed");
    expect(store.getSession(session.id)?.runtimeSessions?.pi?.sessionFile).toBe("/tmp/pi-session.json");
  });

  it("auto-approves all sibling InkVoice SDK parallel approvals on one-click approve+auto and keeps second click idempotent", async () => {
    const receivedDecisions: Array<Array<{ sdkCallId: string; decision: "approve" | "deny"; message?: string }>> = [];
    const { store, runtime, board } = createHarness(async (input) => {
      if (!input.resumeStateJson) {
        return {
          waitingForApproval: true,
          stateJson: JSON.stringify({ paused: "two-parallel" }),
          sdkItems: [],
          approvals: [
            { sdkCallId: "sdk-par-1", sdkToolName: "canvas_board", toolName: "canvas.board", input: { action: "new_page", title: "k-a" }, cardId: null, rawItem: { callId: "sdk-par-1" } },
            { sdkCallId: "sdk-par-2", sdkToolName: "canvas_board", toolName: "canvas.board", input: { action: "new_page", title: "k-b" }, cardId: null, rawItem: { callId: "sdk-par-2" } }
          ],
          toolCallIdBySdkCallId: {},
          finalOutput: "",
          usage: null
        };
      }
      receivedDecisions.push(input.approvalDecisions ?? []);
      return {
        waitingForApproval: false,
        stateJson: "{}",
        sdkItems: [],
        approvals: [],
        toolCallIdBySdkCallId: {},
        finalOutput: "Both workers started",
        usage: null
      };
    });

    const session = store.createSession({ boardId: board.id, title: "Parallel approve+auto" })!;
    const turn = runtime.submitUserMessage(session.id, {
      message: "Start two workers",
      runtimeMode: "inkvoice",
      approvalMode: "ask"
    }).turn;
    await waitFor(() => store.getTurn(turn.id)?.status === "awaiting_approval");

    const pending = store.getPendingApprovalRequests(10).filter((item) => item.turnId === turn.id);
    expect(pending).toHaveLength(2);

    const first = await runtime.resumeAfterApproval(pending[0]!.id, "approve", undefined, { enableAutoApprove: true });
    expect(first?.status).toBe("approved");
    expect(first?.autoApproveEnabled).toBe(true);

    // Clicking the second approval afterwards must return idempotently (never 500)
    const second = await runtime.resumeAfterApproval(pending[1]!.id, "approve");
    expect(second?.alreadyResolved).toBe(true);
    expect(second?.status).toBe("approved");

    await waitFor(() => store.getTurn(turn.id)?.status === "completed");
    expect(store.getPendingApprovalRequests(10).filter((item) => item.turnId === turn.id)).toHaveLength(0);
    expect(receivedDecisions).toHaveLength(1);
    expect(receivedDecisions[0]?.map((d) => d.sdkCallId).sort()).toEqual(["sdk-par-1", "sdk-par-2"]);
  });

  it("collects ordinary per-item decisions for parallel InkVoice SDK approvals before resuming turn", async () => {
    const receivedDecisions: Array<Array<{ sdkCallId: string; decision: "approve" | "deny"; message?: string }>> = [];
    const { store, runtime, board } = createHarness(async (input) => {
      if (!input.resumeStateJson) {
        return {
          waitingForApproval: true,
          stateJson: JSON.stringify({ paused: "two-manual" }),
          sdkItems: [],
          approvals: [
            { sdkCallId: "sdk-m-1", sdkToolName: "canvas_board", toolName: "canvas.board", input: { action: "new_page", title: "k-1" }, cardId: null, rawItem: { callId: "sdk-m-1" } },
            { sdkCallId: "sdk-m-2", sdkToolName: "canvas_board", toolName: "canvas.board", input: { action: "new_page", title: "k-2" }, cardId: null, rawItem: { callId: "sdk-m-2" } }
          ],
          toolCallIdBySdkCallId: {},
          finalOutput: "",
          usage: null
        };
      }
      receivedDecisions.push(input.approvalDecisions ?? []);
      return {
        waitingForApproval: false,
        stateJson: "{}",
        sdkItems: [],
        approvals: [],
        toolCallIdBySdkCallId: {},
        finalOutput: "Handled mixed parallel approvals",
        usage: null
      };
    });

    const session = store.createSession({ boardId: board.id, title: "Parallel manual" })!;
    const turn = runtime.submitUserMessage(session.id, {
      message: "Start two workers manually",
      runtimeMode: "inkvoice",
      approvalMode: "ask"
    }).turn;
    await waitFor(() => store.getTurn(turn.id)?.status === "awaiting_approval");

    const pending = store.getPendingApprovalRequests(10).filter((item) => item.turnId === turn.id);
    expect(pending).toHaveLength(2);
    const firstItem = pending.find((item) => item.payload.sdkCallId === "sdk-m-1")!;
    const secondItem = pending.find((item) => item.payload.sdkCallId === "sdk-m-2")!;

    // Approving #1 must keep turn awaiting_approval until #2 is decided
    const res1 = await runtime.resumeAfterApproval(firstItem.id, "approve");
    expect(res1?.status).toBe("approved");
    expect(store.getTurn(turn.id)?.status).toBe("awaiting_approval");
    expect(receivedDecisions).toHaveLength(0);

    // Denying #2 completes the decision set and resumes once with both decisions
    const res2 = await runtime.resumeAfterApproval(secondItem.id, "deny", "Skip card 2");
    expect(res2?.status).toBe("denied");

    await waitFor(() => store.getTurn(turn.id)?.status === "completed");
    expect(receivedDecisions).toHaveLength(1);
    expect(receivedDecisions[0]).toEqual([
      { sdkCallId: "sdk-m-1", decision: "approve" },
      { sdkCallId: "sdk-m-2", decision: "deny", message: "Skip card 2" }
    ]);
    expect(store.getPendingApprovalRequests(10).filter((item) => item.turnId === turn.id)).toHaveLength(0);
  });

  it("batch-approves all parallel InkVoice SDK pending approvals when toggling session approval mode to auto", async () => {
    const receivedDecisions: Array<Array<{ sdkCallId: string; decision: "approve" | "deny" }>> = [];
    const { store, runtime, board } = createHarness(async (input) => {
      if (!input.resumeStateJson) {
        return {
          waitingForApproval: true,
          stateJson: JSON.stringify({ paused: "two-toggle" }),
          sdkItems: [],
          approvals: [
            { sdkCallId: "sdk-t-1", sdkToolName: "canvas_board", toolName: "canvas.board", input: { action: "new_page", title: "t-1" }, rawItem: { callId: "sdk-t-1" } },
            { sdkCallId: "sdk-t-2", sdkToolName: "canvas_board", toolName: "canvas.board", input: { action: "new_page", title: "t-2" }, rawItem: { callId: "sdk-t-2" } }
          ],
          toolCallIdBySdkCallId: {},
          finalOutput: "",
          usage: null
        };
      }
      receivedDecisions.push((input.approvalDecisions ?? []).map(({ sdkCallId, decision }) => ({ sdkCallId, decision })));
      return {
        waitingForApproval: false,
        stateJson: "{}",
        sdkItems: [],
        approvals: [],
        toolCallIdBySdkCallId: {},
        finalOutput: "Resumed after mode switch",
        usage: null
      };
    });

    const session = store.createSession({ boardId: board.id, title: "Parallel toggle auto" })!;
    const turn = runtime.submitUserMessage(session.id, {
      message: "Run parallel tools",
      runtimeMode: "inkvoice",
      approvalMode: "ask"
    }).turn;
    await waitFor(() => store.getTurn(turn.id)?.status === "awaiting_approval");

    const switched = await runtime.setSessionApprovalMode(session.id, {
      skipPermissionPrompts: true,
      runtimeMode: "inkvoice"
    });
    expect(switched?.autoApprovedIds).toHaveLength(2);
    await waitFor(() => store.getTurn(turn.id)?.status === "completed");
    expect(receivedDecisions).toHaveLength(1);
    expect(receivedDecisions[0]?.map((d) => d.sdkCallId).sort()).toEqual(["sdk-t-1", "sdk-t-2"]);
    expect(store.getPendingApprovalRequests(10).filter((item) => item.turnId === turn.id)).toHaveLength(0);
  });
});
