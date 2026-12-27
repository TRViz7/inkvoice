import type { ConfiguredModel, ModelThinkingEffort, RuntimeCapabilities, RuntimeModelOption, RuntimePreference } from "./types.js";

export const INKVOICE_THINKING_EFFORTS: ModelThinkingEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
export const DEFAULT_FALLBACK_THINKING_EFFORTS: ModelThinkingEffort[] = ["low", "medium", "high"];

export interface DiscoveredModelThinkingCapabilities {
  supportsThinking?: boolean;
  supportedEfforts?: ModelThinkingEffort[];
  rejectedEfforts?: ModelThinkingEffort[];
  defaultEffort?: ModelThinkingEffort | null;
}

export function formatEffortLabel(value: string) {
  if (value === "xhigh") return "Extra";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

type InkVoiceModel = Pick<ConfiguredModel, "id" | "label" | "provider" | "providerLabel" | "model" | "contextWindow" | "thinking">;

function orderEfforts(values: Iterable<ModelThinkingEffort>): ModelThinkingEffort[] {
  const unique = new Set(values);
  return INKVOICE_THINKING_EFFORTS.filter((effort) => unique.has(effort));
}

function resolveModelThinkingCapabilities(
  model: InkVoiceModel,
  discovered?: DiscoveredModelThinkingCapabilities | null
): { supportsThinking: boolean; efforts: ModelThinkingEffort[]; defaultEffort: ModelThinkingEffort | null } {
  const rejected = new Set<ModelThinkingEffort>(discovered?.rejectedEfforts ?? []);

  // 1. Live probed / runtime-learned capabilities take highest precedence.
  if (discovered?.supportsThinking === false) {
    return { supportsThinking: false, efforts: [], defaultEffort: null };
  }
  if (Array.isArray(discovered?.supportedEfforts)) {
    const efforts = orderEfforts(discovered.supportedEfforts.filter((effort) => !rejected.has(effort)));
    if (efforts.length === 0) {
      return { supportsThinking: false, efforts: [], defaultEffort: null };
    }
    const preferred = [model.thinking?.effort, discovered.defaultEffort, "medium" as const, efforts[0]];
    const defaultEffort = preferred.find((v): v is ModelThinkingEffort => Boolean(v && efforts.includes(v))) ?? efforts[0];
    return { supportsThinking: true, efforts, defaultEffort };
  }

  // 2. Explicit per-model configured supportedEfforts.
  if (Array.isArray(model.thinking?.supportedEfforts)) {
    const efforts = orderEfforts(model.thinking.supportedEfforts.filter((effort) => !rejected.has(effort)));
    if (efforts.length === 0) {
      return { supportsThinking: false, efforts: [], defaultEffort: null };
    }
    const preferred = [model.thinking.effort, "medium" as const, efforts[0]];
    const defaultEffort = preferred.find((v): v is ModelThinkingEffort => Boolean(v && efforts.includes(v))) ?? efforts[0];
    return { supportsThinking: true, efforts, defaultEffort };
  }

  // 3. No thinking configured at all -> do not invent fake reasoning effort levels.
  if (!model.thinking) {
    return { supportsThinking: false, efforts: [], defaultEffort: null };
  }

  // 4. Thinking is configured, but provider has not yet published or revealed exact supported levels:
  // use conservative universal baseline (low / medium / high) rather than blindly offering minimal/none/xhigh/max.
  const base = new Set<ModelThinkingEffort>(DEFAULT_FALLBACK_THINKING_EFFORTS);
  if (model.thinking.effort && !rejected.has(model.thinking.effort)) {
    base.add(model.thinking.effort);
  }
  const efforts = orderEfforts([...base].filter((effort) => !rejected.has(effort)));
  if (efforts.length === 0) {
    return { supportsThinking: false, efforts: [], defaultEffort: null };
  }
  const preferred = [model.thinking.effort, "medium" as const, efforts[0]];
  const defaultEffort = preferred.find((v): v is ModelThinkingEffort => Boolean(v && efforts.includes(v))) ?? efforts[0];
  return { supportsThinking: true, efforts, defaultEffort };
}

export function inkVoiceRuntimeModel(
  model: InkVoiceModel,
  discovered?: DiscoveredModelThinkingCapabilities | null
): RuntimeModelOption {
  const resolved = resolveModelThinkingCapabilities(model, discovered);
  return {
    id: model.id,
    label: model.label,
    provider: model.provider,
    providerLabel: model.providerLabel,
    rawModelId: model.model,
    contextWindow: model.contextWindow,
    supportsThinking: resolved.supportsThinking,
    thinkingOptions: resolved.efforts.map((value) => ({ value, label: formatEffortLabel(value) })),
    defaultThinkingValue: resolved.defaultEffort
  };
}

export function inkVoiceRuntimeCapabilities(
  models: InkVoiceModel[],
  defaultModelId?: string | null,
  discoveredByModelId?: ReadonlyMap<string, DiscoveredModelThinkingCapabilities>
): RuntimeCapabilities {
  const options = models.map((model) => inkVoiceRuntimeModel(model, discoveredByModelId?.get(model.id)));
  const selected = options.find((model) => model.id === defaultModelId) ?? options[0];
  return {
    runtimeMode: "inkvoice",
    available: true,
    error: null,
    supportsAgentSelection: true,
    defaultModelId: selected?.id ?? null,
    defaultThinkingValue: selected?.defaultThinkingValue ?? null,
    models: options,
    extraOptions: [],
    fetchedAt: new Date().toISOString()
  };
}

export function resolveRuntimeSelection(capabilities: RuntimeCapabilities | undefined, draft?: RuntimePreference, saved?: RuntimePreference) {
  const models = capabilities?.models ?? [];
  const model = models.find((item) => item.id === draft?.modelId)
    ?? models.find((item) => item.id === saved?.modelId)
    ?? models.find((item) => item.id === capabilities?.defaultModelId)
    ?? models[0] ?? null;
  const choices = model?.supportsThinking ? model.thinkingOptions : [];
  const thinkingEffort = [
    draft?.thinkingEffort,
    saved?.thinkingEffort,
    model?.id === capabilities?.defaultModelId ? capabilities?.defaultThinkingValue : null,
    model?.defaultThinkingValue
  ].find((value) => choices.some((option) => option.value === value)) ?? choices[0]?.value ?? null;
  const runtimeOptions: Record<string, string> = {};
  for (const extra of capabilities?.extraOptions ?? []) {
    const value = [draft?.runtimeOptions?.[extra.id], saved?.runtimeOptions?.[extra.id], extra.currentValue]
      .find((candidate) => extra.options.some((option) => option.value === candidate));
    if (value) runtimeOptions[extra.id] = value;
  }
  return { model, thinkingEffort, runtimeOptions, skipPermissionPrompts: (draft?.skipPermissionPrompts ?? saved?.skipPermissionPrompts) === true };
}
