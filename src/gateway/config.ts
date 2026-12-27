import type {
  AgentModelConfig,
  AuxiliaryModelsConfig,
  ConfiguredModel,
  ConfiguredModelProvider,
  ConversationRuntimeMode,
  EditableConfiguredModel,
  EditableConfiguredModelProvider,
  EditableInkVoiceConfig,
  GlobalWorkerDefaults,
  InkVoiceConfig,
  MainAgentRuntimeConfig,
  ModelApiStyle,
  ModelProviderProxyMode,
  ModelThinkingConfig,
  ModelThinkingEffort,
  WorkerPreset,
  WorkerReviewMode,
  WorkerRuntime
} from "../shared/types.js";
import { sanitizeProxyUrlForDisplay } from "./envProxy.js";

export type InternalConfiguredModel = EditableConfiguredModel;
export type InternalConfiguredProvider = EditableConfiguredModelProvider;
export type InternalInkVoiceConfig = EditableInkVoiceConfig;
export type ResolvedModelConfig = ConfiguredModel &
  Pick<EditableConfiguredModel, "baseUrl" | "apiKey"> & {
    proxyMode: ModelProviderProxyMode | null;
    proxyUrl: string | null;
  };

const DEFAULT_PROVIDER_ID = "openai";
const DEFAULT_MODEL_ID = `${DEFAULT_PROVIDER_ID}:gpt-4.1`;

export const DEFAULT_MAIN_RUNTIME: MainAgentRuntimeConfig = {
  mode: "inkvoice",
  modelId: null,
  thinkingEffort: null,
  skipPermissionPrompts: false
};

export const DEFAULT_WORKER_CONFIG: GlobalWorkerDefaults = {
  runtime: "codex",
  presetId: null,
  modelId: null,
  thinkingEffort: null,
  reviewMode: "manual",
  skipPermissionPrompts: true
};

export const DEFAULT_AUXILIARY_MODELS: AuxiliaryModelsConfig = {
  commitModelId: null,
  fastModelId: null,
  strongModelId: null,
  embeddingModelId: null
};

export const DEFAULT_CONFIG: InternalInkVoiceConfig = {
  models: {
    defaultModelId: DEFAULT_MODEL_ID,
    providers: [
      {
        id: DEFAULT_PROVIDER_ID,
        label: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apiKey: null,
        apiStyle: "responses",
        proxyMode: null,
        proxyUrl: null,
        models: [
          {
            id: DEFAULT_MODEL_ID,
            label: "GPT-4.1",
            provider: DEFAULT_PROVIDER_ID,
            providerLabel: "OpenAI",
            model: "gpt-4.1",
            baseUrl: null,
            apiKey: null,
            apiStyle: null,
            contextWindow: 128000,
            thinking: { effort: "medium", summary: "auto" },
            fallbackModels: []
          }
        ]
      }
    ]
  },
  mainRuntime: { ...DEFAULT_MAIN_RUNTIME },
  backgroundRuntime: null,
  voiceRuntime: null,
  defaultWorker: { ...DEFAULT_WORKER_CONFIG },
  auxiliaryModels: { ...DEFAULT_AUXILIARY_MODELS },
  workerPresets: []
};

export function normalizeConfig(value: unknown): InternalInkVoiceConfig {
  if (!isRecord(value) || !isRecord(value.models)) return cloneInternalConfig(DEFAULT_CONFIG);

  const providers = Array.isArray(value.models.providers)
    ? value.models.providers.map(normalizeProvider).filter((provider): provider is InternalConfiguredProvider => Boolean(provider))
    : [];
  const uniqueProviders = dedupeById(providers);
  const flattenedModels = uniqueProviders.flatMap((provider) => provider.models);
  if (uniqueProviders.length === 0 || flattenedModels.length === 0) return cloneInternalConfig(DEFAULT_CONFIG);

  const requestedDefaultModelId = stringValue(value.models.defaultModelId);
  const defaultModelId = flattenedModels.some((model) => model.id === requestedDefaultModelId)
    ? requestedDefaultModelId
    : flattenedModels[0].id;
  const validInkVoiceModelIds = new Set(flattenedModels.map((model) => model.id));
  const workerPresets = normalizeWorkerPresets(value.workerPresets);

  return {
    models: {
      defaultModelId,
      providers: uniqueProviders
    },
    mainRuntime: normalizeRuntimeConfig(value.mainRuntime, validInkVoiceModelIds, false),
    backgroundRuntime: value.backgroundRuntime == null ? null : normalizeRuntimeConfig(value.backgroundRuntime, validInkVoiceModelIds, true),
    voiceRuntime: value.voiceRuntime == null ? null : normalizeRuntimeConfig(value.voiceRuntime, validInkVoiceModelIds, true),
    defaultWorker: normalizeDefaultWorker(value.defaultWorker, workerPresets),
    auxiliaryModels: normalizeAuxiliaryModels(value.auxiliaryModels, validInkVoiceModelIds),
    workerPresets
  };
}

export function publicConfig(config: InternalInkVoiceConfig): InkVoiceConfig {
  return {
    models: {
      defaultModelId: config.models.defaultModelId,
      providers: config.models.providers.map(publicProvider)
    },
    mainRuntime: cloneRuntimeConfig(config.mainRuntime ?? DEFAULT_MAIN_RUNTIME),
    backgroundRuntime: config.backgroundRuntime ? cloneRuntimeConfig(config.backgroundRuntime) : null,
    voiceRuntime: config.voiceRuntime ? cloneRuntimeConfig(config.voiceRuntime) : null,
    defaultWorker: cloneDefaultWorker(config.defaultWorker ?? DEFAULT_WORKER_CONFIG),
    auxiliaryModels: cloneAuxiliaryModels(config.auxiliaryModels ?? DEFAULT_AUXILIARY_MODELS),
    workerPresets: cloneWorkerPresets(config.workerPresets)
  };
}

export function editableConfig(config: InternalInkVoiceConfig): EditableInkVoiceConfig {
  return cloneInternalConfig(config);
}

export function getMainAgentRuntimeConfig(config: Pick<InkVoiceConfig, "mainRuntime"> | null | undefined): MainAgentRuntimeConfig {
  return cloneRuntimeConfig(config?.mainRuntime ?? DEFAULT_MAIN_RUNTIME);
}

export function getBackgroundAgentRuntimeConfig(
  config: Pick<InkVoiceConfig, "mainRuntime" | "backgroundRuntime"> | null | undefined
): MainAgentRuntimeConfig {
  if (config?.backgroundRuntime) return cloneRuntimeConfig(config.backgroundRuntime);
  return getMainAgentRuntimeConfig(config);
}

export function getVoiceAgentRuntimeConfig(
  config: Pick<InkVoiceConfig, "mainRuntime" | "voiceRuntime"> | null | undefined
): MainAgentRuntimeConfig {
  if (config?.voiceRuntime) return cloneRuntimeConfig(config.voiceRuntime);
  return getMainAgentRuntimeConfig(config);
}

export function getDefaultWorkerConfig(
  config: Pick<InkVoiceConfig, "defaultWorker"> | null | undefined
): GlobalWorkerDefaults {
  return cloneDefaultWorker(config?.defaultWorker ?? DEFAULT_WORKER_CONFIG);
}

export function getAuxiliaryModelsConfig(
  config: Pick<InkVoiceConfig, "auxiliaryModels"> | null | undefined
): AuxiliaryModelsConfig {
  return cloneAuxiliaryModels(config?.auxiliaryModels ?? DEFAULT_AUXILIARY_MODELS);
}

export function getGlobalWorkerPresets(
  config: Pick<InkVoiceConfig, "workerPresets"> | null | undefined
): WorkerPreset[] {
  return cloneWorkerPresets(config?.workerPresets);
}

export function getConfiguredModels(config: InkVoiceConfig): ConfiguredModel[] {
  return config.models.providers.flatMap((provider) => provider.models);
}

export function getDefaultConfiguredModel(config: InkVoiceConfig): ConfiguredModel {
  const models = getConfiguredModels(config);
  return models.find((model) => model.id === config.models.defaultModelId) ?? models[0] ?? publicConfig(DEFAULT_CONFIG).models.providers[0].models[0];
}

export function resolveConfiguredModel(agentModel: AgentModelConfig | null | undefined, config: InternalInkVoiceConfig): ResolvedModelConfig {
  const models = config.models.providers.flatMap((provider) => provider.models.map((model) => resolveProviderModel(provider, model)));
  if (agentModel?.id) {
    const byId = models.find((model) => model.id === agentModel.id);
    if (byId) return byId;
  }
  if (agentModel?.provider && agentModel.model) {
    const byProviderAndName = models.find((model) => model.provider === agentModel.provider && model.model === agentModel.model);
    if (byProviderAndName) return byProviderAndName;
  }
  return models.find((model) => model.id === config.models.defaultModelId) ?? models[0] ?? resolveProviderModel(DEFAULT_CONFIG.models.providers[0], DEFAULT_CONFIG.models.providers[0].models[0]);
}

export function configuredModelToAgentModel(model: Pick<ConfiguredModel, "id" | "provider" | "model" | "fallbackModels">): AgentModelConfig {
  return {
    id: model.id,
    provider: model.provider,
    model: model.model,
    fallbackModels: model.fallbackModels
  };
}

function normalizeProvider(value: unknown): InternalConfiguredProvider | null {
  if (!isRecord(value)) return null;
  const id = stringValue(value.id);
  if (!id) return null;

  const label = stringValue(value.label) || id;
  const rawModels = Array.isArray(value.models) ? value.models : [];
  const baseUrl = nullableString(value.baseUrl ?? value.baseURL) ?? firstModelString(rawModels, "baseUrl", "baseURL");
  const apiKey = nullableString(value.apiKey) ?? firstModelString(rawModels, "apiKey");
  const apiStyle = normalizeApiStyle(value.apiStyle ?? value.apiInterface ?? value.interface) ?? firstModelApiStyle(rawModels) ?? "responses";
  const proxyMode = normalizeProxyMode(value.proxyMode);
  const proxyUrl = nullableString(value.proxyUrl ?? value.proxyURL);
  const models = rawModels
    .map((model) => normalizeModel(model, { id, label, baseUrl, apiKey, apiStyle }))
    .filter((model): model is InternalConfiguredModel => Boolean(model));
  if (models.length === 0) return null;

  return {
    id,
    label,
    baseUrl,
    apiKey,
    apiStyle,
    proxyMode,
    proxyUrl,
    models
  };
}

function normalizeModel(
  value: unknown,
  provider: Pick<InternalConfiguredProvider, "id" | "label" | "baseUrl" | "apiKey" | "apiStyle">
): InternalConfiguredModel | null {
  if (!isRecord(value)) return null;
  const modelName = stringValue(value.model);
  if (!modelName) return null;

  const rawId = stringValue(value.id) || modelName;
  const id = rawId.startsWith(`${provider.id}:`) ? rawId : `${provider.id}:${rawId}`;
  const label = stringValue(value.label) || modelName;
  const rawBaseUrl = nullableString(value.baseUrl ?? value.baseURL);
  const rawApiKey = nullableString(value.apiKey);
  const rawApiStyle = normalizeApiStyle(value.apiStyle ?? value.apiInterface ?? value.interface);
  const baseUrl = rawBaseUrl;
  const apiKey = rawApiKey;
  const apiStyle = rawApiStyle;
  const fallbackModels = Array.isArray(value.fallbackModels)
    ? value.fallbackModels.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean)
    : [];

  return {
    id,
    label,
    provider: provider.id,
    providerLabel: provider.label,
    model: modelName,
    baseUrl,
    apiKey,
    apiStyle,
    contextWindow: normalizeContextWindow(value.contextWindow),
    thinking: normalizeThinking(value.thinking),
    fallbackModels
  };
}

function publicProvider(provider: InternalConfiguredProvider): ConfiguredModelProvider {
  return {
    id: provider.id,
    label: provider.label,
    baseUrl: provider.baseUrl,
    apiStyle: provider.apiStyle,
    proxyMode: provider.proxyMode ?? null,
    proxyUrl: sanitizeProxyUrlForDisplay(provider.proxyUrl) ?? null,
    models: provider.models.map((model) => ({
      id: model.id,
      label: model.label,
      provider: model.provider,
      providerLabel: model.providerLabel,
      model: model.model,
      apiStyle: model.apiStyle ?? provider.apiStyle,
      contextWindow: model.contextWindow ?? null,
      thinking: model.thinking ? { ...model.thinking } : null,
      fallbackModels: [...model.fallbackModels]
    }))
  };
}

function resolveProviderModel(provider: InternalConfiguredProvider, model: InternalConfiguredModel): ResolvedModelConfig {
  return {
    ...model,
    baseUrl: model.baseUrl ?? provider.baseUrl,
    apiKey: model.apiKey ?? provider.apiKey,
    apiStyle: model.apiStyle ?? provider.apiStyle,
    proxyMode: provider.proxyMode ?? null,
    proxyUrl: provider.proxyUrl ?? null
  };
}

function normalizeProxyMode(value: unknown): ModelProviderProxyMode | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "direct" || normalized === "env" || normalized === "custom") {
    return normalized;
  }
  return null;
}

function normalizeApiStyle(value: unknown): ModelApiStyle | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "responses") return "responses";
  if (normalized === "chat_completions" || normalized === "chat-completions" || normalized === "chat" || normalized === "completion" || normalized === "completions") {
    return "chat_completions";
  }
  return null;
}

function normalizeThinking(value: unknown): ModelThinkingConfig | null {
  if (!isRecord(value)) return null;
  const thinking: ModelThinkingConfig = {};
  const effort = normalizeThinkingEffort(value.effort);
  const summary = normalizeThinkingSummary(value.summary);
  const mode = stringValue(value.mode);
  if (effort) thinking.effort = effort;
  if (summary) thinking.summary = summary;
  if (mode) thinking.mode = mode;
  if (Array.isArray(value.supportedEfforts)) {
    const valid = [...new Set(value.supportedEfforts.map(normalizeThinkingEffort).filter((item): item is ModelThinkingEffort => item !== null))];
    thinking.supportedEfforts = valid;
  }
  return Object.keys(thinking).length > 0 ? thinking : null;
}

function normalizeThinkingEffort(value: unknown): ModelThinkingEffort | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(normalized)) return normalized as ModelThinkingEffort;
  return null;
}

function normalizeThinkingSummary(value: unknown): ModelThinkingConfig["summary"] | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "auto" || normalized === "concise" || normalized === "detailed") return normalized;
  return null;
}

function normalizeContextWindow(value: unknown) {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

function dedupeById<T extends { id: string }>(items: T[]) {
  const seen = new Set<string>();
  const next: T[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    next.push(item);
  }
  return next;
}

function cloneInternalConfig(config: InternalInkVoiceConfig): InternalInkVoiceConfig {
  return {
    models: {
      defaultModelId: config.models.defaultModelId,
      providers: config.models.providers.map((provider) => ({
        ...provider,
        models: provider.models.map((model) => ({
          ...model,
          thinking: model.thinking ? { ...model.thinking } : null,
          fallbackModels: [...model.fallbackModels]
        }))
      }))
    },
    mainRuntime: cloneRuntimeConfig(config.mainRuntime ?? DEFAULT_MAIN_RUNTIME),
    backgroundRuntime: config.backgroundRuntime ? cloneRuntimeConfig(config.backgroundRuntime) : null,
    voiceRuntime: config.voiceRuntime ? cloneRuntimeConfig(config.voiceRuntime) : null,
    defaultWorker: cloneDefaultWorker(config.defaultWorker ?? DEFAULT_WORKER_CONFIG),
    auxiliaryModels: cloneAuxiliaryModels(config.auxiliaryModels ?? DEFAULT_AUXILIARY_MODELS),
    workerPresets: cloneWorkerPresets(config.workerPresets)
  };
}

function normalizeWorkerRuntime(value: unknown): WorkerRuntime {
  if (value === "codex" || value === "agy" || value === "pi") return value;
  return "codex";
}

function normalizeWorkerReviewMode(value: unknown): WorkerReviewMode | undefined {
  if (value === "manual" || value === "agent_review") return value;
  return undefined;
}

function normalizeDefaultWorker(value: unknown, presets?: WorkerPreset[]): GlobalWorkerDefaults {
  if (!isRecord(value)) return { ...DEFAULT_WORKER_CONFIG };
  const runtime = normalizeWorkerRuntime(value.runtime);
  const rawPresetId = nullableString(value.presetId);
  const presetId = rawPresetId && (!presets || presets.some((p) => p.id === rawPresetId && p.runtime === runtime))
    ? rawPresetId
    : null;
  const modelId = nullableString(value.modelId);
  const thinkingEffort = nullableString(value.thinkingEffort);
  const reviewMode = normalizeWorkerReviewMode(value.reviewMode) ?? "manual";
  const skipPermissionPrompts = typeof value.skipPermissionPrompts === "boolean"
    ? value.skipPermissionPrompts
    : true;
  return {
    runtime,
    presetId,
    modelId,
    thinkingEffort,
    reviewMode,
    skipPermissionPrompts
  };
}

function cloneDefaultWorker(config: GlobalWorkerDefaults): GlobalWorkerDefaults {
  return {
    runtime: normalizeWorkerRuntime(config.runtime),
    presetId: config.presetId ?? null,
    modelId: config.modelId ?? null,
    thinkingEffort: config.thinkingEffort ?? null,
    reviewMode: normalizeWorkerReviewMode(config.reviewMode) ?? "manual",
    skipPermissionPrompts: typeof config.skipPermissionPrompts === "boolean" ? config.skipPermissionPrompts : true
  };
}

function normalizeAuxiliaryModels(value: unknown, validInkVoiceModelIds: Set<string>): AuxiliaryModelsConfig {
  if (!isRecord(value)) return { ...DEFAULT_AUXILIARY_MODELS };
  const validOrNull = (raw: unknown) => {
    const id = nullableString(raw);
    return id && validInkVoiceModelIds.has(id) ? id : null;
  };
  return {
    commitModelId: validOrNull(value.commitModelId),
    fastModelId: validOrNull(value.fastModelId),
    strongModelId: validOrNull(value.strongModelId),
    embeddingModelId: nullableString(value.embeddingModelId)
  };
}

function cloneAuxiliaryModels(config: AuxiliaryModelsConfig): AuxiliaryModelsConfig {
  return {
    commitModelId: config.commitModelId ?? null,
    fastModelId: config.fastModelId ?? null,
    strongModelId: config.strongModelId ?? null,
    embeddingModelId: config.embeddingModelId ?? null
  };
}

function normalizeWorkerPresets(value: unknown): WorkerPreset[] {
  if (!Array.isArray(value)) return [];
  const next: WorkerPreset[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = stringValue(item.id);
    const name = stringValue(item.name);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const runtime = normalizeWorkerRuntime(item.runtime);
    const modelId = stringValue(item.modelId) || undefined;
    const thinkingEffort = stringValue(item.thinkingEffort) || undefined;
    const promptTemplate = typeof item.promptTemplate === "string" && item.promptTemplate.length > 0 ? item.promptTemplate : undefined;
    const progressSkillId = stringValue(item.progressSkillId) || undefined;
    const reviewMode = normalizeWorkerReviewMode(item.reviewMode);
    const skipPermissionPrompts = typeof item.skipPermissionPrompts === "boolean" ? item.skipPermissionPrompts : undefined;
    const avatarUrl = stringValue(item.avatarUrl) || undefined;
    const icon = stringValue(item.icon) || undefined;
    const themeColor = stringValue(item.themeColor) || undefined;
    next.push({
      id,
      name,
      runtime,
      ...(modelId ? { modelId } : {}),
      ...(thinkingEffort ? { thinkingEffort } : {}),
      ...(promptTemplate ? { promptTemplate } : {}),
      ...(progressSkillId ? { progressSkillId } : {}),
      ...(reviewMode ? { reviewMode } : {}),
      ...(skipPermissionPrompts !== undefined ? { skipPermissionPrompts } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(icon ? { icon } : {}),
      ...(themeColor ? { themeColor } : {})
    });
  }
  return next;
}

function cloneWorkerPresets(presets?: WorkerPreset[] | null): WorkerPreset[] {
  return Array.isArray(presets) ? presets.map((preset) => ({ ...preset })) : [];
}

function normalizeRuntimeMode(value: unknown): ConversationRuntimeMode {
  if (value === "pi" || value === "codex" || value === "agy" || value === "claude" || value === "inkvoice") return value;
  return "inkvoice";
}

function normalizeRuntimeConfig(
  value: unknown,
  validInkVoiceModelIds: Set<string>,
  defaultSkipPermissionPrompts: boolean
): MainAgentRuntimeConfig {
  if (!isRecord(value)) {
    return {
      mode: "inkvoice",
      modelId: null,
      thinkingEffort: null,
      skipPermissionPrompts: defaultSkipPermissionPrompts
    };
  }
  const mode = normalizeRuntimeMode(value.mode);
  const rawModelId = nullableString(value.modelId);
  const modelId = mode === "inkvoice"
    ? (rawModelId && validInkVoiceModelIds.has(rawModelId) ? rawModelId : null)
    : rawModelId;
  const rawThinkingEffort = nullableString(value.thinkingEffort);
  const thinkingEffort = mode === "inkvoice"
    ? normalizeThinkingEffort(rawThinkingEffort)
    : rawThinkingEffort;
  const skipPermissionPrompts = typeof value.skipPermissionPrompts === "boolean"
    ? value.skipPermissionPrompts
    : defaultSkipPermissionPrompts;
  return {
    mode,
    modelId,
    thinkingEffort,
    skipPermissionPrompts
  };
}

function cloneRuntimeConfig(config: MainAgentRuntimeConfig): MainAgentRuntimeConfig {
  return {
    mode: normalizeRuntimeMode(config.mode),
    modelId: config.modelId ?? null,
    thinkingEffort: config.thinkingEffort ?? null,
    skipPermissionPrompts: config.skipPermissionPrompts ?? false
  };
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function nullableString(value: unknown) {
  const next = stringValue(value);
  return next || null;
}

function firstModelString(models: unknown[], ...keys: string[]) {
  for (const model of models) {
    if (!isRecord(model)) continue;
    for (const key of keys) {
      const value = nullableString(model[key]);
      if (value) return value;
    }
  }
  return null;
}

function firstModelApiStyle(models: unknown[]) {
  for (const model of models) {
    if (!isRecord(model)) continue;
    const value = normalizeApiStyle(model.apiStyle ?? model.apiInterface ?? model.interface);
    if (value) return value;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
