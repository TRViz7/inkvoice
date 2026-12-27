export type Priority = "low" | "medium" | "high" | "urgent";

export type RunStatus = "queued" | "running" | "awaiting_approval" | "completed" | "failed" | "cancelled";

export type RiskLevel = "low" | "medium" | "high";

export type ToolCallStatus = "pending" | "success" | "failed";

export type CardMentionStatus = "open" | "accepted" | "resolved";

export type CardCommentAuthorType = "user" | "agent" | "system";

export type BoardMessageMode = "chat" | "task" | "auto";

export type TaskExecutionMode = "auto" | "card" | "direct";

export type ConversationApprovalMode = "ask" | "auto";

export type ConversationRuntimeMode = "inkvoice" | "pi" | "codex" | "agy" | "claude";

export interface RuntimeThinkingOption {
  value: string;
  label: string;
  description?: string;
}

export interface RuntimeModelOption {
  id: string;
  label: string;
  provider?: string | null;
  providerLabel?: string | null;
  rawModelId?: string | null;
  description?: string | null;
  contextWindow?: number | null;
  supportsThinking: boolean;
  thinkingOptions: RuntimeThinkingOption[];
  defaultThinkingValue: string | null;
}

export interface RuntimeExtraOption {
  id: string;
  label: string;
  currentValue: string | null;
  options: RuntimeThinkingOption[];
}

export interface RuntimeCapabilities {
  runtimeMode: ConversationRuntimeMode;
  available: boolean;
  error: string | null;
  supportsAgentSelection: boolean;
  defaultModelId: string | null;
  defaultThinkingValue: string | null;
  models: RuntimeModelOption[];
  extraOptions: RuntimeExtraOption[];
  fetchedAt: string;
}

export interface RuntimePreference {
  modelId?: string | null;
  thinkingEffort?: string | null;
  runtimeOptions?: Record<string, string>;
  skipPermissionPrompts?: boolean;
}

export type SessionRuntimePreferences = Partial<Record<ConversationRuntimeMode, RuntimePreference>>;

export type ConversationCliRuntimeMode = Exclude<ConversationRuntimeMode, "inkvoice">;

export interface ConversationCliRuntimeSession {
  cwd: string;
  sessionId?: string | null;
  sessionFile?: string | null;
  threadId?: string | null;
  promptState?: { policy: string; guidance: string[]; sheet?: string };
  turnId: string;
  startedAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

export type SessionCliRuntimeSessions = Partial<Record<ConversationCliRuntimeMode, ConversationCliRuntimeSession>>;

export type ConversationSessionStatus = "active" | "archived";
export type ConversationSessionPurpose = "chat" | "card_task" | "background_event";
export type ConversationSessionEntrypoint = "conversation" | "voice" | "background_agent";
export type ContextBoundaryReason = "cross_day" | "compaction" | "manual";

export type ApprovalRequestStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

export type WorkerRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type WorkerWatchStatus = "active" | "notified" | "handling" | "handled" | "dismissed" | "released";

export type CardWorkerStatus = "idle" | "running" | "completed" | "failed" | "cancelled";

export type CardReviewStatus = "none" | "pending" | "approved" | "needs_changes";

export type CardRelationType = "parent_child";

export type InkVoiceToolName =
  | "board.list_boards"
  | "board.get_board"
  | "agent.ask_user"
  | "research.web_search"
  | "folio.present"
  | "canvas.draw"
  | "canvas.diagram"
  | "canvas.edit"
  | "canvas.board";

export type {
  VoiceFolio,
  VoiceFolioKind,
  VoiceFolioPresentMode,
  VoiceFolioToolPayload
} from "./voiceFolio.js";

export type WorkerRuntime = "codex" | "agy" | "pi";
export type WorkerReviewMode = "manual" | "agent_review";

export interface NodeAppearance {
  avatarUrl?: string;
  icon?: string;
  themeColor?: string;
}

export interface WorkerPreset extends NodeAppearance {
  id: string;
  name: string;
  runtime: WorkerRuntime;
  modelId?: string;
  thinkingEffort?: string;
  promptTemplate?: string;
  progressSkillId?: string;
  reviewMode?: WorkerReviewMode;
  skipPermissionPrompts?: boolean;
}

export type WorkspaceIsolationMode = "shared" | "worktree";
export type CardWorkspaceIsolationMode = "inherit" | WorkspaceIsolationMode;

export type BoardExecutionMode = { mode: "agent" } | {
  mode: "worker";
  runtime: WorkerRuntime;
  presetId?: string;
  modelId?: string;
  thinkingEffort?: string;
  reviewMode?: WorkerReviewMode;
  skipPermissionPrompts?: boolean;
};

export type CardExecutionConfig =
  | {
    mode: "inherit";
    reviewMode?: WorkerReviewMode;
    skipPermissionPrompts?: boolean;
    workspaceIsolation?: CardWorkspaceIsolationMode;
  }
  | {
    mode: "agent";
    reviewMode?: WorkerReviewMode;
    workspaceIsolation?: CardWorkspaceIsolationMode;
  }
  | {
    mode: "worker";
    runtime: WorkerRuntime;
    presetId?: string;
    modelId?: string;
    thinkingEffort?: string;
    reviewMode?: WorkerReviewMode;
    skipPermissionPrompts?: boolean;
    workspaceIsolation?: CardWorkspaceIsolationMode;
  };

export interface GlobalWorkerDefaults {
  runtime: WorkerRuntime;
  presetId?: string | null;
  modelId?: string | null;
  thinkingEffort?: string | null;
  reviewMode?: WorkerReviewMode;
  skipPermissionPrompts?: boolean;
}

export interface AuxiliaryModelsConfig {
  commitModelId?: string | null;
  fastModelId?: string | null;
  strongModelId?: string | null;
  embeddingModelId?: string | null;
}

export interface BoardDefaultWorkerConfig {
  runtime: WorkerRuntime;
  presetId?: string;
  modelId?: string;
  thinkingEffort?: string;
  reviewMode?: WorkerReviewMode;
  skipPermissionPrompts?: boolean;
}

export type BoardReadyDispatchMode = "agent" | "direct_worker";

export interface ToolWorkerConfig {
  runtime: WorkerRuntime;
  presetId?: string;
  modelId?: string;
  thinkingEffort?: string;
}

export interface BoardWorkspaceContextSettings {
  autoInjectAgentsMd?: boolean;
  autoDiscoverSkills?: boolean;
  disabledWorkspaceSkills?: string[];
}

export interface BoardExecutionSettings {
  readyDispatchMode?: BoardReadyDispatchMode;
  defaultWorker?: BoardDefaultWorkerConfig | null;
  defaultExecution: BoardExecutionMode;
  defaultToolWorker?: ToolWorkerConfig;
  workerPresets: WorkerPreset[];
  workerConcurrency: number;
  workspaceIsolation?: WorkspaceIsolationMode;
  worktreeBaseBranch?: string;
  workspaceContext?: BoardWorkspaceContextSettings;
}

export interface Board {
  id: string;
  name: string;
  description: string;
  workingDirectory: string;
  executionSettings: BoardExecutionSettings;
  createdAt: string;
  updatedAt: string;
}

export interface BoardColumn {
  id: string;
  boardId: string;
  key: string;
  name: string;
  position: number;
  color: string;
}

export interface Card {
  id: string;
  boardId: string;
  columnId: string;
  title: string;
  description: string;
  priority: Priority;
  labels: string[];
  targetState: string;
  acceptanceCriteria: string;
  currentAgentId: string | null;
  artifacts: string[];
  documents: CardDocument[];
  position: number;
  blockedReason: string | null;
  completedAt: string | null;
  completionSummary: string | null;
  workerStatus: CardWorkerStatus;
  reviewStatus: CardReviewStatus;
  lastWorkerRunId: string | null;
  reviewSummary: string | null;
  executionConfig: CardExecutionConfig;
  progressSkillId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CardDocument = {
  id: string;
  name: string;
  url: string;
  size?: number;
  createdAt: string;
} & ({ kind: "url" | "file" } | { kind: "workspace"; path: string });

export interface CardRelation {
  id: string;
  boardId: string;
  parentCardId: string;
  childCardId: string;
  type: CardRelationType;
  createdAt: string;
}

export interface CardDependency {
  id: string;
  boardId: string;
  blockerCardId: string;
  dependentCardId: string;
  createdAt: string;
}

export interface AgentModelConfig {
  id?: string | null;
  provider: string;
  model: string;
  fallbackModels: string[];
}

export type ModelApiStyle = "responses" | "chat_completions";
export type ModelThinkingEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelThinkingConfig {
  effort?: ModelThinkingEffort;
  mode?: string;
  summary?: "auto" | "concise" | "detailed";
  supportedEfforts?: ModelThinkingEffort[] | null;
}

export interface ConfiguredModel {
  id: string;
  label: string;
  provider: string;
  providerLabel: string;
  model: string;
  apiStyle: ModelApiStyle;
  contextWindow: number | null;
  thinking: ModelThinkingConfig | null;
  fallbackModels: string[];
}

export type ModelProviderProxyMode = "direct" | "env" | "custom";

export interface ConfiguredModelProvider {
  id: string;
  label: string;
  baseUrl: string | null;
  apiStyle: ModelApiStyle;
  proxyMode?: ModelProviderProxyMode | null;
  proxyUrl?: string | null;
  models: ConfiguredModel[];
}

export interface MainAgentRuntimeConfig {
  mode: ConversationRuntimeMode;
  modelId?: string | null;
  thinkingEffort?: string | null;
  skipPermissionPrompts?: boolean;
}

export interface InkVoiceConfig {
  models: {
    defaultModelId: string;
    providers: ConfiguredModelProvider[];
  };
  mainRuntime?: MainAgentRuntimeConfig;
  backgroundRuntime?: MainAgentRuntimeConfig | null;
  voiceRuntime?: MainAgentRuntimeConfig | null;
  defaultWorker?: GlobalWorkerDefaults;
  auxiliaryModels?: AuxiliaryModelsConfig;
  workerPresets?: WorkerPreset[];
}

export type {
  LocalAsrDownloadState,
  LocalAsrStatus,
  SpeechAsrProvider,
  SpeechAzureSettings,
  SpeechCapabilities,
  SpeechCosyVoiceMode,
  SpeechCosyVoiceSettings,
  SpeechEdgeTtsSettings,
  SpeechKittenTtsSettings,
  SpeechLocalServiceHealth,
  SpeechMiniMaxSettings,
  SpeechOpenAiTtsSettings,
  SpeechServicesHealth,
  SpeechSettings,
  SpeechSherpaModel,
  SpeechSherpaOnnxSettings,
  SpeechSynthesisSettings,
  SpeechTranscriptionResult,
  SpeechTranscriptionSettings,
  SpeechTtsProvider
} from "./speechTypes.js";

export interface EditableConfiguredModel extends Omit<ConfiguredModel, "apiStyle"> {
  baseUrl: string | null;
  apiKey: string | null;
  apiStyle: ModelApiStyle | null;
}

export interface EditableConfiguredModelProvider extends Omit<ConfiguredModelProvider, "models"> {
  apiKey: string | null;
  models: EditableConfiguredModel[];
}

export interface EditableInkVoiceConfig {
  models: {
    defaultModelId: string;
    providers: EditableConfiguredModelProvider[];
  };
  mainRuntime?: MainAgentRuntimeConfig;
  backgroundRuntime?: MainAgentRuntimeConfig | null;
  voiceRuntime?: MainAgentRuntimeConfig | null;
  defaultWorker?: GlobalWorkerDefaults;
  auxiliaryModels?: AuxiliaryModelsConfig;
  workerPresets?: WorkerPreset[];
}

export interface AgentPermissionConfig {
  approvalRequiredTools: string[];
}

export interface Agent extends NodeAppearance {
  id: string;
  boardId: string | null;
  isProductMain: boolean;
  name: string;
  description: string;
  model: AgentModelConfig;
  skillIds: string[];
  toolIds: string[];
  permissions: AgentPermissionConfig;
  systemPrompt: string;
  outputContract: string;
  createdAt: string;
}

export type AgentSummary = Pick<Agent, "id" | "boardId" | "isProductMain" | "name" | "description" | "model" | "avatarUrl" | "icon" | "themeColor">;

export interface Skill {
  id: string;
  name: string;
  description: string;
  category: string;
  instructions: string;
  inputSchema: string;
  outputSchema: string;
  toolIds: string[];
  riskLevel: RiskLevel;
  isBuiltin: boolean;
  progressConfig?: Record<string, unknown> | null;
  createdAt: string;
}

export interface AgentToolCall {
  id: string;
  sessionId: string;
  turnId: string;
  boardId: string;
  cardId: string | null;
  agentId: string | null;
  name: InkVoiceToolName | "agy.permission" | "pi.permission" | "codex.permission" | "claude.permission";
  input: Record<string, unknown>;
  status: ToolCallStatus;
  output: Record<string, unknown> | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface AgentToolRequest {
  name: InkVoiceToolName;
  input: Record<string, unknown>;
  cardId?: string | null;
}

export interface ConversationSession {
  id: string;
  boardId: string;
  agentId: string;
  cardId: string | null;
  purpose: ConversationSessionPurpose;
  entrypoint: ConversationSessionEntrypoint;
  createdBy: "user" | "system" | "background_agent";
  title: string;
  status: ConversationSessionStatus;
  runtimeMode: ConversationRuntimeMode;
  taskExecutionMode?: TaskExecutionMode;
  preferredModelId: string | null;
  thinkingEffort: ModelThinkingEffort | null;
  runtimePreferences?: SessionRuntimePreferences;
  runtimeSessions?: SessionCliRuntimeSessions;
  sessionKey?: string | null;
  contextBoundarySeq?: number;
  contextResetAt?: string | null;
  contextSummary?: string | null;
  contextSummaryUpdatedAt?: string | null;
  contextSummaryThroughSeq?: number;
  createdAt: string;
  updatedAt: string;
}

export interface GlobalVoiceSessionInput {
  boardId?: string;
  agentId?: string;
  runtimeMode?: ConversationRuntimeMode;
}

export interface GlobalVoiceSessionPayload {
  session: ConversationSession;
  created: boolean;
  latestSeq: number;
  hasHistory: boolean;
  turnCountSinceBoundary: number;
  activeTurn?: ConversationTurn | null;
  activeTurnAfterSeq?: number | null;
}

export interface ResetSessionContextInput {
  reason?: ContextBoundaryReason;
  label?: string;
}

export interface ResetSessionContextPayload {
  session: ConversationSession;
  boundaryEvent: TranscriptEvent | null;
  latestSeq: number;
  resetApplied: boolean;
}

export interface RecentConversationSession {
  id: string;
  boardId: string;
  boardName: string;
  title: string;
  runtimeMode: ConversationRuntimeMode;
  entrypoint: ConversationSessionEntrypoint;
  cardId: string | null;
  updatedAt: string;
  lastMessagePreview: string | null;
  hasActiveTurn: boolean;
}

export interface ConversationTurnUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ConversationTurn {
  id: string;
  sessionId: string;
  boardId: string;
  agentId: string;
  userMessageId: string;
  status: RunStatus;
  mode: "auto";
  startedAt: string;
  completedAt: string | null;
  error: string | null;
  usage: ConversationTurnUsage | null;
}

export type WorkerEventItem = {
  kind: "command" | "file_change" | "message" | "reasoning" | "status" | "artifact";
  title: string;
  status?: "running" | "completed" | "failed";
  detail?: string;
  path?: string;
  metadata?: Record<string, unknown>;
};

export interface TranscriptEventBase {
  id: string;
  seq: number;
  sessionId: string;
  turnId: string;
  boardId: string;
  createdAt: string;
}

export type TranscriptEvent =
  | (TranscriptEventBase & { type: "user_message"; text: string; refs: BoardMessageReference[]; inkBaseCallId?: string })
  | (TranscriptEventBase & { type: "assistant_message_start"; messageId: string; agentId: string })
  | (TranscriptEventBase & { type: "assistant_text_delta"; messageId: string; delta: string })
  | (TranscriptEventBase & { type: "assistant_message_done"; messageId: string })
  | (TranscriptEventBase & { type: "reasoning_summary"; text: string })
  | (TranscriptEventBase & { type: "reasoning_summary_delta"; delta: string })
  | (TranscriptEventBase & { type: "reasoning_summary_done" })
  | (TranscriptEventBase & { type: "tool_call_start"; toolCallId: string; name: InkVoiceToolName; input: Record<string, unknown> })
  | (TranscriptEventBase & { type: "tool_call_delta"; toolCallId: string; delta: string })
  | (TranscriptEventBase & { type: "tool_call_done"; toolCallId: string; output: Record<string, unknown> | null })
  | (TranscriptEventBase & { type: "tool_call_failed"; toolCallId: string; error: string })
  | (TranscriptEventBase & { type: "approval_requested"; approvalId: string; toolCallId: string; title: string; body: string; payload: Record<string, unknown> })
  | (TranscriptEventBase & { type: "approval_resolved"; approvalId: string; decision: "approve" | "deny" | "expired" | "cancelled" })
  | (TranscriptEventBase & { type: "card_event"; eventType: CardEventType; cardId: string | null; title: string; body: string; payload: Record<string, unknown> })
  | (TranscriptEventBase & { type: "worker_run_start"; workerRunId: string; kind: string })
  | (TranscriptEventBase & { type: "worker_run_event"; workerRunId: string; item: WorkerEventItem })
  | (TranscriptEventBase & { type: "worker_run_done"; workerRunId: string })
  | (TranscriptEventBase & { type: "worker_run_failed"; workerRunId: string; error: string })
  | (TranscriptEventBase & { type: "turn_done"; turnId: string })
  | (TranscriptEventBase & { type: "turn_failed"; turnId: string; error: string })
  | (TranscriptEventBase & {
      type: "context_boundary";
      reason: ContextBoundaryReason;
      label: string;
      summary?: string | null;
      summaryThroughSeq?: number;
    });

export type TranscriptEventInput = TranscriptEvent extends infer Event
  ? Event extends TranscriptEvent
    ? Omit<Event, "id" | "seq" | "createdAt">
    : never
  : never;

export type CardEventType =
  | "card.created"
  | "card.updated"
  | "card.moved"
  | "card.assigned"
  | "card.completed"
  | "card.blocked"
  | "card.paused"
  | "card.terminated"
  | "comment.added"
  | "mention.created"
  | "mention.updated"
  | "mention.resolved"
  | "evidence.added"
  | "memory.written"
  | "card.ready"
  | "worker.started"
  | "worker.replied"
  | "worker.waiting"
  | "worker.cancelled"
  | "user_input.requested"
  | "user_input.answered"
  | "worker.completed"
  | "worker.failed"
  | "worker.external_synced"
  | "progress.milestone"
  | "review.approved"
  | "review.needs_changes"
  | "worktree.created"
  | "worktree.merged"
  | "worktree.conflict"
  | "worktree.discarded"
  | "card.unblocked"
  | "takeover.foreground"
  | "takeover.background"
  | "takeover.released"
  | "schedule.triggered"
  | "webhook.received"
  | "custom";

export type MessageRole = "user" | "assistant";

export type MessageStatus = "streaming" | "complete" | "failed";

export type MessagePart =
  | { type: "text"; text: string }
  | { type: "reasoning_summary"; text: string; streaming?: boolean }
  | { type: "tool_call"; toolCallId: string; name: string; input: Record<string, unknown>; status: ToolCallStatus }
  | { type: "tool_result"; toolCallId: string; output: Record<string, unknown> | null; error: string | null }
  | { type: "approval"; approvalId: string; toolCallId: string; title: string; body: string; status: ApprovalRequestStatus; payload: Record<string, unknown> }
  | { type: "card_update"; eventType: CardEventType; cardId: string | null; title: string; body: string; payload: Record<string, unknown> }
  | { type: "worker_event"; workerRunId: string; item: WorkerEventItem }
  | { type: "context_boundary"; reason: ContextBoundaryReason; label: string; summary?: string | null }
  | { type: "error"; message: string };

export interface ConversationMessage {
  id: string;
  sessionId: string;
  boardId: string;
  turnId: string;
  agentId: string | null;
  role: MessageRole;
  status: MessageStatus;
  parts: MessagePart[];
  references?: BoardMessageReference[];
  createdAt: string;
  updatedAt: string;
}

export type InboxItemOrigin = "card_worker" | "card_background" | "board_background" | "foreground_chat";

export interface CardLiveOwner {
  kind: "foreground_chat" | "background_assistant" | "worker";
  sessionId: string | null;
  sessionTitle: string | null;
  sessionPurpose: ConversationSessionPurpose | null;
  isEphemeral: boolean;
  turnId: string | null;
  workerRunId: string | null;
  agentName: string | null;
  status: "running" | "queued" | "awaiting_approval" | "awaiting_user" | "foreground_pending" | "notified";
  label: string;
}

export interface CardLiveWatcher {
  watchId: string;
  sessionId: string;
  sessionTitle: string | null;
  sessionPurpose: ConversationSessionPurpose | null;
  workerRunId: string;
  status: WorkerWatchStatus;
}

export interface ApprovalRequest {
  id: string;
  cardId?: string | null;
  sessionId: string;
  turnId: string;
  boardId: string;
  agentId: string | null;
  toolCallId: string;
  title: string;
  body: string;
  status: ApprovalRequestStatus;
  payload: Record<string, unknown>;
  createdAt: string;
  resolvedAt: string | null;
  expiresAt: string | null;
  boardName?: string | null;
  cardTitle?: string | null;
  sessionTitle?: string | null;
  sessionPurpose?: ConversationSessionPurpose | null;
  agentName?: string | null;
  toolName?: string | null;
  origin?: InboxItemOrigin;
  fileOverlaps?: WorktreeFileOverlap[];
}

export interface WorkerRun {
  id: string;
  sessionId: string | null;
  turnId: string | null;
  cardId: string | null;
  boardId: string;
  agentId: string | null;
  kind: string;
  status: WorkerRunStatus;
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
  error: string | null;
  startedAt: string;
  completedAt: string | null;
}

export interface WorkerWatch {
  id: string;
  sessionId: string;
  boardId: string;
  workerRunId: string;
  status: WorkerWatchStatus;
  terminalEventId: string | null;
  createdTurnId: string | null;
  promptTurnId: string | null;
  createdAt: string;
  updatedAt: string;
  notifiedAt: string | null;
  resolvedAt: string | null;
}

export interface ExplorerTreeEntry {
  name: string;
  path: string;
  kind: "directory" | "file";
  size?: number;
  mtimeMs?: number;
  gitStatus?: string | null;
}

export interface ExplorerFilePreview {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  kind: "text" | "markdown" | "image" | "pdf" | "binary";
  language: string;
  mimeType: string;
  content?: string;
  truncated?: boolean;
  lineCount?: number;
  rawUrl?: string;
  gitStatus?: string | null;
}

export type CardWorktreeMergeStrategy = "merge" | "squash" | "ff-only";

export type MergeQueueItemStatus =
  | "queued"
  | "syncing"
  | "validating"
  | "merging"
  | "completed"
  | "failed"
  | "cancelled";

export interface MergeQueueItem {
  id: string;
  boardId: string;
  cardId: string;
  cardTitle?: string | null;
  repoRoot: string;
  strategy: CardWorktreeMergeStrategy;
  commitMessage: string | null;
  completeCard: boolean;
  requestedBy: string | null;
  status: MergeQueueItemStatus;
  position: number;
  error: string | null;
  mergedCommit: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface WorktreeFileOverlap {
  cardId: string;
  overlappingCardId: string;
  overlappingCardTitle: string;
  files: string[];
}

export interface WorkerRunEvent {
  id: string;
  workerRunId: string;
  boardId: string;
  cardId: string | null;
  seq: number;
  item: WorkerEventItem;
  createdAt: string;
}

export interface UserQuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface StructuredUserQuestion {
  question: string;
  context?: string;
  options: UserQuestionOption[];
}

export type PromptLocale = "zh" | "en";
export type PromptLanguageMode = "follow_ui" | "zh" | "en";

export interface PromptStyleDescriptor {
  id: string;
  name: Record<PromptLocale, string>;
  tagline: Record<PromptLocale, string>;
  description: Record<PromptLocale, string>;
  badges: Record<PromptLocale, string[]>;
}

export interface PromptSettings {
  languageMode: PromptLanguageMode;
  uiLocale: PromptLocale;
  effectiveLocale: PromptLocale;
  styleId: string;
  customInstructions: string;
}

export interface UpdatePromptSettingsInput {
  languageMode?: PromptLanguageMode;
  uiLocale?: PromptLocale;
  styleId?: string;
  customInstructions?: string;
}

export type BackgroundEventScope = "workspace" | "board" | "card" | "worker" | "mention" | "approval";
export type BackgroundEventSource = "system" | "user" | "worker" | "timer" | "webhook";
export type BackgroundEventPriority = "low" | "normal" | "high";
export type BackgroundEventStatus =
  | "pending"
  | "processing"
  | "foreground_pending"
  | "foreground_processing"
  | "awaiting_user"
  | "awaiting_approval"
  | "done"
  | "ignored"
  | "deferred"
  | "failed"
  | "muted";
export type BackgroundResponseMode = "observe" | "suggest" | "auto";
export type BackgroundAgentRunStatus = "queued" | "running" | "awaiting_approval" | "completed" | "failed" | "cancelled";

export interface BackgroundAgentSettings {
  enabled: boolean;
  approvalMode: ConversationApprovalMode;
  wakeIntervalMs: number;
  maxConcurrentRuns: number;
  runTimeoutMs: number;
  runHardTimeoutMs: number;
}

export interface BackgroundAgentCardSnapshot {
  columnId: string;
  targetState: string;
  workerStatus: CardWorkerStatus;
  reviewStatus: CardReviewStatus;
  currentAgentId: string | null;
  completedAt: string | null;
}

export type CardSuspensionKind = "question" | "paused_agent" | "cancelled_worker";

export interface BackgroundEvent {
  id: string;
  type: string;
  scope: BackgroundEventScope;
  source: BackgroundEventSource;
  boardId: string | null;
  cardId: string | null;
  workerRunId: string | null;
  mentionId: string | null;
  approvalId: string | null;
  routeId: string | null;
  assignedAgentId: string | null;
  responseMode: BackgroundResponseMode;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  priority: BackgroundEventPriority;
  status: BackgroundEventStatus;
  dedupeKey: string | null;
  availableAt: string;
  attempts: number;
  occurrenceCount: number;
  handledByRunId: string | null;
  sessionId: string | null;
  turnId: string | null;
  statusNote: string | null;
  createdAt: string;
  updatedAt: string;
  boardName?: string | null;
  cardTitle?: string | null;
  sessionTitle?: string | null;
  sessionPurpose?: ConversationSessionPurpose | null;
  agentName?: string | null;
  origin?: InboxItemOrigin;
  handledRunStatus?: BackgroundAgentRunStatus | null;
  handledRunSummary?: string | null;
  handledRunError?: string | null;
  handledSessionId?: string | null;
  suspensionKind?: CardSuspensionKind | null;
}

export interface BackgroundEventRoute {
  id: string;
  eventType: string;
  boardId: string | null;
  agentId: string | null;
  responseMode: BackgroundResponseMode;
  enabled: boolean;
  priority: BackgroundEventPriority;
  createdAt: string;
  updatedAt: string;
}

export interface BackgroundAgentRun {
  id: string;
  agentId: string | null;
  boardId: string | null;
  cardId: string | null;
  sessionId: string | null;
  turnId: string | null;
  status: BackgroundAgentRunStatus;
  triggerEventIds: string[];
  cardSnapshot: BackgroundAgentCardSnapshot | null;
  summary: string | null;
  error: string | null;
  heartbeatAt: string;
  /** Total time already spent parked in awaiting_approval, in ms. Excluded from the hard timeout. */
  approvalWaitMs: number;
  /** Set while parked in awaiting_approval, null otherwise. */
  approvalWaitStartedAt: string | null;
  startedAt: string;
  completedAt: string | null;
}

export interface CardTimelineEvent {
  id: string;
  boardId: string;
  cardId: string | null;
  type: CardEventType;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface CardComment {
  id: string;
  boardId: string;
  cardId: string;
  parentId: string | null;
  authorType: CardCommentAuthorType;
  authorAgentId: string | null;
  body: string;
  createdAt: string;
}

export interface CardMention {
  id: string;
  boardId: string;
  cardId: string;
  commentId: string | null;
  fromAgentId: string | null;
  toAgentId: string;
  body: string;
  status: CardMentionStatus;
  linkedCardId: string | null;
  responseCommentId: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CardExecutionPhase = "idle" | "queued" | "running_agent" | "running_worker" | "awaiting_approval" | "awaiting_user" | "review_pending" | "failed" | "blocked" | "completed";

export interface CardExecutionState {
  phase: CardExecutionPhase;
  /** Runtime or last-run executor label (never use for card config selectors). */
  executorLabel: string | null;
  /** Non-null only when a Worker or Turn is actively queued, running, or awaiting approval. */
  activeExecutorLabel?: string | null;
  activeWorkerRunId: string | null;
  awaitingCount: number;
  liveOwner?: CardLiveOwner | null;
  liveWatchers?: CardLiveWatcher[];
}

export interface CardStats {
  cardId: string;
  commentCount: number;
  openMentionCount: number;
  execution: CardExecutionState;
  progress?: Record<string, unknown>;
}

export interface BootstrapPayload {
  config: InkVoiceConfig;
  boards: Board[];
  activeBoard: Board | null;
  columns?: BoardColumn[];
  cards?: Card[];
  cardRelations?: CardRelation[];
  cardDependencies?: CardDependency[];
  cardStats?: CardStats[];
  agents: AgentSummary[];
  skillCount: number;
}

export interface SessionMessagesPayload {
  session: ConversationSession;
  turns: ConversationTurn[];
  activeTurn: ConversationTurn | null;
  messages: ConversationMessage[];
  approvalRequests: ApprovalRequest[];
  latestSeq: number;
  oldestSeq: number;
  hasMoreBefore: boolean;
}

export interface SubmitMessageResult {
  session: ConversationSession;
  turn: ConversationTurn;
  messages: ConversationMessage[];
  latestSeq: number;
}

export interface CreateBoardInput {
  name: string;
  description?: string;
  workingDirectory?: string;
  createDefaultColumns?: boolean;
  defaultColumnKeys?: string[];
}

export type UpdateBoardExecutionSettingsInput =
  Omit<BoardExecutionSettings, "defaultExecution"> & Partial<Pick<BoardExecutionSettings, "defaultExecution">>;

export interface UpdateBoardInput {
  executionSettings?: UpdateBoardExecutionSettingsInput;
  name?: string;
  description?: string;
  workingDirectory?: string;
}

export interface SubmitBoardMessageInput {
  boardId: string;
  sessionId?: string;
  message: string;
  agentId?: string;
  modelId?: string;
  thinkingEffort?: string;
  runtimeOptions?: Record<string, string>;
  mode?: BoardMessageMode;
  taskExecutionMode?: TaskExecutionMode;
  approvalMode?: ConversationApprovalMode;
  skipPermissionPrompts?: boolean;
  runtimeMode?: ConversationRuntimeMode;
  responseMode?: "text" | "voice";
  inkMode?: import('./voiceInk.js').InkMode;
  inkContext?: string;
  inkReferenceImage?: string;
  inkBaseCallId?: string;
  voiceDiscussion?: { question: string; answer: string };
  references?: BoardMessageReference[];
}

export interface SubmitSessionMessageInput {
  boardId?: string;
  message: string;
  agentId?: string;
  modelId?: string;
  thinkingEffort?: string;
  runtimeOptions?: Record<string, string>;
  mode?: BoardMessageMode;
  taskExecutionMode?: TaskExecutionMode;
  approvalMode?: ConversationApprovalMode;
  skipPermissionPrompts?: boolean;
  runtimeMode?: ConversationRuntimeMode;
  responseMode?: "text" | "voice";
  inkMode?: import('./voiceInk.js').InkMode;
  inkContext?: string;
  inkReferenceImage?: string;
  inkBaseCallId?: string;
  voiceDiscussion?: { question: string; answer: string };
  references?: BoardMessageReference[];
}

export interface CardMessageReference {
  kind?: "card";
  cardId: string;
  title: string;
  description: string;
  priority: Priority;
  targetState: string;
  acceptanceCriteria: string;
  columnName?: string;
}

export interface FileMessageReference {
  kind: "file";
  path: string;
  name: string;
  gitStatus?: string | null;
}

export type BoardMessageReference = CardMessageReference | FileMessageReference;

export interface CreateConversationSessionInput {
  boardId: string;
  agentId?: string;
  cardId?: string | null;
  purpose?: ConversationSessionPurpose;
  entrypoint?: ConversationSessionEntrypoint;
  createdBy?: "user" | "system" | "background_agent";
  title?: string;
  runtimeMode?: ConversationRuntimeMode;
  taskExecutionMode?: TaskExecutionMode;
}

export interface UpdateConversationSessionInput {
  modelSelection?: { mode: ConversationRuntimeMode; modelId: string; thinkingEffort: string | null };
  agentId?: string;
  title?: string;
  runtimeMode?: ConversationRuntimeMode;
  taskExecutionMode?: TaskExecutionMode;
  preferredModelId?: string | null;
  thinkingEffort?: ModelThinkingEffort | null;
  runtimePreferences?: SessionRuntimePreferences;
}

export interface UpdateSessionApprovalModeInput {
  skipPermissionPrompts: boolean;
  runtimeMode?: ConversationRuntimeMode;
  approvePending?: boolean;
}

export interface UpdateSessionApprovalModeResult {
  session: ConversationSession;
  runtimeMode: ConversationRuntimeMode;
  skipPermissionPrompts: boolean;
  approvalMode: ConversationApprovalMode;
  restarted: boolean;
  autoApprovedIds: string[];
}

export interface ResolveApprovalRequestInput {
  decision: "approve" | "deny";
  message?: string;
  enableAutoApprove?: boolean;
}

export interface ResolveApprovalResult extends ApprovalRequest {
  alreadyResolved?: boolean;
  autoApproveEnabled?: boolean;
  session?: ConversationSession;
}

export interface CreateAgentInput extends NodeAppearance {
  boardId?: string;
  name: string;
  description: string;
  modelId?: string;
  skillIds?: string[];
  toolIds?: string[];
  systemPrompt?: string;
  outputContract?: string;
  permissions?: AgentPermissionConfig;
}

export interface UpdateAgentInput extends NodeAppearance {
  boardId?: string | null;
  name?: string;
  description?: string;
  modelId?: string;
  skillIds?: string[];
  toolIds?: string[];
  systemPrompt?: string;
  outputContract?: string;
  permissions?: AgentPermissionConfig;
}

export type UserNotificationKind =
  | "conversation.completed"
  | "conversation.failed"
  | "worker.completed"
  | "worker.failed"
  | "worker.needs_review";

export interface UserNotification {
  id: string;
  userId: string;
  kind: UserNotificationKind;
  dedupeKey: string;
  boardId: string;
  boardName: string | null;
  sessionId: string | null;
  sessionTitle: string | null;
  turnId: string | null;
  cardId: string | null;
  cardTitle: string | null;
  workerRunId: string | null;
  title: string;
  summary: string | null;
  createdAt: string;
  readAt: string | null;
}

export interface UserNotificationUpdatedPayload {
  userId: string;
  unreadCount: number;
  readIds?: string[];
  markAll?: boolean;
  boardId?: string | null;
  readAt?: string;
}

export type GatewayEvent =
  | { type: "bootstrap.updated"; payload: BootstrapPayload }
  | { type: "workspace.updated"; payload: { boardId: string | null; scope: "workspace" | "board" | "agents" | "skills" | "settings" | "card_activity" | "events" | "schedules" | "memories" | "merge_queue" } }
  | { type: "conversation.session.created"; payload: ConversationSession }
  | { type: "conversation.session.updated"; payload: ConversationSession }
  | { type: "conversation.session.deleted"; payload: ConversationSession }
  | { type: "turn.created"; payload: ConversationTurn }
  | { type: "turn.updated"; payload: ConversationTurn }
  | { type: "turn.completed"; payload: ConversationTurn }
  | {
      type: "voice.folio.preview";
      payload: {
        sessionId: string;
        boardId: string;
        turnId: string;
        folio: import("./voiceFolio.js").VoiceFolio;
        timing?: {
          turnStartedAtMs: number;
          serverEmitAtMs: number;
          modelFirstDeltaMs?: number;
          firstDrawActionMs?: number;
        };
      };
    }
  | {
      type: "voice.canvas.preview";
      payload: {
        sessionId: string;
        boardId: string;
        turnId: string;
        scene: import("./canvasV2/types.js").CanvasSceneV2;
        activeFrameId?: string;
        activeLayerId?: string;
        timing?: {
          turnStartedAtMs: number;
          serverEmitAtMs: number;
          modelFirstDeltaMs?: number;
          firstDrawActionMs?: number;
        };
      };
    }
  | {
      type: "voice.canvas.commit";
      payload: {
        sessionId?: string;
        boardId: string;
        turnId?: string;
        deskRevision: number;
        activePageId: string | null;
        scene: import("./canvasV2/types.js").CanvasSceneV2 | null;
        action?: "draw" | "diagram" | "edit" | "clear" | "new_page" | "select_page" | "user_patch";
      };
    }
  | { type: "transcript.event"; payload: TranscriptEvent }
  | { type: "approval.created"; payload: ApprovalRequest }
  | { type: "approval.updated"; payload: ApprovalRequest }
  | { type: "worker_run.created"; payload: WorkerRun }
  | { type: "worker_run.updated"; payload: WorkerRun }
  | { type: "worker_run.event"; payload: WorkerRunEvent }
  | { type: "worker_watch.created"; payload: WorkerWatch }
  | { type: "worker_watch.updated"; payload: WorkerWatch }
  | { type: "card_event.created"; payload: CardTimelineEvent }
  | { type: "card.updated"; payload: Card }
  | { type: "tool.completed"; payload: AgentToolCall }
  | { type: "comment.created"; payload: CardComment }
  | { type: "mention.created"; payload: CardMention }
  | { type: "mention.updated"; payload: CardMention }
  | { type: "background.event.created"; payload: BackgroundEvent }
  | { type: "background.event.updated"; payload: BackgroundEvent }
  | { type: "background.route.updated"; payload: BackgroundEventRoute }
  | { type: "background.settings.updated"; payload: BackgroundAgentSettings }
  | { type: "background.run.created"; payload: BackgroundAgentRun }
  | { type: "background.run.updated"; payload: BackgroundAgentRun }
  | { type: "merge_queue.updated"; payload: MergeQueueItem }
  | { type: "notification.created"; payload: UserNotification }
  | { type: "notification.updated"; payload: UserNotificationUpdatedPayload };

