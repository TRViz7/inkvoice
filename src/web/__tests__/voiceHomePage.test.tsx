// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, createElement, useCallback, useState } from "react";
import type React from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeVoiceFolioPayload, type VoiceFolio } from "../../shared/voiceFolio.js";
import { applyCanvasOp, createEmptySceneV2, validateDrawOp, validateEditOp } from "../../shared/canvasV2/index.js";
import { configureInkVoiceApi, type InkVoiceWhiteboardApi, type VoiceHomeHostExtension } from "../sdkApi.js";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...rest }: { to?: string; children?: React.ReactNode; [key: string]: unknown }) =>
    createElement("a", { href: to, ...rest }, children)
}));

const speechState = {
  voiceConversation: false,
  voicePhase: "idle" as string,
  recording: false,
  transcribing: false,
  speaking: false,
  autoSpeak: true,
  activeSpeechText: null as string | null,
  error: null as string | null,
  meters: null,
  toggleAutoSpeak: vi.fn(),
  toggleVoiceConversation: vi.fn(),
  toggleRecording: vi.fn(),
  finishPushToTalk: vi.fn(),
  discardResponse: vi.fn(),
  stopSpeaking: vi.fn(),
  speakText: vi.fn(),
  claimVoiceTurn: vi.fn(),
  clearVoiceOwnership: vi.fn(),
  togglePlaybackPause: vi.fn(),
  candidate: null as import("../voiceCandidate.js").VoiceCandidate | null,
  pttSubmitMode: "auto" as "auto" | "confirm",
  setPttSubmitMode: vi.fn(),
  editCandidate: vi.fn(),
  submitCandidate: vi.fn(),
  discardCandidate: vi.fn(),
  wake: { enabled: false, recognizing: false, toggle: vi.fn() },
  capabilities: { transcription: { enabled: true }, synthesis: { enabled: true } }
};
let speechInput: {
  onVoiceSubmit: (message: string) => Promise<void>;
  onVoiceBusySubmit?: (message: string) => Promise<"frontline" | "interrupted" | "local">;
  autoStartConversationKey?: string | null;
  proactiveNotifications?: Array<{ id: string; kind: string; delivery: string; text: string; expectsCommand: boolean; approvalId?: string; workerWatchId?: string }>;
  onProactiveActivate?: (
    notification: { id: string; kind: string; delivery: string; text: string; expectsCommand: boolean; approvalId?: string; workerWatchId?: string }
  ) => Promise<boolean>;
  onProactiveCommand?: (
    notification: { id: string; kind: string; delivery: string; text: string; expectsCommand: boolean; approvalId?: string; workerWatchId?: string },
    message: string
  ) => Promise<boolean>;
} | null = null;

vi.mock("../useConversationSpeech.js", () => ({
  useConversationSpeech: (input: {
    onVoiceSubmit: (message: string) => Promise<void>;
    onVoiceBusySubmit?: (message: string) => Promise<"frontline" | "interrupted" | "local">;
    autoStartConversationKey?: string | null;
    proactiveNotifications?: Array<{ id: string; kind: string; delivery: string; text: string; expectsCommand: boolean; approvalId?: string; workerWatchId?: string }>;
    onProactiveActivate?: (
      notification: { id: string; kind: string; delivery: string; text: string; expectsCommand: boolean; approvalId?: string; workerWatchId?: string }
    ) => Promise<boolean>;
    onProactiveCommand?: (
      notification: { id: string; kind: string; delivery: string; text: string; expectsCommand: boolean; approvalId?: string; workerWatchId?: string },
      message: string
    ) => Promise<boolean>;
  }) => {
    speechInput = input;
    return speechState;
  }
}));

const api = {
  createSession: vi.fn(),
  getVoiceSession: vi.fn(),
  voiceFrontline: vi.fn(),
  getInkDesk: vi.fn<InkVoiceWhiteboardApi["getInkDesk"]>(async () => ({ topic: 0, revision: 0, payload: null })),
  saveInkDesk: vi.fn<InkVoiceWhiteboardApi["saveInkDesk"]>(async () => ({ revision: 1 })),
  getLatestVoiceWhiteboard: vi.fn(async () => ({ folio: null })),
  reportInkLatency: vi.fn(async () => ({ ok: true })),
  sendInkReview: vi.fn(async () => ({ ok: true })),
  updateSession: vi.fn(),
  sessionMessages: vi.fn(),
  resetSessionContext: vi.fn(),
  streamSession: vi.fn<InkVoiceWhiteboardApi["streamSession"]>(() => () => undefined),
  submitBoardMessage: vi.fn(),
  steerVoiceTurn: vi.fn(async () => ({ accepted: true })),
  foregroundWorkerFollow: vi.fn(),
  workerWatches: vi.fn(),
  workerWatchAction: vi.fn(),
  resolveApproval: vi.fn(),
  cancelTurn: vi.fn(),
  createCard: vi.fn(),
  getRuntimeCapabilities: vi.fn(),
  speechCapabilities: vi.fn(),
  speechHealth: vi.fn(),
  speechSettings: vi.fn(),
  updateSpeechSettings: vi.fn(),
  transcribeAudio: vi.fn(),
  synthesizeSpeech: vi.fn(),
  synthesizeSpeechStream: vi.fn(),
  checkVoiceTurn: vi.fn(),
  explorerTree: vi.fn(async () => []),
  explorerSearch: vi.fn(async () => []),
  explorerFile: vi.fn(),
  saveExplorerFile: vi.fn(),
  createExplorerFile: vi.fn()
};

vi.mock("../components/ModelMenus.js", () => ({
  ModelMenu: () => null,
  RuntimeModeMenu: ({ selectedMode }: { selectedMode: string }) =>
    createElement("div", { className: "runtime-menu-test", "data-mode": selectedMode }, selectedMode),
  RuntimeModelMenu: () => null
}));

const reviewInkSpy = vi.fn();
vi.mock("../voiceSkins/inkReview.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../voiceSkins/inkReview.js")>();
  return {
    ...actual,
    reviewInk: (...args: Parameters<typeof actual.reviewInk>) => {
      reviewInkSpy(...args);
      return actual.reviewInk(...args);
    }
  };
});

const { VoiceHomePage } = await import("../components/VoiceHomePage.js");

const data = {
  activeBoard: { id: "board-1", name: "Workspace A" },
  boards: [{ id: "board-1", name: "Workspace A" }, { id: "board-2", name: "Workspace B" }],
  agents: [{ id: "agent-1", boardId: null, kind: "product_main", name: "Main" }],
  config: {
    models: {
      defaultModelId: "model-1",
      providers: [
        { id: "provider-1", models: [{ id: "model-1", provider: "anthropic", model: "claude-opus-5", label: "Opus", thinking: { effort: "medium" } }] }
      ]
    }
  }
} as never;


function openDeskSettings(host: HTMLElement, voice = true) {
  act(() => host.querySelector<HTMLButtonElement>('.ink-top [aria-label="设置"]')!.click());
  const panel = [...document.body.querySelectorAll('.ink-preferences')].at(-1)!;
  if (voice) act(() => panel.querySelector<HTMLButtonElement>('.ink-pref-tabs button:last-child')!.click());
  return panel;
}

function HostExtensionHarness({
  bootstrapData,
  onWorkspaceChange,
  pendingApprovals,
  backgroundEvents,
  standalone
}: {
  bootstrapData: unknown;
  onWorkspaceChange?: (id: string) => Promise<void>;
  pendingApprovals: unknown[];
  backgroundEvents: unknown[];
  standalone?: boolean;
}) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [followEnabled, setFollowEnabled] = useState(true);
  const watchesQuery = useQuery({
    queryKey: ["workerWatches", sessionId],
    queryFn: () => (sessionId ? api.workerWatches({ sessionId }) : Promise.resolve([])),
    enabled: Boolean(sessionId && !standalone)
  });

  const handleToggle = useCallback(
    async (next: boolean, ensureVoiceSession: () => Promise<void>) => {
      setFollowEnabled(next);
      await ensureVoiceSession();
      if (sessionId) await api.foregroundWorkerFollow({ sessionId, enabled: next });
    },
    [sessionId]
  );

  const hostExtension: VoiceHomeHostExtension | undefined = standalone
    ? undefined
    : {
        brandSlot: createElement("a", { className: "ink-brand", href: "/" }, "HostApp"),
        workerFollow: {
          enabled: followEnabled,
          busy: false,
          watches: (watchesQuery.data ?? []) as never,
          onToggle: (next, ensure) => void handleToggle(next, ensure),
          onWatchAction: (workerWatchId, action) => api.workerWatchAction(workerWatchId, { action }) as never,
          onSessionIdChange: setSessionId
        }
      };

  return (
    <VoiceHomePage
      data={bootstrapData as never}
      onWorkspaceChange={onWorkspaceChange}
      locale="zh"
      pendingApprovals={pendingApprovals as never}
      backgroundEvents={backgroundEvents as never}
      hostExtension={hostExtension}
    />
  );
}

function mount(
  skin: string,
  input: {
    pendingApprovals?: unknown[];
    onWorkspaceChange?: (id: string) => Promise<void>;
    backgroundEvents?: unknown[];
    standalone?: boolean;
    mainRuntime?: { mode: string; modelId: string | null; thinkingEffort: string | null; skipPermissionPrompts: boolean };
    voiceRuntime?: { mode: string; modelId: string | null; thinkingEffort: string | null; skipPermissionPrompts: boolean } | null;
  } = {}
) {
  window.localStorage.setItem("inkvoice.voiceSkin.v2", skin);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const buildBootstrap = (overrides: {
    mainRuntime?: { mode: string; modelId: string | null; thinkingEffort: string | null; skipPermissionPrompts: boolean };
    voiceRuntime?: { mode: string; modelId: string | null; thinkingEffort: string | null; skipPermissionPrompts: boolean } | null;
  }) => ({
    ...(data as Record<string, unknown>),
    config: {
      ...(data as { config: Record<string, unknown> }).config,
      ...(overrides.mainRuntime !== undefined ? { mainRuntime: overrides.mainRuntime } : {}),
      ...(overrides.voiceRuntime !== undefined ? { voiceRuntime: overrides.voiceRuntime } : {})
    }
  });
  const rerenderConfig = (overrides: {
    mainRuntime?: { mode: string; modelId: string | null; thinkingEffort: string | null; skipPermissionPrompts: boolean };
    voiceRuntime?: { mode: string; modelId: string | null; thinkingEffort: string | null; skipPermissionPrompts: boolean } | null;
  }) => {
    const bootstrapData = buildBootstrap(overrides);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <HostExtensionHarness
            bootstrapData={bootstrapData}
            onWorkspaceChange={input.onWorkspaceChange}
            pendingApprovals={input.pendingApprovals ?? []}
            backgroundEvents={input.backgroundEvents ?? []}
            standalone={input.standalone}
          />
        </QueryClientProvider>
      );
    });
  };
  rerenderConfig({ mainRuntime: input.mainRuntime, voiceRuntime: input.voiceRuntime });
  return {
    host,
    rerenderConfig,
    unmount: () =>
      act(() => {
        root.unmount();
        queryClient.clear();
        host.remove();
      })
  };
}

beforeEach(() => {
  configureInkVoiceApi(api as unknown as InkVoiceWhiteboardApi);
  window.localStorage.clear();
  vi.mocked(api.getInkDesk).mockReset();
  vi.mocked(api.getInkDesk).mockResolvedValue({ topic: 0, revision: 0, payload: null });
  vi.mocked(api.saveInkDesk).mockReset();
  vi.mocked(api.saveInkDesk).mockResolvedValue({ revision: 1 });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as typeof window.matchMedia;
  HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as unknown as HTMLCanvasElement["getContext"];
  speechState.voicePhase = "idle";
  speechState.voiceConversation = false;
  speechState.recording = false;
  speechState.transcribing = false;
  speechState.speaking = false;
  speechState.activeSpeechText = null;
  speechState.error = null;
  speechState.candidate = null;
  speechState.pttSubmitMode = "auto";
  speechState.editCandidate.mockReset();
  speechState.submitCandidate.mockReset();
  speechState.discardCandidate.mockReset();
  speechState.wake.enabled = false;
  speechInput = null;
  vi.mocked(api.createSession).mockReset();
  vi.mocked(api.createSession).mockImplementation(() => new Promise(() => undefined) as never);
  vi.mocked(api.getVoiceSession).mockReset();
  vi.mocked(api.getVoiceSession).mockImplementation(() => new Promise(() => undefined) as never);
  vi.mocked(api.voiceFrontline).mockReset();
  speechState.speakText.mockReset();
  speechState.claimVoiceTurn.mockReset();
  speechState.clearVoiceOwnership.mockReset();
  speechState.stopSpeaking.mockReset();
  vi.mocked(api.updateSession).mockReset();
  vi.mocked(api.updateSession).mockResolvedValue({ id: "voice-session-1" } as never);
  vi.mocked(api.sessionMessages).mockReset();
  vi.mocked(api.sessionMessages).mockResolvedValue({
    session: { id: "voice-session-1", boardId: "board-1", agentId: "agent-1", title: "Voice home" },
    turns: [],
    activeTurn: null,
    messages: [],
    approvalRequests: [],
    latestSeq: 0,
    oldestSeq: 0,
    hasMoreBefore: false
  } as never);
  vi.mocked(api.resetSessionContext).mockReset();
  vi.mocked(api.resetSessionContext).mockResolvedValue({
    session: { id: "voice-session-1", boardId: "board-1", agentId: "agent-1", title: "Voice home", contextBoundarySeq: 12 },
    boundaryEvent: null,
    latestSeq: 12,
    resetApplied: true
  } as never);
  vi.mocked(api.streamSession).mockReset();
  vi.mocked(api.streamSession).mockReturnValue(() => undefined);
  vi.mocked(api.submitBoardMessage).mockReset();
  vi.mocked(api.foregroundWorkerFollow).mockReset();
  vi.mocked(api.foregroundWorkerFollow).mockResolvedValue({ sessionId: "voice-session-1", boardId: "board-1", enabled: true } as never);
  vi.mocked(api.workerWatches).mockReset();
  vi.mocked(api.workerWatches).mockResolvedValue([] as never);
  vi.mocked(api.workerWatchAction).mockReset();
  vi.mocked(api.workerWatchAction).mockResolvedValue({
    watch: {
      id: "watch-1",
      sessionId: "voice-session-1",
      boardId: "board-1",
      workerRunId: "worker-1",
      status: "handled",
      terminalEventId: "event-worker-1",
      createdTurnId: "turn-worker-1",
      promptTurnId: null,
      createdAt: "2026-08-07T00:00:00.000Z",
      updatedAt: "2026-08-07T00:00:00.000Z",
      notifiedAt: "2026-08-07T00:00:00.000Z",
      resolvedAt: "2026-08-07T00:00:00.000Z"
    },
    event: null,
    result: null
  } as never);
  vi.mocked(api.resolveApproval).mockReset();
  vi.mocked(api.getRuntimeCapabilities).mockReset();
  vi.mocked(api.getRuntimeCapabilities).mockResolvedValue({
    runtimeMode: "agy",
    available: true,
    error: null,
    supportsAgentSelection: false,
    defaultModelId: "gemini-4-neon-high",
    defaultThinkingValue: "high",
    models: [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon", supportsThinking: false, thinkingOptions: [], defaultThinkingValue: null }],
    extraOptions: [],
    fetchedAt: "2026-12-10T14:00:00.000Z"
  } as never);
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("VoiceHomePage layouts", () => {
  it("changes the desk pace and remembers the choice across visits", () => {
    const first = mount('ink');
    const options = openDeskSettings(first.host).querySelectorAll<HTMLButtonElement>('[aria-label="运笔节奏"] button');
    expect(options[1].getAttribute('aria-checked')).toBe('true');
    act(() => options[0].click());
    expect(options[0].getAttribute('aria-checked')).toBe('true');
    first.unmount();
    const next = mount('ink');
    expect(openDeskSettings(next.host).querySelector('[aria-label="运笔节奏"] [aria-checked=true]')?.textContent).toBe('舒展');
    next.unmount();
  });
  it.each(["bloom", "terminal", "ink"])("opens the desk with legacy preference %s", (old) => {
    const view = mount(old);
    expect(view.host.querySelector(".voice-home.is-light.skin-ink .ink-scene")).not.toBeNull();
    expect(view.host.querySelector(".term-scene, .bloom-scene")).toBeNull();
    view.unmount();
  });
  it("collapses the desk without ending the conversation", () => {
    const view = mount("ink");
    expect(view.host.querySelector(".ink-work")).not.toBeNull();
    const settings = openDeskSettings(view.host, false);
    act(() => [...settings.querySelectorAll('button')].find(button => button.textContent === '收起工作台')!.click());
    expect(view.host.querySelector(".ink-work")).toBeNull();
    expect(view.host.querySelector(".ink-air canvas")).not.toBeNull();
    expect(speechState.toggleVoiceConversation).not.toHaveBeenCalled();
    view.unmount();
  });

  it.each(["listening", "hearing", "transcribing", "waiting", "speaking"] as const)("shows %s", phase => {
    speechState.voiceConversation = true;
    speechState.voicePhase = phase;
    const view = mount("ink");
    expect(view.host.querySelector(".voice-home")?.classList.contains(`phase-${phase}`)).toBe(true);
    view.unmount();
  });
  it("falls back to the wake phase when idle", () => {
    const view = mount("ink");
    expect(view.host.querySelector(".voice-home.phase-wake")).not.toBeNull();
    view.unmount();
  });
  it("maps ASR and playback outside a live conversation onto the right phase", () => {
    speechState.recording = true;
    const recording = mount("bloom");
    expect(recording.host.querySelector(".voice-home")?.classList.contains("phase-hearing")).toBe(true);
    recording.unmount();

    speechState.recording = false;
    speechState.transcribing = true;
    const transcribing = mount("bloom");
    expect(transcribing.host.querySelector(".voice-home")?.classList.contains("phase-transcribing")).toBe(true);
    transcribing.unmount();

    speechState.transcribing = false;
    speechState.speaking = true;
    const speaking = mount("bloom");
    expect(speaking.host.querySelector(".voice-home")?.classList.contains("phase-speaking")).toBe(true);
    speaking.unmount();
  });

  it("offers three drawing tempos with one selected", () => {
    const view = mount("ink");
    expect(view.host.querySelectorAll(".ink-pill").length).toBeGreaterThanOrEqual(3);
    const settings = openDeskSettings(view.host);
    expect(settings.querySelectorAll('[aria-label="运笔节奏"] button')).toHaveLength(3);
    expect(settings.querySelectorAll('[aria-label="运笔节奏"] [aria-checked="true"]')).toHaveLength(1);
    view.unmount();
  });
  it("renders the runtime picker and uses configured CLI mainRuntime (e.g. agy) for voice turns", async () => {
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: {
        id: "voice-session-agy",
        boardId: "board-1",
        agentId: "agent-1",
        title: "Voice home",
        sessionKey: "voice_home"
      },
      created: false,
      latestSeq: 5,
      hasHistory: true,
      turnCountSinceBoundary: 2
    } as never);
    vi.mocked(api.submitBoardMessage).mockResolvedValue({
      session: { id: "voice-session-agy" },
      turn: { id: "turn-agy-1" },
      messages: [],
      latestSeq: 6
    } as never);
    const view = mount("ink", {
      mainRuntime: { mode: "agy", modelId: null, thinkingEffort: null, skipPermissionPrompts: true }
    });

    const picker = view.host.querySelector(".ink-composer-models .runtime-menu-test");
    expect(picker?.getAttribute("data-mode")).toBe("agy");

    await act(async () => {
      await speechInput?.onVoiceSubmit("帮我查一下今天的动态");
    });
    expect(api.createSession).not.toHaveBeenCalled();
    expect(api.getVoiceSession).toHaveBeenCalledWith(expect.objectContaining({
      boardId: "board-1",
      runtimeMode: "agy"
    }));
    expect(api.submitBoardMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "voice-session-agy",
      runtimeMode: "agy",
      responseMode: "voice",
      skipPermissionPrompts: true
    }));
    view.unmount();
  });

  it('only offers reference actions after an unresolved prototype request, before submitting ink', async () => {
    const view = mount('ink');
    await act(async () => { await flushMicrotasks(); });
    expect(view.host.querySelector('.ink-reference-actions')).toBeNull();
    await act(async () => { await speechInput?.onVoiceSubmit('按照之前的原型补画设置页面'); });
    expect(api.submitBoardMessage).not.toHaveBeenCalled();
    expect(speechState.speakText).toHaveBeenCalledWith(expect.stringContaining('选中原图'));
    expect(view.host.querySelector('.ink-reference-actions input[type=file]')).toBeTruthy();
    await act(async () => { view.host.querySelector<HTMLButtonElement>('.ink-reference-actions button:last-child')?.click(); });
    expect(view.host.querySelector('.ink-reference-actions')).toBeNull();
    view.unmount();
  });

  it("routes voice approval commands to the approval resolver", async () => {
    vi.mocked(api.resolveApproval).mockResolvedValue({ id: "approval-1", status: "approved" } as never);
    const view = mount("bloom", { pendingApprovals: [{
      id: "approval-1",
      boardId: "board-1",
      status: "pending",
      title: "Approve worker.codex_start",
      body: "",
      createdAt: "2026-08-07T00:00:00.000Z",
      updatedAt: "2026-08-07T00:00:00.000Z",
      sessionId: "session-approval",
      turnId: "turn-approval"
    }] });

    const notification = speechInput?.proactiveNotifications?.[0];
    expect(notification).toMatchObject({ id: "approval:approval-1", kind: "approval", approvalId: "approval-1" });
    expect(notification?.text).toContain("需要授权");
    let handled = false;
    await act(async () => {
      handled = Boolean(notification && await speechInput?.onProactiveCommand?.(notification, "批准"));
    });

    expect(handled).toBe(true);
    expect(api.resolveApproval).toHaveBeenCalledWith("approval-1", { decision: "approve" });
    view.unmount();
  });

  it("announces watched worker completions as commands", async () => {
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: {
        id: "voice-session-1",
        boardId: "board-1",
        agentId: "agent-1",
        title: "Voice home",
        sessionKey: "voice_home"
      },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);
    vi.mocked(api.workerWatches).mockResolvedValue([{
      id: "watch-1",
      sessionId: "voice-session-1",
      boardId: "board-1",
      workerRunId: "worker-1",
      status: "notified",
      terminalEventId: "event-worker-1",
      createdTurnId: "turn-worker-1",
      promptTurnId: null,
      createdAt: "2026-08-07T00:00:00.000Z",
      updatedAt: "2026-08-07T00:00:00.000Z",
      notifiedAt: "2026-08-07T00:00:00.000Z",
      resolvedAt: null
    }] as never);
    const view = mount("bloom", {
      backgroundEvents: [{
        id: "event-worker-1",
        type: "worker.completed",
        boardId: "board-1",
        cardId: null,
        workerRunId: "worker-1",
        status: "pending",
        title: "Codex worker completed",
        body: "Card is ready for review.",
        statusNote: null,
        createdAt: "2026-08-07T00:00:00.000Z",
        updatedAt: "2026-08-07T00:00:00.000Z"
      }]
    });

    await act(async () => {
      await flushMicrotasks();
    });

    const notification = await vi.waitFor(async () => {
      await act(flushMicrotasks);
      const item = speechInput?.proactiveNotifications?.find((candidate) => candidate.kind === "worker_watch");
      expect(item).toMatchObject({ workerWatchId: "watch-1", delivery: "model_turn", text: "", expectsCommand: true });
      return item;
    });

    let activated = false;
    await act(async () => {
      activated = Boolean(notification && speechInput?.onProactiveActivate && await speechInput.onProactiveActivate(notification));
    });

    expect(activated).toBe(true);
    expect(api.workerWatchAction).toHaveBeenCalledWith("watch-1", { action: "prompt" });

    let handled = false;
    await act(async () => {
      handled = Boolean(notification && speechInput?.onProactiveCommand && await speechInput.onProactiveCommand(notification, "处理"));
    });

    expect(handled).toBe(true);
    expect(api.workerWatchAction).toHaveBeenCalledWith("watch-1", { action: "handle" });
    view.unmount();
  });

  it("reuses the global fixed voice session on mount, keeps the desk clean by starting SSE after latestSeq, and loads history on demand", async () => {
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: {
        id: "voice-session-1",
        boardId: "board-1",
        agentId: "agent-1",
        title: "Voice home",
        sessionKey: "voice_home"
      },
      created: false,
      latestSeq: 42,
      hasHistory: true,
      turnCountSinceBoundary: 3
    } as never);
    vi.mocked(api.sessionMessages).mockResolvedValue({
      session: { id: "voice-session-1", boardId: "board-1", agentId: "agent-1", title: "Voice home" },
      turns: [],
      activeTurn: null,
      messages: [
        {
          id: "m-old-1",
          sessionId: "voice-session-1",
          boardId: "board-1",
          turnId: "t-old-1",
          agentId: null,
          role: "user",
          status: "complete",
          parts: [{ type: "text", text: "昨天的语音提问" }],
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:00:00.000Z"
        },
        {
          id: "m-boundary-1",
          sessionId: "voice-session-1",
          boardId: "board-1",
          turnId: "t-new-1",
          agentId: null,
          role: "assistant",
          status: "complete",
          parts: [{ type: "context_boundary", reason: "cross_day", label: "新的一天 (2026-12-11) · 已自动开启新上下文" }],
          createdAt: "2026-12-11T08:00:00.000Z",
          updatedAt: "2026-12-11T08:00:00.000Z"
        }
      ],
      approvalRequests: [],
      latestSeq: 42,
      oldestSeq: 1,
      hasMoreBefore: false
    } as never);
    const closeStream = vi.fn();
    vi.mocked(api.streamSession).mockImplementation((_sessionId, _afterSeq, _handler, _onError, onOpen) => {
      onOpen?.(new Event("open"));
      return closeStream;
    });

    const view = mount("bloom");
    await act(async () => {
      await flushMicrotasks();
    });

    expect(api.createSession).not.toHaveBeenCalled();
    expect(api.getVoiceSession).toHaveBeenCalledWith(expect.objectContaining({
      boardId: "board-1",
      agentId: "agent-1",
      runtimeMode: "inkvoice"
    }));
    // Starts streaming after latestSeq (42) so old history does NOT flood the clean desk on re-entry
    expect(api.streamSession).toHaveBeenCalledWith("voice-session-1", 42, expect.any(Function), undefined, expect.any(Function));
    expect(api.sessionMessages).not.toHaveBeenCalled();
    expect(api.workerWatches).toHaveBeenCalledWith({ sessionId: "voice-session-1" });
    expect(view.host.querySelector('.ink-brand')?.getAttribute("href")).toBe("/");
    // Clicking History button loads transcript history on demand inside a document.body Portal drawer
    const historyBtn = [...openDeskSettings(view.host, false).querySelectorAll('button')].find(button => button.textContent === '对话记录');
    expect(historyBtn).not.toBeNull();
    await act(async () => {
      historyBtn!.click();
      await flushMicrotasks();
    });

    expect(api.sessionMessages).toHaveBeenCalledWith("voice-session-1", { limit: 50 });
    expect(document.body.querySelector(".voice-history-sheet")?.textContent).toContain("昨天的语音提问");
    expect(document.body.querySelector(".voice-history-boundary")?.textContent).toContain("新的一天");

    // Clicking "New topic / Reset context" calls resetSessionContext without creating a new session
    const resetBtn = document.body.querySelector<HTMLButtonElement>('.voice-history-sheet button[aria-label="新话题 · 重置上下文"]');
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn!.click();
      await flushMicrotasks();
    });

    expect(api.resetSessionContext).toHaveBeenCalledWith("voice-session-1", { reason: "manual" });
    expect(api.createSession).not.toHaveBeenCalled();
    expect(view.host.querySelector(".ink-whisper")?.textContent).toContain("已开启新话题");
    view.unmount();
  });

  it("uses backend foreground turns to auto-start the voice conversation", async () => {
    let streamHandler: ((event: unknown) => void) | null = null;
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: {
        id: "voice-session-1",
        boardId: "board-1",
        agentId: "agent-1",
        title: "Voice home",
        sessionKey: "voice_home"
      },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);
    vi.mocked(api.streamSession).mockImplementation((_sessionId, _afterSeq, handler, _onError, onOpen) => {
      streamHandler = handler as (event: unknown) => void;
      onOpen?.(new Event("open"));
      return () => undefined;
    });

    const view = mount("bloom");
    await act(async () => {
      await flushMicrotasks();
    });
    await act(async () => {
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "transcript-1",
          seq: 1,
          sessionId: "voice-session-1",
          turnId: "foreground-turn-1",
          boardId: "board-1",
          type: "assistant_message_start",
          messageId: "message-1",
          agentId: "agent-1",
          createdAt: "2026-08-07T00:00:00.000Z"
        }
      });
    });

    expect(speechInput?.autoStartConversationKey).toBe("foreground-turn-1");
    view.unmount();
  });

  it("leaves worker events out of the direct proactive notification channel", async () => {
    const view = mount("bloom", { backgroundEvents: [{
      id: "event-worker-1",
      type: "worker.completed",
      boardId: "board-1",
      status: "pending",
      title: "Codex worker completed",
      body: "Card is ready for review.",
      statusNote: null,
      updatedAt: new Date(Date.now() + 1000).toISOString()
    }] });

    expect(speechInput?.proactiveNotifications).toEqual([]);

    view.unmount();
  });

  it("lets the proactive notification switch mute notification inputs", async () => {
    const view = mount("bloom", { pendingApprovals: [{
      id: "approval-1",
      boardId: "board-1",
      status: "pending",
      title: "Approve worker.codex_start",
      body: "",
      createdAt: "2026-08-07T00:00:00.000Z",
      updatedAt: "2026-08-07T00:00:00.000Z",
      sessionId: "session-approval",
      turnId: "turn-approval"
    }] });
    const notifyButton = [...openDeskSettings(view.host).querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes("关闭主动通知"));
    if (!notifyButton) throw new Error("Proactive notification button missing.");

    await act(async () => {
      notifyButton.click();
      await flushMicrotasks();
    });

    expect(speechInput?.proactiveNotifications).toEqual([]);
    view.unmount();
  });

  it("surfaces speech errors", () => {
    speechState.error = "麦克风不可用";
    const view = mount("ink");
    expect(view.host.querySelector(".ink-error")?.textContent).toContain("麦克风不可用");
    view.unmount();
  });

  it("surfaces turn_failed errors visibly on the whiteboard while ignoring user cancellations", async () => {
    const sessionId = "voice-session-err";
    const boardId = "board-1";
    let emit!: (event: unknown) => void;
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: { id: sessionId, boardId, agentId: "agent-1" },
      latestSeq: 0,
      hasHistory: false
    } as never);
    vi.mocked(api.streamSession).mockImplementation((_id, _seq, onEvent) => {
      emit = onEvent as (event: unknown) => void;
      return () => {};
    });

    const view = mount("ink");
    await act(flushMicrotasks);

    const failMsg = '400 gpt-6.3-astra does not support reasoning effort "minimal"; use low, medium, high, xhigh or max';
    act(() => {
      emit({
        type: "transcript.event",
        payload: {
          id: "e1",
          seq: 1,
          sessionId,
          boardId,
          turnId: "turn-err-1",
          type: "assistant_message_start",
          messageId: "m1",
          agentId: "agent-1",
          createdAt: "2026-12-23T13:56:45.000Z"
        }
      });
      emit({
        type: "transcript.event",
        payload: {
          id: "e2",
          seq: 2,
          sessionId,
          boardId,
          turnId: "turn-err-1",
          type: "turn_failed",
          error: failMsg,
          createdAt: "2026-12-23T13:56:46.000Z"
        }
      });
    });

    expect(view.host.querySelector(".ink-error")?.textContent).toContain(failMsg);
    view.unmount();

    // User-initiated cancellation should NOT show an error alert
    const view2 = mount("ink");
    await act(flushMicrotasks);
    act(() => {
      emit({
        type: "transcript.event",
        payload: {
          id: "e3",
          seq: 3,
          sessionId,
          boardId,
          turnId: "turn-cancel-1",
          type: "turn_failed",
          error: "Turn cancelled.",
          createdAt: "2026-12-23T13:56:47.000Z"
        }
      });
    });
    expect(view2.host.querySelector(".ink-error")).toBeNull();
    view2.unmount();
  });

  it("keeps the playing Ink board through late previews, duplicate deliveries and subsequent edits", async () => {
    const sessionId = 'voice-session-1', boardId = 'board-1';
    let emit!: (event: unknown) => void;
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: { id: sessionId, boardId, agentId: 'agent-1' }, latestSeq: 0, hasHistory: false
    } as never);
    vi.mocked(api.streamSession).mockImplementation((_id, _after, handler) => {
      emit = handler as typeof emit;
      return () => undefined;
    });
    const view = mount('ink');
    await act(flushMicrotasks);
    let seq = 0, turnId = 'initial';
    const transcript = (type: string, detail = {}) => emit({ type: 'transcript.event', payload: {
      id: `event-${++seq}`, seq, sessionId, boardId, turnId, type, createdAt: new Date().toISOString(), ...detail
    } });
    const start = () => transcript('assistant_message_start', { messageId: turnId, agentId: 'agent-1' });
    const preview = (folio: VoiceFolio) => emit({ type: 'voice.folio.preview', payload: { sessionId, boardId, turnId, folio } });
    const commit = (toolCallId: string, folio: VoiceFolio, mode = 'update') => {
      transcript('tool_call_start', { toolCallId, name: 'folio.present', input: {} });
      transcript('tool_call_done', { toolCallId, output: { mode, folio } });
    };
    const batch = (id: string, y: number, replace = false) => normalizeVoiceFolioPayload({
      kind: 'whiteboard', ink: { operation: replace ? 'replace' : 'append', style: 'wash', steps: [{
        id, ...(replace ? { op: 'sketch', viewBox: [100, 100] } : { op: 'add', to: 'base' }),
        strokes: [[`M10 10 L80 ${y}`, 2, 0.7, [0.2, 1, 0.1]]]
      }] }
    }).folio!;
    const board = () => view.host.querySelector('.ink-board.has-ink');
    const first = batch('a', 30), second = batch('b', 60);
    await act(async () => { start(); commit('initial', batch('base', 10, true), 'push'); transcript('turn_done'); });
    turnId = 'edits';
    await act(async () => { start(); commit('one', first); });
    const playing = board();
    expect(playing).not.toBeNull();
    await act(async () => { preview(first); });
    expect(board()).toBe(playing);
    await act(async () => { preview(second); });
    const live = board();
    expect(live).not.toBe(playing);
    await act(async () => { preview(first); commit('one', first); });
    expect(board()).toBe(live);
    await act(async () => { commit('two', second); transcript('turn_done'); });
    expect(board()).toBe(live);
    expect(board()?.querySelectorAll('g[data-action]')).toHaveLength(3);

    turnId = 'replacement';
    const replacement = batch('new', 90, true);
    await act(async () => { start(); preview(replacement); });
    const replacing = board();
    await act(async () => { commit('three', replacement); transcript('turn_done'); });
    expect(board()).toBe(replacing);
    expect(board()?.querySelectorAll('g[data-action]')).toHaveLength(1);
    view.unmount();
  });

  it("keeps the whiteboard clean on web search completion and forwards follow-up questions during pending approvals", async () => {
    let streamHandler: ((event: unknown) => void) | null = null;
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: {
        id: "voice-session-ink",
        boardId: "board-1",
        agentId: "agent-1",
        title: "Voice home",
        sessionKey: "voice_home"
      },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);
    vi.mocked(api.streamSession).mockImplementation((_sessionId, _afterSeq, handler, _onError, onOpen) => {
      streamHandler = handler as (event: unknown) => void;
      onOpen?.(new Event("open"));
      return () => undefined;
    });
    vi.mocked(api.submitBoardMessage).mockResolvedValue({
      session: { id: "voice-session-ink" },
      turn: { id: "turn-follow-up" },
      messages: [],
      latestSeq: 10
    } as never);

    const view = mount("ink");
    await act(async () => {
      await flushMicrotasks();
    });

    await act(async () => {
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-1",
          seq: 1,
          sessionId: "voice-session-ink",
          turnId: "turn-search",
          boardId: "board-1",
          type: "tool_call_start",
          toolCallId: "tc-search",
          name: "research.web_search",
          input: { query: "Silero VAD" },
          createdAt: "2026-12-10T13:00:00.000Z"
        }
      });
    });
    expect(view.host.querySelector(".ink-whisper")?.textContent).toContain("翻找资料");

    await act(async () => {
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-2",
          seq: 2,
          sessionId: "voice-session-ink",
          turnId: "turn-search",
          boardId: "board-1",
          type: "tool_call_done",
          toolCallId: "tc-search",
          output: {
            query: "Silero VAD 方案",
            summary: "浏览器端轻量 VAD 表现稳定。",
            findings: [
              { title: "人声检测精度", body: "有效过滤键盘噪音。" },
              { title: "低内存占用", body: "ONNX 权重仅约 2MB。" }
            ],
            sources: [{ title: "Silero GitHub", url: "https://github.com/snakers4/silero-vad", site: "github.com" }]
          },
          createdAt: "2026-12-10T13:00:02.000Z"
        }
      });
    });

    // Briefing cards are removed: web search does NOT spawn a dossier card on the whiteboard.
    expect(view.host.querySelector(".ink-dossier-item")).toBeNull();

    // Follow-up voice questions during an approval should route cleanly to submitBoardMessage instead of trapping the user.
    const approvalView = mount("ink", {
      pendingApprovals: [{
        id: "approval-2",
        boardId: "board-1",
        status: "pending",
        title: "Merge worktree",
        body: "Merge feature branch into main.",
        createdAt: "2026-12-10T13:00:00.000Z",
        updatedAt: "2026-12-10T13:00:00.000Z",
        sessionId: "session-approval",
        turnId: "turn-approval"
      }]
    });
    expect(approvalView.host.querySelector(".ink-decision")).toBeNull();
    const notification = speechInput?.proactiveNotifications?.[0];
    let handled = false;
    await act(async () => {
      handled = Boolean(notification && await speechInput?.onProactiveCommand?.(notification, "先告诉我它具体改了哪几个文件"));
    });
    expect(handled).toBe(true);
    expect(api.submitBoardMessage).toHaveBeenCalledWith(expect.objectContaining({ message: "先告诉我它具体改了哪几个文件" }));

    approvalView.unmount();
    view.unmount();
  });

  it("keeps the submitted utterance visible until the first real reply for its turn", async () => {
    let streamHandler: ((event: unknown) => void) | null = null;
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: {
        id: "voice-session-turns",
        boardId: "board-1",
        agentId: "agent-1",
        title: "Voice home",
        sessionKey: "voice_home"
      },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);
    vi.mocked(api.streamSession).mockImplementation((_sessionId, _afterSeq, handler, _onError, onOpen) => {
      streamHandler = handler as (event: unknown) => void;
      onOpen?.(new Event("open"));
      return () => undefined;
    });

    vi.mocked(api.submitBoardMessage)
      .mockResolvedValueOnce({
        session: { id: "voice-session-turns" },
        turn: { id: "turn-1" },
        messages: [
          {
            id: "msg-user-1",
            sessionId: "voice-session-turns",
            boardId: "board-1",
            turnId: "turn-1",
            agentId: null,
            role: "user",
            status: "complete",
            parts: [{ type: "text", text: "你好" }],
            createdAt: "2026-12-12T10:00:00.000Z",
            updatedAt: "2026-12-12T10:00:00.000Z"
          },
          {
            id: "msg-asst-1",
            sessionId: "voice-session-turns",
            boardId: "board-1",
            turnId: "turn-1",
            agentId: "agent-1",
            role: "assistant",
            status: "streaming",
            parts: [],
            createdAt: "2026-12-12T10:00:00.000Z",
            updatedAt: "2026-12-12T10:00:00.000Z"
          }
        ],
        latestSeq: 2
      } as never)
      .mockResolvedValueOnce({
        session: { id: "voice-session-turns" },
        turn: { id: "turn-2" },
        messages: [
          {
            id: "msg-user-2",
            sessionId: "voice-session-turns",
            boardId: "board-1",
            turnId: "turn-2",
            agentId: null,
            role: "user",
            status: "complete",
            parts: [{ type: "text", text: "帮我查一下今天的天气" }],
            createdAt: "2026-12-12T10:01:00.000Z",
            updatedAt: "2026-12-12T10:01:00.000Z"
          },
          {
            id: "msg-asst-2",
            sessionId: "voice-session-turns",
            boardId: "board-1",
            turnId: "turn-2",
            agentId: "agent-1",
            role: "assistant",
            status: "streaming",
            parts: [],
            createdAt: "2026-12-12T10:01:00.000Z",
            updatedAt: "2026-12-12T10:01:00.000Z"
          }
        ],
        latestSeq: 5
      } as never);

    const view = mount("ink");
    await act(async () => {
      await flushMicrotasks();
    });

    // Turn 1: user speaks and assistant replies
    await act(async () => {
      await speechInput?.onVoiceSubmit("你好");
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-t1-start",
          seq: 2,
          sessionId: "voice-session-turns",
          turnId: "turn-1",
          boardId: "board-1",
          type: "assistant_message_start",
          messageId: "msg-asst-1",
          agentId: "agent-1",
          createdAt: "2026-12-12T10:00:00.000Z"
        }
      });
    });

    const caption = () => view.host.querySelector(".voice-caption");
    const prompt = () => view.host.querySelector(".voice-caption-prompt");

    expect(caption()?.textContent).toBe('你好');

    await act(async () => {
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-t1-delta",
          seq: 3,
          sessionId: "voice-session-turns",
          turnId: "turn-1",
          boardId: "board-1",
          type: "assistant_text_delta",
          messageId: "msg-asst-1",
          delta: "你好，有什么可以帮你的？",
          createdAt: "2026-12-12T10:00:01.000Z"
        }
      });
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-t1-done",
          seq: 4,
          sessionId: "voice-session-turns",
          turnId: "turn-1",
          boardId: "board-1",
          type: "assistant_message_done",
          messageId: "msg-asst-1",
          createdAt: "2026-12-12T10:00:02.000Z"
        }
      });
    });

    expect(caption()?.classList.contains("from-assistant")).toBe(true);
    expect(caption()?.textContent).toBe("你好，有什么可以帮你的？");
    expect(prompt()).toBeNull();

    // Turn 2: user speaks again; assistant_message_start and whitespace delta arrive before real reply text.
    // Keep the new question visible instead of showing the previous reply.
    await act(async () => {
      await speechInput?.onVoiceSubmit("帮我查一下今天的天气");
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-t2-start",
          seq: 6,
          sessionId: "voice-session-turns",
          turnId: "turn-2",
          boardId: "board-1",
          type: "assistant_message_start",
          messageId: "msg-asst-2",
          agentId: "agent-1",
          createdAt: "2026-12-12T10:01:00.000Z"
        }
      });
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-t2-space",
          seq: 7,
          sessionId: "voice-session-turns",
          turnId: "turn-2",
          boardId: "board-1",
          type: "assistant_text_delta",
          messageId: "msg-asst-2",
          delta: "   \n",
          createdAt: "2026-12-12T10:01:00.200Z"
        }
      });
    });

    expect(caption()?.textContent).toBe('帮我查一下今天的天气');
    expect(prompt()).toBeNull();

    // Turn 2 real assistant text arrives without a repeated prompt.
    await act(async () => {
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-t2-delta",
          seq: 8,
          sessionId: "voice-session-turns",
          turnId: "turn-2",
          boardId: "board-1",
          type: "assistant_text_delta",
          messageId: "msg-asst-2",
          delta: "今天北京晴，气温 25 度。",
          createdAt: "2026-12-12T10:01:01.000Z"
        }
      });
    });

    expect(caption()?.classList.contains("from-assistant")).toBe(true);
    expect(caption()?.textContent).toBe("今天北京晴，气温 25 度。");
    expect(prompt()).toBeNull();

    view.unmount();
  });

  it("dims the finished reply while the user is actively speaking or transcribing the next turn", async () => {
    let streamHandler: ((event: unknown) => void) | null = null;
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: {
        id: "voice-session-recede",
        boardId: "board-1",
        agentId: "agent-1",
        title: "Voice home",
        sessionKey: "voice_home"
      },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);
    vi.mocked(api.streamSession).mockImplementation((_sessionId, _afterSeq, handler, _onError, onOpen) => {
      streamHandler = handler as (event: unknown) => void;
      onOpen?.(new Event("open"));
      return () => undefined;
    });

    speechState.voiceConversation = true;
    speechState.voicePhase = "hearing";

    const view = mount("bloom");
    await act(async () => {
      await flushMicrotasks();
    });
    await act(async () => {
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-r1-start",
          seq: 1,
          sessionId: "voice-session-recede",
          turnId: "turn-r1",
          boardId: "board-1",
          type: "assistant_message_start",
          messageId: "msg-asst-r1",
          agentId: "agent-1",
          createdAt: "2026-12-12T10:00:00.000Z"
        }
      });
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-r1-delta",
          seq: 2,
          sessionId: "voice-session-recede",
          turnId: "turn-r1",
          boardId: "board-1",
          type: "assistant_text_delta",
          messageId: "msg-asst-r1",
          delta: "上一轮的回复。",
          createdAt: "2026-12-12T10:00:01.000Z"
        }
      });
    });

    expect(view.host.querySelector(".voice-caption-stack")?.classList.contains("is-receding")).toBe(true);
    expect(view.host.querySelector(".voice-caption")?.classList.contains("is-fade-top")).toBe(false);

    view.unmount();
  });

  it("uses independent voiceRuntime when enabled and strictly falls back to mainRuntime when toggled off", async () => {
    vi.mocked(api.getRuntimeCapabilities).mockImplementation(async (mode) => ({
      runtimeMode: mode,
      available: true,
      error: null,
      supportsAgentSelection: false,
      defaultModelId: mode === "pi" ? "pi/voice-fast" : "gpt-5.4",
      defaultThinkingValue: "medium",
      fetchedAt: "2026-12-12T10:00:00.000Z",
      models: [
        {
          id: mode === "pi" ? "pi/voice-fast" : "gpt-5.4",
          label: mode === "pi" ? "Pi Voice Fast" : "GPT-5.4",
          providerLabel: mode.toUpperCase(),
          contextWindow: 200_000,
          supportsThinking: true,
          defaultThinkingValue: "medium",
          thinkingOptions: [
            { value: "low", label: "Low" },
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" }
          ]
        }
      ],
      extraOptions: []
    }) as never);
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: {
        id: "voice-session-toggle",
        boardId: "board-1",
        agentId: "agent-1",
        title: "Voice home",
        sessionKey: "voice_home"
      },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);
    vi.mocked(api.submitBoardMessage).mockResolvedValue({
      session: { id: "voice-session-toggle" },
      turn: { id: "turn-toggle-1" },
      messages: [],
      latestSeq: 1
    } as never);

    const view = mount("ink", {
      mainRuntime: { mode: "codex", modelId: "gpt-5.4", thinkingEffort: "high", skipPermissionPrompts: false },
      voiceRuntime: { mode: "pi", modelId: "pi/voice-fast", thinkingEffort: "low", skipPermissionPrompts: true }
    });
    await act(async () => {
      await flushMicrotasks();
    });

    // Independent voiceRuntime (pi) takes precedence over mainRuntime (codex)
    expect(view.host.querySelector(".ink-composer-models .runtime-menu-test")?.getAttribute("data-mode")).toBe("pi");

    await act(async () => {
      await speechInput?.onVoiceSubmit("独立语音配置测试");
    });
    expect(api.submitBoardMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: "voice-session-toggle",
      runtimeMode: "pi",
      modelId: "pi/voice-fast",
      thinkingEffort: "low",
      skipPermissionPrompts: true,
      responseMode: "voice"
    }));

    const viewFallback = mount("ink", {
      mainRuntime: { mode: "codex", modelId: "gpt-5.4", thinkingEffort: "high", skipPermissionPrompts: false },
      voiceRuntime: { mode: "pi", modelId: "pi/voice-fast", thinkingEffort: "low", skipPermissionPrompts: true }
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(viewFallback.host.querySelector(".ink-composer-models .runtime-menu-test")?.getAttribute("data-mode")).toBe("pi");

    // Toggle voiceRuntime OFF -> strictly falls back to mainRuntime (codex, gpt-5.4, high, skipPermissionPrompts: false)
    viewFallback.rerenderConfig({
      mainRuntime: { mode: "codex", modelId: "gpt-5.4", thinkingEffort: "high", skipPermissionPrompts: false },
      voiceRuntime: null
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(viewFallback.host.querySelector(".ink-composer-models .runtime-menu-test")?.getAttribute("data-mode")).toBe("codex");
    expect(api.updateSession).toHaveBeenCalledWith("voice-session-toggle", {
      runtimeMode: "codex",
      preferredModelId: null,
      thinkingEffort: null,
      runtimePreferences: {}
    });

    await act(async () => {
      await speechInput?.onVoiceSubmit("关闭独立配置后回退主对话");
    });
    expect(api.submitBoardMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: "voice-session-toggle",
      runtimeMode: "codex",
      modelId: "gpt-5.4",
      thinkingEffort: "high",
      skipPermissionPrompts: false,
      responseMode: "voice"
    }));

    view.unmount();
    viewFallback.unmount();
  });

  it("collapses the voice card when idle and renders the unified voice candidate card with correction diffs, verdict, and edit/send/discard controls when active", () => {
    const idleView = mount("ink");
    // Version 1.0: Whiteboard primary stage, compact bottom bar, zero occluding voice card while idle
    expect(idleView.host.querySelector(".ink-work")).not.toBeNull();
    expect(idleView.host.querySelector(".ink-air.is-compact-bar")).not.toBeNull();
    expect(idleView.host.querySelector(".ink-voice-card")).toBeNull();
    idleView.unmount();

    // Version 3.0: Active voice candidate card appears cleanly above bottom bar with diff, verdict, and actions
    speechState.candidate = {
      id: "vc-ui-1",
      source: "ptt",
      status: "reviewing",
      rawText: "画正玄曲线",
      correctedText: "画正弦曲线",
      editedText: "画正弦曲线",
      corrections: [{ from: "正玄", to: "正弦", reason: "数学术语纠错" }],
      verdict: "valid",
      verdictReason: "松开待确认，可编辑后发送",
      interruptedPlayback: false,
      createdAt: Date.now(),
      sttMs: 380,
      submittedOnce: false
    };
    const activeView = mount("ink");
    expect(activeView.host.querySelector(".ink-voice-card")).not.toBeNull();
    const card = activeView.host.querySelector(".ink-candidate");
    expect(card).not.toBeNull();
    expect(activeView.host.textContent).not.toContain("有效接话");
    const editInput = card?.querySelector<HTMLInputElement>(".ink-candidate-input");
    expect(editInput?.value).toBe("画正弦曲线");

    const sendBtn = activeView.host.querySelector<HTMLButtonElement>(".ink-candidate-send");
    expect(sendBtn).not.toBeNull();
    act(() => sendBtn!.click());
    expect(speechState.submitCandidate).toHaveBeenCalledWith("画正弦曲线");

    const discardBtn = activeView.host.querySelector<HTMLButtonElement>(".ink-candidate-discard");
    expect(discardBtn).not.toBeNull();
    act(() => discardBtn!.click());
    expect(speechState.discardCandidate).toHaveBeenCalledTimes(1);

    activeView.unmount();

    // Model thinking 3-dot indicator is merged directly into the card header status (not duplicated inside the body)
    speechState.candidate = null;
    speechState.voiceConversation = true;
    speechState.voicePhase = "waiting";
    const thinkingView = mount("ink");
    expect(thinkingView.host.querySelector(".ink-voice-card-head .ink-thinking .ink-thinking-dots")).not.toBeNull();
    expect(thinkingView.host.querySelector(".ink-voice-card-head .ink-thinking")?.textContent).toContain("正在等待回复");
    expect(thinkingView.host.querySelector(".ink-voice-card-body .ink-thinking")).toBeNull();
    thinkingView.unmount();
  });

  it('switches the canvas and pen palette from the theme button without replacing the paper', async () => {
    const view = mount('ink');
    await act(flushMicrotasks);
    const viewport = view.host.querySelector<HTMLElement>('.ink-viewport')!;
    const paper = viewport.dataset.paper;
    const background = viewport.style.getPropertyValue('--paper');
    const ink = viewport.style.getPropertyValue('--ink-color-resolved');
    act(() => view.host.querySelector<HTMLButtonElement>('.ink-right [aria-label="深色模式"]')!.click());
    expect(localStorage.getItem('inkvoice.theme')).toBe('dark');
    expect(viewport.dataset.paper).toBe(paper);
    expect(viewport.dataset.darkPaper).toBe('true');
    expect(viewport.style.getPropertyValue('--paper')).not.toBe(background);
    expect(viewport.style.getPropertyValue('--ink-color-resolved')).not.toBe(ink);
    act(() => view.host.querySelector<HTMLButtonElement>('.ink-right [aria-label="浅色模式"]')!.click());
    expect(viewport.style.getPropertyValue('--paper')).toBe(background);
    expect(viewport.style.getPropertyValue('--ink-color-resolved')).toBe(ink);
    view.unmount();
  });

  it('keeps the workspace switcher on the left, theme and settings on the right and talk mode in the composer', async () => {
    const change = vi.fn(async (_id: string) => {});
    const view = mount('ink', { onWorkspaceChange: change });
    await act(flushMicrotasks);
    expect(view.host.querySelectorAll('.ink-right button')).toHaveLength(2);
    expect(view.host.querySelector('.ink-workspace select')).toBeNull();
    const workspace = view.host.querySelector<HTMLButtonElement>('.ink-workspace .menu-trigger')!;
    expect(workspace.textContent).toContain('Workspace A');
    act(() => workspace.click());
    expect(document.querySelector('.menu-item[aria-current=true]')?.textContent).toContain('Workspace A');
    await act(async () => {
      Array.from(document.querySelectorAll<HTMLButtonElement>('.menu-item')).find(item => item.textContent === 'Workspace B')!.click();
    });
    expect(change).toHaveBeenCalledWith('board-2');
    const select = (menu: string, label: string) => {
      act(() => view.host.querySelector<HTMLButtonElement>(`.ink-commands .${menu} .menu-trigger`)!.click());
      act(() => Array.from(document.querySelectorAll<HTMLButtonElement>('.menu-item')).find(item => item.textContent === label)!.click());
    };
    expect(view.host.querySelector('.ink-dock .ink-mic .lucide-audio-lines')).not.toBeNull();
    select('ink-talk-mode', '按住说话');
    expect(view.host.querySelector('.ink-commands .ink-ptt')).not.toBeNull();
    expect(localStorage.getItem('inkvoice.voice.talk-mode')).toBe('hold');
    select('ink-input-mode', '录音');
    expect(view.host.querySelector('.ink-dock .ink-talk-mode')).toBeNull();
    expect(view.host.querySelector('.ink-dock .ink-ptt')).toBeNull();
    expect(view.host.querySelector('.ink-dock .ink-mic .lucide-mic')).not.toBeNull();
    expect(localStorage.getItem('inkvoice.voice.input-mode')).toBe('record');
    speechState.toggleRecording.mockClear();
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' })); });
    expect(speechState.toggleRecording).not.toHaveBeenCalled();
    act(() => view.host.querySelector<HTMLButtonElement>('.ink-dock .ink-mic')!.click());
    expect(speechState.toggleRecording).toHaveBeenCalledWith(true);
    select('ink-input-mode', '语音输入');
    expect(view.host.querySelector('.ink-talk-mode .menu-trigger')?.textContent).toBe('按住');
    expect(view.host.querySelector('.ink-dock .ink-ptt')).not.toBeNull();
    view.unmount();
  });

  it('starts on a fresh blank board on load and refreshes history on open and reconnect without replacing the active sheet or writing back', async () => {
    const archive = (revision: number) => ({ topic: 7, revision, payload: JSON.stringify({
      active: `p${revision}`, pages: Array.from({ length: revision }, (_, index) => ({
        id: `p${index + 1}`, kind: 'whiteboard', title: `草图 ${index + 1}`, ink: { steps: [] },
        updatedAt: new Date(2026, 0, index + 1).toISOString()
      }))
    }) });
    vi.mocked(api.getInkDesk).mockResolvedValueOnce(archive(1)).mockResolvedValueOnce(archive(2)).mockResolvedValueOnce(archive(3));
    const view = mount('ink');
    await act(flushMicrotasks);
    // Initial load / refresh opens a fresh blank whiteboard (history stays accessible in dropdown).
    expect(view.host.querySelector('.ink-page-title')?.textContent).toBe('白板历史');
    vi.mocked(api.saveInkDesk).mockClear();
    await act(async () => {
      view.host.querySelector<HTMLButtonElement>('.ink-page-trigger')!.click();
      await flushMicrotasks();
    });
    expect(api.getInkDesk).toHaveBeenLastCalledWith('board-1', {topic: 7, revision: 1});
    expect(view.host.querySelector('.ink-history-open span')?.textContent).toBe('草图 2');
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await flushMicrotasks();
    });
    expect(view.host.querySelector('.ink-history-open span')?.textContent).toBe('草图 3');
    // Stays on the fresh blank whiteboard rather than jumping back to an older page
    expect(view.host.querySelector('.ink-page-title')?.textContent).toBe('白板历史');
    view.unmount();
    expect(api.saveInkDesk).not.toHaveBeenCalled();
  });

  it('retains older boards, searches by title and syncs an explicitly emptied history', async () => {
    const pages = Array.from({ length: 14 }, (_, i) => ({
      id: `p${i}`, kind: 'whiteboard', title: `草图 ${i}`, folioNumber: i + 1,
      updatedAt: new Date(2026, 0, i + 1).toISOString(), ink: { steps: [] }
    }));
    vi.mocked(api.getInkDesk).mockResolvedValueOnce({ topic: 0, revision: 3, payload: JSON.stringify({ pages, active: 'p0' }) });
    const view = mount('ink');
    await act(flushMicrotasks);
    const click = (selector: string) => act(() => view.host.querySelector<HTMLButtonElement>(selector)!.click());
    click('.ink-page-trigger');
    expect(view.host.querySelectorAll('.ink-history-row')).toHaveLength(14);
    expect(view.host.querySelector('.ink-history-open span')?.textContent).toBe('草图 13');
    const search = view.host.querySelector<HTMLInputElement>('.ink-history-search input')!;
    const type = (input: HTMLInputElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    type(search, '草图 0');
    expect(view.host.querySelectorAll('.ink-history-row')).toHaveLength(1);
    // Open 草图 0 explicitly before renaming it so the active header reflects the rename
    click('.ink-history-open');
    click('.ink-page-trigger');
    type(view.host.querySelector<HTMLInputElement>('.ink-history-search input')!, '草图 0');
    click('[aria-label="重命名 草图 0"]');
    type(view.host.querySelector<HTMLInputElement>('.ink-history-row input')!, '新标题');
    click('[aria-label="保存名称"]');
    expect(view.host.querySelector('.ink-page-title')?.textContent).toBe('新标题');
    type(view.host.querySelector<HTMLInputElement>('.ink-history-search input')!, '');
    click('.ink-history-delete');
    expect(view.host.querySelectorAll('.ink-history-row')).toHaveLength(14);
    click('.ink-delete-confirm');
    expect(view.host.querySelector('.ink-page-title')?.textContent).toBe('草图 13');
    for (let i = 0; i < 13; i++) {
      click('.ink-history-delete');
      click('.ink-delete-confirm');
    }
    await act(flushMicrotasks);
    expect(view.host.querySelectorAll('.ink-history-row')).toHaveLength(0);
    expect(JSON.parse(vi.mocked(api.saveInkDesk).mock.calls.at(-1)![3])).toEqual({ pages: [], active: null });
    view.unmount();
  });

  it('keeps animated 3-dot replying indicator visible throughout muted text replies (even after assistant text starts streaming)', async () => {
    speechState.voiceConversation = false;
    speechState.autoSpeak = false;
    speechState.voicePhase = "idle";
    let emitSse: ((event: Parameters<Parameters<InkVoiceWhiteboardApi["streamSession"]>[2]>[0]) => void) | null = null;
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: { id: "s-dots", boardId: "board-1", agentId: "agent-1", title: "Voice home", sessionKey: "voice_home" },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);
    vi.mocked(api.streamSession).mockImplementation((_sessionId, _afterSeq, onEvent) => {
      emitSse = onEvent;
      return () => undefined;
    });

    const view = mount("ink");
    await act(flushMicrotasks);
    expect(emitSse).not.toBeNull();

    // Phase 1: turn starts (waiting before assistant text arrives)
    act(() => {
      emitSse!({
        type: "transcript.event",
        payload: {
          id: "ev-1",
          seq: 1,
          type: "user_message",
          sessionId: "s-dots",
          boardId: "board-1",
          turnId: "t-reply-dots",
          text: "解释一下架构",
          refs: [],
          createdAt: "2026-04-01T00:00:00.000Z"
        }
      });
      emitSse!({
        type: "transcript.event",
        payload: {
          id: "ev-2",
          seq: 2,
          type: "assistant_message_start",
          sessionId: "s-dots",
          boardId: "board-1",
          turnId: "t-reply-dots",
          messageId: "m-a1",
          agentId: "agent-1",
          createdAt: "2026-04-01T00:00:01.000Z"
        }
      });
    });

    expect(view.host.querySelector(".ink-voice-card.is-replying")).not.toBeNull();
    expect(view.host.querySelector(".ink-voice-card-head .ink-thinking-dots")).not.toBeNull();
    expect(view.host.querySelector(".ink-composer-actions .ink-replying-pill .ink-thinking-dots")).not.toBeNull();

    // Phase 2: assistant starts streaming text — 3 dots MUST NOT disappear while turn is still active!
    act(() => {
      emitSse!({
        type: "transcript.event",
        payload: {
          id: "ev-3",
          seq: 3,
          type: "assistant_text_delta",
          sessionId: "s-dots",
          boardId: "board-1",
          turnId: "t-reply-dots",
          messageId: "m-a1",
          delta: "好的，我先梳理核心链路…",
          createdAt: "2026-04-01T00:00:02.000Z"
        }
      });
    });
    expect(view.host.querySelector(".ink-voice-card.is-replying")).not.toBeNull();
    expect(view.host.querySelector(".ink-voice-card-head .ink-thinking-dots")).not.toBeNull();
    expect(view.host.querySelector(".ink-voice-card-head .ink-thinking")?.textContent).toContain("正在回复中");
    expect(view.host.querySelector(".ink-composer-actions .ink-replying-pill")).not.toBeNull();

    // Phase 3: turn completes -> dots & replying pill cleanly disappear
    act(() => {
      emitSse!({
        type: "transcript.event",
        payload: {
          id: "ev-4",
          seq: 4,
          type: "turn_done",
          sessionId: "s-dots",
          boardId: "board-1",
          turnId: "t-reply-dots",
          createdAt: "2026-04-01T00:00:03.000Z"
        }
      });
    });
    expect(view.host.querySelector(".ink-voice-card.is-replying")).toBeNull();
    expect(view.host.querySelector(".ink-voice-card-head .ink-thinking-dots")).toBeNull();
    expect(view.host.querySelector(".ink-composer-actions .ink-replying-pill")).toBeNull();
    view.unmount();
  });

  it('defaults to the Humanistic Tech whiteboard palette and never creates empty blank pages on new page', async () => {
    const patchSpy = vi.fn(async () => ({ deskRevision: 1, scene: null }));
    const mutableApi = api as unknown as Partial<InkVoiceWhiteboardApi>;
    const prevPatch = mutableApi.patchCanvasV2;
    mutableApi.patchCanvasV2 = patchSpy as unknown as InkVoiceWhiteboardApi["patchCanvasV2"];
    try {
      const view = mount("ink");
      await act(flushMicrotasks);
      const viewport = view.host.querySelector<HTMLElement>(".ink-viewport")!;
      expect(viewport.dataset.paper).toBe("humanist");
      expect(viewport.style.getPropertyValue("--paper")).toBe("#f4f2ec");
      expect(viewport.style.getPropertyValue("--ink-color-resolved")).toBe("#1d2731");

      // Clicking "New page" on an already blank whiteboard must NOT create an empty page on server
      patchSpy.mockClear();
      vi.mocked(api.saveInkDesk).mockClear();
      const newPageBtn = view.host.querySelector<HTMLButtonElement>('button[aria-label="新建白板"]');
      if (newPageBtn) {
        act(() => newPageBtn.click());
        await act(flushMicrotasks);
      }
      expect(patchSpy).not.toHaveBeenCalled();
      expect(api.saveInkDesk).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      mutableApi.patchCanvasV2 = prevPatch;
    }
  });

  it('keeps tools on the empty canvas and opens one contextual palette at a time', async () => {
    const view = mount('ink');
    await act(flushMicrotasks);
    const tools = view.host.querySelector('.ink-drawing-hud')!;
    const click = (label: string) => act(() => tools.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
    expect(view.host.querySelector('.ink-hud-right .ink-zoom-tools')).not.toBeNull();
    for (const label of ['撤销修改', '重做']) {
      expect(view.host.querySelector(`.ink-navigation .ink-revisions [aria-label="${label}"]`)).not.toBeNull();
    }
    expect(view.host.querySelector('.ink-hud-left, .ink-timeline')).toBeNull();
    expect(view.host.querySelector('.ink-viewport .ink-starters')).toBeNull();
    click('钢笔');
    expect(tools.querySelector('.ink-swatches')).not.toBeNull();
    click('更多绘图工具');
    expect(tools.querySelector('.ink-swatches')).toBeNull();
    expect(tools.querySelector('.ink-tool-more[aria-expanded=true]')).not.toBeNull();
    click('箭头');
    expect(tools.querySelector('.ink-tool-more[aria-expanded=false]')).not.toBeNull();
    expect(tools.querySelector('.ink-tool-arrow.ink-tool-current[aria-pressed=true]')).not.toBeNull();
    expect(tools.querySelector('[aria-label="形状"]')).toBeNull();
    for (const label of ['矩形', '菱形', '椭圆', '箭头', '直线']) {
      expect(tools.querySelectorAll(`.ink-drawing-tools > [aria-label="${label}"]`)).toHaveLength(1);
    }
    click('荧光笔');
    click('粉色');
    click('红笔');
    expect(tools.querySelector('.ink-swatches button')).toBeNull();
    expect(view.host.querySelector('.ink-brush-cursor')).not.toBeNull();
    click('荧光笔');
    expect(tools.querySelector('[aria-label="粉色"][aria-pressed=true]')).not.toBeNull();
    click('矩形');
    expect(tools.querySelector('.ink-tool-rect[aria-pressed=true]')).not.toBeNull();
    expect(view.host.querySelector('.ink-brush-cursor')).toBeNull();
    click('纸笔设置');
    expect(tools.querySelector('.ink-materials .menu-trigger')).not.toBeNull();
    expect(tools.querySelector('select')).toBeNull();
    click('添加文字');
    expect(document.querySelector('.ink-node-dialog')).toBeNull();
    expect(view.host.querySelector('.ink-viewport.is-typing')).not.toBeNull();
    expect(tools.querySelector('.ink-materials')).toBeNull();
    expect(tools.querySelector('[aria-label="箭头"]')).not.toBeNull();
    click('平移画布');
    expect(view.host.querySelector('.ink-viewport.is-panning')).not.toBeNull();
    act(() => view.host.querySelector<HTMLButtonElement>('.ink-page-trigger')!.click());
    expect(view.host.querySelectorAll('.ink-history-row')).toHaveLength(0);
    view.unmount();
  });

  it("floats navigation above the board and suppresses empty/passive candidate strips", async () => {
    const view = mount("ink");
    expect(view.host.querySelector(".ink-navigation")).not.toBeNull();
    expect(view.host.querySelector("header.ink-top")).toBeNull();
    expect(view.host.querySelector(".ink-work > header")).toBeNull();
    expect(view.host.querySelector(".ink-tabs")).toBeNull();
    expect(view.host.querySelector(".ink-board-head")).toBeNull();
    expect(view.host.querySelector(".ink-board-reply")).toBeNull();

    // Page switcher opens from the navigation dock.
    const pageTrigger = view.host.querySelector<HTMLButtonElement>(".ink-page-trigger");
    expect(pageTrigger).not.toBeNull();
    act(() => pageTrigger!.click());
    expect(view.host.querySelector(".ink-top-popover")?.textContent).toContain("新建空白画板");
    view.unmount();

    // Empty / silent recognition candidate MUST NOT show "未检测到语音" or pop open the voice card
    speechState.candidate = {
      id: "vc-empty-1",
      source: "live",
      status: "ignored",
      rawText: "",
      correctedText: "",
      editedText: "",
      corrections: [],
      verdict: "empty",
      verdictReason: "未检测到语音",
      interruptedPlayback: false,
      createdAt: Date.now(),
      submittedOnce: false
    };
    const emptyView = mount("ink");
    expect(emptyView.host.querySelector(".ink-voice-card")).toBeNull();
    expect(emptyView.host.textContent).not.toContain("未检测到语音");
    emptyView.unmount();

    // Passive recording candidate during live voice MUST NOT spawn a redundant .ink-candidate strip
    speechState.voiceConversation = true;
    speechState.voicePhase = "hearing";
    speechState.candidate = {
      id: "vc-rec-1",
      source: "live",
      status: "recording",
      rawText: "",
      correctedText: "",
      editedText: "",
      corrections: [],
      verdict: "pending",
      verdictReason: "",
      interruptedPlayback: false,
      createdAt: Date.now(),
      submittedOnce: false
    };
    const liveView = mount("ink");
    expect(liveView.host.querySelector(".ink-air .ink-voice-card")).not.toBeNull();
    expect(liveView.host.querySelector(".ink-candidate")).toBeNull();
    liveView.unmount();
  });

  it("handles busy-turn voice via ephemeral frontline without interrupting main flow, and auto-runs queued main tasks after turn completion", async () => {
    let streamHandler: ((event: unknown) => void) | null = null;
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: { id: "voice-session-fl", boardId: "board-1", agentId: "agent-1", title: "Voice home", sessionKey: "voice_home" },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);
    vi.mocked(api.streamSession).mockImplementation((_sessionId, _afterSeq, handler, _onError, onOpen) => {
      streamHandler = handler as (event: unknown) => void;
      onOpen?.(new Event("open"));
      return () => undefined;
    });
    vi.mocked(api.submitBoardMessage)
      .mockResolvedValueOnce({
        session: { id: "voice-session-fl" },
        turn: { id: "turn-main-1" },
        messages: [{
          id: "msg-u1", sessionId: "voice-session-fl", boardId: "board-1", turnId: "turn-main-1",
          agentId: null, role: "user", status: "complete", parts: [{ type: "text", text: "画一个微服务架构图" }],
          createdAt: "2026-12-15T10:00:00.000Z", updatedAt: "2026-12-15T10:00:00.000Z"
        }],
        latestSeq: 1
      } as never)
      .mockResolvedValueOnce({
        session: { id: "voice-session-fl" },
        turn: { id: "turn-main-2" },
        messages: [{
          id: "msg-u2", sessionId: "voice-session-fl", boardId: "board-1", turnId: "turn-main-2",
          agentId: null, role: "user", status: "complete", parts: [{ type: "text", text: "补充画上缓存层" }],
          createdAt: "2026-12-15T10:00:10.000Z", updatedAt: "2026-12-15T10:00:10.000Z"
        }],
        latestSeq: 5
      } as never);

    let answer!: (result: Awaited<ReturnType<typeof api.voiceFrontline>>) => void;
    vi.mocked(api.voiceFrontline)
      .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
      .mockResolvedValueOnce({ action: 'discuss_main', reply: '' })
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ action: "enqueue_main", reply: "好，画完马上加上缓存层。", mainPrompt: "补充画上缓存层" });

    const view = mount('ink', {
      voiceRuntime: { mode: 'agy', modelId: 'gemini-4-neon-high', thinkingEffort: null, skipPermissionPrompts: true }
    });
    await act(async () => { await flushMicrotasks(); });

    // Start active main drawing turn
    await act(async () => { await speechInput?.onVoiceSubmit("画一个微服务架构图"); });
    expect(api.submitBoardMessage).toHaveBeenCalledTimes(1);

    // 1. Side chat while main turn is busy: answers in floating card & speaks, NEVER cancels main turn or writes main history
    let pending!: Promise<string>;
    await act(async () => {
      pending = speechInput!.onVoiceBusySubmit!('Redis 哨兵和集群什么区别');
      await flushMicrotasks();
    });
    expect(view.host.querySelector('.voice-caption')?.textContent).toBe('Redis 哨兵和集群什么区别');
    expect(api.voiceFrontline).toHaveBeenCalledWith(expect.objectContaining({ activeTurnId: 'turn-main-1', modelId: undefined }), expect.anything());
    await act(async () => {
      answer({ action: 'discuss_main', reply: '哨兵做故障转移，Cluster 做分片扩展。' });
      expect(await pending).toBe('frontline');
    });
    expect(api.cancelTurn).not.toHaveBeenCalled();
    expect(api.submitBoardMessage).toHaveBeenCalledTimes(1);
    expect(speechState.speakText).toHaveBeenCalledWith("哨兵做故障转移，Cluster 做分片扩展。");
    expect(view.host.querySelector(".voice-caption")?.textContent).toContain("哨兵做故障转移");
    expect(view.host.querySelector(".ink-main-busy-chip")).not.toBeNull();
    expect(view.host.querySelector('.voice-caption-prompt')).toBeNull();

    for (const message of ['能再解释一下吗？', '两种方案怎么选？']) {
      await act(async () => { await speechInput?.onVoiceBusySubmit?.(message); });
      expect(view.host.querySelector('.ink-queue-chip')).toBeNull();
      expect(view.host.querySelector('.voice-caption')?.textContent).toContain('没有加入待办');
      expect(api.submitBoardMessage).toHaveBeenCalledTimes(1);
    }

    // 2. Follow-up whiteboard request while main turn is busy: queues without interrupting
    await act(async () => {
      await speechInput?.onVoiceBusySubmit?.("顺便把缓存层也加上");
    });
    expect(api.cancelTurn).not.toHaveBeenCalled();
    expect(view.host.querySelector(".ink-queue-chip")?.textContent).toContain("待执行 1");
    expect(speechState.speakText).toHaveBeenCalledWith('已加入待办。');

    // 3. Once main turn finishes, queued prompt automatically dispatches into main conversation flow
    await act(async () => {
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-done-1", seq: 2, sessionId: "voice-session-fl", turnId: "turn-main-1",
          boardId: "board-1", type: "turn_done", createdAt: "2026-12-15T10:00:05.000Z"
        }
      });
      await flushMicrotasks();
    });
    expect(api.submitBoardMessage).toHaveBeenCalledTimes(2);
    expect(api.submitBoardMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      message: "顺便把缓存层也加上",
      voiceDiscussion: { question: 'Redis 哨兵和集群什么区别', answer: '哨兵做故障转移，Cluster 做分片扩展。' }
    }));
    expect(view.host.querySelector(".ink-queue-chip")).toBeNull();

    view.unmount();
  });

  it("silences automatic compaction notices, never regresses streamed replies on late submit stubs, and never flashes submit editor on live voice", async () => {
    let streamHandler: ((event: unknown) => void) | null = null;
    let resolveSubmit!: (value: unknown) => void;
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: { id: "voice-session-reg", boardId: "board-1", agentId: "agent-1", title: "Voice home", sessionKey: "voice_home" },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);
    vi.mocked(api.streamSession).mockImplementation((_sessionId, _afterSeq, handler, _onError, onOpen) => {
      streamHandler = handler as (event: unknown) => void;
      onOpen?.(new Event("open"));
      return () => undefined;
    });
    vi.mocked(api.submitBoardMessage).mockImplementation(() => new Promise((resolve) => { resolveSubmit = resolve; }) as never);

    const view = mount("ink");
    await act(async () => { await flushMicrotasks(); });

    // Start submit; while HTTP response is still pending, SSE delivers compaction boundary + user + full assistant reply
    let submitPromise!: Promise<void>;
    await act(async () => {
      submitPromise = speechInput!.onVoiceSubmit("画一个圆");
      await flushMicrotasks();
    });

    const ts = "2026-12-16T00:10:00.000Z";
    await act(async () => {
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-compact", seq: 1, sessionId: "voice-session-reg", turnId: "turn-reg-1",
          boardId: "board-1", type: "context_boundary", reason: "compaction",
          label: "已自动压缩早期 18 轮对话 · 上下文无感接力", createdAt: ts
        }
      });
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "msg-u-reg", seq: 2, sessionId: "voice-session-reg", turnId: "turn-reg-1",
          boardId: "board-1", type: "user_message", text: "画一个圆", createdAt: ts
        }
      });
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-as-start", seq: 3, sessionId: "voice-session-reg", turnId: "turn-reg-1",
          boardId: "board-1", type: "assistant_message_start", messageId: "msg-a-reg", agentId: "agent-1", createdAt: ts
        }
      });
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-as-delta", seq: 4, sessionId: "voice-session-reg", turnId: "turn-reg-1",
          boardId: "board-1", type: "assistant_text_delta", messageId: "msg-a-reg", delta: "好的，圆已经画好了。", createdAt: ts
        }
      });
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "ev-as-done", seq: 5, sessionId: "voice-session-reg", turnId: "turn-reg-1",
          boardId: "board-1", type: "assistant_message_done", messageId: "msg-a-reg", createdAt: ts
        }
      });
    });

    // Compaction notice MUST NOT appear in the voice card
    expect(view.host.textContent).not.toContain("无感接力");
    expect(view.host.textContent).not.toContain("18 轮");
    expect(view.host.querySelector(".voice-caption")?.textContent).toBe("好的，圆已经画好了。");

    // Late HTTP submitBoardMessage response arrives containing the empty initial assistant stub (parts: [])
    await act(async () => {
      resolveSubmit({
        session: { id: "voice-session-reg" },
        turn: { id: "turn-reg-1" },
        messages: [
          {
            id: "ev-compact", sessionId: "voice-session-reg", boardId: "board-1", turnId: "turn-reg-1",
            agentId: null, role: "assistant", status: "complete",
            parts: [{ type: "context_boundary", reason: "compaction", label: "已自动压缩早期 18 轮对话 · 上下文无感接力", summary: null }],
            createdAt: ts, updatedAt: ts
          },
          {
            id: "msg-u-reg", sessionId: "voice-session-reg", boardId: "board-1", turnId: "turn-reg-1",
            agentId: null, role: "user", status: "complete",
            parts: [{ type: "text", text: "画一个圆" }], createdAt: ts, updatedAt: ts
          },
          {
            id: "msg-a-reg", sessionId: "voice-session-reg", boardId: "board-1", turnId: "turn-reg-1",
            agentId: "agent-1", role: "assistant", status: "streaming",
            parts: [], createdAt: ts, updatedAt: ts
          }
        ],
        latestSeq: 3
      });
      await submitPromise;
      await flushMicrotasks();
    });

    // MUST stay on the assistant reply and NEVER regress back to showing "画一个圆"
    expect(view.host.querySelector(".voice-caption")?.classList.contains("from-assistant")).toBe(true);
    expect(view.host.querySelector(".voice-caption")?.textContent).toBe("好的，圆已经画好了。");
    view.unmount();

    // Live voice candidate MUST NOT show the PTT editable submit component
    speechState.voiceConversation = true;
    speechState.candidate = {
      id: "vc-live-rev",
      source: "live",
      status: "reviewing",
      rawText: "帮我画条线",
      correctedText: "帮我画条线",
      editedText: "帮我画条线",
      corrections: [],
      verdict: "valid",
      verdictReason: "",
      interruptedPlayback: false,
      createdAt: Date.now(),
      submittedOnce: false
    };
    const liveView = mount("ink");
    expect(liveView.host.querySelector(".ink-candidate")).toBeNull();
    liveView.unmount();
  });

  it("resumes an active turn after refresh without opening mic and routes speech to frontline without active-turn error", async () => {
    let streamHandler: ((event: unknown) => void) | null = null;
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: { id: "voice-session-resume", boardId: "board-1", agentId: "agent-1", title: "Voice home", sessionKey: "voice_home" },
      created: false,
      latestSeq: 12,
      hasHistory: true,
      turnCountSinceBoundary: 2,
      activeTurn: { id: "turn-inflight-1", sessionId: "voice-session-resume", boardId: "board-1", status: "running" },
      activeTurnAfterSeq: 9
    } as never);
    vi.mocked(api.streamSession).mockImplementation((_sessionId, _afterSeq, handler, _onError, onOpen) => {
      streamHandler = handler as (event: unknown) => void;
      onOpen?.(new Event("open"));
      return () => undefined;
    });
    vi.mocked(api.voiceFrontline).mockResolvedValue({
      action: "side_chat",
      reply: "还在处理。"
    });

    const view = mount("ink");
    await act(async () => { await flushMicrotasks(); });

    // Rewound SSE to activeTurnAfterSeq (9) instead of skipping to latestSeq (12)
    expect(api.streamSession).toHaveBeenCalledWith("voice-session-resume", 9, expect.any(Function), undefined, expect.any(Function));
    expect(speechInput?.autoStartConversationKey).toBeNull();

    // Replaying the active turn's events restores prompt & drawing status without auto-opening mic
    const ts = "2026-12-16T00:35:00.000Z";
    await act(async () => {
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "u-res-1", seq: 10, sessionId: "voice-session-resume", turnId: "turn-inflight-1",
          boardId: "board-1", type: "user_message", text: "画一个红黑树", createdAt: ts
        }
      });
      streamHandler?.({
        type: "transcript.event",
        payload: {
          id: "a-res-1", seq: 11, sessionId: "voice-session-resume", turnId: "turn-inflight-1",
          boardId: "board-1", type: "assistant_message_start", messageId: "msg-res-1", agentId: "agent-1", createdAt: ts
        }
      });
    });
    expect(speechInput?.autoStartConversationKey).toBeNull();
    expect(view.host.textContent).toContain("画一个红黑树");

    // Speaking while resumed turn is active routes cleanly through Voice Frontline (no 409 error)
    await act(async () => {
      const outcome = await speechInput?.onVoiceBusySubmit?.("做完了吗");
      expect(outcome).toBe("frontline");
    });
    expect(api.submitBoardMessage).not.toHaveBeenCalled();
    expect(speechState.speakText).toHaveBeenCalledWith("还在处理。");
    view.unmount();
  });

  it("hides compaction boundaries inside VoiceHistorySheet while preserving cross-day boundaries", async () => {
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: { id: "voice-session-hist", boardId: "board-1", agentId: "agent-1", title: "Voice home", sessionKey: "voice_home" },
      created: false,
      latestSeq: 5,
      hasHistory: true,
      turnCountSinceBoundary: 1
    } as never);
    vi.mocked(api.sessionMessages).mockResolvedValue({
      session: { id: "voice-session-hist", boardId: "board-1", agentId: "agent-1", title: "Voice home" },
      turns: [],
      activeTurn: null,
      messages: [
        {
          id: "m-cross-day", sessionId: "voice-session-hist", boardId: "board-1", turnId: "t-1",
          agentId: null, role: "assistant", status: "complete",
          parts: [{ type: "context_boundary", reason: "cross_day", label: "新的一天 (2026-12-16) · 已自动开启新上下文", summary: null }],
          createdAt: "2026-12-16T00:01:00.000Z", updatedAt: "2026-12-16T00:01:00.000Z"
        },
        {
          id: "m-compaction", sessionId: "voice-session-hist", boardId: "board-1", turnId: "t-2",
          agentId: null, role: "assistant", status: "complete",
          parts: [{ type: "context_boundary", reason: "compaction", label: "已自动压缩早期 1 轮对话 · 上下文无感接力", summary: "summary" }],
          createdAt: "2026-12-16T00:02:00.000Z", updatedAt: "2026-12-16T00:02:00.000Z"
        }
      ],
      approvalRequests: [],
      latestSeq: 5,
      oldestSeq: 1,
      hasMoreBefore: false
    } as never);

    const view = mount("ink");
    await act(async () => { await flushMicrotasks(); });

    const historyBtn = Array.from(openDeskSettings(view.host, false).querySelectorAll("button")).find((btn) =>
      (btn.getAttribute("aria-label") || btn.getAttribute("title") || btn.textContent || "").includes("对话记录")
    );
    expect(historyBtn).toBeTruthy();
    await act(async () => {
      historyBtn!.click();
      await flushMicrotasks();
    });

    const boundaries = Array.from(document.body.querySelectorAll(".voice-history-boundary")).map((el) => el.textContent);
    expect(boundaries.some((text) => text?.includes("新的一天"))).toBe(true);
    expect(boundaries.some((text) => text?.includes("无感接力") || text?.includes("已自动压缩"))).toBe(false);
    view.unmount();
  });

  it("renders standalone InkVoice without host-specific Kanban, Chronicle, Card, or Worker-Follow controls when hostExtension is omitted", async () => {
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: { id: "voice-standalone-1", boardId: "board-1", agentId: "agent-1", title: "Voice home", sessionKey: "voice_home" },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);
    const view = mount("ink", { standalone: true });
    await act(async () => { await flushMicrotasks(); });

    expect(view.host.querySelector('a.ink-brand[href="/"]')).toBeNull();
    expect(view.host.querySelector(".ink-brand")).not.toBeNull();
    expect(api.workerWatches).not.toHaveBeenCalled();

    const voicePanel = openDeskSettings(view.host, true);
    const labels = Array.from(voicePanel.querySelectorAll("button")).map((b) => b.textContent ?? "");
    expect(labels.some((label) => label.includes("跟踪后台"))).toBe(false);
    expect(labels.some((label) => label.includes("看板进展"))).toBe(false);
    view.unmount();
  });

  it("opens unified settings directly without nested popup and keeps contextual actions in Desk Actions menu when onOpenFullSettings is provided", async () => {
    const onOpenFullSettings = vi.fn();
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: { id: "voice-unified-1", boardId: "board-1", agentId: "agent-1", title: "Voice home", sessionKey: "voice_home" },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <VoiceHomePage
            data={data}
            locale="zh"
            pendingApprovals={[
              {
                id: "approval-direct-1",
                boardId: "board-1",
                status: "pending",
                title: "Approve write",
                body: "",
                createdAt: "2026-12-23T00:00:00.000Z",
                updatedAt: "2026-12-23T00:00:00.000Z",
                sessionId: "voice-unified-1",
                turnId: "turn-1"
              } as never
            ]}
            hostExtension={{
              assistantName: "InkVoice",
              onOpenFullSettings
            }}
          />
        </QueryClientProvider>
      );
    });
    await act(async () => { await flushMicrotasks(); });

    // Clicking Settings gear jumps directly to unified Settings page without opening .ink-preferences modal
    const settingsBtn = host.querySelector<HTMLButtonElement>('.ink-right [aria-label="设置"]');
    expect(settingsBtn).not.toBeNull();
    act(() => settingsBtn!.click());
    expect(onOpenFullSettings).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector(".ink-preferences")).toBeNull();

    // Desk Actions popover holds contextual actions only (no runtime/tempo/interruption settings)
    const actionsBtn = host.querySelector<HTMLButtonElement>('.ink-right [aria-label="工作台操作"]');
    expect(actionsBtn).not.toBeNull();
    act(() => actionsBtn!.click());
    const popover = host.querySelector(".ink-actions-popover");
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain("对话记录");
    expect(popover?.textContent).toContain("收起工作台");
    expect(popover?.querySelector('[aria-label="运笔节奏"]')).toBeNull();
    expect(popover?.querySelector(".runtime-menu-test")).toBeNull();

    // Collapsing desk via Desk Actions menu works and closes the menu
    const collapseBtn = Array.from(popover!.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).find(
      (btn) => btn.textContent?.includes("收起工作台")
    );
    expect(collapseBtn).toBeTruthy();
    act(() => collapseBtn!.click());
    expect(host.querySelector(".ink-work")).toBeNull();
    expect(host.querySelector(".ink-actions-popover")).toBeNull();

    act(() => {
      root.unmount();
      queryClient.clear();
      host.remove();
    });
  });

  it("streams Canvas V2 in-place across empty-board preview -> commit -> Call 2 preview -> commit -> patch_strokes without remounting InkBoard", async () => {
    let emitSse: ((event: Parameters<Parameters<InkVoiceWhiteboardApi["streamSession"]>[2]>[0]) => void) | null = null;
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: { id: "voice-v2-e2e", boardId: "board-1", agentId: "agent-1", title: "Voice home", sessionKey: "voice_home" },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);
    vi.mocked(api.streamSession).mockImplementation((_sessionId, _afterSeq, onEvent) => {
      emitSse = onEvent;
      return () => undefined;
    });

    // Polyfill SVG geometry so InkBoard V2 animation can measure paths in jsdom
    const proto = SVGElement.prototype as unknown as Record<string, unknown>;
    const origLen = proto.getTotalLength;
    const origPt = proto.getPointAtLength;
    proto.getTotalLength = () => 100;
    proto.getPointAtLength = (l: number) => ({ x: l, y: 10 });

    // Capture rAF callbacks so we can deterministically complete strokes mid-test
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    const rafCbs: FrameRequestCallback[] = [];
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafCbs.push(cb);
      return rafCbs.length;
    });
    window.cancelAnimationFrame = vi.fn();

    const view = mount("ink", { standalone: true });
    try {
      await act(async () => { await flushMicrotasks(); });
      expect(emitSse).not.toBeNull();

      const turnId = "turn-v2-e2e";
      const pageId = `page-${turnId}`;

      // Start turn
      act(() => {
        emitSse!({
          type: "transcript.event",
          payload: {
            id: "ev-start",
            seq: 1,
            sessionId: "voice-v2-e2e",
            boardId: "board-1",
            turnId,
            type: "assistant_message_start",
            createdAt: new Date().toISOString()
          }
        } as never);
      });

      // Build Call 1 streaming preview chunk 1 (2 strokes, revision 1)
      let base = createEmptySceneV2({ id: pageId, title: "3D Phone", style: "precision" });
      const p1Op = validateDrawOp(base, {
        frameId: "phone",
        layerId: "render",
        viewBox: [0, 0, 760, 540],
        strokes: [
          { id: "s0", d: "M100 100 L600 100", stroke: "#111", strokeWidth: 2 },
          { id: "s1", d: "M100 180 L600 180", stroke: "#222", strokeWidth: 2 }
        ]
      });
      expect(p1Op.ok).toBe(true);
      if (!p1Op.ok) return;
      const previewScene1 = applyCanvasOp(base, p1Op.value);

      act(() => {
        emitSse!({
          type: "voice.canvas.preview",
          payload: {
            sessionId: "voice-v2-e2e",
            boardId: "board-1",
            turnId,
            scene: previewScene1,
            activeFrameId: "phone",
            activeLayerId: "render"
          }
        });
      });

      const svgInitial = view.host.querySelector("svg[role='img']");
      expect(svgInitial).not.toBeNull();
      const pathsChunk1 = [...svgInitial!.querySelectorAll("g[data-action='0'] path")];
      expect(pathsChunk1).toHaveLength(2);
      const pathS0 = pathsChunk1[0];
      const pathS1 = pathsChunk1[1];

      // Advance rAF clock by 4 seconds so stroke s0 & s1 complete into v2Playback.completedKeys!
      act(() => {
        const lastCb = rafCbs[rafCbs.length - 1];
        if (lastCb) lastCb(performance.now() + 4000);
      });
      expect(pathS0.getAttribute("visibility")).toBeNull();
      expect(pathS1.getAttribute("visibility")).toBeNull();

      // Call 1 commits with 3 strokes (same deterministic pageId, revision 1)
      const c1Op = validateDrawOp(base, {
        frameId: "phone",
        layerId: "render",
        viewBox: [0, 0, 760, 540],
        strokes: [
          { id: "s0", d: "M100 100 L600 100", stroke: "#111", strokeWidth: 2 },
          { id: "s1", d: "M100 180 L600 180", stroke: "#222", strokeWidth: 2 },
          { id: "stray", d: "M96 290 L664 290 L664 314 L96 314 Z", fill: "#111" }
        ]
      });
      expect(c1Op.ok).toBe(true);
      if (!c1Op.ok) return;
      const committed1 = applyCanvasOp(base, c1Op.value);

      act(() => {
        emitSse!({
          type: "voice.canvas.commit",
          payload: {
            boardId: "board-1",
            sessionId: "voice-v2-e2e",
            turnId,
            deskRevision: 1,
            activePageId: pageId,
            action: "draw",
            scene: committed1
          }
        });
      });

      // Exact same <svg> DOM element & exact same completed <path>s — ZERO remount, ZERO re-hide!
      expect(view.host.querySelector("svg[role='img']")).toBe(svgInitial);
      expect(svgInitial!.querySelectorAll("g[data-action='0'] path")[0]).toBe(pathS0);
      expect(svgInitial!.querySelectorAll("g[data-action='0'] path")[1]).toBe(pathS1);
      expect(pathS0.getAttribute("visibility")).toBeNull();
      expect(pathS1.getAttribute("visibility")).toBeNull();

      // Call 2 streams Layer 2 preview (revision 2) while Call 1 is already committed
      const l2Op = validateDrawOp(committed1, {
        frameId: "phone",
        layerId: "highlights",
        strokes: [{ id: "h0", d: "M200 120 L320 120", stroke: "#ef4444", strokeWidth: 3 }]
      });
      expect(l2Op.ok).toBe(true);
      if (!l2Op.ok) return;
      const previewLayer2 = applyCanvasOp(committed1, l2Op.value);

      act(() => {
        emitSse!({
          type: "voice.canvas.preview",
          payload: {
            sessionId: "voice-v2-e2e",
            boardId: "board-1",
            turnId,
            scene: previewLayer2,
            activeFrameId: "phone",
            activeLayerId: "highlights"
          }
        });
      });

      // STILL exact same <svg>, Layer 1 completed strokes NEVER re-hidden!
      expect(view.host.querySelector("svg[role='img']")).toBe(svgInitial);
      expect(pathS0.getAttribute("visibility")).toBeNull();
      expect(pathS1.getAttribute("visibility")).toBeNull();
      expect(svgInitial!.querySelectorAll("g[data-action='1'] path")).toHaveLength(1);

      // Call 2 commits (revision 2)
      act(() => {
        emitSse!({
          type: "voice.canvas.commit",
          payload: {
            boardId: "board-1",
            sessionId: "voice-v2-e2e",
            turnId,
            deskRevision: 2,
            activePageId: pageId,
            action: "draw",
            scene: previewLayer2
          }
        });
      });
      expect(view.host.querySelector("svg[role='img']")).toBe(svgInitial);
      expect(pathS0.getAttribute("visibility")).toBeNull();
      expect(pathS1.getAttribute("visibility")).toBeNull();

      // Call 3 surgical patch_strokes deletes stray stroke #2 (and s0 at #0) -> s1 remains exact same visible DOM node!
      const patchOp = validateEditOp(previewLayer2, {
        action: "patch_strokes",
        targetFrameId: "phone",
        targetLayerId: "render",
        removeStrokeIndices: [0, 2]
      });
      expect(patchOp.ok).toBe(true);
      if (!patchOp.ok) return;
      const patchedScene = applyCanvasOp(previewLayer2, patchOp.value);

      act(() => {
        emitSse!({
          type: "voice.canvas.commit",
          payload: {
            boardId: "board-1",
            sessionId: "voice-v2-e2e",
            turnId,
            deskRevision: 3,
            activePageId: pageId,
            action: "edit",
            scene: patchedScene
          }
        });
      });

      expect(view.host.querySelector("svg[role='img']")).toBe(svgInitial);
      const remainingLayer0 = [...svgInitial!.querySelectorAll("g[data-action='0'] path")];
      expect(remainingLayer0).toHaveLength(1);
      expect(remainingLayer0[0]).toBe(pathS1);
      expect(remainingLayer0[0].getAttribute("visibility")).toBeNull();
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
      if (origLen === undefined) delete proto.getTotalLength;
      else proto.getTotalLength = origLen;
      if (origPt === undefined) delete proto.getPointAtLength;
      else proto.getPointAtLength = origPt;
      view.unmount();
    }
  });

  it("reviews the latest Canvas V2 revision when voice.canvas.commit arrives right before tool_call_done", async () => {
    reviewInkSpy.mockClear();
    let emitSse: ((event: Parameters<Parameters<InkVoiceWhiteboardApi["streamSession"]>[2]>[0]) => void) | null = null;
    vi.mocked(api.getVoiceSession).mockResolvedValue({
      session: { id: "voice-v2-review-race", boardId: "board-1", agentId: "agent-1", title: "Voice home", sessionKey: "voice_home" },
      created: false,
      latestSeq: 0,
      hasHistory: false,
      turnCountSinceBoundary: 0
    } as never);
    vi.mocked(api.streamSession).mockImplementation((_sessionId, _afterSeq, onEvent) => {
      emitSse = onEvent;
      return () => undefined;
    });

    const view = mount("ink", { standalone: true });
    try {
      await act(async () => { await flushMicrotasks(); });
      expect(emitSse).not.toBeNull();

      const turnId = "turn-v2-review-race";
      const pageId = `page-${turnId}`;

      const empty = createEmptySceneV2({ id: pageId, title: "海绵宝宝", style: "precision" });
      const op1 = validateDrawOp(empty, {
        frameId: "sponge",
        layerId: "silhouette",
        viewBox: [0, 0, 600, 540],
        more: true,
        strokes: [
          { d: "M140 60 L450 60 L450 330 L140 330 Z", fill: "#ffe534", stroke: "#3c2d16", strokeWidth: 4 }
        ]
      });
      expect(op1.ok).toBe(true);
      if (!op1.ok) return;
      const rev1Scene = applyCanvasOp(empty, op1.value);

      const op2 = validateDrawOp(rev1Scene, {
        frameId: "sponge",
        layerId: "details",
        more: false,
        strokes: [
          { d: "M198 143 C198 111 231 90 262 105 Z", fill: "#ffffff", stroke: "#352820", strokeWidth: 4 },
          { d: "M159 326 L437 326 L437 354 L159 354 Z", fill: "#ffffff", stroke: "#31241e", strokeWidth: 4 }
        ]
      });
      expect(op2.ok).toBe(true);
      if (!op2.ok) return;
      const rev2Scene = applyCanvasOp(rev1Scene, op2.value);
      expect(rev1Scene.revision).toBe(1);
      expect(rev2Scene.revision).toBe(2);

      // Step 1: Turn starts and revision 1 commits & renders (foliosRef.current now holds revision 1).
      act(() => {
        emitSse!({
          type: "transcript.event",
          payload: {
            id: "ev-race-start",
            seq: 1,
            sessionId: "voice-v2-review-race",
            boardId: "board-1",
            turnId,
            type: "assistant_message_start",
            createdAt: new Date().toISOString()
          }
        } as never);
        emitSse!({
          type: "voice.canvas.commit",
          payload: {
            boardId: "board-1",
            sessionId: "voice-v2-review-race",
            turnId,
            deskRevision: 1,
            activePageId: pageId,
            action: "draw",
            scene: rev1Scene
          }
        });
      });

      // Step 2: Within the same tick (before React re-renders foliosRef), server emits
      // tool_call_start, voice.canvas.commit (rev 2), and tool_call_done (rev 2, reviewDrawing: true).
      act(() => {
        emitSse!({
          type: "transcript.event",
          payload: {
            id: "ev-race-call-start",
            seq: 2,
            sessionId: "voice-v2-review-race",
            boardId: "board-1",
            turnId,
            type: "tool_call_start",
            toolCallId: "call-rev2",
            name: "canvas.draw",
            input: {},
            createdAt: new Date().toISOString()
          }
        } as never);
        emitSse!({
          type: "voice.canvas.commit",
          payload: {
            boardId: "board-1",
            sessionId: "voice-v2-review-race",
            turnId,
            deskRevision: 2,
            activePageId: pageId,
            action: "draw",
            scene: rev2Scene
          }
        });
        emitSse!({
          type: "transcript.event",
          payload: {
            id: "ev-race-call-done",
            seq: 3,
            sessionId: "voice-v2-review-race",
            boardId: "board-1",
            turnId,
            type: "tool_call_done",
            toolCallId: "call-rev2",
            output: {
              action: "draw",
              deskRevision: 2,
              reviewDrawing: true,
              scene: rev2Scene
            },
            createdAt: new Date().toISOString()
          }
        } as never);
      });

      expect(reviewInkSpy).toHaveBeenCalledTimes(1);
      const [callId, reviewedPage] = reviewInkSpy.mock.calls[0] as [string, VoiceFolio];
      expect(callId).toBe("call-rev2");
      expect(reviewedPage.sceneV2?.revision).toBe(2);
      expect(reviewedPage.sceneV2?.frames.sponge.layerOrder).toEqual(["silhouette", "details"]);
    } finally {
      view.unmount();
    }
  });

  it("renders runtime/model menus and TTS voice-playback toggle in the Home composer and allows muted voice input without TTS", async () => {
    speechState.autoSpeak = true;
    speechState.toggleAutoSpeak.mockClear();
    const view = mount("ink");
    try {
      await act(flushMicrotasks);
      expect(view.host.querySelector(".ink-composer-card textarea")).not.toBeNull();
      expect(view.host.querySelector(".ink-composer-models .runtime-menu-test")).not.toBeNull();
      const ttsToggle = view.host.querySelector<HTMLButtonElement>('button.ink-tts-toggle[role="switch"]');
      expect(ttsToggle).not.toBeNull();
      expect(ttsToggle?.getAttribute("aria-checked")).toBe("true");
      expect(ttsToggle?.textContent).toContain("播报");

      act(() => ttsToggle!.click());
      expect(speechState.toggleAutoSpeak).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
    }

    // When autoSpeak is OFF and TTS synthesis is unavailable, voice input (ASR) stays usable
    speechState.autoSpeak = false;
    speechState.capabilities = {
      transcription: { enabled: true },
      synthesis: { enabled: false }
    };
    const mutedView = mount("ink");
    try {
      await act(flushMicrotasks);
      const ttsToggle = mutedView.host.querySelector<HTMLButtonElement>('button.ink-tts-toggle[role="switch"]');
      expect(ttsToggle?.getAttribute("aria-checked")).toBe("false");
      expect(ttsToggle?.textContent).toContain("静音");
      const micBtn = mutedView.host.querySelector<HTMLButtonElement>(".ink-dock .ink-mic");
      expect(micBtn?.disabled).toBe(false);
    } finally {
      mutedView.unmount();
      speechState.autoSpeak = true;
      speechState.capabilities = { transcription: { enabled: true }, synthesis: { enabled: true } };
    }
  });

  it("switches active whiteboard page on external select_page even when revision is unchanged and renders handoff banner in-flow above .ink-scene", async () => {
    const view = mount("ink");
    try {
      await act(flushMicrotasks);

      const pageA = applyCanvasOp(
        createEmptySceneV2({ id: "page-arch", title: "多 Agent 协作网关架构图", style: "ink" }),
        {
          op: "diagram",
          nodes: [{ id: "user", kind: "box", label: "User", world: { x: 28, y: 150, width: 220, height: 80 } }],
          edges: [],
          groups: [],
          plots: [],
          emphases: []
        }
      );
      const pageB = applyCanvasOp(
        createEmptySceneV2({ id: "page-plot", title: "sin(x) 相位差对比", style: "ink" }),
        {
          op: "diagram",
          nodes: [{ id: "note", kind: "box", label: "Phase", world: { x: 28, y: 28, width: 220, height: 80 } }],
          edges: [],
          groups: [],
          plots: [],
          emphases: []
        }
      );

      act(() => {
        window.dispatchEvent(
          new CustomEvent("inkvoice-canvas-commit", {
            detail: { boardId: "board-1", deskRevision: 1, activePageId: pageA.id, scene: pageA, action: "diagram" }
          })
        );
      });
      await act(flushMicrotasks);
      expect(view.host.querySelector(".ink-page-title")?.textContent).toContain("多 Agent 协作网关架构图");

      act(() => {
        window.dispatchEvent(
          new CustomEvent("inkvoice-canvas-commit", {
            detail: { boardId: "board-1", deskRevision: 2, activePageId: pageB.id, scene: pageB, action: "new_page" }
          })
        );
      });
      await act(flushMicrotasks);
      expect(view.host.querySelector(".ink-page-title")?.textContent).toContain("sin(x) 相位差对比");

      // MCP canvas_board(action="select_page") switches back to pageA with unchanged scene.revision!
      act(() => {
        window.dispatchEvent(
          new CustomEvent("inkvoice-canvas-commit", {
            detail: { boardId: "board-1", deskRevision: 3, activePageId: pageA.id, scene: pageA, action: "select_page" }
          })
        );
      });
      await act(flushMicrotasks);
      expect(view.host.querySelector(".ink-page-title")?.textContent).toContain("多 Agent 协作网关架构图");

      // Handoff banner renders in-flow before .ink-scene and toggles .has-handoff-banner on <main>
      act(() => {
        window.dispatchEvent(
          new CustomEvent("inkvoice-canvas-handoff", {
            detail: { kind: "requested", requestId: "handoff-1", boardId: "board-1", prompt: "请圈出需要拆分的模块" }
          })
        );
      });
      await act(flushMicrotasks);

      const main = view.host.querySelector("main.voice-home")!;
      const banner = main.querySelector(".iv-handoff-banner");
      const sceneEl = main.querySelector(".ink-scene");
      expect(main.classList.contains("has-handoff-banner")).toBe(true);
      expect(banner).not.toBeNull();
      expect(sceneEl).not.toBeNull();
      expect(banner!.parentElement).toBe(main);
      expect(banner!.nextElementSibling).toBe(sceneEl);

      act(() => {
        window.dispatchEvent(
          new CustomEvent("inkvoice-canvas-handoff", {
            detail: { kind: "resolved", requestId: "handoff-1", boardId: "board-1" }
          })
        );
      });
      await act(flushMicrotasks);
      expect(main.classList.contains("has-handoff-banner")).toBe(false);
      expect(main.querySelector(".iv-handoff-banner")).toBeNull();
    } finally {
      view.unmount();
    }
  });
});

async function flushMicrotasks() {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
}
