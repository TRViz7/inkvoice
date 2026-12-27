import { z } from "zod";
import { inkModes } from './voiceInk.js';
import { MAX_INK_CONTEXT_CHARS } from './inkDesign.js';
import { isSafeWorkspaceRelativePath, normalizeWorkspaceRelativePath } from "./atMention.js";
export {
  speechSynthesisSchema,
  speechTranscriptionSettingsSchema,
  speechCosyVoiceSettingsSchema,
  speechMiniMaxSettingsSchema,
  speechKittenTtsSettingsSchema,
  speechEdgeTtsSettingsSchema,
  speechAzureSettingsSchema,
  speechSherpaOnnxSettingsSchema,
  updateSpeechSettingsSchema
} from "./speechSchema.js";

export const createBoardSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  workingDirectory: z.string().optional(),
  createDefaultColumns: z.boolean().optional(),
  defaultColumnKeys: z.array(z.string().min(1)).optional()
});

const nodeAppearanceFields = {
  avatarUrl: z.string().max(2048).refine(value => !value || /^https?:\/\//i.test(value) || /^\/(?!\/)/.test(value), "Use an HTTP(S) or workspace image URL.").optional(),
  icon: z.string().max(32).optional(),
  themeColor: z.string().regex(/^$|^#[0-9a-fA-F]{6}$/).optional()
};
const workerRuntimeSchema = z.enum(["codex", "agy", "pi"]);
const workerReviewModeSchema = z.enum(["manual", "agent_review"]);
const workerOptions = {
  modelId: z.string().trim().min(1).optional(),
  thinkingEffort: z.string().trim().min(1).optional(),
  reviewMode: workerReviewModeSchema.optional(),
  skipPermissionPrompts: z.boolean().optional()
};
const workerPresetSchema = z.object({
  ...nodeAppearanceFields,
  id: z.string().min(1),
  name: z.string().trim().min(1),
  runtime: workerRuntimeSchema,
  promptTemplate: z.string().optional(),
  progressSkillId: z.string().min(1).optional(),
  ...workerOptions
});
const boardDefaultWorkerConfigSchema = z.object({
  runtime: workerRuntimeSchema,
  presetId: z.string().min(1).optional(),
  ...workerOptions
});
const agentExecutionSchema = z.object({ mode: z.literal("agent") });
const workerExecutionSchema = z.object({
  mode: z.literal("worker"),
  runtime: workerRuntimeSchema,
  presetId: z.string().min(1).optional(),
  ...workerOptions
});
const toolWorkerConfigSchema = z.object({
  runtime: workerRuntimeSchema,
  presetId: z.string().min(1).optional(),
  modelId: z.string().trim().min(1).optional(),
  thinkingEffort: z.string().trim().min(1).optional()
});
export const boardWorkspaceContextSettingsSchema = z.object({
  autoInjectAgentsMd: z.boolean().optional(),
  autoDiscoverSkills: z.boolean().optional(),
  disabledWorkspaceSkills: z.array(z.string().trim().min(1).max(512)).max(200).optional()
});

export const boardExecutionSettingsSchema = z.object({
  readyDispatchMode: z.enum(["agent", "direct_worker"]).optional(),
  defaultWorker: boardDefaultWorkerConfigSchema.nullable().optional(),
  defaultExecution: z.discriminatedUnion("mode", [agentExecutionSchema, workerExecutionSchema]).optional(),
  defaultToolWorker: toolWorkerConfigSchema.optional(),
  workerPresets: z.array(workerPresetSchema).max(50).refine((presets) => new Set(presets.map((preset) => preset.id)).size === presets.length, "Worker presets must have distinct IDs."),
  workerConcurrency: z.number().int().min(1).max(10),
  workspaceIsolation: z.enum(["shared", "worktree"]).optional(),
  worktreeBaseBranch: z.string().trim().min(1).max(120).optional(),
  workspaceContext: boardWorkspaceContextSettingsSchema.optional()
});

export const updateBoardSchema = z.object({
  executionSettings: boardExecutionSettingsSchema.optional(),
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  workingDirectory: z.string().optional()
});

const modelApiStyleSchema = z.enum(["responses", "chat_completions", "completion", "completions", "chat", "chat-completions"]);
const modelProviderProxyModeSchema = z.enum(["direct", "env", "custom"]);
export const modelThinkingEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

const modelThinkingSchema = z
  .object({
    effort: modelThinkingEffortSchema.optional(),
    mode: z.string().optional(),
    summary: z.enum(["auto", "concise", "detailed"]).optional(),
    supportedEfforts: z.array(modelThinkingEffortSchema).nullable().optional()
  })
  .nullable()
  .optional();

const runtimeThinkingEffortSchema = z.string().trim().min(1).max(64);
const runtimeOptionsSchema = z.record(z.string().min(1).max(64), z.string().min(1).max(128));

const editableModelSchema = z.object({
  id: z.string().min(1).optional(),
  label: z.string().optional(),
  model: z.string().min(1),
  baseUrl: z.string().nullable().optional(),
  apiKey: z.string().nullable().optional(),
  apiStyle: modelApiStyleSchema.nullable().optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
  thinking: modelThinkingSchema,
  fallbackModels: z.array(z.string()).optional()
});

const editableModelProviderSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  baseUrl: z.string().nullable().optional(),
  apiKey: z.string().nullable().optional(),
  apiStyle: modelApiStyleSchema.optional(),
  proxyMode: modelProviderProxyModeSchema.nullable().optional(),
  proxyUrl: z.string().nullable().optional(),
  models: z.array(editableModelSchema).min(1)
});

export const mainAgentRuntimeConfigSchema = z.object({
  mode: z.enum(["inkvoice", "pi", "codex", "agy", "claude"]),
  modelId: z.string().trim().min(1).nullable().optional(),
  thinkingEffort: runtimeThinkingEffortSchema.nullable().optional(),
  skipPermissionPrompts: z.boolean().optional()
});

export const globalWorkerDefaultsSchema = z.object({
  runtime: workerRuntimeSchema,
  presetId: z.string().trim().min(1).nullable().optional(),
  modelId: z.string().trim().min(1).nullable().optional(),
  thinkingEffort: z.string().trim().min(1).nullable().optional(),
  reviewMode: workerReviewModeSchema.optional(),
  skipPermissionPrompts: z.boolean().optional()
});

export const auxiliaryModelsConfigSchema = z.object({
  commitModelId: z.string().trim().min(1).nullable().optional(),
  fastModelId: z.string().trim().min(1).nullable().optional(),
  strongModelId: z.string().trim().min(1).nullable().optional(),
  embeddingModelId: z.string().trim().min(1).nullable().optional()
});

export const updateModelConfigSchema = z.object({
  models: z.object({
    defaultModelId: z.string().min(1),
    providers: z.array(editableModelProviderSchema).min(1)
  }),
  mainRuntime: mainAgentRuntimeConfigSchema.optional(),
  backgroundRuntime: mainAgentRuntimeConfigSchema.nullable().optional(),
  voiceRuntime: mainAgentRuntimeConfigSchema.nullable().optional(),
  defaultWorker: globalWorkerDefaultsSchema.optional(),
  auxiliaryModels: auxiliaryModelsConfigSchema.optional(),
  workerPresets: z.array(workerPresetSchema).max(50).refine(
    (presets) => new Set(presets.map((preset) => preset.id)).size === presets.length,
    "Worker presets must have distinct IDs."
  ).optional()
});

export const taskExecutionModeSchema = z.enum(["auto", "card", "direct"]);

const cardMessageReferenceSchema = z.object({
  kind: z.literal("card").optional(),
  cardId: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  priority: z.enum(["low", "medium", "high", "urgent"]),
  targetState: z.string(),
  acceptanceCriteria: z.string(),
  columnName: z.string().optional()
});

const fileMessageReferenceSchema = z.object({
  kind: z.literal("file"),
  path: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .refine(isSafeWorkspaceRelativePath, "File reference path must be a safe relative workspace path.")
    .transform((value) => normalizeWorkspaceRelativePath(value)!),
  name: z.string().trim().min(1).max(255),
  gitStatus: z.string().max(16).nullable().optional()
});

export const boardMessageReferenceSchema = z.union([
  fileMessageReferenceSchema,
  cardMessageReferenceSchema
]);

const voiceDiscussion = z.object({ question: z.string().max(12000), answer: z.string().max(380) }).optional();
const inkReferenceImage = z.string().max(900_000).regex(/^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/).optional();

export const submitBoardMessageSchema = z.object({
  boardId: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  message: z.string().min(1),
  agentId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  thinkingEffort: runtimeThinkingEffortSchema.optional(),
  runtimeOptions: runtimeOptionsSchema.optional(),
  mode: z.enum(["chat", "task", "auto"]).optional(),
  taskExecutionMode: taskExecutionModeSchema.optional(),
  approvalMode: z.enum(["ask", "auto"]).optional(),
  skipPermissionPrompts: z.boolean().optional(),
  runtimeMode: z.enum(["inkvoice", "pi", "codex", "agy", "claude"]).optional(),
  responseMode: z.enum(["text", "voice"]).optional(),
  inkMode: z.enum(inkModes).optional(),
  inkContext: z.string().max(MAX_INK_CONTEXT_CHARS).optional(),
  inkReferenceImage,
  inkBaseCallId: z.string().min(1).max(180).optional(),
  voiceDiscussion,
  references: z.array(boardMessageReferenceSchema).max(60).optional()
});

export const submitSessionMessageSchema = z.object({
  boardId: z.string().min(1).optional(),
  message: z.string().min(1),
  agentId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  thinkingEffort: runtimeThinkingEffortSchema.optional(),
  runtimeOptions: runtimeOptionsSchema.optional(),
  mode: z.enum(["chat", "task", "auto"]).optional(),
  taskExecutionMode: taskExecutionModeSchema.optional(),
  approvalMode: z.enum(["ask", "auto"]).optional(),
  skipPermissionPrompts: z.boolean().optional(),
  runtimeMode: z.enum(["inkvoice", "pi", "codex", "agy", "claude"]).optional(),
  responseMode: z.enum(["text", "voice"]).optional(),
  inkMode: z.enum(inkModes).optional(),
  inkContext: z.string().max(MAX_INK_CONTEXT_CHARS).optional(),
  inkReferenceImage,
  inkBaseCallId: z.string().min(1).max(180).optional(),
  voiceDiscussion,
  references: z.array(boardMessageReferenceSchema).max(60).optional()
});

export const createConversationSessionSchema = z.object({
  boardId: z.string().min(1),
  agentId: z.string().min(1).optional(),
  cardId: z.string().min(1).nullable().optional(),
  purpose: z.enum(["chat", "card_task", "background_event"]).optional(),
  entrypoint: z.enum(["conversation", "voice", "background_agent"]).optional(),
  createdBy: z.enum(["user", "system", "background_agent"]).optional(),
  title: z.string().min(1).optional(),
  runtimeMode: z.enum(["inkvoice", "pi", "codex", "agy", "claude"]).optional(),
  taskExecutionMode: taskExecutionModeSchema.optional()
});

const runtimePreferenceSchema = z.object({
  modelId: z.string().trim().min(1).nullable().optional(),
  thinkingEffort: runtimeThinkingEffortSchema.nullable().optional(),
  runtimeOptions: runtimeOptionsSchema.optional(),
  skipPermissionPrompts: z.boolean().optional()
});

export const updateConversationSessionSchema = z.object({
  modelSelection: z.object({
    mode: z.enum(["inkvoice", "pi", "codex", "agy", "claude"]),
    modelId: z.string().trim().min(1),
    thinkingEffort: runtimeThinkingEffortSchema.nullable()
  }).optional(),
  agentId: z.string().min(1).optional(),
  title: z.string().trim().min(1).max(96).optional(),
  runtimeMode: z.enum(["inkvoice", "pi", "codex", "agy", "claude"]).optional(),
  taskExecutionMode: taskExecutionModeSchema.optional(),
  preferredModelId: z.string().trim().min(1).nullable().optional(),
  thinkingEffort: modelThinkingEffortSchema.nullable().optional(),
  runtimePreferences: z.partialRecord(z.enum(["inkvoice", "pi", "codex", "agy", "claude"]), runtimePreferenceSchema).optional()
});

export const globalVoiceSessionSchema = z.object({
  boardId: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
  runtimeMode: z.enum(["inkvoice", "pi", "codex", "agy", "claude"]).optional()
});

export const resetSessionContextSchema = z.object({
  reason: z.enum(["cross_day", "compaction", "manual"]).optional(),
  label: z.string().trim().min(1).max(160).optional()
});

export const updateSessionApprovalModeSchema = z.object({
  skipPermissionPrompts: z.boolean(),
  runtimeMode: z.enum(["inkvoice", "pi", "codex", "agy", "claude"]).optional(),
  approvePending: z.boolean().optional()
});

export const resolveApprovalRequestSchema = z.object({
  decision: z.enum(["approve", "deny"]),
  message: z.string().optional(),
  enableAutoApprove: z.boolean().optional()
});

