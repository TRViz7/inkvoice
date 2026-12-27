// SDK API contracts and default HTTP client for @inkvoice/sdk
import type { ReactNode } from "react";
import type {
  ConversationRuntimeMode,
  ConversationSession,
  ConversationTurn,
  ExplorerFilePreview,
  ExplorerTreeEntry,
  GatewayEvent,
  GlobalVoiceSessionInput,
  GlobalVoiceSessionPayload,
  LocalAsrStatus,
  ResetSessionContextInput,
  ResetSessionContextPayload,
  ResolveApprovalRequestInput,
  ResolveApprovalResult,
  RuntimeCapabilities,
  SessionMessagesPayload,
  SpeechCapabilities,
  SpeechServicesHealth,
  SpeechSettings,
  SpeechTranscriptionResult,
  SubmitBoardMessageInput,
  SubmitMessageResult,
  UpdateConversationSessionInput,
  VoiceFolio,
  WorkerWatch
} from "../shared/types.js";
import type { VoiceFrontlineResult } from "../shared/voiceTasks.js";
import type { CanvasDeskV2, CanvasSceneV2, CanvasStyle, CanvasUserPatch } from "../shared/canvasV2/types.js";
import type { VoiceTurnLatency } from "./voiceLatency.js";
import type { VoiceProactiveNotification } from "./voiceNotifications.js";
import type { UserInkMark } from "./voiceSkins/InkBoard.js";
import type { InkMaterial } from "./voiceSkins/InkMaterials.js";
import { encodeAudioBlobToWav16k } from "./audioWav.js";

export interface InkVoiceSpeechApi {
  speechCapabilities: () => Promise<SpeechCapabilities>;
  speechHealth: () => Promise<SpeechServicesHealth>;
  speechSettings: () => Promise<SpeechSettings>;
  updateSpeechSettings: (input: SpeechSettings) => Promise<SpeechSettings>;
  localAsrStatus?: () => Promise<LocalAsrStatus>;
  installLocalAsr?: (options?: { enableAfterInstall?: boolean }) => Promise<LocalAsrStatus>;
  cancelLocalAsrInstall?: () => Promise<LocalAsrStatus>;
  uninstallLocalAsr?: () => Promise<LocalAsrStatus>;
  transcribeAudio: (audio: Blob, signal?: AbortSignal) => Promise<SpeechTranscriptionResult>;
  synthesizeSpeech: (text: string, signal?: AbortSignal) => Promise<Blob>;
  synthesizeSpeechStream: (
    text: string,
    signal?: AbortSignal
  ) => Promise<{ body: ReadableStream<Uint8Array>; sampleRate: number }>;
  checkVoiceTurn: (
    input: { modelId: string; text: string; history: { role: string; text: string }[]; silenceMs: number },
    signal: AbortSignal
  ) => Promise<{ decision: "end" | "wait" | "unsure" | "thinking" | "fallback" }>;
}

export interface InkVoiceWhiteboardApi extends InkVoiceSpeechApi {
  getInkDesk: (
    boardId: string,
    current?: { topic: number; revision: number }
  ) => Promise<{ topic: number; revision: number; payload: string | null }>;
  saveInkDesk: (boardId: string, topic: number, revision: number, payload: string) => Promise<{ revision: number }>;
  getCanvasDeskV2?: (
    boardId: string
  ) => Promise<{ topic: number; revision: number; desk: CanvasDeskV2 }>;
  patchCanvasV2?: (input: {
    boardId: string;
    pageId?: string;
    patch?: CanvasUserPatch;
    setActivePageId?: string | null;
    deletePageId?: string;
    createPage?: { title?: string; style?: CanvasStyle };
  }) => Promise<{ deskRevision: number; desk: CanvasDeskV2; scene: CanvasSceneV2 | null }>;
  sendCanvasSnapshot?: (input: {
    requestId: string;
    boardId: string;
    pageId?: string;
    pngDataUrl?: string;
    svg?: string;
    selectedIds?: string[];
    userMarks?: unknown[];
  }) => Promise<{ ok: boolean; delivered: boolean }>;
  getPendingCanvasHandoff?: (
    boardId: string
  ) => Promise<{
    handoff: { requestId: string; boardId: string; prompt: string; createdAt: string; expiresAt: string } | null;
  }>;
  submitCanvasHandoff?: (
    requestId: string,
    input: {
      status: "submitted" | "cancelled";
      note?: string;
      pngDataUrl?: string;
      svg?: string;
      selectedIds?: string[];
      userMarks?: unknown[];
    }
  ) => Promise<{ ok: boolean }>;
  getLatestVoiceWhiteboard: (
    boardId: string
  ) => Promise<{ folio: (VoiceFolio & { inkCallId: string }) | null }>;
  reportInkLatency: (sample: VoiceTurnLatency) => Promise<unknown>;
  sendInkReview: (callId: string, image?: string, issues?: string[], thumbnail?: string) => Promise<unknown>;
  getVoiceSession: (input?: GlobalVoiceSessionInput) => Promise<GlobalVoiceSessionPayload>;
  sessionMessages: (
    sessionId: string,
    input?: number | { beforeSeq?: number | null; limit?: number }
  ) => Promise<SessionMessagesPayload>;
  updateSession: (sessionId: string, input: UpdateConversationSessionInput) => Promise<ConversationSession>;
  submitBoardMessage: (input: SubmitBoardMessageInput) => Promise<SubmitMessageResult>;
  streamSession: (
    sessionId: string,
    afterSeq: number,
    handler: (event: GatewayEvent) => void,
    onError?: (event: Event) => void,
    onOpen?: (event: Event) => void
  ) => () => void;
  steerVoiceTurn: (turnId: string, sessionId: string, message: string) => Promise<{ accepted: boolean }>;
  cancelTurn: (turnId: string) => Promise<ConversationTurn>;
  resetSessionContext: (
    sessionId: string,
    input?: ResetSessionContextInput
  ) => Promise<ResetSessionContextPayload>;
  voiceFrontline: (
    input: {
      message: string;
      locale?: "zh" | "en";
      modelId?: string;
      activeTurnId?: string;
      mainTask: {
        active: boolean;
        userPrompt?: string;
        assistantPartial?: string;
        status?: string;
        whiteboardTitle?: string;
        whiteboardSummary?: string;
        queuedPrompts?: string[];
        tasks?: Array<{ id: string; parts: string[] }>;
      };
      frontlineHistory?: Array<{ role: "user" | "assistant"; text: string }>;
      recentMainContext?: Array<{ role: "user" | "assistant"; text: string }>;
    },
    signal?: AbortSignal
  ) => Promise<VoiceFrontlineResult>;
  getRuntimeCapabilities: (
    mode: ConversationRuntimeMode,
    options?: { boardId?: string; refresh?: boolean }
  ) => Promise<RuntimeCapabilities>;
  resolveApproval: (
    approvalId: string,
    input: ResolveApprovalRequestInput
  ) => Promise<ResolveApprovalResult>;
  explorerTree?: (
    boardId: string,
    options?: { path?: string; cardId?: string | null; showHidden?: boolean },
    signal?: AbortSignal
  ) => Promise<ExplorerTreeEntry[]>;
  explorerSearch?: (
    boardId: string,
    options: { q: string; cardId?: string | null; showHidden?: boolean; limit?: number; includeGitStatus?: boolean },
    signal?: AbortSignal
  ) => Promise<ExplorerTreeEntry[]>;
  explorerFile?: (
    boardId: string,
    path: string,
    cardId?: string | null,
    signal?: AbortSignal
  ) => Promise<ExplorerFilePreview>;
  saveExplorerFile?: (
    boardId: string,
    input: { path: string; content: string; cardId?: string | null; expectedMtimeMs?: number | null; force?: boolean }
  ) => Promise<ExplorerFilePreview>;
  createExplorerFile?: (
    boardId: string,
    input: { path: string; content: string; cardId?: string | null; overwrite?: boolean }
  ) => Promise<ExplorerFilePreview>;
}

export interface VoiceHomeCardDocEntry {
  cardId: string;
  cardTitle: string;
  document: {
    id: string;
    kind: "url" | "file" | "workspace";
    name: string;
    path?: string;
    url?: string;
    mimeType?: string;
    size?: number;
  };
}

export interface VoiceHomeCardDocumentsExtension {
  entries: VoiceHomeCardDocEntry[];
  readCardDocumentText: (documentId: string, signal?: AbortSignal) => Promise<string>;
  updateCardDocumentContent: (
    cardId: string,
    documentId: string,
    input: { content: string; expectedMtimeMs?: number | null; force?: boolean }
  ) => Promise<{ mtimeMs?: number | null }>;
  downloadUrl?: (documentId: string) => string;
}

export interface VoiceHomeHostExtension {
  /** Custom top-left brand element provided by a host application. */
  brandSlot?: ReactNode;
  /** Optional full settings button callback (used by standalone InkVoice -> /settings). */
  onOpenFullSettings?: () => void;
  /** Optional label for the full settings button. */
  fullSettingsLabel?: string;
  /** Optional assistant display name in history drawer (defaults to "InkVoice"). */
  assistantName?: string;
  /** Optional base-path transformer for asset URLs (e.g., host preview mode). */
  withAssetBasePath?: (path: string) => string;
  /** Optional host task/card conversion & linked-document editing capabilities. */
  cards?: {
    savingCard: boolean;
    savedCardFolioId: string | null;
    clearSavedCard: (folioId?: string) => void;
    saveFolioAsCard: (folio: VoiceFolio, material: InkMaterial, marks: UserInkMark[]) => Promise<void>;
    cardDocuments?: VoiceHomeCardDocumentsExtension;
  };
  /** Optional host background worker watch & proactive follow capabilities. */
  workerFollow?: {
    enabled: boolean;
    busy: boolean;
    watches: WorkerWatch[];
    onToggle: (nextEnabled: boolean, ensureVoiceSession: () => Promise<void>) => void;
    onWatchAction: (
      workerWatchId: string,
      action: "prompt" | "handle" | "dismiss" | "release_to_background"
    ) => Promise<{ result?: SubmitMessageResult | null }>;
    /** Called when VoiceHomePage creates/switches the active voice session so host can watch it. */
    onSessionIdChange?: (sessionId: string | null) => void;
  };
}

export interface CreateInkVoiceApiOptions {
  withBasePath?: (path: string) => string;
  isReadOnlyPreview?: () => boolean;
  onReadOnlyNotice?: (message: string) => void;
}

export function createInkVoiceApi(options: CreateInkVoiceApiOptions = {}): InkVoiceWhiteboardApi {
  const resolvePath = options.withBasePath ?? ((path: string) => path);

  async function responseError(response: Response) {
    const body = (await response.json().catch(() => ({}))) as {
      error?: string;
      message?: string;
      previewMode?: boolean;
      readOnly?: boolean;
    };
    const message = body.message ?? body.error ?? `HTTP ${response.status}`;
    if (response.status === 409 && (body.readOnly || body.previewMode)) {
      options.onReadOnlyNotice?.(message);
    }
    return new Error(message);
  }

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers);
    if (init?.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const response = await fetch(resolvePath(path), { ...init, headers });
    if (!response.ok) throw await responseError(response);
    return response.json() as Promise<T>;
  }

  let prefersWavForTranscription = false;

  return {
    async speechCapabilities() {
      const caps = await request<SpeechCapabilities>("/api/audio/status");
      prefersWavForTranscription = Boolean(caps.transcription.prefersWav || caps.transcription.provider === "local");
      return caps;
    },
    speechHealth() {
      return request<SpeechServicesHealth>("/api/audio/health");
    },
    localAsrStatus() {
      return request<LocalAsrStatus>("/api/audio/local-asr/status");
    },
    installLocalAsr(options?: { enableAfterInstall?: boolean }) {
      return request<LocalAsrStatus>("/api/audio/local-asr/install", {
        method: "POST",
        body: JSON.stringify(options ?? { enableAfterInstall: true })
      });
    },
    cancelLocalAsrInstall() {
      return request<LocalAsrStatus>("/api/audio/local-asr/cancel", {
        method: "POST",
        body: "{}"
      });
    },
    uninstallLocalAsr() {
      return request<LocalAsrStatus>("/api/audio/local-asr", {
        method: "DELETE"
      });
    },
    speechSettings() {
      return request<SpeechSettings>("/api/audio/settings");
    },
    async updateSpeechSettings(input: SpeechSettings) {
      const saved = await request<SpeechSettings>("/api/audio/settings", {
        method: "PUT",
        body: JSON.stringify(input)
      });
      prefersWavForTranscription = saved.transcription.provider === "local";
      return saved;
    },
    reportInkLatency(sample: VoiceTurnLatency) {
      const { turnId, source, modelResponseMs, firstDrawActionMs, firstStrokeMs, serverFirstDrawMs } = sample;
      return request("/api/audio/ink-latency", {
        method: "POST",
        body: JSON.stringify({
          turnId,
          source,
          modelResponseMs,
          firstDrawActionMs,
          firstStrokeMs,
          serverFirstDrawMs
        })
      });
    },
    sendInkReview(callId: string, image?: string, issues?: string[], thumbnail?: string) {
      return request("/api/audio/ink-review", {
        method: "POST",
        body: JSON.stringify({ callId, image, issues, thumbnail })
      });
    },
    checkVoiceTurn(input, signal) {
      return request<{ decision: "end" | "wait" | "unsure" | "thinking" | "fallback" }>("/api/audio/turn-check", {
        method: "POST",
        body: JSON.stringify(input),
        signal
      });
    },
    async transcribeAudio(audio: Blob, signal?: AbortSignal) {
      const payload = prefersWavForTranscription ? await encodeAudioBlobToWav16k(audio) : audio;
      const response = await fetch(resolvePath("/api/audio/transcriptions"), {
        method: "POST",
        headers: { "Content-Type": payload.type || "audio/webm" },
        body: payload,
        signal
      });
      if (!response.ok) throw await responseError(response);
      return response.json() as Promise<SpeechTranscriptionResult>;
    },
    async synthesizeSpeech(text: string, signal?: AbortSignal) {
      const response = await fetch(resolvePath("/api/audio/speech"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal
      });
      if (!response.ok) throw await responseError(response);
      return response.blob();
    },
    async synthesizeSpeechStream(text: string, signal?: AbortSignal) {
      const response = await fetch(resolvePath("/api/audio/speech/stream"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal
      });
      if (!response.ok) throw await responseError(response);
      if (!response.body) throw new Error("Speech stream is unavailable.");
      return { body: response.body, sampleRate: Number(response.headers.get("X-Sample-Rate") ?? 22050) };
    },
    getInkDesk(boardId: string, current?: { topic: number; revision: number }) {
      const params = new URLSearchParams({ boardId });
      if (current) params.set("known", `${current.topic}:${current.revision}`);
      return request<{ topic: number; revision: number; payload: string | null }>(`/api/voice/desk?${params}`);
    },
    saveInkDesk(boardId: string, topic: number, revision: number, payload: string) {
      const body = JSON.stringify({ boardId, topic, revision, payload });
      return request<{ revision: number }>("/api/voice/desk", {
        method: "PUT",
        body,
        keepalive: body.length < 16000
      });
    },
    getCanvasDeskV2(boardId: string) {
      const params = new URLSearchParams({ boardId });
      return request<{ topic: number; revision: number; desk: CanvasDeskV2 }>(`/api/whiteboard/v2/desk?${params}`);
    },
    patchCanvasV2(input: {
      boardId: string;
      pageId?: string;
      patch?: CanvasUserPatch;
      setActivePageId?: string | null;
      deletePageId?: string;
      createPage?: { title?: string; style?: CanvasStyle };
    }) {
      return request<{ deskRevision: number; desk: CanvasDeskV2; scene: CanvasSceneV2 | null }>(
        "/api/whiteboard/v2/patch",
        {
          method: "POST",
          body: JSON.stringify(input)
        }
      );
    },
    sendCanvasSnapshot(input: {
      requestId: string;
      boardId: string;
      pageId?: string;
      pngDataUrl?: string;
      svg?: string;
      selectedIds?: string[];
      userMarks?: unknown[];
    }) {
      return request<{ ok: boolean; delivered: boolean }>("/api/whiteboard/v2/snapshot", {
        method: "POST",
        body: JSON.stringify(input)
      });
    },
    getPendingCanvasHandoff(boardId: string) {
      const params = new URLSearchParams({ boardId });
      return request<{
        handoff: { requestId: string; boardId: string; prompt: string; createdAt: string; expiresAt: string } | null;
      }>(`/api/whiteboard/v2/handoff?${params}`);
    },
    submitCanvasHandoff(
      requestId: string,
      input: {
        status: "submitted" | "cancelled";
        note?: string;
        pngDataUrl?: string;
        svg?: string;
        selectedIds?: string[];
        userMarks?: unknown[];
      }
    ) {
      return request<{ ok: boolean }>(`/api/whiteboard/v2/handoff/${encodeURIComponent(requestId)}`, {
        method: "POST",
        body: JSON.stringify(input)
      });
    },
    getLatestVoiceWhiteboard(boardId: string) {
      return request<{ folio: (VoiceFolio & { inkCallId: string }) | null }>(
        `/api/voice/whiteboard?boardId=${encodeURIComponent(boardId)}`
      );
    },
    getVoiceSession(input: GlobalVoiceSessionInput = {}) {
      if (options.isReadOnlyPreview?.()) {
        const params = new URLSearchParams();
        if (input.boardId) params.set("boardId", input.boardId);
        if (input.agentId) params.set("agentId", input.agentId);
        if (input.runtimeMode) params.set("runtimeMode", input.runtimeMode);
        const query = params.toString();
        return request<GlobalVoiceSessionPayload>(`/api/voice/session${query ? `?${query}` : ""}`);
      }
      return request<GlobalVoiceSessionPayload>("/api/voice/session", {
        method: "POST",
        body: JSON.stringify(input)
      });
    },
    sessionMessages(sessionId: string, input: number | { limit?: number; beforeSeq?: number | null } = 50) {
      const limit = typeof input === "number" ? input : input.limit ?? 50;
      const beforeSeq = typeof input === "number" ? null : input.beforeSeq ?? null;
      const params = new URLSearchParams();
      params.set("limit", String(limit));
      if (beforeSeq) params.set("beforeSeq", String(beforeSeq));
      return request<SessionMessagesPayload>(`/api/sessions/${encodeURIComponent(sessionId)}/messages?${params.toString()}`);
    },
    updateSession(sessionId: string, input: UpdateConversationSessionInput) {
      return request<ConversationSession>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: "PATCH",
        body: JSON.stringify(input)
      });
    },
    submitBoardMessage(input: SubmitBoardMessageInput) {
      const path = input.sessionId
        ? `/api/sessions/${encodeURIComponent(input.sessionId)}/messages`
        : `/api/boards/${encodeURIComponent(input.boardId)}/messages`;
      return request<SubmitMessageResult>(path, {
        method: "POST",
        body: JSON.stringify({
          boardId: input.boardId,
          message: input.message,
          agentId: input.agentId,
          modelId: input.modelId,
          thinkingEffort: input.thinkingEffort,
          runtimeOptions: input.runtimeOptions,
          mode: input.mode,
          taskExecutionMode: input.taskExecutionMode,
          approvalMode: input.approvalMode,
          skipPermissionPrompts: input.skipPermissionPrompts,
          runtimeMode: input.runtimeMode,
          responseMode: input.responseMode,
          inkMode: input.inkMode,
          inkContext: input.inkContext,
          inkReferenceImage: input.inkReferenceImage,
          voiceDiscussion: input.voiceDiscussion,
          inkBaseCallId: input.inkBaseCallId,
          references: input.references
        })
      });
    },
    streamSession(sessionId, afterSeq, handler, onError, onOpen) {
      const params = new URLSearchParams();
      if (afterSeq > 0) params.set("afterSeq", String(afterSeq));
      const source = new EventSource(
        resolvePath(`/api/sessions/${encodeURIComponent(sessionId)}/stream${params.toString() ? `?${params.toString()}` : ""}`)
      );
      const handle = (event: MessageEvent<string>) => {
        handler(JSON.parse(event.data) as GatewayEvent);
      };
      source.addEventListener("transcript.event", handle as EventListener);
      source.addEventListener("voice.folio.preview", handle as EventListener);
      source.addEventListener("voice.canvas.preview", handle as EventListener);
      source.addEventListener("voice.canvas.commit", handle as EventListener);
      if (onOpen) source.onopen = onOpen;
      if (onError) source.onerror = onError;
      return () => source.close();
    },
    steerVoiceTurn(turnId: string, sessionId: string, message: string) {
      return request<{ accepted: boolean }>(`/api/voice/turns/${encodeURIComponent(turnId)}/steer`, {
        method: "POST",
        body: JSON.stringify({ sessionId, message })
      });
    },
    cancelTurn(turnId: string) {
      return request<ConversationTurn>(`/api/turns/${encodeURIComponent(turnId)}/cancel`, {
        method: "POST"
      });
    },
    resetSessionContext(sessionId: string, input: ResetSessionContextInput = {}) {
      return request<ResetSessionContextPayload>(`/api/sessions/${encodeURIComponent(sessionId)}/context-reset`, {
        method: "POST",
        body: JSON.stringify(input)
      });
    },
    voiceFrontline(input, signal) {
      return request<VoiceFrontlineResult>("/api/voice/frontline", {
        method: "POST",
        body: JSON.stringify(input),
        signal
      });
    },
    getRuntimeCapabilities(mode: ConversationRuntimeMode, opts?: { boardId?: string; refresh?: boolean }) {
      const params = new URLSearchParams();
      if (opts?.boardId) params.set("boardId", opts.boardId);
      if (opts?.refresh) params.set("refresh", "1");
      const query = params.toString();
      return request<RuntimeCapabilities>(`/api/runtimes/${mode}/capabilities${query ? `?${query}` : ""}`);
    },
    resolveApproval(approvalId: string, input: ResolveApprovalRequestInput) {
      return request<ResolveApprovalResult>(`/api/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: "POST",
        body: JSON.stringify(input)
      });
    }
  };
}

let activeInkVoiceApi: InkVoiceWhiteboardApi = createInkVoiceApi();

export function getInkVoiceApi(): InkVoiceWhiteboardApi {
  return activeInkVoiceApi;
}

export function configureInkVoiceApi(next: InkVoiceWhiteboardApi): void {
  activeInkVoiceApi = next;
}
