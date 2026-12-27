import type {
  BoardDefaultWorkerConfig,
  BoardExecutionSettings,
  BoardReadyDispatchMode,
  CardExecutionConfig,
  ConfiguredModel,
  ConversationRuntimeMode,
  GlobalWorkerDefaults,
  MainAgentRuntimeConfig,
  WorkerPreset,
  WorkerReviewMode,
  WorkerRuntime
} from "./types.js";

export type DisplayLocale = "en" | "zh";

export function workerRuntimeDisplayName(runtime: WorkerRuntime): string {
  return runtime === "codex" ? "Codex" : runtime === "agy" ? "AGY" : "Pi";
}

export function conversationRuntimeDisplayName(mode: ConversationRuntimeMode): string {
  if (mode === "codex") return "Codex CLI";
  if (mode === "agy") return "AGY CLI";
  if (mode === "claude") return "Claude Code CLI";
  if (mode === "pi") return "Pi CLI";
  return "InkVoice (API)";
}

export function mergeWorkerPresets(
  globalPresets?: WorkerPreset[] | null,
  boardPresets?: WorkerPreset[] | null
): WorkerPreset[] {
  const byId = new Map<string, WorkerPreset>();
  for (const preset of globalPresets ?? []) {
    byId.set(preset.id, preset);
  }
  for (const preset of boardPresets ?? []) {
    byId.set(preset.id, preset);
  }
  return Array.from(byId.values());
}

export interface BoardExecutionSummary {
  readyDispatchMode: BoardReadyDispatchMode;
  effectiveWorker: {
    runtime: WorkerRuntime;
    presetId?: string;
    presetName?: string;
    modelId?: string;
    thinkingEffort?: string;
    reviewMode: WorkerReviewMode;
    skipPermissionPrompts: boolean;
  };
  isFollowingGlobalWorker: boolean;
  /** Short target label for the board's Ready execution mode (e.g. "Agent", "AGY", "AGY · Fast"). */
  readyTargetLabel: string;
  /** Short label for the board's effective default Worker (e.g. "AGY", "AGY · Fast"). */
  workerTargetLabel: string;
}

export function resolveBoardExecutionSummary(
  boardSettings?: BoardExecutionSettings | null,
  globalDefaultWorker?: GlobalWorkerDefaults | null,
  globalPresets?: WorkerPreset[] | null
): BoardExecutionSummary {
  const presets = mergeWorkerPresets(globalPresets, boardSettings?.workerPresets);
  const readyDispatchMode: BoardReadyDispatchMode = boardSettings?.readyDispatchMode
    ?? (boardSettings?.defaultExecution.mode === "worker" ? "direct_worker" : "agent");

  const globalRuntime: WorkerRuntime = globalDefaultWorker?.runtime ?? "codex";
  const hasExplicitBoardWorker = boardSettings != null && "defaultWorker" in boardSettings
    ? boardSettings.defaultWorker != null
    : Boolean(
        boardSettings?.defaultExecution.mode === "worker" ||
        boardSettings?.defaultToolWorker
      );

  const boardWorkerSource: Partial<BoardDefaultWorkerConfig> | null = (() => {
    if (!boardSettings) return null;
    if ("defaultWorker" in boardSettings) {
      return boardSettings.defaultWorker ?? null;
    }
    if (boardSettings.defaultExecution.mode === "worker") {
      return boardSettings.defaultExecution;
    }
    if (boardSettings.defaultToolWorker) {
      return boardSettings.defaultToolWorker;
    }
    return null;
  })();

  const isFollowingGlobalWorker = !hasExplicitBoardWorker;
  const runtime: WorkerRuntime = boardWorkerSource?.runtime ?? globalRuntime;
  const boardSameRuntime = boardWorkerSource?.runtime === runtime;
  const globalSameRuntime = globalRuntime === runtime;

  const presetId = (boardSameRuntime ? boardWorkerSource?.presetId : undefined)
    ?? (!boardWorkerSource && globalSameRuntime ? globalDefaultWorker?.presetId ?? undefined : undefined);
  const preset = presetId
    ? presets.find((item) => item.id === presetId && item.runtime === runtime)
    : undefined;

  const modelId = (boardSameRuntime ? boardWorkerSource?.modelId : undefined)
    ?? preset?.modelId
    ?? (globalSameRuntime ? globalDefaultWorker?.modelId ?? undefined : undefined);
  const thinkingEffort = (boardSameRuntime ? boardWorkerSource?.thinkingEffort : undefined)
    ?? preset?.thinkingEffort
    ?? (globalSameRuntime ? globalDefaultWorker?.thinkingEffort ?? undefined : undefined);
  const reviewMode: WorkerReviewMode = boardWorkerSource?.reviewMode
    ?? preset?.reviewMode
    ?? globalDefaultWorker?.reviewMode
    ?? "manual";
  const skipPermissionPrompts = boardWorkerSource?.skipPermissionPrompts
    ?? preset?.skipPermissionPrompts
    ?? globalDefaultWorker?.skipPermissionPrompts
    ?? true;

  const runtimeName = workerRuntimeDisplayName(runtime);
  const workerTargetLabel = preset?.name ? `${runtimeName} · ${preset.name}` : runtimeName;
  const readyTargetLabel = readyDispatchMode === "direct_worker" ? workerTargetLabel : "Agent";

  return {
    readyDispatchMode,
    effectiveWorker: {
      runtime,
      presetId: preset?.id,
      presetName: preset?.name,
      modelId,
      thinkingEffort,
      reviewMode,
      skipPermissionPrompts
    },
    isFollowingGlobalWorker,
    readyTargetLabel,
    workerTargetLabel
  };
}

export interface FormattedCardExecutionLabel {
  /** Compact label for the top property bar trigger. */
  label: string;
  /** Full option label for menus and Execution Tab rows. */
  optionLabel: string;
  /** Descriptive target label for "inherit" option in menus. */
  inheritOptionLabel: string;
  /** Whether the card is inheriting from the board. */
  isInherited: boolean;
  /** The resolved target string (e.g., "Agent", "AGY", "AGY · Fast"). */
  effectiveTarget: string;
}

export function formatCardExecutionConfigLabel(
  locale: DisplayLocale,
  cardConfig?: CardExecutionConfig | null,
  boardSettings?: BoardExecutionSettings | null,
  globalDefaultWorker?: GlobalWorkerDefaults | null,
  globalPresets?: WorkerPreset[] | null
): FormattedCardExecutionLabel {
  const zh = locale === "zh";
  const summary = resolveBoardExecutionSummary(boardSettings, globalDefaultWorker, globalPresets);
  const presets = mergeWorkerPresets(globalPresets, boardSettings?.workerPresets);
  const inheritTarget = summary.readyDispatchMode === "direct_worker"
    ? summary.workerTargetLabel
    : (zh ? "Agent 调度" : "Agent");
  const inheritCompactTarget = summary.readyDispatchMode === "direct_worker"
    ? summary.workerTargetLabel
    : "Agent";
  const inheritOptionLabel = zh
    ? `跟随看板（${inheritTarget}）`
    : `Use board default (${inheritTarget})`;

  const config = cardConfig ?? { mode: "inherit" as const };
  if (config.mode === "inherit") {
    return {
      label: zh ? `跟随看板 · ${inheritCompactTarget}` : `Board · ${inheritCompactTarget}`,
      optionLabel: inheritOptionLabel,
      inheritOptionLabel,
      isInherited: true,
      effectiveTarget: inheritCompactTarget
    };
  }

  if (config.mode === "agent") {
    return {
      label: zh ? "Agent 调度" : "Agent",
      optionLabel: zh ? "Agent 会话调度" : "Agent conversation",
      inheritOptionLabel,
      isInherited: false,
      effectiveTarget: "Agent"
    };
  }

  const runtimeName = workerRuntimeDisplayName(config.runtime);
  const preset = config.presetId
    ? presets.find((item) => item.id === config.presetId && item.runtime === config.runtime)
    : undefined;
  const hasCustomParams = Boolean(config.modelId || config.thinkingEffort);

  let label: string;
  if (preset?.name) {
    label = hasCustomParams ? `${runtimeName} · ${preset.name}*` : `${runtimeName} · ${preset.name}`;
  } else if (hasCustomParams) {
    label = zh ? `${runtimeName} · 自定义` : `${runtimeName} · Custom`;
  } else {
    label = runtimeName;
  }

  return {
    label,
    optionLabel: preset?.name ? `${runtimeName} · ${preset.name}` : runtimeName,
    inheritOptionLabel,
    isInherited: false,
    effectiveTarget: label
  };
}

export interface FormattedCardReviewLabel {
  label: string;
  defaultOptionLabel: string;
  isInherited: boolean;
  effectiveReviewMode: WorkerReviewMode;
}

export function formatCardReviewModeLabel(
  locale: DisplayLocale,
  cardConfig?: CardExecutionConfig | null,
  boardSettings?: BoardExecutionSettings | null,
  globalDefaultWorker?: GlobalWorkerDefaults | null,
  globalPresets?: WorkerPreset[] | null
): FormattedCardReviewLabel {
  const zh = locale === "zh";
  const presets = mergeWorkerPresets(globalPresets, boardSettings?.workerPresets);
  const summary = resolveBoardExecutionSummary(boardSettings, globalDefaultWorker, globalPresets);

  const cardPreset = cardConfig?.mode === "worker" && cardConfig.presetId
    ? presets.find((item) => item.id === cardConfig.presetId && item.runtime === cardConfig.runtime)
    : undefined;

  const inheritedReviewMode: WorkerReviewMode = cardPreset?.reviewMode ?? summary.effectiveWorker.reviewMode;
  const inheritedName = inheritedReviewMode === "agent_review"
    ? (zh ? "Agent 审阅" : "Agent review")
    : (zh ? "人工审核" : "Manual review");
  const defaultOptionLabel = zh
    ? `跟随看板（${inheritedName}）`
    : `Use board default (${inheritedName})`;

  const explicitReview = cardConfig?.reviewMode;
  if (!explicitReview) {
    return {
      label: zh ? `跟随看板 · ${inheritedName}` : `Board · ${inheritedName}`,
      defaultOptionLabel,
      isInherited: true,
      effectiveReviewMode: inheritedReviewMode
    };
  }

  const explicitName = explicitReview === "agent_review"
    ? (zh ? "Agent 审阅" : "Agent review")
    : (zh ? "人工审核" : "Manual review");
  return {
    label: explicitName,
    defaultOptionLabel,
    isInherited: false,
    effectiveReviewMode: explicitReview
  };
}

export function formatGlobalWorkerSummary(
  locale: DisplayLocale,
  worker?: GlobalWorkerDefaults | null,
  presets?: WorkerPreset[] | null
): string {
  const runtime: WorkerRuntime = worker?.runtime ?? "codex";
  const runtimeName = workerRuntimeDisplayName(runtime);
  const preset = worker?.presetId
    ? (presets ?? []).find((item) => item.id === worker.presetId && item.runtime === runtime)
    : undefined;
  const parts: string[] = [runtimeName];
  if (preset?.name) parts.push(preset.name);
  else if (worker?.modelId) parts.push(worker.modelId);
  if (worker?.thinkingEffort) parts.push(worker.thinkingEffort);
  if (parts.length === 1 && !worker?.modelId) {
    parts.push(locale === "zh" ? "CLI 默认模型" : "CLI default");
  }
  return parts.join(" · ");
}

export function formatEffectiveRuntimeSummary(
  locale: DisplayLocale,
  runtime: MainAgentRuntimeConfig | null | undefined,
  followTarget?: MainAgentRuntimeConfig | null,
  configuredModels?: ConfiguredModel[] | null,
  defaultApiModelId?: string | null
): {
  isFollowingMain: boolean;
  effective: MainAgentRuntimeConfig;
  summary: string;
  compactSummary: string;
} {
  const zh = locale === "zh";
  const isFollowingMain = runtime == null;
  const effective: MainAgentRuntimeConfig = runtime ?? followTarget ?? {
    mode: "inkvoice",
    modelId: null,
    thinkingEffort: null,
    skipPermissionPrompts: false
  };
  const modeLabel = conversationRuntimeDisplayName(effective.mode);
  let modelName = effective.modelId ?? null;
  if (effective.mode === "inkvoice") {
    const targetId = effective.modelId ?? defaultApiModelId ?? null;
    const found = targetId ? configuredModels?.find((m) => m.id === targetId) : null;
    modelName = found ? (found.label || found.model) : (targetId ?? (zh ? "默认 API 模型" : "Default API model"));
  }
  const detailParts = [modeLabel, modelName, effective.thinkingEffort].filter(Boolean) as string[];
  const compactSummary = detailParts.join(" · ");
  const summary = isFollowingMain
    ? (zh ? `跟随主对话 · ${compactSummary}` : `Follow Main · ${compactSummary}`)
    : compactSummary;
  return { isFollowingMain, effective, summary, compactSummary };
}
