import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { nanoid } from "nanoid";
import { normalizeTaskExecutionMode } from "../shared/taskExecutionPolicy.js";
import { isReopenInkCommand, mergeUpdatedFolio, normalizeVoiceFolioPayload, resolveFolioEdit, type VoiceFolio } from "../shared/voiceFolio.js";
import type {
  Agent,
  AgentSummary,
  AgentModelConfig,
  AgentToolCall,
  ApprovalRequest,
  ApprovalRequestStatus,
  BackgroundAgentSettings,
  BackgroundEvent,
  BackgroundEventPriority,
  BackgroundEventScope,
  BackgroundEventSource,
  BackgroundEventStatus,
  BackgroundResponseMode,
  Board,
  BoardExecutionSettings,
  BootstrapPayload,
  CardSuspensionKind,
  InboxItemOrigin,
  ConversationCliRuntimeMode,
  ConversationCliRuntimeSession,
  ConversationMessage,
  ConversationRuntimeMode,
  ConversationSession,
  ConversationSessionEntrypoint,
  ConversationSessionPurpose,
  ConversationSessionStatus,
  ConversationTurn,
  ConversationTurnUsage,
  CreateAgentInput,
  CreateConversationSessionInput,
  GlobalVoiceSessionInput,
  GlobalVoiceSessionPayload,
  MessagePart,
  ModelThinkingEffort,
  PromptLocale,
  PromptSettings,
  UpdatePromptSettingsInput,
  RecentConversationSession,
  SessionCliRuntimeSessions,
  SessionRuntimePreferences,
  TaskExecutionMode,
  InkVoiceToolName,
  RunStatus,
  Skill,
  SessionMessagesPayload,
  SpeechSettings,
  ToolCallStatus,
  TranscriptEvent,
  TranscriptEventInput,
  UpdateAgentInput,
  UpdateBoardInput,
  UserNotificationKind
} from "../shared/types.js";
import { MAIN_AGENT_ONLY_TOOL_IDS } from "../shared/tools.js";
import { hasPromptStyle, isBuiltinDefaultMainAgentPrompt, normalizePromptSettings } from "./prompts/index.js";
import {
  configuredModelToAgentModel,
  editableConfig,
  getBackgroundAgentRuntimeConfig,
  getDefaultConfiguredModel,
  getMainAgentRuntimeConfig,
  getVoiceAgentRuntimeConfig,
  normalizeConfig,
  publicConfig,
  resolveConfiguredModel,
  type InternalInkVoiceConfig
} from "./config.js";

type Db = Database.Database;

const DATA_DIR = process.env.INKVOICE_DATA_DIR?.trim() || join(process.cwd(), ".inkvoice");
const DB_PATH = join(DATA_DIR, "inkvoice.db");
const SCHEMA_VERSION = "agent-simplified-v1";
const PRODUCT_MAIN_AGENT_NAME = "InkVoice Main Agent";
const PRODUCT_MAIN_AGENT_DESCRIPTION = "Global main agent for voice-first whiteboard discussion and drawing.";
const MODEL_CONFIG_KEY = "model-config";
const SPEECH_SETTINGS_KEY = "speech-settings";
const BACKGROUND_AGENT_SETTINGS_KEY = "background-agent-settings";
const PROMPT_SETTINGS_KEY = "prompt-settings";
export const BACKGROUND_GATEWAY_RESTART_ERROR = "Interrupted by gateway restart.";
/** Rows per page in the Event Center inbox. */
export const EVENT_CENTER_PAGE_SIZE = 100;
/**
 * How long an approval request stays actionable. This is the single clock that bounds a background
 * run parked in awaiting_approval — the run's own hard timeout deliberately excludes parked time,
 * so without this TTL such a run would wait forever.
 */
export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_BACKGROUND_AGENT_SETTINGS: BackgroundAgentSettings = {
  enabled: true,
  approvalMode: "ask",
  wakeIntervalMs: 60_000,
  maxConcurrentRuns: 3,
  runTimeoutMs: 30 * 60_000,
  runHardTimeoutMs: 4 * 60 * 60_000
};
const MODEL_THINKING_EFFORTS: ModelThinkingEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const CONVERSATION_RUNTIME_MODES: ConversationRuntimeMode[] = ["inkvoice", "pi", "codex", "agy", "claude"];
const CONVERSATION_SESSION_PURPOSES: ConversationSessionPurpose[] = ["chat", "card_task", "background_event"];
const CONVERSATION_SESSION_ENTRYPOINTS: ConversationSessionEntrypoint[] = ["conversation", "voice", "background_agent"];
const BACKGROUND_EVENT_SCOPES: BackgroundEventScope[] = ["workspace", "board", "card", "worker", "mention", "approval"];
const BACKGROUND_EVENT_SOURCES: BackgroundEventSource[] = ["system", "user", "worker", "timer", "webhook"];
const BACKGROUND_EVENT_PRIORITIES: BackgroundEventPriority[] = ["low", "normal", "high"];
const BACKGROUND_EVENT_STATUSES: BackgroundEventStatus[] = [
  "pending",
  "processing",
  "foreground_pending",
  "foreground_processing",
  "awaiting_user",
  "awaiting_approval",
  "done",
  "ignored",
  "deferred",
  "failed",
  "muted"
];
const BACKGROUND_RESPONSE_MODES: BackgroundResponseMode[] = ["observe", "suggest", "auto"];
const PROJECTABLE_TRANSCRIPT_EVENT_SQL =
  "(type != 'worker_run_event' OR COALESCE(json_extract(payload_json, '$.item.metadata.assistantMessageEvent.type'), '') != 'toolcall_delta')";

export const PRODUCT_MAIN_AGENT_PROMPT = [
  "You are InkVoice's voice-first whiteboard agent.",
  "Use tools to draw and update whiteboards (canvas_draw, canvas_diagram, canvas_edit, canvas_board), present structured briefing cards (folio_present), inspect workspace context, and search the web (research_web_search).",
  "Use the ask_user tool (agent.ask_user) when work needs a user decision or information before it can continue.",
  "Before any tool call, emit a brief user-visible message explaining what you are about to inspect or change.",
  "Do not make a tool call the first visible assistant action unless the user explicitly asks for no narration.",
  "The runtime displays only text you emit; do not rely on runtime-generated status text.",
  "Keep visible output concise and action-oriented."
].join("\n");

export const DEFAULT_AGENT_TOOLS: InkVoiceToolName[] = [
  "board.list_boards",
  "board.get_board",
  "agent.ask_user",
  "research.web_search",
  "folio.present",
  "canvas.draw",
  "canvas.diagram",
  "canvas.edit",
  "canvas.board"
];

function ensureDataDir(path = DATA_DIR) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function nowIso() {
  return new Date().toISOString();
}

function json<T>(value: T): string {
  return JSON.stringify(value);
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type StoredSpeechSettings = Omit<
  SpeechSettings,
  "autoSpeak" | "wakeWords" | "endConversationWords" | "longFormTriggerWords" | "longFormFinishWords"
> & {
  autoSpeak?: boolean;
  wakeWord?: string;
  wakeWords?: string[];
  endConversationWords?: string[];
  longFormTriggerWords?: string[];
  longFormFinishWords?: string[];
  autoSubmitOnSilence?: boolean;
};

function isStoredSpeechSettings(value: unknown): value is StoredSpeechSettings {
  if (!isRecord(value) || !isRecord(value.transcription) || !isRecord(value.synthesis)) return false;
  const hasWakeWords = Array.isArray(value.wakeWords) && value.wakeWords.length > 0 && value.wakeWords.every((item) => typeof item === "string");
  if (!hasWakeWords && typeof value.wakeWord !== "string") return false;
  if (
    (value.synthesis.provider !== "off" &&
      value.synthesis.provider !== "edgetts" &&
      value.synthesis.provider !== "openai" &&
      value.synthesis.provider !== "azure" &&
      value.synthesis.provider !== "sherpaonnx" &&
      value.synthesis.provider !== "cosyvoice" &&
      value.synthesis.provider !== "kittentts" &&
      value.synthesis.provider !== "minimax") ||
    !isRecord(value.synthesis.cosyvoice) ||
    !isRecord(value.synthesis.minimax)
  ) {
    return false;
  }
  return typeof value.transcription.model === "string" && typeof value.synthesis.cosyvoice.speaker === "string" && typeof value.synthesis.minimax.model === "string";
}

function normalizeThinkingEffort(value: unknown): ModelThinkingEffort | null {
  return typeof value === "string" && MODEL_THINKING_EFFORTS.includes(value as ModelThinkingEffort) ? (value as ModelThinkingEffort) : null;
}

function normalizeRuntimeMode(value: unknown): ConversationRuntimeMode {
  return typeof value === "string" && CONVERSATION_RUNTIME_MODES.includes(value as ConversationRuntimeMode) ? (value as ConversationRuntimeMode) : "inkvoice";
}

function normalizeSessionPurpose(value: unknown): ConversationSessionPurpose {
  return typeof value === "string" && CONVERSATION_SESSION_PURPOSES.includes(value as ConversationSessionPurpose) ? (value as ConversationSessionPurpose) : "chat";
}

function normalizeSessionEntrypoint(value: unknown): ConversationSessionEntrypoint {
  return typeof value === "string" && CONVERSATION_SESSION_ENTRYPOINTS.includes(value as ConversationSessionEntrypoint)
    ? (value as ConversationSessionEntrypoint)
    : "conversation";
}

function defaultSessionEntrypoint(input: { entrypoint?: unknown; purpose?: unknown; createdBy?: unknown }) {
  if (input.entrypoint !== undefined) return normalizeSessionEntrypoint(input.entrypoint);
  if (input.purpose === "background_event" || input.createdBy === "background_agent") return "background_agent";
  return "conversation";
}

function normalizeSessionCreatedBy(value: unknown): "user" | "system" | "background_agent" {
  return value === "system" || value === "background_agent" ? value : "user";
}

function normalizeBackgroundEventScope(value: unknown): BackgroundEventScope {
  return typeof value === "string" && BACKGROUND_EVENT_SCOPES.includes(value as BackgroundEventScope) ? (value as BackgroundEventScope) : "workspace";
}

function normalizeBackgroundEventSource(value: unknown): BackgroundEventSource {
  return typeof value === "string" && BACKGROUND_EVENT_SOURCES.includes(value as BackgroundEventSource) ? (value as BackgroundEventSource) : "system";
}

function normalizeBackgroundEventPriority(value: unknown): BackgroundEventPriority {
  return typeof value === "string" && BACKGROUND_EVENT_PRIORITIES.includes(value as BackgroundEventPriority) ? (value as BackgroundEventPriority) : "normal";
}

function normalizeBackgroundEventStatus(value: unknown): BackgroundEventStatus {
  return typeof value === "string" && BACKGROUND_EVENT_STATUSES.includes(value as BackgroundEventStatus) ? (value as BackgroundEventStatus) : "pending";
}

function normalizeBackgroundResponseMode(value: unknown): BackgroundResponseMode {
  return typeof value === "string" && BACKGROUND_RESPONSE_MODES.includes(value as BackgroundResponseMode) ? (value as BackgroundResponseMode) : "observe";
}

function normalizeTokenCount(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function normalizeTurnUsage(value: unknown): ConversationTurnUsage | null {
  const parsed = typeof value === "string" ? parseJson<Record<string, unknown> | null>(value, null) : value;
  if (!isRecord(parsed)) return null;
  const inputTokens = normalizeTokenCount(parsed.inputTokens);
  const outputTokens = normalizeTokenCount(parsed.outputTokens);
  const totalTokens = normalizeTokenCount(parsed.totalTokens);
  return inputTokens == null || outputTokens == null || totalTokens == null ? null : { inputTokens, outputTokens, totalTokens };
}

function assertAgentCanOwnTools(isProductMainAgent: boolean, toolIds: string[]) {
  if (isProductMainAgent) return;
  const restricted = toolIds.filter((toolId) => MAIN_AGENT_ONLY_TOOL_IDS.has(toolId as InkVoiceToolName));
  if (restricted.length > 0) throw new Error(`${restricted.join(", ")} can only be owned by the main agent.`);
}

const DEFAULT_BOARD_EXECUTION: BoardExecutionSettings = {
  readyDispatchMode: "agent",
  defaultWorker: null,
  defaultExecution: { mode: "agent" },
  workerPresets: [],
  workerConcurrency: 1,
  workspaceIsolation: "shared"
};

function normalizeBoardDefaultWorker(raw: unknown): BoardExecutionSettings["defaultWorker"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const runtime = candidate.runtime === "codex" || candidate.runtime === "agy" || candidate.runtime === "pi"
    ? candidate.runtime
    : null;
  if (!runtime) return null;
  const presetId = typeof candidate.presetId === "string" && candidate.presetId.trim() ? candidate.presetId.trim() : undefined;
  const modelId = typeof candidate.modelId === "string" && candidate.modelId.trim() ? candidate.modelId.trim() : undefined;
  const thinkingEffort = typeof candidate.thinkingEffort === "string" && candidate.thinkingEffort.trim() ? candidate.thinkingEffort.trim() : undefined;
  const reviewMode = candidate.reviewMode === "manual" || candidate.reviewMode === "agent_review" ? candidate.reviewMode : undefined;
  const skipPermissionPrompts = typeof candidate.skipPermissionPrompts === "boolean" ? candidate.skipPermissionPrompts : undefined;
  return {
    runtime,
    ...(presetId ? { presetId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(thinkingEffort ? { thinkingEffort } : {}),
    ...(reviewMode ? { reviewMode } : {}),
    ...(skipPermissionPrompts !== undefined ? { skipPermissionPrompts } : {})
  };
}

export function normalizeBoardExecutionSettings(raw: unknown, fallback: BoardExecutionSettings = DEFAULT_BOARD_EXECUTION): BoardExecutionSettings {
  const parsed = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<BoardExecutionSettings>) : {};
  const hasNewFields = "readyDispatchMode" in parsed || "defaultWorker" in parsed;

  let readyDispatchMode: NonNullable<BoardExecutionSettings["readyDispatchMode"]>;
  let defaultWorker: BoardExecutionSettings["defaultWorker"];
  let defaultExecution: BoardExecutionSettings["defaultExecution"];
  let defaultToolWorker: BoardExecutionSettings["defaultToolWorker"];

  if (hasNewFields) {
    // Case 1: New orthogonal format is authoritative; derive legacy fields for backwards compatibility.
    readyDispatchMode = parsed.readyDispatchMode === "direct_worker"
      ? "direct_worker"
      : parsed.readyDispatchMode === "agent"
        ? "agent"
        : (fallback.readyDispatchMode ?? (fallback.defaultExecution.mode === "worker" ? "direct_worker" : "agent"));
    defaultWorker = "defaultWorker" in parsed
      ? normalizeBoardDefaultWorker(parsed.defaultWorker)
      : (fallback.defaultWorker ?? null);
    defaultExecution = readyDispatchMode === "direct_worker"
      ? (defaultWorker
          ? { mode: "worker", ...defaultWorker }
          : { mode: "worker", runtime: "codex" })
      : { mode: "agent" };
    defaultToolWorker = defaultWorker
      ? {
          runtime: defaultWorker.runtime,
          ...(defaultWorker.presetId ? { presetId: defaultWorker.presetId } : {}),
          ...(defaultWorker.modelId ? { modelId: defaultWorker.modelId } : {}),
          ...(defaultWorker.thinkingEffort ? { thinkingEffort: defaultWorker.thinkingEffort } : {})
        }
      : undefined;
  } else if (parsed.defaultExecution?.mode === "worker") {
    // Case 2: Legacy format with defaultExecution.mode === "worker".
    readyDispatchMode = "direct_worker";
    defaultWorker = normalizeBoardDefaultWorker(parsed.defaultExecution);
    defaultExecution = parsed.defaultExecution;
    defaultToolWorker = parsed.defaultToolWorker
      ? {
          runtime: parsed.defaultToolWorker.runtime,
          ...(parsed.defaultToolWorker.presetId ? { presetId: parsed.defaultToolWorker.presetId } : {}),
          ...(parsed.defaultToolWorker.modelId ? { modelId: parsed.defaultToolWorker.modelId } : {}),
          ...(parsed.defaultToolWorker.thinkingEffort ? { thinkingEffort: parsed.defaultToolWorker.thinkingEffort } : {})
        }
      : defaultWorker
        ? {
            runtime: defaultWorker.runtime,
            ...(defaultWorker.presetId ? { presetId: defaultWorker.presetId } : {}),
            ...(defaultWorker.modelId ? { modelId: defaultWorker.modelId } : {}),
            ...(defaultWorker.thinkingEffort ? { thinkingEffort: defaultWorker.thinkingEffort } : {})
          }
        : undefined;
  } else if (parsed.defaultToolWorker) {
    // Case 3: Legacy format with defaultExecution.mode === "agent" and explicit defaultToolWorker.
    readyDispatchMode = "agent";
    defaultWorker = normalizeBoardDefaultWorker(parsed.defaultToolWorker);
    defaultExecution = parsed.defaultExecution ?? { mode: "agent" };
    defaultToolWorker = {
      runtime: parsed.defaultToolWorker.runtime,
      ...(parsed.defaultToolWorker.presetId ? { presetId: parsed.defaultToolWorker.presetId } : {}),
      ...(parsed.defaultToolWorker.modelId ? { modelId: parsed.defaultToolWorker.modelId } : {}),
      ...(parsed.defaultToolWorker.thinkingEffort ? { thinkingEffort: parsed.defaultToolWorker.thinkingEffort } : {})
    };
  } else {
    // Case 4: Empty or fresh board settings -> follow global defaultWorker, readyDispatchMode = "agent".
    readyDispatchMode = fallback.readyDispatchMode ?? (fallback.defaultExecution.mode === "worker" ? "direct_worker" : "agent");
    defaultWorker = fallback.defaultWorker ?? null;
    defaultExecution = parsed.defaultExecution ?? fallback.defaultExecution;
    defaultToolWorker = fallback.defaultToolWorker;
  }

  const worktreeBaseBranch = typeof parsed.worktreeBaseBranch === "string" && parsed.worktreeBaseBranch.trim()
    ? parsed.worktreeBaseBranch.trim()
    : undefined;
  return {
    readyDispatchMode,
    defaultWorker,
    defaultExecution,
    ...(defaultToolWorker ? { defaultToolWorker } : {}),
    workerPresets: Array.isArray(parsed.workerPresets) ? parsed.workerPresets : fallback.workerPresets,
    workerConcurrency: typeof parsed.workerConcurrency === "number" ? parsed.workerConcurrency : fallback.workerConcurrency,
    workspaceIsolation: parsed.workspaceIsolation === "worktree" ? "worktree" : (parsed.workspaceIsolation === "shared" ? "shared" : (fallback.workspaceIsolation ?? "shared")),
    ...(worktreeBaseBranch ? { worktreeBaseBranch } : {}),
    ...(parsed.workspaceContext !== undefined ? { workspaceContext: parsed.workspaceContext } : (fallback.workspaceContext ? { workspaceContext: fallback.workspaceContext } : {}))
  };
}

function mapBoard(row: any): Board {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    workingDirectory: row.working_directory ?? "",
    executionSettings: normalizeBoardExecutionSettings(parseJson(row.execution_settings_json, DEFAULT_BOARD_EXECUTION)),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapAgent(row: any): Agent {
  return {
    ...parseJson(row.appearance_json, {}),
    id: row.id,
    boardId: row.board_id ?? null,
    isProductMain: Boolean(row.is_product_main),
    name: row.name,
    description: row.description,
    model: parseJson(row.model_json, { id: null, provider: "", model: "", fallbackModels: [] }),
    skillIds: parseJson<string[]>(row.skill_ids_json, []),
    toolIds: parseJson<string[]>(row.tool_ids_json, []) as InkVoiceToolName[],
    permissions: parseJson(row.permissions_json, { approvalRequiredTools: [] }),
    systemPrompt: row.system_prompt,
    outputContract: row.output_contract,
    createdAt: row.created_at
  };
}

function mapAgentSummary(row: any, config: InternalInkVoiceConfig): AgentSummary {
  const model = parseJson<AgentModelConfig>(row.model_json, { id: null, provider: "", model: "", fallbackModels: [] });
  return {
    ...parseJson(row.appearance_json, {}),
    id: row.id,
    boardId: row.board_id ?? null,
    isProductMain: Boolean(row.is_product_main),
    name: row.name,
    description: row.description,
    model: configuredModelToAgentModel(resolveConfiguredModel(model, config))
  };
}

function mapSkill(row: any): Skill {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    category: row.category,
    instructions: row.instructions,
    inputSchema: row.input_schema,
    outputSchema: row.output_schema,
    toolIds: parseJson<string[]>(row.tool_ids_json, []),
    riskLevel: row.risk_level,
    isBuiltin: Boolean(row.is_builtin),
    progressConfig: parseJson<Record<string, unknown> | null>(row.progress_config_json, null),
    createdAt: row.created_at
  };
}

function mapSession(row: any): ConversationSession {
  const preferences = parseJson<SessionRuntimePreferences | null>(row.runtime_preferences_json, null);
  const runtimeSessions = parseJson<SessionCliRuntimeSessions | null>(row.runtime_sessions_json, null);
  return {
    id: row.id,
    boardId: row.board_id,
    agentId: row.agent_id,
    cardId: row.card_id ?? null,
    purpose: normalizeSessionPurpose(row.purpose),
    entrypoint: normalizeSessionEntrypoint(row.entrypoint),
    createdBy: normalizeSessionCreatedBy(row.created_by),
    title: row.title,
    status: row.status,
    runtimeMode: normalizeRuntimeMode(row.runtime_mode),
    taskExecutionMode: normalizeTaskExecutionMode(row.task_execution_mode),
    preferredModelId: row.preferred_model_id ?? null,
    thinkingEffort: normalizeThinkingEffort(row.thinking_effort),
    runtimePreferences: preferences && typeof preferences === "object" && !Array.isArray(preferences) ? preferences : {},
    runtimeSessions: runtimeSessions && typeof runtimeSessions === "object" && !Array.isArray(runtimeSessions) ? runtimeSessions : {},
    sessionKey: typeof row.session_key === "string" && row.session_key.trim() ? row.session_key.trim() : null,
    contextBoundarySeq: typeof row.context_boundary_seq === "number" && Number.isFinite(row.context_boundary_seq) ? row.context_boundary_seq : 0,
    contextResetAt: typeof row.context_reset_at === "string" && row.context_reset_at.trim() ? row.context_reset_at : null,
    contextSummary: typeof row.context_summary === "string" && row.context_summary.trim() ? row.context_summary : null,
    contextSummaryUpdatedAt: typeof row.context_summary_updated_at === "string" && row.context_summary_updated_at.trim() ? row.context_summary_updated_at : null,
    contextSummaryThroughSeq: typeof row.context_summary_through_seq === "number" && Number.isFinite(row.context_summary_through_seq) ? row.context_summary_through_seq : 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function resolveSuspensionKind(type: string, status: BackgroundEventStatus, payload: Record<string, unknown>): CardSuspensionKind | null {
  const raw = payload.suspensionKind;
  if (raw === "question" || raw === "paused_agent" || raw === "cancelled_worker") return raw;
  if (type === "user.input.requested" && status === "awaiting_user") return "question";
  return null;
}

function mapBackgroundEvent(row: any): BackgroundEvent {
  const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
  const status = normalizeBackgroundEventStatus(row.status);
  return {
    id: row.id,
    type: row.type,
    scope: normalizeBackgroundEventScope(row.scope),
    source: normalizeBackgroundEventSource(row.source),
    boardId: row.board_id ?? null,
    cardId: row.card_id ?? null,
    workerRunId: row.worker_run_id ?? null,
    mentionId: row.mention_id ?? null,
    approvalId: row.approval_id ?? null,
    routeId: row.route_id ?? null,
    assignedAgentId: row.assigned_agent_id ?? null,
    responseMode: normalizeBackgroundResponseMode(row.response_mode),
    title: row.title,
    body: row.body,
    payload,
    priority: normalizeBackgroundEventPriority(row.priority),
    status,
    dedupeKey: row.dedupe_key ?? null,
    availableAt: row.available_at,
    attempts: row.attempts,
    occurrenceCount: row.occurrence_count,
    handledByRunId: row.handled_by_run_id ?? null,
    sessionId: row.session_id ?? null,
    turnId: row.turn_id ?? null,
    statusNote: row.status_note ?? null,
    suspensionKind: resolveSuspensionKind(row.type, status, payload),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapTurn(row: any): ConversationTurn {
  return {
    id: row.id,
    sessionId: row.session_id,
    boardId: row.board_id,
    agentId: row.agent_id,
    userMessageId: row.user_message_id,
    status: row.status,
    mode: row.mode,
    startedAt: row.started_at,
    completedAt: row.completed_at ?? null,
    error: row.error ?? null,
    usage: normalizeTurnUsage(row.usage_json)
  };
}

function mapTranscriptEvent(row: any): TranscriptEvent {
  const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
  return {
    ...payload,
    id: row.id,
    seq: row.seq,
    sessionId: row.session_id,
    turnId: row.turn_id,
    boardId: row.board_id,
    type: row.type,
    createdAt: row.created_at
  } as TranscriptEvent;
}

function mapToolCall(row: any): AgentToolCall {
  return {
    id: row.id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    boardId: row.board_id,
    cardId: row.card_id ?? null,
    agentId: row.agent_id ?? null,
    name: row.name,
    input: parseJson<Record<string, unknown>>(row.input_json, {}),
    status: row.status,
    output: parseJson<Record<string, unknown> | null>(row.output_json, null),
    error: row.error ?? null,
    createdAt: row.created_at,
    completedAt: row.completed_at ?? null
  };
}

function mapApproval(row: any): ApprovalRequest {
  return {
    id: row.id,
    cardId: row.card_id ?? null,
    sessionId: row.session_id,
    turnId: row.turn_id,
    boardId: row.board_id,
    agentId: row.agent_id ?? null,
    toolCallId: row.tool_call_id,
    title: row.title,
    body: row.body,
    status: row.status,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? null,
    expiresAt: row.expires_at ?? null
  };
}

export interface CreateUserNotificationInput {
  userId?: string;
  kind: UserNotificationKind;
  dedupeKey: string;
  boardId: string;
  boardName?: string | null;
  sessionId?: string | null;
  sessionTitle?: string | null;
  turnId?: string | null;
  cardId?: string | null;
  cardTitle?: string | null;
  workerRunId?: string | null;
  title: string;
  summary?: string | null;
  createdAt?: string;
}

export class InkVoiceStore {
  private db: Db;
  private readonly dbPath: string;
  private readonly dataDir: string;
  private readOnlyMode = false;
  private appendTranscriptEventTx: (input: TranscriptEventInput) => TranscriptEvent;

  constructor(dbPath = DB_PATH) {
    this.dbPath = dbPath;
    this.dataDir = dirname(dbPath);
    ensureDataDir(this.dataDir);
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.initializeSchema();
    this.ensureBoardWorkingDirectorySchema();
    this.ensureConversationMetadataSchema();
    this.ensureAgentRunStateSchema();
    this.ensureSkillSchema();
    this.ensureBackgroundEventSchema();
    // An approval without an expiry can outlive its turn forever; backfill the default TTL.
    this.db.exec(
      `UPDATE approval_requests
       SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+${DEFAULT_APPROVAL_TTL_MS / 1000} seconds')
       WHERE expires_at IS NULL AND status = 'pending'`
    );
    this.db.exec("DELETE FROM background_events WHERE response_mode = 'observe' AND status IN ('done', 'muted')");
    this.ensureQueryIndexes();
    this.ensureProductMainAgentSchema();
    this.ensureModelConfig();
    this.ensureBackgroundAgentSettings();
    this.appendTranscriptEventTx = this.db.transaction((input: TranscriptEventInput) => {
      const id = nanoid();
      const now = nowIso();
      const seqRow = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) + 1 as next FROM transcript_events WHERE session_id = ?")
        .get(input.sessionId) as { next: number };
      const payload = transcriptPayload(input);
      const payloadJson = json(payload);
      this.db
        .prepare(
          "INSERT INTO transcript_events (id, seq, session_id, turn_id, board_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run(id, seqRow.next, input.sessionId, input.turnId, input.boardId, input.type, payloadJson, now);
      this.db.prepare("UPDATE conversation_sessions SET updated_at = ? WHERE id = ?").run(now, input.sessionId);
      return this.getTranscriptEvent(id) as TranscriptEvent;
    });
    this.ensureBootstrapData();
    this.ensureProductMainAgent();
  }

  private initializeSchema() {
    const version = this.currentSchemaVersion();
    if (version !== SCHEMA_VERSION) {
      this.resetSchema();
    }
  }

  private currentSchemaVersion() {
    const table = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'")
      .get() as { name: string } | undefined;
    if (!table) return null;
    const row = this.db.prepare("SELECT value FROM schema_meta WHERE key = ?").get("version") as { value: string } | undefined;
    return row?.value ?? null;
  }

  private ensureAgentRunStateSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_run_states (
        turn_id TEXT PRIMARY KEY,
        state_json TEXT NOT NULL,
        projected_item_count INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(turn_id) REFERENCES conversation_turns(id) ON DELETE CASCADE
      );
    `);
  }

  private ensureConversationMetadataSchema() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS voice_ink_desks (
      board_id TEXT PRIMARY KEY REFERENCES boards(id) ON DELETE CASCADE,
      topic INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      payload TEXT NOT NULL
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS desk_documents (
      id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_desk_documents_board_updated ON desk_documents(board_id, updated_at DESC)`);
    this.ensureColumn("conversation_sessions", "runtime_mode", "TEXT NOT NULL DEFAULT 'inkvoice'");
    this.ensureColumn("conversation_sessions", "task_execution_mode", "TEXT NOT NULL DEFAULT 'auto'");
    this.ensureColumn("conversation_sessions", "preferred_model_id", "TEXT");
    this.ensureColumn("conversation_sessions", "thinking_effort", "TEXT");
    this.ensureColumn("conversation_sessions", "runtime_preferences_json", "TEXT");
    this.ensureColumn("conversation_sessions", "runtime_sessions_json", "TEXT");
    this.ensureColumn("conversation_sessions", "card_id", "TEXT");
    this.ensureColumn("conversation_sessions", "purpose", "TEXT NOT NULL DEFAULT 'chat'");
    this.ensureColumn("conversation_sessions", "entrypoint", "TEXT NOT NULL DEFAULT 'conversation'");
    this.ensureColumn("conversation_sessions", "created_by", "TEXT NOT NULL DEFAULT 'user'");
    this.ensureColumn("conversation_sessions", "session_key", "TEXT");
    this.ensureColumn("conversation_sessions", "context_boundary_seq", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("conversation_sessions", "context_reset_at", "TEXT");
    this.ensureColumn("conversation_sessions", "context_summary", "TEXT");
    this.ensureColumn("conversation_sessions", "context_summary_updated_at", "TEXT");
    this.ensureColumn("conversation_sessions", "context_summary_through_seq", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("conversation_turns", "usage_json", "TEXT");
    this.db.exec("UPDATE conversation_sessions SET entrypoint = 'background_agent' WHERE purpose = 'background_event' AND entrypoint = 'conversation'");
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_unique_session_key ON conversation_sessions(session_key) WHERE session_key IS NOT NULL AND status != 'archived'"
    );
  }

  private ensureBoardWorkingDirectorySchema() {
    this.ensureColumn("boards", "working_directory", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("boards", "execution_settings_json", "TEXT");
  }

  private ensureProductMainAgentSchema() {
    this.ensureColumn("agents", "appearance_json", "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn("agents", "is_product_main", "INTEGER NOT NULL DEFAULT 0");

    const flagged = this.db
      .prepare("SELECT id FROM agents WHERE is_product_main = 1 ORDER BY created_at ASC")
      .all() as Array<{ id: string }>;
    const keepFlaggedId = flagged[0]?.id ?? null;
    if (keepFlaggedId) {
      this.db.prepare("UPDATE agents SET is_product_main = 0 WHERE is_product_main = 1 AND id <> ?").run(keepFlaggedId);
    } else {
      const candidate = this.db
        .prepare(
          `SELECT id FROM agents
           WHERE board_id IS NULL
             AND (name = ? OR description = ? OR system_prompt = ?)
           ORDER BY created_at ASC
           LIMIT 1`
        )
        .get(PRODUCT_MAIN_AGENT_NAME, PRODUCT_MAIN_AGENT_DESCRIPTION, PRODUCT_MAIN_AGENT_PROMPT) as { id: string } | undefined;
      if (candidate) this.db.prepare("UPDATE agents SET is_product_main = 1 WHERE id = ?").run(candidate.id);
    }

    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_product_main_unique ON agents(is_product_main) WHERE is_product_main = 1");

    // Refresh legacy built-in product main agent prompts that still hardcode `codex_worker` / `worker.codex_start`.
    const mainRow = this.db
      .prepare("SELECT id, system_prompt FROM agents WHERE is_product_main = 1 LIMIT 1")
      .get() as { id: string; system_prompt: string } | undefined;
    if (
      mainRow &&
      isBuiltinDefaultMainAgentPrompt(mainRow.system_prompt, [PRODUCT_MAIN_AGENT_PROMPT]) &&
      (mainRow.system_prompt.includes("codex_worker") || mainRow.system_prompt.includes("worker.codex_start"))
    ) {
      this.db
        .prepare("UPDATE agents SET system_prompt = ? WHERE id = ?")
        .run(PRODUCT_MAIN_AGENT_PROMPT, mainRow.id);
    }
  }

  getDataDir() {
    return this.dataDir;
  }

  getDbPath() {
    return this.dbPath;
  }

  private ensureSkillSchema() {
    this.ensureColumn("skills", "is_builtin", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("skills", "progress_config_json", "TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_skills_builtin ON skills(is_builtin, created_at)");
  }

  private ensureBackgroundEventSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS background_events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        scope TEXT NOT NULL,
        source TEXT NOT NULL,
        board_id TEXT,
        card_id TEXT,
        worker_run_id TEXT,
        mention_id TEXT,
        approval_id TEXT,
        route_id TEXT,
        assigned_agent_id TEXT,
        response_mode TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        priority TEXT NOT NULL,
        status TEXT NOT NULL,
        dedupe_key TEXT,
        available_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        occurrence_count INTEGER NOT NULL DEFAULT 1,
        handled_by_run_id TEXT,
        session_id TEXT,
        turn_id TEXT,
        status_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(board_id) REFERENCES boards(id) ON DELETE CASCADE,
        FOREIGN KEY(approval_id) REFERENCES approval_requests(id) ON DELETE SET NULL,
        FOREIGN KEY(assigned_agent_id) REFERENCES agents(id) ON DELETE SET NULL,
        FOREIGN KEY(session_id) REFERENCES conversation_sessions(id) ON DELETE SET NULL,
        FOREIGN KEY(turn_id) REFERENCES conversation_turns(id) ON DELETE SET NULL
      );

      CREATE INDEX IF NOT EXISTS idx_background_events_status_available ON background_events(status, available_at, priority, created_at);
      CREATE INDEX IF NOT EXISTS idx_background_events_board_created ON background_events(board_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_background_events_card_created ON background_events(card_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_background_events_worker ON background_events(worker_run_id);
      CREATE INDEX IF NOT EXISTS idx_background_events_dedupe ON background_events(dedupe_key, status);
      CREATE INDEX IF NOT EXISTS idx_sessions_card_purpose ON conversation_sessions(card_id, purpose, updated_at);
    `);
  }

  private ensureQueryIndexes() {
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_board_updated ON conversation_sessions(board_id, updated_at, created_at);
      CREATE INDEX IF NOT EXISTS idx_turns_session_started ON conversation_turns(session_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_turns_board_started ON conversation_turns(board_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_transcript_events_session_turn_seq ON transcript_events(session_id, turn_id, seq);
      CREATE INDEX IF NOT EXISTS idx_approvals_session_created ON approval_requests(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_approvals_status_created ON approval_requests(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_card_created ON tool_calls(card_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_transcript_events_turn_type_seq ON transcript_events(turn_id, type, seq);
    `);
  }

  private ensureModelConfig() {
    const row = this.db.prepare("SELECT value FROM schema_meta WHERE key = ?").get(MODEL_CONFIG_KEY) as { value: string } | undefined;
    if (row?.value) return;
    this.db
      .prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)")
      .run(MODEL_CONFIG_KEY, json(normalizeConfig(null)));
  }

  private ensureBackgroundAgentSettings() {
    const row = this.db.prepare("SELECT value FROM schema_meta WHERE key = ?").get(BACKGROUND_AGENT_SETTINGS_KEY) as { value: string } | undefined;
    if (row?.value) return;
    this.db
      .prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)")
      .run(BACKGROUND_AGENT_SETTINGS_KEY, json(DEFAULT_BACKGROUND_AGENT_SETTINGS));
  }

  private ensureColumn(table: string, column: string, definition: string) {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (rows.some((row) => row.name === column)) return;
    this.db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
  }

  private resetSchema() {
    this.db.pragma("foreign_keys = OFF");
    this.db.exec(`
      DROP TABLE IF EXISTS board_events;
      DROP TABLE IF EXISTS conversation_runs;
      DROP TABLE IF EXISTS conversation_messages;
      DROP TABLE IF EXISTS permission_requests;
      DROP TABLE IF EXISTS runs;
      DROP TABLE IF EXISTS transcript_events;
      DROP TABLE IF EXISTS background_events;
      DROP TABLE IF EXISTS approval_requests;
      DROP TABLE IF EXISTS agent_threads;
      DROP TABLE IF EXISTS agent_run_states;
      DROP TABLE IF EXISTS tool_calls;
      DROP TABLE IF EXISTS voice_ink_desks;
      DROP TABLE IF EXISTS desk_documents;
      DROP TABLE IF EXISTS skills;
      DROP TABLE IF EXISTS agents;
      DROP TABLE IF EXISTS conversation_turns;
      DROP TABLE IF EXISTS conversation_sessions;
      DROP TABLE IF EXISTS boards;
      DROP TABLE IF EXISTS schema_meta;

      CREATE TABLE schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE boards (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        working_directory TEXT NOT NULL DEFAULT '',
        execution_settings_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        board_id TEXT,
        is_product_main INTEGER NOT NULL DEFAULT 0,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        model_json TEXT NOT NULL,
        skill_ids_json TEXT NOT NULL,
        tool_ids_json TEXT NOT NULL,
        permissions_json TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        output_contract TEXT NOT NULL,
        appearance_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        FOREIGN KEY(board_id) REFERENCES boards(id) ON DELETE CASCADE
      );

      CREATE TABLE skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        category TEXT NOT NULL,
        instructions TEXT NOT NULL,
        input_schema TEXT NOT NULL,
        output_schema TEXT NOT NULL,
        tool_ids_json TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        progress_config_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE conversation_sessions (
        id TEXT PRIMARY KEY,
        board_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        card_id TEXT,
        purpose TEXT NOT NULL DEFAULT 'chat',
        entrypoint TEXT NOT NULL DEFAULT 'conversation',
        created_by TEXT NOT NULL DEFAULT 'user',
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        runtime_mode TEXT NOT NULL DEFAULT 'inkvoice',
        task_execution_mode TEXT NOT NULL DEFAULT 'auto',
        preferred_model_id TEXT,
        thinking_effort TEXT,
        runtime_preferences_json TEXT,
        runtime_sessions_json TEXT,
        session_key TEXT,
        context_boundary_seq INTEGER NOT NULL DEFAULT 0,
        context_reset_at TEXT,
        context_summary TEXT,
        context_summary_updated_at TEXT,
        context_summary_through_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(board_id) REFERENCES boards(id) ON DELETE CASCADE,
        FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
      );

      CREATE TABLE conversation_turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        board_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        user_message_id TEXT NOT NULL,
        status TEXT NOT NULL,
        mode TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        error TEXT,
        usage_json TEXT,
        FOREIGN KEY(session_id) REFERENCES conversation_sessions(id) ON DELETE CASCADE,
        FOREIGN KEY(board_id) REFERENCES boards(id) ON DELETE CASCADE,
        FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
      );

      CREATE TABLE transcript_events (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        board_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(session_id, seq),
        FOREIGN KEY(session_id) REFERENCES conversation_sessions(id) ON DELETE CASCADE,
        FOREIGN KEY(turn_id) REFERENCES conversation_turns(id) ON DELETE CASCADE,
        FOREIGN KEY(board_id) REFERENCES boards(id) ON DELETE CASCADE
      );

      CREATE TABLE agent_run_states (
        turn_id TEXT PRIMARY KEY,
        state_json TEXT NOT NULL,
        projected_item_count INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(turn_id) REFERENCES conversation_turns(id) ON DELETE CASCADE
      );

      CREATE TABLE agent_threads (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_thread_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(session_id) REFERENCES conversation_sessions(id) ON DELETE CASCADE,
        FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
      );

      CREATE TABLE tool_calls (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        board_id TEXT NOT NULL,
        card_id TEXT,
        agent_id TEXT,
        name TEXT NOT NULL,
        input_json TEXT NOT NULL,
        status TEXT NOT NULL,
        output_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY(session_id) REFERENCES conversation_sessions(id) ON DELETE CASCADE,
        FOREIGN KEY(turn_id) REFERENCES conversation_turns(id) ON DELETE CASCADE,
        FOREIGN KEY(board_id) REFERENCES boards(id) ON DELETE CASCADE
      );

      CREATE TABLE approval_requests (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        board_id TEXT NOT NULL,
        agent_id TEXT,
        tool_call_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        expires_at TEXT,
        FOREIGN KEY(session_id) REFERENCES conversation_sessions(id) ON DELETE CASCADE,
        FOREIGN KEY(turn_id) REFERENCES conversation_turns(id) ON DELETE CASCADE,
        FOREIGN KEY(tool_call_id) REFERENCES tool_calls(id) ON DELETE CASCADE
      );

      CREATE TABLE background_events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        scope TEXT NOT NULL,
        source TEXT NOT NULL,
        board_id TEXT,
        card_id TEXT,
        worker_run_id TEXT,
        mention_id TEXT,
        approval_id TEXT,
        route_id TEXT,
        assigned_agent_id TEXT,
        response_mode TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        priority TEXT NOT NULL,
        status TEXT NOT NULL,
        dedupe_key TEXT,
        available_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        occurrence_count INTEGER NOT NULL DEFAULT 1,
        handled_by_run_id TEXT,
        session_id TEXT,
        turn_id TEXT,
        status_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(board_id) REFERENCES boards(id) ON DELETE CASCADE,
        FOREIGN KEY(approval_id) REFERENCES approval_requests(id) ON DELETE SET NULL,
        FOREIGN KEY(assigned_agent_id) REFERENCES agents(id) ON DELETE SET NULL,
        FOREIGN KEY(session_id) REFERENCES conversation_sessions(id) ON DELETE SET NULL,
        FOREIGN KEY(turn_id) REFERENCES conversation_turns(id) ON DELETE SET NULL
      );

      CREATE TABLE voice_ink_desks (
        board_id TEXT PRIMARY KEY REFERENCES boards(id) ON DELETE CASCADE,
        topic INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        payload TEXT NOT NULL
      );

      CREATE TABLE desk_documents (
        id TEXT PRIMARY KEY,
        board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO schema_meta (key, value) VALUES ('version', '${SCHEMA_VERSION}');
      CREATE INDEX idx_transcript_events_session_seq ON transcript_events(session_id, seq);
      CREATE INDEX idx_transcript_events_session_turn_seq ON transcript_events(session_id, turn_id, seq);
      CREATE INDEX idx_turns_session_status ON conversation_turns(session_id, status, started_at);
      CREATE INDEX idx_turns_session_started ON conversation_turns(session_id, started_at);
      CREATE INDEX idx_turns_board_started ON conversation_turns(board_id, started_at);
      CREATE INDEX idx_tool_calls_turn ON tool_calls(turn_id, created_at);
      CREATE INDEX idx_tool_calls_card_created ON tool_calls(card_id, created_at);
      CREATE INDEX idx_sessions_board_updated ON conversation_sessions(board_id, updated_at, created_at);
      CREATE INDEX idx_sessions_card_purpose ON conversation_sessions(card_id, purpose, updated_at);
      CREATE INDEX idx_approvals_session_created ON approval_requests(session_id, created_at);
      CREATE INDEX idx_approvals_status_created ON approval_requests(status, created_at);
      CREATE UNIQUE INDEX idx_agents_product_main_unique ON agents(is_product_main) WHERE is_product_main = 1;
      CREATE INDEX idx_skills_builtin ON skills(is_builtin, created_at);
      CREATE INDEX idx_background_events_status_available ON background_events(status, available_at, priority, created_at);
      CREATE INDEX idx_background_events_board_created ON background_events(board_id, created_at);
      CREATE INDEX idx_background_events_card_created ON background_events(card_id, created_at);
      CREATE INDEX idx_background_events_worker ON background_events(worker_run_id);
      CREATE INDEX idx_background_events_dedupe ON background_events(dedupe_key, status);
      CREATE INDEX idx_desk_documents_board_updated ON desk_documents(board_id, updated_at DESC);
    `);
    this.db.pragma("foreign_keys = ON");
  }

  private ensureBootstrapData() {
    const boardCount = this.db.prepare("SELECT COUNT(*) as count FROM boards").get() as { count: number };
    if (boardCount.count > 0) return;
    const boardId = nanoid();
    const now = nowIso();
    const defaultDir = process.env.INKVOICE_WORKSPACE_DIR?.trim() || "";
    this.db
      .prepare("INSERT INTO boards (id, name, description, working_directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(boardId, "Workspace", "InkVoice whiteboard workspace.", defaultDir, now, now);
  }

  private ensureProductMainAgent() {
    const existing = this.getProductMainAgent();
    if (existing) {
      if (!existing.isProductMain) this.db.prepare("UPDATE agents SET is_product_main = 1 WHERE id = ?").run(existing.id);
      if (existing.boardId !== null) this.db.prepare("UPDATE agents SET board_id = NULL WHERE id = ?").run(existing.id);
      return;
    }

    const id = nanoid();
    const now = nowIso();
    const model = configuredModelToAgentModel(getDefaultConfiguredModel(publicConfig(this.getInternalModelConfig())));
    this.db
      .prepare(
        "INSERT INTO agents (id, board_id, is_product_main, name, description, model_json, skill_ids_json, tool_ids_json, permissions_json, system_prompt, output_contract, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        id,
        null,
        1,
        PRODUCT_MAIN_AGENT_NAME,
        PRODUCT_MAIN_AGENT_DESCRIPTION,
        json(model),
        json([]),
        json(DEFAULT_AGENT_TOOLS),
        json({ approvalRequiredTools: [] }),
        PRODUCT_MAIN_AGENT_PROMPT,
        "Use InkVoice tools for whiteboard, documents, and search. Keep user-visible output concise.",
        now
      );
  }

  recoverExpiredApprovalTurns() {
    const now = nowIso();
    const rows = this.db
      .prepare("SELECT * FROM approval_requests WHERE status = ? AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY created_at ASC")
      .all("pending", now) as any[];
    for (const row of rows) {
      const approval = mapApproval(row);
      this.updateApprovalRequest(approval.id, "expired");
      this.appendTranscriptEvent({
        type: "approval_resolved",
        sessionId: approval.sessionId,
        turnId: approval.turnId,
        boardId: approval.boardId,
        approvalId: approval.id,
        decision: "expired"
      });
      const turn = this.getTurn(approval.turnId);
      if (turn?.status === "awaiting_approval") {
        this.transitionTurn(turn.id, "cancelled", "Approval expired.");
        this.appendTranscriptEvent({
          type: "turn_failed",
          sessionId: turn.sessionId,
          turnId: turn.id,
          boardId: turn.boardId,
          error: "Approval expired."
        });
      }
    }
    return rows.length;
  }

  getBoards(): Board[] {
    return this.db.prepare("SELECT * FROM boards ORDER BY created_at ASC").all().map(mapBoard);
  }

  getBoard(boardId?: string | null): Board | null {
    const row = boardId
      ? this.db.prepare("SELECT * FROM boards WHERE id = ?").get(boardId)
      : this.db.prepare("SELECT * FROM boards ORDER BY created_at ASC LIMIT 1").get();
    return row ? mapBoard(row) : null;
  }

  createBoard(name: string, description: string, _createDefaultColumns = true, workingDirectory = "", _defaultColumnKeys?: string[]) {
    const id = nanoid();
    const now = nowIso();
    this.db
      .prepare("INSERT INTO boards (id, name, description, working_directory, execution_settings_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, name, description, workingDirectory.trim(), json(DEFAULT_BOARD_EXECUTION), now, now);
    return this.getBoard(id);
  }

  updateBoard(boardId: string, patch: UpdateBoardInput) {
    const current = this.getBoard(boardId);
    if (!current) return null;
    const name = patch.name?.trim() || current.name;
    const description = patch.description === undefined ? current.description : patch.description;
    const workingDirectory = patch.workingDirectory === undefined ? current.workingDirectory : patch.workingDirectory.trim();
    const executionSettings = patch.executionSettings
      ? normalizeBoardExecutionSettings(patch.executionSettings, current.executionSettings)
      : current.executionSettings;
    this.db
      .prepare("UPDATE boards SET name = ?, description = ?, working_directory = ?, execution_settings_json = ?, updated_at = ? WHERE id = ?")
      .run(name, description, workingDirectory, json(executionSettings), nowIso(), boardId);
    return this.getBoard(boardId);
  }

  getAgents(boardId?: string | null): Agent[] {
    const stmt = boardId
      ? this.db.prepare("SELECT * FROM agents WHERE board_id = ? OR board_id IS NULL ORDER BY created_at ASC")
      : this.db.prepare("SELECT * FROM agents ORDER BY created_at ASC");
    return (boardId ? stmt.all(boardId) : stmt.all()).map(mapAgent).map((agent) => this.agentWithConfiguredModel(agent));
  }

  getAgentSummaries(boardId?: string | null): AgentSummary[] {
    const config = this.getInternalModelConfig();
    const stmt = boardId
      ? this.db.prepare("SELECT id, board_id, is_product_main, name, description, model_json, appearance_json FROM agents WHERE board_id = ? OR board_id IS NULL ORDER BY created_at ASC")
      : this.db.prepare("SELECT id, board_id, is_product_main, name, description, model_json, appearance_json FROM agents ORDER BY created_at ASC");
    return (boardId ? stmt.all(boardId) : stmt.all()).map((row) => mapAgentSummary(row, config));
  }

  getAgent(agentId: string): Agent | null {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(agentId);
    return row ? this.agentWithConfiguredModel(mapAgent(row)) : null;
  }

  getProductMainAgent(): Agent | null {
    const row =
      this.db.prepare("SELECT * FROM agents WHERE is_product_main = 1 ORDER BY created_at ASC LIMIT 1").get() ??
      this.db.prepare("SELECT * FROM agents WHERE board_id IS NULL AND name = ? ORDER BY created_at ASC LIMIT 1").get(PRODUCT_MAIN_AGENT_NAME);
    return row ? this.agentWithConfiguredModel(mapAgent(row)) : null;
  }

  private agentWithConfiguredModel(agent: Agent): Agent {
    return {
      ...agent,
      model: configuredModelToAgentModel(resolveConfiguredModel(agent.model, this.getInternalModelConfig()))
    };
  }

  updateAgent(agentId: string, patch: UpdateAgentInput) {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(agentId);
    if (!row) return null;
    const current = mapAgent(row);
    const productMainAgent = this.getProductMainAgent();
    const isProductMainAgent = current.isProductMain || productMainAgent?.id === current.id;
    const hasModelPatch = patch.modelId !== undefined;
    const next = {
      ...current,
      boardId: isProductMainAgent ? null : patch.boardId === undefined ? current.boardId : patch.boardId,
      name: patch.name ?? current.name,
      description: patch.description ?? current.description,
      model: hasModelPatch ? this.agentModelFromInput(patch, current.model) : current.model,
      skillIds: patch.skillIds ?? current.skillIds,
      toolIds: patch.toolIds ?? current.toolIds,
      permissions: patch.permissions ?? current.permissions,
      systemPrompt: patch.systemPrompt ?? current.systemPrompt,
      outputContract: patch.outputContract ?? current.outputContract
    };
    assertAgentCanOwnTools(isProductMainAgent, next.toolIds);
    this.db
      .prepare(
        `UPDATE agents SET
          board_id = ?,
          name = ?,
          description = ?,
          model_json = ?,
          skill_ids_json = ?,
          tool_ids_json = ?,
          permissions_json = ?,
          system_prompt = ?,
          output_contract = ?
        WHERE id = ?`
      )
      .run(
        next.boardId,
        next.name,
        next.description,
        json(next.model),
        json(next.skillIds),
        json(next.toolIds),
        json(next.permissions),
        next.systemPrompt,
        next.outputContract,
        agentId
      );
    this.db.prepare("UPDATE agents SET appearance_json = ? WHERE id = ?").run(json({
      avatarUrl: patch.avatarUrl ?? current.avatarUrl,
      icon: patch.icon ?? current.icon,
      themeColor: patch.themeColor ?? current.themeColor
    }), agentId);
    return this.getAgent(agentId);
  }

  private agentModelFromInput(input: Pick<CreateAgentInput | UpdateAgentInput, "modelId">, current?: AgentModelConfig): AgentModelConfig {
    const config = publicConfig(this.getInternalModelConfig());
    const models = config.models.providers.flatMap((provider) => provider.models);
    const requested = input.modelId ? models.find((model) => model.id === input.modelId) : null;
    if (requested) return configuredModelToAgentModel(requested);
    if (current) return current;
    return configuredModelToAgentModel(getDefaultConfiguredModel(config));
  }

  getSkills(): Skill[] {
    return this.db.prepare("SELECT * FROM skills ORDER BY created_at ASC").all().map(mapSkill);
  }

  countSkills(): number {
    const row = this.db.prepare("SELECT COUNT(*) as count FROM skills").get() as { count: number };
    return row.count;
  }

  getSessions(boardId: string): ConversationSession[] {
    return this.db
      .prepare("SELECT * FROM conversation_sessions WHERE board_id = ? AND purpose = ? AND status != ? ORDER BY updated_at DESC, created_at DESC")
      .all(boardId, "chat", "archived")
      .map(mapSession);
  }

  getAllSessions(): ConversationSession[] {
    return this.db.prepare("SELECT * FROM conversation_sessions ORDER BY updated_at DESC, created_at DESC").all().map(mapSession);
  }

  getSession(sessionId: string): ConversationSession | null {
    const row = this.db.prepare("SELECT * FROM conversation_sessions WHERE id = ?").get(sessionId);
    return row ? mapSession(row) : null;
  }

  deleteSession(sessionId: string) {
    const session = this.getSession(sessionId);
    if (!session) return null;
    const activeTurn = this.getActiveTurnForSession(session.id);
    if (activeTurn) throw new Error("Cannot delete a session while it has active conversation work.");
    this.db.prepare("DELETE FROM conversation_sessions WHERE id = ?").run(session.id);
    return session;
  }

  createSession(input: CreateConversationSessionInput) {
    const board = this.getBoard(input.boardId);
    if (!board) return null;
    const agent = input.agentId ? this.getAgent(input.agentId) : this.getProductMainAgent() ?? this.getAgents(board.id)[0] ?? null;
    if (!agent || (agent.boardId && agent.boardId !== board.id)) return null;
    const cardId = input.cardId ?? null;
    const id = nanoid();
    const now = nowIso();
    const title = (input.title?.trim() || "New session").slice(0, 96);
    const purpose = normalizeSessionPurpose(input.purpose);
    const createdBy = normalizeSessionCreatedBy(input.createdBy);
    const entrypoint = defaultSessionEntrypoint({ entrypoint: input.entrypoint, purpose, createdBy });
    const defaultRuntimeMode = purpose === "background_event"
      ? getBackgroundAgentRuntimeConfig(this.getInternalModelConfig()).mode
      : entrypoint === "voice"
        ? getVoiceAgentRuntimeConfig(this.getInternalModelConfig()).mode
        : getMainAgentRuntimeConfig(this.getInternalModelConfig()).mode;
    const runtimeMode = input.runtimeMode !== undefined ? normalizeRuntimeMode(input.runtimeMode) : defaultRuntimeMode;
    const taskExecutionMode = normalizeTaskExecutionMode(input.taskExecutionMode);
    this.db
      .prepare(
        "INSERT INTO conversation_sessions (id, board_id, agent_id, card_id, purpose, entrypoint, created_by, title, status, runtime_mode, task_execution_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(id, board.id, agent.id, cardId, purpose, entrypoint, createdBy, title, "active", runtimeMode, taskExecutionMode, now, now);
    return this.getSession(id);
  }

  updateSession(
    sessionId: string,
    patch: {
      boardId?: string;
      agentId?: string;
      title?: string;
      status?: ConversationSessionStatus;
      runtimeMode?: ConversationRuntimeMode;
      taskExecutionMode?: TaskExecutionMode;
      preferredModelId?: string | null;
      thinkingEffort?: ModelThinkingEffort | null;
      runtimePreferences?: SessionRuntimePreferences;
      runtimeSessions?: SessionCliRuntimeSessions;
    }
  ) {
    const current = this.getSession(sessionId);
    if (!current) return null;
    const nextBoardId = patch.boardId ?? current.boardId;
    if (patch.boardId && !this.getBoard(nextBoardId)) return null;
    let nextAgentId = patch.agentId ?? current.agentId;
    let agent = this.getAgent(nextAgentId);
    if (!agent || (agent.boardId && agent.boardId !== nextBoardId)) {
      if (patch.boardId && !patch.agentId) {
        agent = this.getProductMainAgent() ?? this.getAgents(nextBoardId)[0] ?? null;
        if (!agent) return null;
        nextAgentId = agent.id;
      } else {
        return null;
      }
    }
    const runtimeMode = patch.runtimeMode !== undefined ? normalizeRuntimeMode(patch.runtimeMode) : current.runtimeMode;
    const taskExecutionMode = patch.taskExecutionMode !== undefined
      ? normalizeTaskExecutionMode(patch.taskExecutionMode)
      : normalizeTaskExecutionMode(current.taskExecutionMode);
    const preferredModelId = patch.preferredModelId !== undefined ? patch.preferredModelId?.trim() || null : current.preferredModelId;
    const thinkingEffort = patch.thinkingEffort !== undefined ? normalizeThinkingEffort(patch.thinkingEffort) : current.thinkingEffort;
    this.db
      .prepare("UPDATE conversation_sessions SET board_id = ?, agent_id = ?, title = ?, status = ?, runtime_mode = ?, task_execution_mode = ?, preferred_model_id = ?, thinking_effort = ?, runtime_preferences_json = ?, runtime_sessions_json = ?, updated_at = ? WHERE id = ?")
      .run(
        nextBoardId,
        nextAgentId,
        patch.title?.trim() ? patch.title.trim().slice(0, 96) : current.title,
        patch.status ?? current.status,
        runtimeMode,
        taskExecutionMode,
        preferredModelId,
        thinkingEffort,
        json(patch.runtimePreferences ?? current.runtimePreferences ?? {}),
        json(patch.runtimeSessions ?? current.runtimeSessions ?? {}),
        nowIso(),
        sessionId
      );
    return this.getSession(sessionId);
  }

  saveSessionRuntimeSession(
    sessionId: string,
    mode: ConversationCliRuntimeMode,
    runtimeSession: ConversationCliRuntimeSession
  ): ConversationSession | null {
    const current = this.getSession(sessionId);
    if (!current) return null;
    const nextRuntimeSessions: SessionCliRuntimeSessions = {
      ...(current.runtimeSessions ?? {}),
      [mode]: runtimeSession
    };
    this.db
      .prepare("UPDATE conversation_sessions SET runtime_sessions_json = ?, updated_at = ? WHERE id = ?")
      .run(json(nextRuntimeSessions), nowIso(), sessionId);
    return this.getSession(sessionId);
  }

  getInterruptedConversationTurns(): ConversationTurn[] {
    return this.db
      .prepare(
        `SELECT t.*
         FROM conversation_turns t
         WHERE t.status IN ('queued', 'running', 'awaiting_approval')
         ORDER BY t.started_at ASC`
      )
      .all()
      .map(mapTurn);
  }

  updateSessionContextBoundary(
    sessionId: string,
    patch: {
      contextBoundarySeq: number;
      contextResetAt: string | null;
      contextSummary: string | null;
      contextSummaryUpdatedAt: string | null;
      contextSummaryThroughSeq: number;
    }
  ): ConversationSession | null {
    const current = this.getSession(sessionId);
    if (!current) return null;
    this.db
      .prepare(
        `UPDATE conversation_sessions
         SET context_boundary_seq = ?,
             context_reset_at = ?,
             context_summary = ?,
             context_summary_updated_at = ?,
             context_summary_through_seq = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        Math.max(0, Math.trunc(patch.contextBoundarySeq)),
        patch.contextResetAt,
        patch.contextSummary?.trim() ? patch.contextSummary.trim() : null,
        patch.contextSummaryUpdatedAt,
        Math.max(0, Math.trunc(patch.contextSummaryThroughSeq)),
        nowIso(),
        sessionId
      );
    return this.getSession(sessionId);
  }

  getGlobalVoiceSession(): ConversationSession | null {
    const row = this.db
      .prepare("SELECT * FROM conversation_sessions WHERE session_key = ? AND status != ? ORDER BY updated_at DESC LIMIT 1")
      .get("voice_home", "archived");
    return row ? mapSession(row) : null;
  }

  getInkDesk(boardId:string) {
    const session=this.getGlobalVoiceSession();
    const boundary=session && this.db.prepare(`SELECT MAX(seq) AS seq FROM transcript_events WHERE session_id=? AND type='context_boundary'
      AND json_extract(payload_json,'$.reason') IN ('manual','cross_day')`).get(session.id) as {seq:number|null}|null;
    const topic=boundary?.seq ?? 0;
    // The workspace owns the archive; a fresh conversation only clears its selection.
    const row = this.db.prepare('SELECT topic,revision,payload FROM voice_ink_desks WHERE board_id=?').get(boardId) as
      { topic: number; revision: number; payload: string } | undefined;
    const payload = row && row.topic !== topic
      ? (() => {
          const parsed = JSON.parse(row.payload) as Record<string, unknown>;
          return JSON.stringify(
            parsed.version === 2
              ? { ...parsed, activePageId: null }
              : { ...parsed, active: null }
          );
        })()
      : row?.payload ?? null;
    return { topic, revision: row?.revision ?? 0, payload };
  }

  saveInkDesk(boardId:string,topic:number,revision:number,payload:string) {
    const current=this.getInkDesk(boardId);
    if (current.topic!==topic || current.revision!==revision) return false;
    return this.db.prepare(`INSERT INTO voice_ink_desks (board_id,topic,revision,payload) VALUES(?,?,?,?)
      ON CONFLICT(board_id) DO UPDATE SET topic=excluded.topic, revision=excluded.revision, payload=excluded.payload
      WHERE voice_ink_desks.revision=excluded.revision-1`)
      .run(boardId,topic,revision+1,payload).changes===1;
  }

  saveInkDeskAuthoritative(boardId: string, payload: string): { topic: number; revision: number } {
    const current = this.getInkDesk(boardId);
    const nextRevision = current.revision + 1;
    this.db.prepare(`INSERT INTO voice_ink_desks (board_id,topic,revision,payload) VALUES(?,?,?,?)
      ON CONFLICT(board_id) DO UPDATE SET topic=excluded.topic, revision=excluded.revision, payload=excluded.payload`)
      .run(boardId, current.topic, nextRevision, payload);
    return { topic: current.topic, revision: nextRevision };
  }

  getLatestVoiceWhiteboard(boardId: string): (VoiceFolio & { inkCallId: string }) | null {
    const session = this.getGlobalVoiceSession();
    if (!session) return null;
    // A compacted conversation can still refer to a drawing from before the summary.
    const rows = this.db.prepare(`
      SELECT e.payload_json, e.created_at, e.id, e.turn_id, t.id AS callId,
        json_extract(u.payload_json, '$.text') AS message, json_extract(u.payload_json, '$.inkBaseCallId') AS baseCallId
      FROM transcript_events e
      JOIN tool_calls t ON t.id = json_extract(e.payload_json, '$.toolCallId') AND t.name = 'folio.present'
      LEFT JOIN transcript_events u ON u.turn_id = e.turn_id AND u.type = 'user_message'
      WHERE e.session_id = ? AND e.board_id = ? AND e.type = 'tool_call_done'
        AND e.seq > COALESCE((SELECT MAX(seq) FROM transcript_events WHERE session_id = ? AND type = 'context_boundary'
          AND json_extract(payload_json, '$.reason') IN ('manual', 'cross_day')), 0)
        AND json_extract(e.payload_json, '$.output.folio.kind') = 'whiteboard'
      ORDER BY e.seq DESC LIMIT 64
    `).iterate(session.id, boardId, session.id) as Iterable<{
      payload_json: string; created_at: string; id: string; turn_id: string;
      callId: string; message: string | null; baseCallId: string | null;
    }>;
    const edits: { page: VoiceFolio; message: string }[] = [];
    let latest: string | undefined;
    let parent: string | null = null;
    let turn: string | undefined;
    for (const row of rows) {
      // Older clients sometimes sent "open the last drawing" to the model. Skip the
      // entire accidental redraw (including auto-corrections), unless it was edited later.
      if (!latest && isReopenInkCommand(row.message ?? "")) continue;
      // Follow the actual tab the user edited, preserving multiple calls in one turn.
      if (turn !== row.turn_id && parent && parent !== row.callId) continue;
      const { output } = JSON.parse(row.payload_json);
      const { folio, mode } = normalizeVoiceFolioPayload({ ...output.folio, mode: output.mode }, { fallbackId: row.id, now: row.created_at });
      if (!folio) continue;
      latest ??= row.callId;
      turn = row.turn_id;
      parent = row.baseCallId;
      const page = resolveFolioEdit(folio, mode);
      if (page.ink?.operation !== "append") {
        const restored = edits.reduceRight((base, edit) => mergeUpdatedFolio(base, edit.page, edit.message), page);
        return { ...restored, inkCallId: latest };
      }
      edits.push({ page, message: row.message ?? "" });
    }
    return null;
  }

  pruneEmptyLegacyVoiceSessions(): number {
    const result = this.db
      .prepare(
        `DELETE FROM conversation_sessions
         WHERE session_key IS NULL
           AND entrypoint = 'voice'
           AND title = 'Voice home'
           AND purpose = 'chat'
           AND card_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM conversation_turns t WHERE t.session_id = conversation_sessions.id)
           AND NOT EXISTS (SELECT 1 FROM transcript_events te WHERE te.session_id = conversation_sessions.id)
           AND NOT EXISTS (SELECT 1 FROM approval_requests ar WHERE ar.session_id = conversation_sessions.id)
           AND NOT EXISTS (SELECT 1 FROM background_events be WHERE be.session_id = conversation_sessions.id)`
      )
      .run();
    return Number(result.changes ?? 0);
  }

  private getActiveTurnResumeInfo(
    sessionId: string,
    latestSeq: number
  ): { activeTurn: ConversationTurn | null; activeTurnAfterSeq: number | null } {
    const activeTurn = this.getActiveTurnForSession(sessionId);
    if (!activeTurn) return { activeTurn: null, activeTurnAfterSeq: null };
    const firstSeqRow = this.db
      .prepare("SELECT MIN(seq) AS seq FROM transcript_events WHERE session_id = ? AND turn_id = ?")
      .get(sessionId, activeTurn.id) as { seq: number | null } | undefined;
    const activeTurnAfterSeq =
      typeof firstSeqRow?.seq === "number" && firstSeqRow.seq > 0
        ? firstSeqRow.seq - 1
        : latestSeq;
    return { activeTurn, activeTurnAfterSeq };
  }

  getGlobalVoiceSessionReadOnly(): GlobalVoiceSessionPayload | null {
    let existing = this.getGlobalVoiceSession();
    if (!existing) {
      const legacyRow = this.db
        .prepare(
          `SELECT s.*
           FROM conversation_sessions s
           WHERE s.entrypoint = 'voice'
             AND s.purpose = 'chat'
             AND s.card_id IS NULL
             AND s.status != 'archived'
           ORDER BY
             EXISTS(SELECT 1 FROM transcript_events te WHERE te.session_id = s.id) DESC,
             s.updated_at DESC,
             s.created_at DESC
           LIMIT 1`
        )
        .get();
      if (legacyRow) {
        existing = mapSession(legacyRow);
      }
    }
    if (!existing) return null;
    const latestSeq = this.getLatestTranscriptSeq(existing.id);
    const boundarySeq = existing.contextBoundarySeq ?? 0;
    const turnCountRow = this.db
      .prepare("SELECT COUNT(DISTINCT turn_id) AS count FROM transcript_events WHERE session_id = ? AND seq > ? AND type = 'user_message'")
      .get(existing.id, boundarySeq) as { count: number };
    const resume = this.getActiveTurnResumeInfo(existing.id, latestSeq);
    return {
      session: existing,
      created: false,
      latestSeq,
      hasHistory: latestSeq > 0,
      turnCountSinceBoundary: Number(turnCountRow?.count ?? 0),
      activeTurn: resume.activeTurn,
      activeTurnAfterSeq: resume.activeTurnAfterSeq
    };
  }

  getOrCreateGlobalVoiceSession(input: GlobalVoiceSessionInput = {}): GlobalVoiceSessionPayload | null {
    if (this.readOnlyMode) {
      return this.getGlobalVoiceSessionReadOnly();
    }
    const resolveTx = this.db.transaction((params: GlobalVoiceSessionInput): { session: ConversationSession; created: boolean } | null => {
      const requestedBoard = params.boardId ? this.getBoard(params.boardId) : null;
      const fallbackBoard = requestedBoard ?? this.getBoards()[0] ?? null;
      if (!fallbackBoard) return null;

      let existing = this.getGlobalVoiceSession();
      let created = false;

      if (!existing) {
        // Prefer adopting the most recent legacy voice session that has actual history so nothing is lost.
        const legacyRow = this.db
          .prepare(
            `SELECT s.*
             FROM conversation_sessions s
             WHERE s.entrypoint = 'voice'
               AND s.purpose = 'chat'
               AND s.card_id IS NULL
               AND s.status != 'archived'
             ORDER BY
               EXISTS(SELECT 1 FROM transcript_events te WHERE te.session_id = s.id) DESC,
               s.updated_at DESC,
               s.created_at DESC
             LIMIT 1`
          )
          .get();
        if (legacyRow) {
          const legacy = mapSession(legacyRow);
          this.db.prepare("UPDATE conversation_sessions SET session_key = ? WHERE id = ?").run("voice_home", legacy.id);
          existing = this.getSession(legacy.id);
        }
      }

      // Safely remove strictly-empty legacy "Voice home" duplicates without touching any session with history or links.
      this.pruneEmptyLegacyVoiceSessions();

      if (!existing) {
        const agent =
          (params.agentId ? this.getAgent(params.agentId) : null) ??
          this.getProductMainAgent() ??
          this.getAgents(fallbackBoard.id)[0] ??
          null;
        if (!agent || (agent.boardId && agent.boardId !== fallbackBoard.id)) return null;
        const id = nanoid();
        const now = nowIso();
        const defaultRuntimeMode = getVoiceAgentRuntimeConfig(this.getInternalModelConfig()).mode;
        const runtimeMode = params.runtimeMode !== undefined ? normalizeRuntimeMode(params.runtimeMode) : defaultRuntimeMode;
        this.db
          .prepare(
            `INSERT INTO conversation_sessions (
              id, board_id, agent_id, card_id, purpose, entrypoint, created_by, title, status, runtime_mode, session_key,
              context_boundary_seq, context_reset_at, context_summary, context_summary_updated_at, context_summary_through_seq,
              created_at, updated_at
            ) VALUES (?, ?, ?, NULL, 'chat', 'voice', 'user', 'Voice home', 'active', ?, 'voice_home', 0, NULL, NULL, NULL, 0, ?, ?)`
          )
          .run(id, fallbackBoard.id, agent.id, runtimeMode, now, now);
        existing = this.getSession(id);
        created = true;
      } else if (requestedBoard && existing.boardId !== requestedBoard.id && !this.getActiveTurnForSession(existing.id)) {
        const compatibleAgent =
          (params.agentId ? this.getAgent(params.agentId) : null) ??
          this.getAgent(existing.agentId);
        const nextAgent =
          compatibleAgent && (!compatibleAgent.boardId || compatibleAgent.boardId === requestedBoard.id)
            ? compatibleAgent
            : this.getProductMainAgent() ?? this.getAgents(requestedBoard.id)[0] ?? null;
        if (nextAgent) {
          this.db
            .prepare("UPDATE conversation_sessions SET board_id = ?, agent_id = ? WHERE id = ?")
            .run(requestedBoard.id, nextAgent.id, existing.id);
          existing = this.getSession(existing.id);
        }
      }

      if (!existing) return null;
      return { session: existing, created };
    });

    const resolved = resolveTx.immediate(input);
    if (!resolved) return null;

    const latestSeq = this.getLatestTranscriptSeq(resolved.session.id);
    const boundarySeq = resolved.session.contextBoundarySeq ?? 0;
    const turnCountRow = this.db
      .prepare("SELECT COUNT(DISTINCT turn_id) AS count FROM transcript_events WHERE session_id = ? AND seq > ? AND type = 'user_message'")
      .get(resolved.session.id, boundarySeq) as { count: number };
    const resume = this.getActiveTurnResumeInfo(resolved.session.id, latestSeq);

    return {
      session: resolved.session,
      created: resolved.created,
      latestSeq,
      hasHistory: latestSeq > 0,
      turnCountSinceBoundary: Number(turnCountRow?.count ?? 0),
      activeTurn: resume.activeTurn,
      activeTurnAfterSeq: resume.activeTurnAfterSeq
    };
  }

  getLastTranscriptSeqForTurn(sessionId: string, turnId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM transcript_events WHERE session_id = ? AND turn_id = ?")
      .get(sessionId, turnId) as { seq: number };
    return Number(row?.seq ?? 0);
  }

  touchSession(sessionId: string) {
    this.db.prepare("UPDATE conversation_sessions SET updated_at = ? WHERE id = ?").run(nowIso(), sessionId);
    return this.getSession(sessionId);
  }

  getRecentSessions(limit = 30): RecentConversationSession[] {
    const clampedLimit = Math.max(1, Math.min(Math.trunc(limit) || 30, 100));
    const rows = this.db
      .prepare(
        `SELECT
          s.id,
          s.board_id,
          b.name AS board_name,
          s.title,
          s.runtime_mode,
          s.entrypoint,
          s.card_id,
          s.updated_at,
          EXISTS(
            SELECT 1 FROM conversation_turns t
            WHERE t.session_id = s.id AND t.status IN ('queued', 'running', 'awaiting_approval')
          ) AS has_active_turn
         FROM conversation_sessions s
         INNER JOIN boards b ON b.id = s.board_id
         WHERE s.status != ? AND s.purpose != ?
         ORDER BY s.updated_at DESC, s.created_at DESC
         LIMIT ?`
      )
      .all("archived", "background_event", clampedLimit) as Array<{
        id: string;
        board_id: string;
        board_name: string;
        title: string;
        runtime_mode: string;
        entrypoint: string;
        card_id: string | null;
        updated_at: string;
        has_active_turn: number;
      }>;
    return rows.map((row) => {
      const recentMessages = this.getRecentMessagesForSession(row.id, 6);
      let lastMessagePreview: string | null = null;
      for (let idx = recentMessages.length - 1; idx >= 0; idx--) {
        const msg = recentMessages[idx];
        const text = msg.parts
          .map((part) => (part.type === "text" ? part.text : part.type === "error" ? part.message : ""))
          .filter(Boolean)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        if (text) {
          lastMessagePreview = text.length > 120 ? `${text.slice(0, 120)}…` : text;
          break;
        }
      }
      return {
        id: row.id,
        boardId: row.board_id,
        boardName: row.board_name,
        title: row.title,
        runtimeMode: normalizeRuntimeMode(row.runtime_mode),
        entrypoint: normalizeSessionEntrypoint(row.entrypoint),
        cardId: row.card_id ?? null,
        updatedAt: row.updated_at,
        lastMessagePreview,
        hasActiveTurn: Boolean(row.has_active_turn)
      };
    });
  }

  getOrCreateBoardBackgroundSession(input: { boardId: string; agentId?: string | null; title?: string }) {
    const existing = this.db
      .prepare("SELECT * FROM conversation_sessions WHERE board_id = ? AND card_id IS NULL AND purpose = ? AND status != ? ORDER BY updated_at DESC, created_at DESC LIMIT 1")
      .get(input.boardId, "background_event", "archived");
    if (existing) return mapSession(existing);
    const backgroundRuntime = getBackgroundAgentRuntimeConfig(this.getInternalModelConfig());
    return this.createSession({
      boardId: input.boardId,
      agentId: input.agentId ?? undefined,
      purpose: "background_event",
      createdBy: "background_agent",
      title: input.title ?? "Background events",
      runtimeMode: backgroundRuntime.mode
    });
  }

  createTurn(input: { sessionId: string; boardId: string; agentId: string; userMessageId: string }) {
    const session = this.getSession(input.sessionId);
    if (!session || session.boardId !== input.boardId) return null;
    const agent = this.getAgent(input.agentId);
    if (!agent || (agent.boardId && agent.boardId !== input.boardId)) return null;
    const id = nanoid();
    const now = nowIso();
    this.db
      .prepare(
        "INSERT INTO conversation_turns (id, session_id, board_id, agent_id, user_message_id, status, mode, started_at, completed_at, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(id, input.sessionId, input.boardId, input.agentId, input.userMessageId, "queued", "auto", now, null, null);
    this.touchSession(input.sessionId);
    return this.getTurn(id);
  }

  getTurn(turnId: string): ConversationTurn | null {
    const row = this.db.prepare("SELECT * FROM conversation_turns WHERE id = ?").get(turnId);
    return row ? mapTurn(row) : null;
  }

  getTurnsForSession(sessionId: string): ConversationTurn[] {
    return this.db
      .prepare("SELECT * FROM conversation_turns WHERE session_id = ? ORDER BY started_at DESC")
      .all(sessionId)
      .map(mapTurn);
  }

  getTurnsForSessionLimit(sessionId: string, limit = 50): ConversationTurn[] {
    const normalizedLimit = Math.max(1, Math.min(Math.trunc(limit) || 50, 200));
    return this.db
      .prepare("SELECT * FROM conversation_turns WHERE session_id = ? ORDER BY started_at DESC LIMIT ?")
      .all(sessionId, normalizedLimit)
      .map(mapTurn);
  }

  getActiveTurnForSession(sessionId: string): ConversationTurn | null {
    const row = this.db
      .prepare("SELECT * FROM conversation_turns WHERE session_id = ? AND status IN ('queued', 'running', 'awaiting_approval') ORDER BY started_at DESC LIMIT 1")
      .get(sessionId);
    return row ? mapTurn(row) : null;
  }

  transitionTurn(turnId: string, status: RunStatus, error?: string | null) {
    const current = this.getTurn(turnId);
    if (!current) return null;
    if (current.status === status) return current;
    if (!isAllowedTurnTransition(current.status, status)) {
      throw new Error(`Invalid turn transition: ${current.status} -> ${status}`);
    }
    const terminal = status === "completed" || status === "failed" || status === "cancelled";
    const completedAt = terminal ? nowIso() : null;
    this.db
      .prepare("UPDATE conversation_turns SET status = ?, completed_at = ?, error = ? WHERE id = ?")
      .run(status, completedAt, error ?? null, turnId);
    this.touchSession(current.sessionId);
    return this.getTurn(turnId);
  }

  setTurnUsage(turnId: string, usage: ConversationTurnUsage | null) {
    const current = this.getTurn(turnId);
    if (!current) return null;
    this.db.prepare("UPDATE conversation_turns SET usage_json = ? WHERE id = ?").run(usage ? json(usage) : null, turnId);
    this.touchSession(current.sessionId);
    return this.getTurn(turnId);
  }

  saveAgentRunState(turnId: string, stateJson: string, projectedItemCount: number) {
    const turn = this.getTurn(turnId);
    if (!turn) return null;
    this.db
      .prepare(
        `INSERT INTO agent_run_states (turn_id, state_json, projected_item_count, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(turn_id) DO UPDATE SET
           state_json = excluded.state_json,
           projected_item_count = excluded.projected_item_count,
           updated_at = excluded.updated_at`
      )
      .run(turnId, stateJson, projectedItemCount, nowIso());
    return this.getAgentRunState(turnId);
  }

  getAgentRunState(turnId: string): { turnId: string; stateJson: string; projectedItemCount: number; updatedAt: string } | null {
    const row = this.db.prepare("SELECT * FROM agent_run_states WHERE turn_id = ?").get(turnId) as
      | { turn_id: string; state_json: string; projected_item_count: number; updated_at: string }
      | undefined;
    return row
      ? {
          turnId: row.turn_id,
          stateJson: row.state_json,
          projectedItemCount: row.projected_item_count,
          updatedAt: row.updated_at
        }
      : null;
  }

  appendTranscriptEvent(input: TranscriptEventInput): TranscriptEvent {
    const turn = this.getTurn(input.turnId);
    if (!turn) throw new Error("Turn not found.");
    if (turn.sessionId !== input.sessionId || turn.boardId !== input.boardId) throw new Error("Transcript event is not scoped to the turn.");
    if (turn.status === "completed" || turn.status === "failed" || turn.status === "cancelled") {
      if (input.type === "assistant_text_delta" || input.type === "tool_call_start" || input.type === "tool_call_delta") {
        throw new Error("Cannot append active transcript events after a terminal turn state.");
      }
    }
    return this.appendTranscriptEventTx(input);
  }

  getTranscriptEvent(eventId: string): TranscriptEvent | null {
    const row = this.db.prepare("SELECT * FROM transcript_events WHERE id = ?").get(eventId);
    return row ? mapTranscriptEvent(row) : null;
  }

  getTranscriptEvents(sessionId: string, afterSeq = 0): TranscriptEvent[] {
    return this.db
      .prepare("SELECT * FROM transcript_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC")
      .all(sessionId, afterSeq)
      .map(mapTranscriptEvent);
  }

  getTranscriptEventsForTurn(sessionId: string, turnId: string): TranscriptEvent[] {
    return this.db
      .prepare("SELECT * FROM transcript_events WHERE session_id = ? AND turn_id = ? ORDER BY seq ASC")
      .all(sessionId, turnId)
      .map(mapTranscriptEvent);
  }

  getTranscriptEventsForRecentMessages(sessionId: string, limit = 50, beforeSeq?: number | null): TranscriptEvent[] {
    const normalizedLimit = Math.max(1, Math.min(Math.trunc(limit) || 50, 200));
    const normalizedBeforeSeq = typeof beforeSeq === "number" && Number.isFinite(beforeSeq) ? Math.trunc(beforeSeq) : null;
    if (normalizedBeforeSeq !== null && normalizedBeforeSeq <= 1) return [];
    const thresholdQuery = normalizedBeforeSeq
      ? `SELECT MIN(seq) as seq
         FROM (
           SELECT seq
           FROM transcript_events
           WHERE session_id = ?
             AND seq < ?
             AND type IN ('user_message', 'assistant_message_start', 'context_boundary')
           ORDER BY seq DESC
           LIMIT ?
         )`
      : `SELECT MIN(seq) as seq
         FROM (
           SELECT seq
           FROM transcript_events
           WHERE session_id = ?
             AND type IN ('user_message', 'assistant_message_start', 'context_boundary')
           ORDER BY seq DESC
           LIMIT ?
         )`;
    const threshold = this.db
      .prepare(thresholdQuery)
      .get(...(normalizedBeforeSeq ? [sessionId, normalizedBeforeSeq, normalizedLimit] : [sessionId, normalizedLimit])) as { seq: number | null };
    if (!threshold.seq) return [];
    if (normalizedBeforeSeq) {
      return this.db
        .prepare(`SELECT * FROM transcript_events WHERE session_id = ? AND seq >= ? AND seq < ? AND ${PROJECTABLE_TRANSCRIPT_EVENT_SQL} ORDER BY seq ASC`)
        .all(sessionId, threshold.seq, normalizedBeforeSeq)
        .map(mapTranscriptEvent);
    }
    return this.db
      .prepare(`SELECT * FROM transcript_events WHERE session_id = ? AND seq >= ? AND ${PROJECTABLE_TRANSCRIPT_EVENT_SQL} ORDER BY seq ASC`)
      .all(sessionId, threshold.seq)
      .map(mapTranscriptEvent);
  }

  hasTranscriptEventsBefore(sessionId: string, seq: number): boolean {
    const row = this.db.prepare("SELECT 1 as found FROM transcript_events WHERE session_id = ? AND seq < ? LIMIT 1").get(sessionId, seq) as { found: number } | undefined;
    return Boolean(row);
  }

  getLatestTranscriptSeq(sessionId: string): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) as seq FROM transcript_events WHERE session_id = ?").get(sessionId) as { seq: number };
    return row.seq;
  }

  getMessagesForSession(sessionId: string): ConversationMessage[] {
    return projectMessagesFromEvents(this.getTranscriptEvents(sessionId));
  }

  getRecentMessagesForSession(sessionId: string, limit = 50, beforeSeq?: number | null): ConversationMessage[] {
    const normalizedLimit = Math.max(1, Math.min(Math.trunc(limit) || 50, 200));
    return projectMessagesFromEvents(this.getTranscriptEventsForRecentMessages(sessionId, normalizedLimit, beforeSeq)).slice(-normalizedLimit);
  }

  startToolCall(input: {
    sessionId: string;
    turnId: string;
    boardId: string;
    cardId?: string | null;
    agentId?: string | null;
    name: AgentToolCall["name"];
    toolInput: Record<string, unknown>;
  }) {
    const id = nanoid();
    const now = nowIso();
    this.db
      .prepare(
        "INSERT INTO tool_calls (id, session_id, turn_id, board_id, card_id, agent_id, name, input_json, status, output_json, error, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        id,
        input.sessionId,
        input.turnId,
        input.boardId,
        input.cardId ?? null,
        input.agentId ?? null,
        input.name,
        json(input.toolInput),
        "pending",
        null,
        null,
        now,
        null
      );
    return this.getToolCall(id);
  }

  completeToolCall(toolCallId: string, output: Record<string, unknown> | null, error?: string | null) {
    const status: ToolCallStatus = error ? "failed" : "success";
    this.db
      .prepare("UPDATE tool_calls SET status = ?, output_json = ?, error = ?, completed_at = ? WHERE id = ?")
      .run(status, output ? json(output) : null, error ?? null, nowIso(), toolCallId);
    return this.getToolCall(toolCallId);
  }

  getToolCall(toolCallId: string): AgentToolCall | null {
    const row = this.db.prepare("SELECT * FROM tool_calls WHERE id = ?").get(toolCallId);
    return row ? mapToolCall(row) : null;
  }

  getToolCallsForBoard(boardId: string): AgentToolCall[] {
    return this.db
      .prepare("SELECT * FROM tool_calls WHERE board_id = ? ORDER BY created_at DESC")
      .all(boardId)
      .map(mapToolCall);
  }

  getToolCallsForTurn(turnId: string): AgentToolCall[] {
    return this.db
      .prepare("SELECT * FROM tool_calls WHERE turn_id = ? ORDER BY created_at ASC")
      .all(turnId)
      .map(mapToolCall);
  }

  createApprovalRequest(input: {
    sessionId: string;
    turnId: string;
    boardId: string;
    agentId?: string | null;
    toolCallId: string;
    title: string;
    body: string;
    payload?: Record<string, unknown>;
    expiresAt?: string | null;
  }) {
    const id = nanoid();
    const now = nowIso();
    this.db
      .prepare(
        "INSERT INTO approval_requests (id, session_id, turn_id, board_id, agent_id, tool_call_id, title, body, status, payload_json, created_at, resolved_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        id,
        input.sessionId,
        input.turnId,
        input.boardId,
        input.agentId ?? null,
        input.toolCallId,
        input.title,
        input.body,
        "pending",
        json(input.payload ?? {}),
        now,
        null,
        // Default the TTL here so no caller can create an approval that outlives its turn forever.
        input.expiresAt ?? new Date(Date.now() + DEFAULT_APPROVAL_TTL_MS).toISOString()
      );
    return this.getApprovalRequest(id);
  }

  updateApprovalRequest(approvalId: string, status: ApprovalRequestStatus) {
    const current = this.getApprovalRequest(approvalId);
    if (!current) return null;
    this.db
      .prepare("UPDATE approval_requests SET status = ?, resolved_at = ? WHERE id = ?")
      .run(status, status === "pending" ? null : nowIso(), approvalId);
    return this.getApprovalRequest(approvalId);
  }

  getApprovalRequest(approvalId: string): ApprovalRequest | null {
    const row = this.db.prepare(`
      SELECT ap.*, COALESCE(tc.card_id, s.card_id) AS card_id
      FROM approval_requests ap
      LEFT JOIN tool_calls tc ON tc.id = ap.tool_call_id
      LEFT JOIN conversation_sessions s ON s.id = ap.session_id
      WHERE ap.id = ?
    `).get(approvalId);
    return row ? mapApproval(row) : null;
  }

  /**
   * Cancels every still-pending approval on a turn. Called when the turn itself is cancelled or
   * fails so the approval cannot outlive it and leave an actionable card in the transcript/inbox.
   */
  cancelPendingApprovalsForTurn(turnId: string): ApprovalRequest[] {
    const now = nowIso();
    const cancel = this.db.transaction(() => {
      const rows = this.db
        .prepare("SELECT id FROM approval_requests WHERE turn_id = ? AND status = 'pending' ORDER BY created_at ASC")
        .all(turnId) as Array<{ id: string }>;
      const stmt = this.db.prepare("UPDATE approval_requests SET status = 'cancelled', resolved_at = ? WHERE id = ? AND status = 'pending'");
      const cancelled: ApprovalRequest[] = [];
      for (const row of rows) {
        if (stmt.run(now, row.id).changes === 0) continue;
        const approval = this.getApprovalRequest(row.id);
        if (approval) cancelled.push(approval);
      }
      return cancelled;
    });
    return cancel();
  }

  /**
   * Settles any leftover pending approvals when a turn completes: approvals whose tool call already
   * succeeded become 'approved', and all others become 'cancelled'.
   */
  settlePendingApprovalsForTurn(turnId: string): ApprovalRequest[] {
    const now = nowIso();
    const settle = this.db.transaction(() => {
      const rows = this.db
        .prepare(`
          SELECT ap.id, tc.status AS tool_status
          FROM approval_requests ap
          LEFT JOIN tool_calls tc ON tc.id = ap.tool_call_id
          WHERE ap.turn_id = ? AND ap.status = 'pending'
          ORDER BY ap.created_at ASC
        `)
        .all(turnId) as Array<{ id: string; tool_status: string | null }>;
      const stmt = this.db.prepare("UPDATE approval_requests SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'");
      const settled: ApprovalRequest[] = [];
      for (const row of rows) {
        const nextStatus: ApprovalRequestStatus = row.tool_status === "success" ? "approved" : "cancelled";
        if (stmt.run(nextStatus, now, row.id).changes === 0) continue;
        const approval = this.getApprovalRequest(row.id);
        if (approval) settled.push(approval);
      }
      return settled;
    });
    return settle();
  }

  getApprovalRequestsForBoard(boardId: string): ApprovalRequest[] {
    return this.db
      .prepare("SELECT * FROM approval_requests WHERE board_id = ? ORDER BY created_at DESC")
      .all(boardId)
      .map(mapApproval);
  }

  getApprovalRequestsForSession(sessionId: string): ApprovalRequest[] {
    return this.db
      .prepare("SELECT * FROM approval_requests WHERE session_id = ? ORDER BY created_at DESC")
      .all(sessionId)
      .map(mapApproval);
  }

  getPendingApprovalRequests(limit = 100, cardId?: string): ApprovalRequest[] {
    const normalizedLimit = Math.max(1, Math.min(Math.trunc(limit) || 100, 500));
    const approvals = this.db.prepare(`
      SELECT ap.*, COALESCE(tc.card_id, s.card_id) AS card_id
      FROM approval_requests ap
      LEFT JOIN tool_calls tc ON tc.id = ap.tool_call_id
      LEFT JOIN conversation_sessions s ON s.id = ap.session_id
      LEFT JOIN conversation_turns t ON t.id = ap.turn_id
      WHERE ap.status = 'pending'
        AND (t.id IS NULL OR t.status NOT IN ('completed', 'failed', 'cancelled'))
        AND (tc.id IS NULL OR tc.status NOT IN ('success', 'failed'))
        ${cardId ? "AND COALESCE(tc.card_id, s.card_id) = ?" : ""}
      ORDER BY ap.created_at DESC LIMIT ?
    `).all(...(cardId ? [cardId, normalizedLimit] : [normalizedLimit])).map(mapApproval);
    return this.enrichApprovals(approvals);
  }

  enrichApprovals(approvals: ApprovalRequest[]): ApprovalRequest[] {
    if (!approvals.length) return approvals;
    const boardIds = [...new Set(approvals.map((item) => item.boardId).filter(Boolean))];
    const sessionIds = [...new Set(approvals.map((item) => item.sessionId).filter(Boolean))];
    const agentIds = [...new Set(approvals.map((item) => item.agentId).filter((id): id is string => Boolean(id)))];
    const toolCallIds = [...new Set(approvals.map((item) => item.toolCallId).filter(Boolean))];

    const boardNames = new Map<string, string>();
    if (boardIds.length) {
      const rows = this.db.prepare(`SELECT id, name FROM boards WHERE id IN (${boardIds.map(() => "?").join(",")})`).all(...boardIds) as Array<{ id: string; name: string }>;
      for (const row of rows) boardNames.set(row.id, row.name);
    }
    const sessions = new Map<string, { title: string; purpose: ConversationSessionPurpose }>();
    if (sessionIds.length) {
      const rows = this.db.prepare(`SELECT id, title, purpose FROM conversation_sessions WHERE id IN (${sessionIds.map(() => "?").join(",")})`).all(...sessionIds) as Array<{ id: string; title: string; purpose: ConversationSessionPurpose }>;
      for (const row of rows) sessions.set(row.id, { title: row.title, purpose: row.purpose });
    }
    const agentNames = new Map<string, string>();
    if (agentIds.length) {
      const rows = this.db.prepare(`SELECT id, name FROM agents WHERE id IN (${agentIds.map(() => "?").join(",")})`).all(...agentIds) as Array<{ id: string; name: string }>;
      for (const row of rows) agentNames.set(row.id, row.name);
    }
    const toolNames = new Map<string, string>();
    if (toolCallIds.length) {
      const rows = this.db.prepare(`SELECT id, name FROM tool_calls WHERE id IN (${toolCallIds.map(() => "?").join(",")})`).all(...toolCallIds) as Array<{ id: string; name: string }>;
      for (const row of rows) toolNames.set(row.id, row.name);
    }

    return approvals.map((approval) => {
      const sess = sessions.get(approval.sessionId);
      const sessionPurpose = sess?.purpose ?? null;
      const origin: InboxItemOrigin =
        sessionPurpose === "background_event"
          ? approval.cardId
            ? "card_background"
            : "board_background"
          : "foreground_chat";
      return {
        ...approval,
        boardName: boardNames.get(approval.boardId) ?? null,
        cardTitle: null,
        sessionTitle: sess?.title ?? null,
        sessionPurpose,
        agentName: approval.agentId ? (agentNames.get(approval.agentId) ?? null) : null,
        toolName: toolNames.get(approval.toolCallId) ?? null,
        origin
      };
    });
  }

  enrichBackgroundEvents(events: BackgroundEvent[]): BackgroundEvent[] {
    if (!events.length) return events;
    const boardIds = [...new Set(events.map((item) => item.boardId).filter((id): id is string => Boolean(id)))];
    const sessionIds = [...new Set(events.map((item) => item.sessionId).filter((id): id is string => Boolean(id)))];
    const agentIds = [...new Set(events.map((item) => item.assignedAgentId).filter((id): id is string => Boolean(id)))];

    const boardNames = new Map<string, string>();
    if (boardIds.length) {
      const rows = this.db.prepare(`SELECT id, name FROM boards WHERE id IN (${boardIds.map(() => "?").join(",")})`).all(...boardIds) as Array<{ id: string; name: string }>;
      for (const row of rows) boardNames.set(row.id, row.name);
    }
    const sessions = new Map<string, { title: string; purpose: ConversationSessionPurpose }>();
    if (sessionIds.length) {
      const rows = this.db.prepare(`SELECT id, title, purpose FROM conversation_sessions WHERE id IN (${sessionIds.map(() => "?").join(",")})`).all(...sessionIds) as Array<{ id: string; title: string; purpose: ConversationSessionPurpose }>;
      for (const row of rows) sessions.set(row.id, { title: row.title, purpose: row.purpose });
    }
    const agentNames = new Map<string, string>();
    if (agentIds.length) {
      const rows = this.db.prepare(`SELECT id, name FROM agents WHERE id IN (${agentIds.map(() => "?").join(",")})`).all(...agentIds) as Array<{ id: string; name: string }>;
      for (const row of rows) agentNames.set(row.id, row.name);
    }

    return events.map((event) => {
      const sess = event.sessionId ? sessions.get(event.sessionId) : undefined;
      const sessionPurpose = sess?.purpose ?? null;
      const origin: InboxItemOrigin = event.workerRunId && event.source === "worker"
        ? "card_worker"
        : sessionPurpose === "chat"
          ? "foreground_chat"
          : event.cardId
            ? "card_background"
            : "board_background";
      return {
        ...event,
        boardName: event.boardId ? (boardNames.get(event.boardId) ?? null) : null,
        cardTitle: null,
        sessionTitle: sess?.title ?? null,
        sessionPurpose,
        agentName: event.assignedAgentId ? (agentNames.get(event.assignedAgentId) ?? null) : null,
        origin,
        handledRunStatus: null,
        handledRunSummary: null,
        handledRunError: null,
        handledSessionId: event.sessionId ?? null
      };
    });
  }

  getAwaitingUserEvents(boardId?: string | null): BackgroundEvent[] {
    const rows = boardId
      ? this.db
          .prepare("SELECT * FROM background_events WHERE board_id = ? AND status = 'awaiting_user' ORDER BY created_at ASC")
          .all(boardId)
      : this.db.prepare("SELECT * FROM background_events WHERE status = 'awaiting_user' ORDER BY created_at ASC").all();
    return this.enrichBackgroundEvents(rows.map(mapBackgroundEvent));
  }

  resolveAwaitingUserEvents(
    input: { sessionId?: string | null; cardId?: string | null; boardId?: string | null },
    statusNote = "User responded in linked context."
  ) {
    return this.settleAwaitingUserEvents(input, "done", statusNote);
  }

  settleAwaitingUserEvents(
    input: { sessionId?: string | null; cardId?: string | null; boardId?: string | null },
    finalStatus: "done" | "ignored",
    statusNote: string
  ) {
    const matches: string[] = [];
    const values: string[] = [];
    if (input.sessionId) { matches.push("session_id = ?"); values.push(input.sessionId); }
    if (input.cardId) { matches.push("card_id = ?"); values.push(input.cardId); }
    if (input.boardId) { matches.push("board_id = ?"); values.push(input.boardId); }
    if (!matches.length) return [];
    const now = nowIso();
    const rows = this.db
      .prepare(`SELECT id FROM background_events WHERE (${matches.join(" OR ")}) AND status = 'awaiting_user'`)
      .all(...values) as Array<{ id: string }>;
    if (!rows.length) return [];
    const finishUserInputRequest = this.db.prepare(
      "UPDATE background_events SET status = ?, status_note = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_user'"
    );
    const requeueBackgroundWait = this.db.prepare(
      `UPDATE background_events SET
        status = ?,
        handled_by_run_id = NULL,
        turn_id = NULL,
        status_note = ?,
        available_at = COALESCE(?, available_at),
        updated_at = ?
       WHERE id = ? AND status = 'awaiting_user'`
    );
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        const event = this.getBackgroundEvent(row.id);
        if (event?.type !== "user.input.requested" && event?.handledByRunId) {
          requeueBackgroundWait.run(finalStatus === "done" ? "deferred" : "ignored", statusNote, finalStatus === "done" ? now : null, now, row.id);
        } else {
          finishUserInputRequest.run(finalStatus, statusNote, now, row.id);
        }
      }
    });
    tx();
    return rows.map((row) => this.getBackgroundEvent(row.id)).filter((event): event is BackgroundEvent => Boolean(event));
  }

  resolveAwaitingUserEventsForSession(sessionId: string, statusNote = "User responded in the linked session.") {
    return this.resolveAwaitingUserEvents({ sessionId }, statusNote);
  }

  enqueueBackgroundEvent(input: {
    type: string;
    scope: BackgroundEventScope;
    source: BackgroundEventSource;
    boardId?: string | null;
    cardId?: string | null;
    workerRunId?: string | null;
    mentionId?: string | null;
    approvalId?: string | null;
    sessionId?: string | null;
    turnId?: string | null;
    title: string;
    body?: string;
    payload?: Record<string, unknown>;
    responseMode?: BackgroundResponseMode;
    priority?: BackgroundEventPriority;
    status?: BackgroundEventStatus;
    dedupeKey?: string | null;
    availableAt?: string | null;
    assignedAgentId?: string | null;
  }) {
    if (input.type.startsWith("agent.turn.")) return null;
    const now = nowIso();
    const assignedAgentId = input.assignedAgentId ?? this.getProductMainAgent()?.id ?? null;
    const defaultResponseMode: BackgroundResponseMode = input.type === "user.input.answered" ? "auto" : "observe";
    const responseMode = input.responseMode ?? defaultResponseMode;
    const priority = input.priority ?? "normal";
    if (responseMode === "observe" && input.status === undefined) return null;
    const status: BackgroundEventStatus = input.status ?? "pending";
    const dedupeKey = input.dedupeKey?.trim() || null;
    if (dedupeKey) {
      const existingRow = this.db
        .prepare(
          `SELECT * FROM background_events
           WHERE dedupe_key = ?
             AND status IN ('pending', 'processing', 'foreground_pending', 'foreground_processing', 'awaiting_user', 'awaiting_approval', 'deferred', 'muted')
           ORDER BY created_at DESC
           LIMIT 1`
        )
        .get(dedupeKey);
      if (existingRow) {
        const existing = mapBackgroundEvent(existingRow);
        this.db
          .prepare(
            `UPDATE background_events SET
              title = ?,
              body = ?,
              payload_json = ?,
              route_id = ?,
              assigned_agent_id = ?,
              response_mode = ?,
              priority = ?,
              session_id = COALESCE(?, session_id),
              turn_id = COALESCE(?, turn_id),
              available_at = ?,
              occurrence_count = occurrence_count + 1,
              updated_at = ?
            WHERE id = ?`
          )
          .run(
            input.title,
            input.body ?? "",
            json(input.payload ?? {}),
            existing.routeId,
            assignedAgentId,
            responseMode,
            priority,
            input.sessionId ?? null,
            input.turnId ?? null,
            input.availableAt ?? existing.availableAt,
            now,
            existing.id
          );
        return this.getBackgroundEvent(existing.id);
      }
    }

    const id = nanoid();
    this.db
      .prepare(
        `INSERT INTO background_events (
          id, type, scope, source, board_id, card_id, worker_run_id, mention_id, approval_id,
          route_id, assigned_agent_id, response_mode, title, body, payload_json, priority, status,
          dedupe_key, available_at, attempts, occurrence_count, handled_by_run_id, session_id, turn_id,
          status_note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.type,
        input.scope,
        input.source,
        input.boardId ?? null,
        input.cardId ?? null,
        input.workerRunId ?? null,
        input.mentionId ?? null,
        input.approvalId ?? null,
        null,
        assignedAgentId,
        responseMode,
        input.title,
        input.body ?? "",
        json(input.payload ?? {}),
        priority,
        status,
        dedupeKey,
        input.availableAt ?? now,
        0,
        1,
        null,
        input.sessionId ?? null,
        input.turnId ?? null,
        null,
        now,
        now
      );
    return this.getBackgroundEvent(id);
  }

  getBackgroundEvent(eventId: string): BackgroundEvent | null {
    const row = this.db.prepare("SELECT * FROM background_events WHERE id = ?").get(eventId);
    return row ? mapBackgroundEvent(row) : null;
  }

  getInternalModelConfig(): InternalInkVoiceConfig {
    const row = this.db.prepare("SELECT value FROM schema_meta WHERE key = ?").get(MODEL_CONFIG_KEY) as { value: string } | undefined;
    return normalizeConfig(parseJson(row?.value, null));
  }

  getModelConfig() {
    return publicConfig(this.getInternalModelConfig());
  }

  getEditableModelConfig() {
    return editableConfig(this.getInternalModelConfig());
  }

  updateModelConfig(input: unknown) {
    const current = this.getInternalModelConfig();
    const beforeVoice = getVoiceAgentRuntimeConfig(current);
    const merged = isRecord(input)
      ? {
          ...input,
          voiceRuntime: input.voiceRuntime === undefined ? current.voiceRuntime : input.voiceRuntime,
          defaultWorker: input.defaultWorker === undefined ? current.defaultWorker : input.defaultWorker,
          auxiliaryModels: input.auxiliaryModels === undefined ? current.auxiliaryModels : input.auxiliaryModels,
          workerPresets: input.workerPresets === undefined ? current.workerPresets : input.workerPresets
        }
      : input;
    const config = normalizeConfig(merged);
    this.db
      .prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(MODEL_CONFIG_KEY, json(config));
    const afterVoice = getVoiceAgentRuntimeConfig(config);
    const voiceRuntimeChanged =
      beforeVoice.mode !== afterVoice.mode ||
      (beforeVoice.modelId ?? null) !== (afterVoice.modelId ?? null) ||
      (beforeVoice.thinkingEffort ?? null) !== (afterVoice.thinkingEffort ?? null) ||
      Boolean(beforeVoice.skipPermissionPrompts) !== Boolean(afterVoice.skipPermissionPrompts);
    if (voiceRuntimeChanged) {
      const globalVoiceSession = this.getGlobalVoiceSession();
      if (globalVoiceSession && !this.getActiveTurnForSession(globalVoiceSession.id)) {
        this.db
          .prepare(
            "UPDATE conversation_sessions SET runtime_mode = ?, preferred_model_id = NULL, thinking_effort = NULL, runtime_preferences_json = ?, updated_at = ? WHERE id = ?"
          )
          .run(afterVoice.mode, "{}", nowIso(), globalVoiceSession.id);
      }
    }
    return this.getEditableModelConfig();
  }

  getSpeechSettings(defaults: SpeechSettings): SpeechSettings {
    const row = this.db.prepare("SELECT value FROM schema_meta WHERE key = ?").get(SPEECH_SETTINGS_KEY) as { value: string } | undefined;
    const value = parseJson<unknown>(row?.value, null);
    if (!isStoredSpeechSettings(value)) return defaults;
    const wakeWords = value.wakeWords?.length ? value.wakeWords : value.wakeWord ? [value.wakeWord] : defaults.wakeWords;
    const { wakeWord: _legacyWakeWord, autoSubmitOnSilence: _legacyAutoSubmit, autoSpeak, ...settings } = value;
    const storedAsrProvider =
      settings.transcription.provider === "off" ||
      settings.transcription.provider === "local" ||
      settings.transcription.provider === "remote"
        ? settings.transcription.provider
        : typeof settings.transcription.baseUrl === "string" && settings.transcription.baseUrl.trim()
          ? "remote"
          : "off";
    return {
      ...settings,
      transcription: {
        ...defaults.transcription,
        ...settings.transcription,
        provider: storedAsrProvider,
        apiKey:
          typeof settings.transcription.apiKey === "string" || settings.transcription.apiKey === null
            ? settings.transcription.apiKey
            : defaults.transcription.apiKey ?? null,
        localModelDir:
          typeof settings.transcription.localModelDir === "string" || settings.transcription.localModelDir === null
            ? settings.transcription.localModelDir
            : defaults.transcription.localModelDir ?? null
      },
      synthesis: {
        ...settings.synthesis,
        edgetts: isRecord(value.synthesis.edgetts)
          ? {
              ...defaults.synthesis.edgetts,
              ...(value.synthesis.edgetts as Partial<SpeechSettings["synthesis"]["edgetts"]>)
            }
          : defaults.synthesis.edgetts,
        openai: isRecord(value.synthesis.openai)
          ? {
              ...(defaults.synthesis.openai ?? {
                baseUrl: "https://api.openai.com/v1",
                apiKey: null,
                model: "gpt-4o-mini-tts",
                voice: "alloy",
                speed: 1
              }),
              ...(value.synthesis.openai as Partial<NonNullable<SpeechSettings["synthesis"]["openai"]>>)
            }
          : defaults.synthesis.openai,
        azure: isRecord(value.synthesis.azure)
          ? {
              ...defaults.synthesis.azure,
              ...(value.synthesis.azure as Partial<SpeechSettings["synthesis"]["azure"]>)
            }
          : defaults.synthesis.azure,
        sherpaonnx: isRecord(value.synthesis.sherpaonnx)
          ? {
              ...defaults.synthesis.sherpaonnx,
              ...(value.synthesis.sherpaonnx as Partial<SpeechSettings["synthesis"]["sherpaonnx"]>),
              model:
                value.synthesis.sherpaonnx.model === "matcha" || value.synthesis.sherpaonnx.model === "vits"
                  ? value.synthesis.sherpaonnx.model
                  : "kokoro"
            }
          : defaults.synthesis.sherpaonnx,
        kittentts: isRecord(value.synthesis.kittentts)
          ? {
              ...(value.synthesis.kittentts as SpeechSettings["synthesis"]["kittentts"]),
              backend: value.synthesis.kittentts.backend === "vllm" ? "vllm" : "pytorch"
            }
          : defaults.synthesis.kittentts
      },
      autoSpeak: typeof autoSpeak === "boolean" ? autoSpeak : defaults.autoSpeak,
      wakeWords,
      endConversationWords: value.endConversationWords?.length ? value.endConversationWords : defaults.endConversationWords,
      longFormTriggerWords: value.longFormTriggerWords?.length ? value.longFormTriggerWords : defaults.longFormTriggerWords,
      longFormFinishWords: value.longFormFinishWords?.length ? value.longFormFinishWords : defaults.longFormFinishWords
    };
  }

  updateSpeechSettings(input: SpeechSettings): SpeechSettings {
    this.db
      .prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(SPEECH_SETTINGS_KEY, json(input));
    return input;
  }

  getPromptSettings(): PromptSettings {
    const row = this.db.prepare("SELECT value FROM schema_meta WHERE key = ?").get(PROMPT_SETTINGS_KEY) as { value: string } | undefined;
    const raw = parseJson<unknown>(row?.value, null);
    return normalizePromptSettings(raw);
  }

  getPromptLocale(): PromptLocale {
    return this.getPromptSettings().effectiveLocale;
  }

  updatePromptSettings(input: UpdatePromptSettingsInput): PromptSettings {
    const current = this.getPromptSettings();
    if (input.styleId !== undefined && !hasPromptStyle(input.styleId)) {
      throw new Error(`Unknown prompt style: ${input.styleId}`);
    }
    const next = normalizePromptSettings({
      languageMode: input.languageMode ?? current.languageMode,
      uiLocale: input.uiLocale ?? current.uiLocale,
      styleId: input.styleId ?? current.styleId,
      customInstructions: input.customInstructions !== undefined ? input.customInstructions : current.customInstructions
    });
    this.db
      .prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(PROMPT_SETTINGS_KEY, json(next));
    return this.getPromptSettings();
  }

  bootstrap(boardId?: string | null, _sessionId?: string | null): BootstrapPayload {
    const config = this.getModelConfig();
    const boards = this.getBoards();
    const activeBoard = this.getBoard(boardId) ?? boards[0] ?? null;
    return {
      config,
      boards,
      activeBoard,
      agents: activeBoard ? this.getAgentSummaries(activeBoard.id) : this.getAgentSummaries(),
      skillCount: this.countSkills()
    };
  }

  sessionMessages(sessionId: string, limit = 50, beforeSeq?: number | null): SessionMessagesPayload | null {
    const session = this.getSession(sessionId);
    if (!session) return null;
    const normalizedLimit = Math.max(1, Math.min(Math.trunc(limit) || 50, 200));
    const transcriptEvents = this.getTranscriptEventsForRecentMessages(session.id, normalizedLimit, beforeSeq);
    const oldestSeq = transcriptEvents[0]?.seq ?? 0;
    const recentTurns = this.getTurnsForSessionLimit(session.id, normalizedLimit);
    const turnById = new Map(recentTurns.map((turn) => [turn.id, turn]));
    for (const event of transcriptEvents) {
      if (turnById.has(event.turnId)) continue;
      const turn = this.getTurn(event.turnId);
      if (turn) turnById.set(turn.id, turn);
    }
    return {
      session,
      turns: Array.from(turnById.values()).sort((left, right) => right.startedAt.localeCompare(left.startedAt)),
      activeTurn: this.getActiveTurnForSession(session.id),
      messages: projectMessagesFromEvents(transcriptEvents).slice(-normalizedLimit),
      approvalRequests: this.getApprovalRequestsForSession(session.id),
      latestSeq: this.getLatestTranscriptSeq(session.id),
      oldestSeq,
      hasMoreBefore: oldestSeq > 0 && this.hasTranscriptEventsBefore(session.id, oldestSeq)
    };
  }

  close() {
    this.db.close();
  }
}

function transcriptPayload(input: TranscriptEventInput) {
  const { sessionId, turnId, boardId, type, ...payload } = input;
  return payload;
}

function isAllowedTurnTransition(from: RunStatus, to: RunStatus) {
  const allowed: Record<RunStatus, RunStatus[]> = {
    queued: ["running"],
    running: ["awaiting_approval", "completed", "failed", "cancelled"],
    awaiting_approval: ["running", "cancelled"],
    completed: [],
    failed: [],
    cancelled: []
  };
  return allowed[from].includes(to);
}

export function projectMessagesFromEvents(events: TranscriptEvent[]): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  const byId = new Map<string, ConversationMessage>();
  const activeAssistantByTurn = new Map<string, ConversationMessage>();
  const latestAssistantByTurn = new Map<string, ConversationMessage>();
  const orderedEvents = [...events].sort(compareTranscriptEventOrder);

  function touch(message: ConversationMessage, event: TranscriptEvent) {
    message.updatedAt = event.createdAt;
  }

  function currentAssistant(event: TranscriptEvent) {
    return activeAssistantByTurn.get(event.turnId) ?? latestAssistantByTurn.get(event.turnId) ?? null;
  }

  for (const event of orderedEvents) {
    if (isToolCallDeltaWorkerEvent(event)) continue;

    if (event.type === "context_boundary") {
      const message: ConversationMessage = {
        id: event.id,
        sessionId: event.sessionId,
        boardId: event.boardId,
        turnId: event.turnId,
        agentId: null,
        role: "assistant",
        status: "complete",
        parts: [{ type: "context_boundary", reason: event.reason, label: event.label, summary: event.summary ?? null }],
        createdAt: event.createdAt,
        updatedAt: event.createdAt
      };
      messages.push(message);
      byId.set(message.id, message);
      continue;
    }

    if (event.type === "user_message") {
      const message: ConversationMessage = {
        id: event.id,
        sessionId: event.sessionId,
        boardId: event.boardId,
        turnId: event.turnId,
        agentId: null,
        role: "user",
        status: "complete",
        parts: [{ type: "text", text: event.text }],
        references: event.refs ?? [],
        createdAt: event.createdAt,
        updatedAt: event.createdAt
      };
      messages.push(message);
      byId.set(message.id, message);
      continue;
    }

    if (event.type === "assistant_message_start") {
      const message: ConversationMessage = {
        id: event.messageId,
        sessionId: event.sessionId,
        boardId: event.boardId,
        turnId: event.turnId,
        agentId: event.agentId,
        role: "assistant",
        status: "streaming",
        parts: [],
        createdAt: event.createdAt,
        updatedAt: event.createdAt
      };
      messages.push(message);
      byId.set(message.id, message);
      activeAssistantByTurn.set(event.turnId, message);
      latestAssistantByTurn.set(event.turnId, message);
      continue;
    }

    const assistant =
      "messageId" in event && typeof event.messageId === "string"
        ? byId.get(event.messageId) ?? currentAssistant(event)
        : currentAssistant(event);
    if (!assistant) continue;

    switch (event.type) {
      case "assistant_text_delta": {
        const last = assistant.parts.at(-1);
        if (last?.type === "text") {
          last.text += event.delta;
        } else {
          assistant.parts.push({ type: "text", text: event.delta });
        }
        touch(assistant, event);
        break;
      }
      case "assistant_message_done":
        assistant.status = "complete";
        touch(assistant, event);
        activeAssistantByTurn.delete(event.turnId);
        break;
      case "reasoning_summary":
        assistant.parts.push({ type: "reasoning_summary", text: event.text });
        touch(assistant, event);
        break;
      case "reasoning_summary_delta": {
        const last = assistant.parts.at(-1);
        if (last?.type === "reasoning_summary" && last.streaming) {
          last.text += event.delta;
        } else {
          assistant.parts.push({ type: "reasoning_summary", text: event.delta, streaming: true });
        }
        touch(assistant, event);
        break;
      }
      case "reasoning_summary_done": {
        const last = assistant.parts.at(-1);
        if (last?.type === "reasoning_summary" && last.streaming) delete last.streaming;
        touch(assistant, event);
        break;
      }
      case "tool_call_start":
        assistant.parts.push({ type: "tool_call", toolCallId: event.toolCallId, name: event.name, input: event.input, status: "pending" });
        touch(assistant, event);
        break;
      case "tool_call_done":
        assistant.parts = assistant.parts.map((part): MessagePart =>
          part.type === "tool_call" && part.toolCallId === event.toolCallId ? { ...part, status: "success" } : part
        );
        assistant.parts.push({ type: "tool_result", toolCallId: event.toolCallId, output: event.output, error: null });
        touch(assistant, event);
        break;
      case "tool_call_failed":
        assistant.parts = assistant.parts.map((part): MessagePart =>
          part.type === "tool_call" && part.toolCallId === event.toolCallId ? { ...part, status: "failed" } : part
        );
        assistant.parts.push({ type: "tool_result", toolCallId: event.toolCallId, output: null, error: event.error });
        touch(assistant, event);
        break;
      case "approval_requested":
        assistant.parts.push({
          type: "approval",
          approvalId: event.approvalId,
          toolCallId: event.toolCallId,
          title: event.title,
          body: event.body,
          status: "pending",
          payload: event.payload
        });
        touch(assistant, event);
        break;
      case "approval_resolved":
        assistant.parts = assistant.parts.map((part): MessagePart =>
          part.type === "approval" && part.approvalId === event.approvalId
            ? { ...part, status: event.decision === "approve" ? "approved" : event.decision === "deny" ? "denied" : event.decision }
            : part
        );
        touch(assistant, event);
        break;
      case "card_event":
        assistant.parts.push({
          type: "card_update",
          eventType: event.eventType,
          cardId: event.cardId,
          title: event.title,
          body: event.body,
          payload: event.payload
        });
        touch(assistant, event);
        break;
      case "worker_run_event":
        assistant.parts.push({ type: "worker_event", workerRunId: event.workerRunId, item: event.item });
        touch(assistant, event);
        break;
      case "worker_run_failed": {
        const lastPart = assistant.parts.at(-1);
        if (!(lastPart?.type === "error" && lastPart.message === event.error)) {
          assistant.parts.push({ type: "error", message: event.error });
        }
        touch(assistant, event);
        break;
      }
      case "turn_failed": {
        const cancelled = event.error === "Turn cancelled.";
        assistant.status = cancelled ? "complete" : "failed";
        const lastPart = assistant.parts.at(-1);
        if (!(lastPart?.type === "error" && lastPart.message === event.error)) {
          assistant.parts.push({ type: "error", message: event.error });
        }
        touch(assistant, event);
        activeAssistantByTurn.delete(event.turnId);
        break;
      }
      case "turn_done":
      case "tool_call_delta":
      case "worker_run_start":
      case "worker_run_done":
        touch(assistant, event);
        break;
    }
  }

  return messages;
}

function isToolCallDeltaWorkerEvent(event: TranscriptEvent) {
  if (event.type !== "worker_run_event") return false;
  const metadata = isRecord(event.item.metadata) ? event.item.metadata : null;
  const assistantMessageEvent = isRecord(metadata?.assistantMessageEvent) ? metadata.assistantMessageEvent : null;
  return metadata?.type === "message_update" && assistantMessageEvent?.type === "toolcall_delta";
}

function compareTranscriptEventOrder(left: TranscriptEvent, right: TranscriptEvent) {
  if (left.sessionId === right.sessionId) return left.seq - right.seq;
  return left.createdAt.localeCompare(right.createdAt) || left.sessionId.localeCompare(right.sessionId) || left.seq - right.seq;
}

export function createStore(dbPath?: string) {
  return new InkVoiceStore(dbPath);
}
