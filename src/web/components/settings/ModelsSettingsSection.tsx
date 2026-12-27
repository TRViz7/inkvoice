import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Cpu,
  HardDrive,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2
} from "lucide-react";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AuxiliaryModelsConfig,
  Board,
  ConversationCliRuntimeMode,
  EditableInkVoiceConfig,
  ModelThinkingEffort,
  RuntimeModelOption
} from "../../../shared/types.js";
import { DEFAULT_FALLBACK_THINKING_EFFORTS, formatEffortLabel } from "../../../shared/runtimeModels.js";
import { api } from "../../api.js";
import { type Locale, t } from "../../i18n.js";
import {
  type EditableModelDraft,
  type EditableModelProviderDraft,
  CardBadge,
  MenuButton,
  Modal,
  ModelOverrideField,
  createModelDraft,
  createModelProviderDraft,
  modelLabel
} from "../uiShared.js";

const CLI_RUNTIMES: ConversationCliRuntimeMode[] = ["agy", "codex", "claude", "pi"];

function canAutoFocusInput() {
  return typeof window !== "undefined" && window.matchMedia("(hover: hover) and (pointer: fine)").matches;
}

function cliRuntimeDisplayName(runtime: ConversationCliRuntimeMode) {
  if (runtime === "agy") return "AGY";
  if (runtime === "codex") return "Codex";
  if (runtime === "claude") return "Claude Code";
  return "Pi";
}

function formatContextShort(value: number | null | undefined) {
  if (!value || !Number.isFinite(value) || value <= 0) return null;
  if (value >= 1_000_000) return `${+(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}

function CliRuntimesStatusPanel({ locale, boards }: { locale: Locale; boards: Board[] }) {
  const zh = locale === "zh";
  const queryClient = useQueryClient();
  const boardId = boards[0]?.id;
  const [expanded, setExpanded] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);

  const agyCap = useQuery({
    queryKey: ["settings-runtime-capabilities", "agy", boardId ?? null],
    queryFn: () => api.getRuntimeCapabilities("agy", { boardId }),
    enabled: expanded,
    staleTime: 120_000
  });
  const codexCap = useQuery({
    queryKey: ["settings-runtime-capabilities", "codex", boardId ?? null],
    queryFn: () => api.getRuntimeCapabilities("codex", { boardId }),
    enabled: expanded,
    staleTime: 120_000
  });
  const claudeCap = useQuery({
    queryKey: ["settings-runtime-capabilities", "claude", boardId ?? null],
    queryFn: () => api.getRuntimeCapabilities("claude", { boardId }),
    enabled: expanded,
    staleTime: 120_000
  });
  const piCap = useQuery({
    queryKey: ["settings-runtime-capabilities", "pi", boardId ?? null],
    queryFn: () => api.getRuntimeCapabilities("pi", { boardId }),
    enabled: expanded,
    staleTime: 120_000
  });

  const entries = [
    { runtime: "agy" as const, query: agyCap },
    { runtime: "codex" as const, query: codexCap },
    { runtime: "claude" as const, query: claudeCap },
    { runtime: "pi" as const, query: piCap }
  ];

  async function refreshAll() {
    if (refreshingAll) return;
    setRefreshingAll(true);
    try {
      await Promise.allSettled(
        CLI_RUNTIMES.map(async (rt) => {
          const fresh = await api.getRuntimeCapabilities(rt, { boardId, refresh: true });
          queryClient.setQueryData(["settings-runtime-capabilities", rt, boardId ?? null], fresh);
        })
      );
    } finally {
      setRefreshingAll(false);
    }
  }

  return (
    <section className={`settings-panel cli-runtimes-panel${expanded ? " expanded" : ""}`}>
      <div className="settings-panel-head iv-cli-collapse-head">
        <button
          type="button"
          className="iv-cli-collapse-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((cur) => !cur)}
        >
          {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          <HardDrive size={16} />
          <strong>{zh ? "本地 CLI 引擎状态" : "Local CLI Runtimes"}</strong>
          <CardBadge>{zh ? "可选 · 仅本机已安装 CLI 时使用" : "Optional · Local CLI only"}</CardBadge>
        </button>
        {expanded ? (
          <button type="button" className="btn sm" onClick={() => void refreshAll()} disabled={refreshingAll}>
            <RefreshCw size={14} className={refreshingAll ? "spin" : undefined} />
            <span>{zh ? "刷新探测" : "Refresh probe"}</span>
          </button>
        ) : null}
      </div>
      {expanded ? (
        <>
          <p className="iv-panel-desc">
            {zh
              ? "探测本机已安装的 AGY / Codex / Claude Code / Pi CLI 与可用模型池，供上方对话引擎路由选用。仅使用 API Key 时无需安装任何本地 CLI。"
              : "Detect installed local AGY / Codex / Claude Code / Pi CLIs for conversation routing. Not required when using the built-in API runtime."}
          </p>
          <div className="cli-runtime-grid">
            {entries.map(({ runtime, query }) => {
              const data = query.data;
              const available = data?.available === true;
              const count = data?.models.length ?? 0;
              return (
                <div key={runtime} className={`cli-runtime-card${available ? " available" : ""}`}>
                  <div className="cli-runtime-card-head">
                    <strong>{`${cliRuntimeDisplayName(runtime)} CLI`}</strong>
                    <CardBadge tone={available ? "ok" : undefined}>
                      {query.isPending
                        ? (zh ? "探测中…" : "Probing…")
                        : available
                          ? (zh ? `可用 · ${count} 模型` : `Ready · ${count} models`)
                          : (zh ? "未就绪" : "Unavailable")}
                    </CardBadge>
                  </div>
                  <div className="cli-runtime-card-meta">
                    {data?.defaultModelId
                      ? `${zh ? "默认" : "Default"}: ${data.defaultModelId}`
                      : data?.error
                        ? data.error
                        : (zh ? "使用 CLI 内置默认模型" : "Uses CLI built-in default")}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      ) : null}
    </section>
  );
}

function ProviderDraftFields({
  locale,
  provider,
  autoFocus = true,
  onChange
}: {
  locale: Locale;
  provider: EditableModelProviderDraft;
  autoFocus?: boolean;
  onChange: (patch: Partial<EditableModelProviderDraft>) => void;
}) {
  return (
    <div className="form-grid two-col">
      <label className="field-block">
        <span>{t(locale, "providerId")}</span>
        <input
          className="input"
          value={provider.id}
          onChange={(event) => onChange({ id: event.target.value })}
          autoFocus={autoFocus && canAutoFocusInput()}
        />
      </label>
      <label className="field-block">
        <span>{t(locale, "providerLabel")}</span>
        <input className="input" value={provider.label} onChange={(event) => onChange({ label: event.target.value })} />
      </label>
      <label className="field-block">
        <span>{t(locale, "baseUrl")}</span>
        <input
          className="input"
          value={provider.baseUrl ?? ""}
          onChange={(event) => onChange({ baseUrl: event.target.value || null })}
        />
      </label>
      <label className="field-block">
        <span>{t(locale, "apiKey")}</span>
        <input
          className="input"
          type="password"
          value={provider.apiKey ?? ""}
          onChange={(event) => onChange({ apiKey: event.target.value || null })}
        />
      </label>
      <div className="field-block">
        <span>{t(locale, "apiStyle")}</span>
        <MenuButton
          className="settings-select-menu"
          label={provider.apiStyle}
          menuLabel={t(locale, "apiStyle")}
          selectedValue={provider.apiStyle}
          options={[
            { value: "responses", label: "responses" },
            { value: "chat_completions", label: "chat_completions" }
          ]}
          onSelect={(value) => onChange({ apiStyle: value as EditableModelProviderDraft["apiStyle"] })}
        />
      </div>
      <div className="field-block">
        <span>{t(locale, "providerProxyMode")}</span>
        <MenuButton
          className="settings-select-menu"
          label={
            provider.proxyMode === "direct"
              ? t(locale, "providerProxyDirect")
              : provider.proxyMode === "env"
                ? t(locale, "providerProxyEnv")
                : provider.proxyMode === "custom"
                  ? t(locale, "providerProxyCustom")
                  : t(locale, "providerProxyDefault")
          }
          menuLabel={t(locale, "providerProxyMode")}
          selectedValue={provider.proxyMode ?? "__default__"}
          options={[
            { value: "__default__", label: t(locale, "providerProxyDefault") },
            { value: "direct", label: t(locale, "providerProxyDirect") },
            { value: "env", label: t(locale, "providerProxyEnv") },
            { value: "custom", label: t(locale, "providerProxyCustom") }
          ]}
          onSelect={(value) => {
            const nextMode =
              value === "__default__" ? null : (value as EditableModelProviderDraft["proxyMode"]);
            onChange({
              proxyMode: nextMode,
              ...(nextMode !== "custom" ? { proxyUrl: null } : {})
            });
          }}
        />
        <span className="field-hint">{t(locale, "providerProxyHint")}</span>
      </div>
      {provider.proxyMode === "custom" ? (
        <label className="field-block">
          <span>{t(locale, "providerProxyUrl")}</span>
          <input
            className="input"
            value={provider.proxyUrl ?? ""}
            placeholder={t(locale, "providerProxyUrlPlaceholder")}
            onChange={(event) => onChange({ proxyUrl: event.target.value || null })}
          />
        </label>
      ) : null}
    </div>
  );
}

function ModelDraftFields({
  locale,
  provider,
  model,
  runtimeOption,
  autoFocus = false,
  onChange
}: {
  locale: Locale;
  provider: EditableModelProviderDraft;
  model: EditableModelDraft;
  runtimeOption?: RuntimeModelOption | null;
  autoFocus?: boolean;
  onChange: (patch: Partial<EditableModelDraft>) => void;
}) {
  const zh = locale === "zh";
  const discoveredEfforts = runtimeOption?.supportsThinking
    ? runtimeOption.thinkingOptions.map((item) => item.value)
    : runtimeOption && !runtimeOption.supportsThinking
      ? []
      : DEFAULT_FALLBACK_THINKING_EFFORTS;
  const effortChoices = Array.from(
    new Set([
      ...discoveredEfforts,
      ...(model.thinking?.effort ? [model.thinking.effort] : [])
    ])
  );
  const currentEffortValue = model.thinking?.effort ?? "__disabled__";
  const currentEffortLabel = model.thinking?.effort
    ? formatEffortLabel(model.thinking.effort)
    : (zh ? "不发送（非推理/默认）" : "Off (omit reasoning)");
  return (
    <div className="form-grid two-col">
      <label className="field-block">
        <span>{t(locale, "modelId")}</span>
        <input
          className="input"
          value={model.id}
          onChange={(event) => onChange({ id: event.target.value })}
          autoFocus={autoFocus && canAutoFocusInput()}
        />
      </label>
      <label className="field-block">
        <span>{t(locale, "modelLabel")}</span>
        <input className="input" value={model.label} onChange={(event) => onChange({ label: event.target.value })} />
      </label>
      <label className="field-block">
        <span>{t(locale, "modelName")}</span>
        <input className="input" value={model.model} onChange={(event) => onChange({ model: event.target.value })} />
      </label>
      <label className="field-block">
        <span>{t(locale, "contextWindow")}</span>
        <input
          className="input"
          type="number"
          min={1}
          step={1}
          value={model.contextWindow ?? ""}
          onChange={(event) =>
            onChange({ contextWindow: event.target.value.trim() ? Number(event.target.value) : null })
          }
        />
      </label>
      <ModelOverrideField
        locale={locale}
        label={t(locale, "baseUrl")}
        defaultValue={provider.baseUrl ?? ""}
        enabled={model.baseUrl != null}
        onEnabledChange={(enabled) => onChange({ baseUrl: enabled ? provider.baseUrl ?? "" : null })}
      >
        <input className="input" value={model.baseUrl ?? ""} onChange={(event) => onChange({ baseUrl: event.target.value })} />
      </ModelOverrideField>
      <ModelOverrideField
        locale={locale}
        label={t(locale, "apiKey")}
        defaultValue={provider.apiKey ? "********" : ""}
        enabled={model.apiKey != null}
        onEnabledChange={(enabled) => onChange({ apiKey: enabled ? "" : null })}
      >
        <input
          className="input"
          type="password"
          value={model.apiKey ?? ""}
          onChange={(event) => onChange({ apiKey: event.target.value })}
        />
      </ModelOverrideField>
      <ModelOverrideField
        locale={locale}
        label={t(locale, "apiStyle")}
        defaultValue={provider.apiStyle}
        enabled={model.apiStyle != null}
        onEnabledChange={(enabled) => onChange({ apiStyle: enabled ? provider.apiStyle : null })}
      >
        <MenuButton
          className="settings-select-menu"
          label={model.apiStyle ?? provider.apiStyle}
          menuLabel={t(locale, "apiStyle")}
          selectedValue={model.apiStyle ?? provider.apiStyle}
          options={[
            { value: "responses", label: "responses" },
            { value: "chat_completions", label: "chat_completions" }
          ]}
          onSelect={(value) => onChange({ apiStyle: value as EditableModelDraft["apiStyle"] })}
        />
      </ModelOverrideField>
      <label className="field-block">
        <span>{t(locale, "thinkingMode")}</span>
        <input
          className="input"
          value={model.thinking?.mode ?? ""}
          onChange={(event) => onChange({ thinking: { ...(model.thinking ?? {}), mode: event.target.value } })}
        />
      </label>
      <div className="field-block">
        <span>{t(locale, "thinkingEffort")}</span>
        <MenuButton
          className="settings-select-menu"
          label={currentEffortLabel}
          menuLabel={t(locale, "thinkingEffort")}
          selectedValue={currentEffortValue}
          options={[
            { value: "__disabled__", label: zh ? "不发送（非推理/默认）" : "Off (omit reasoning)" },
            ...effortChoices.map((value) => ({
              value,
              label: formatEffortLabel(value)
            }))
          ]}
          onSelect={(value) => {
            if (value === "__disabled__") {
              onChange({ thinking: null });
              return;
            }
            onChange({ thinking: { ...(model.thinking ?? {}), effort: value as ModelThinkingEffort } });
          }}
        />
      </div>
      <div className="field-block">
        <span>{t(locale, "thinkingSummary")}</span>
        <MenuButton
          className="settings-select-menu"
          label={model.thinking?.summary ?? "auto"}
          menuLabel={t(locale, "thinkingSummary")}
          selectedValue={model.thinking?.summary ?? "auto"}
          options={["auto", "concise", "detailed"].map((value) => ({ value, label: value }))}
          onSelect={(value) =>
            onChange({ thinking: { ...(model.thinking ?? {}), summary: value as "auto" | "concise" | "detailed" } })
          }
        />
      </div>
    </div>
  );
}

export function ModelsSettingsSection({
  locale,
  boards,
  modelConfig,
  editableModels,
  onChange
}: {
  locale: Locale;
  boards: Board[];
  modelConfig: EditableInkVoiceConfig;
  editableModels: EditableModelDraft[];
  onChange: (next: EditableInkVoiceConfig) => void;
}) {
  const zh = locale === "zh";
  const boardId = boards[0]?.id;
  const inkVoiceCapsQuery = useQuery({
    queryKey: ["settings-runtime-capabilities", "inkvoice", boardId ?? null],
    queryFn: () => api.getRuntimeCapabilities("inkvoice", { boardId }),
    staleTime: 60_000
  });
  const inkVoiceOptionById = new Map(
    (inkVoiceCapsQuery.data?.runtimeMode === "inkvoice" ? inkVoiceCapsQuery.data.models : []).map((item) => [
      item.id,
      item
    ])
  );
  const [fastModelExpanded, setFastModelExpanded] = useState(true);
  const [expandedProviders, setExpandedProviders] = useState<Record<number, boolean>>({});
  const [expandedModels, setExpandedModels] = useState<Record<string, boolean>>({});
  const [modelCreation, setModelCreation] = useState<
    | { kind: "provider"; provider: EditableModelProviderDraft }
    | { kind: "model"; providerIndex: number; model: EditableModelDraft }
    | null
  >(null);

  const auxiliaryModels: AuxiliaryModelsConfig = modelConfig.auxiliaryModels ?? {
    commitModelId: null,
    fastModelId: null,
    strongModelId: null,
    embeddingModelId: null
  };
  const defaultApiModelObj = editableModels.find((m) => m.id === modelConfig.models.defaultModelId);
  const defaultApiModelText = defaultApiModelObj ? modelLabel(defaultApiModelObj) : modelConfig.models.defaultModelId;
  const hasApiKeyConfigured = modelConfig.models.providers.some((provider) => Boolean(provider.apiKey?.trim()));
  const customFastModel = Boolean(auxiliaryModels.fastModelId);

  function updateProvider(providerIndex: number, patch: Partial<EditableModelProviderDraft>) {
    const previousProvider = modelConfig.models.providers[providerIndex];
    if (!previousProvider) return;
    const nextProviderId = typeof patch.id === "string" ? patch.id : previousProvider.id;
    const nextProviderLabel = typeof patch.label === "string" ? patch.label : previousProvider.label;
    const providers = modelConfig.models.providers.map((provider, index) => {
      if (index !== providerIndex) return provider;
      return {
        ...provider,
        ...patch,
        models: provider.models.map((model) => ({
          ...model,
          provider: nextProviderId,
          providerLabel: nextProviderLabel
        }))
      };
    });
    onChange({ ...modelConfig, models: { ...modelConfig.models, providers } });
  }

  function updateModel(providerIndex: number, modelIndex: number, patch: Partial<EditableModelDraft>) {
    const providers = modelConfig.models.providers.map((provider, pIndex) => {
      if (pIndex !== providerIndex) return provider;
      return {
        ...provider,
        models: provider.models.map((model, mIndex) => (mIndex === modelIndex ? { ...model, ...patch } : model))
      };
    });
    onChange({ ...modelConfig, models: { ...modelConfig.models, providers } });
  }

  function removeProvider(providerIndex: number) {
    if (modelConfig.models.providers.length <= 1) return;
    onChange({
      ...modelConfig,
      models: {
        defaultModelId: modelConfig.models.defaultModelId,
        providers: modelConfig.models.providers.filter((_, index) => index !== providerIndex)
      }
    });
  }

  function removeModel(providerIndex: number, modelIndex: number) {
    const providers = modelConfig.models.providers.map((item, idx) =>
      idx === providerIndex ? { ...item, models: item.models.filter((_, i) => i !== modelIndex) } : item
    );
    onChange({ ...modelConfig, models: { ...modelConfig.models, providers } });
  }

  function beginAddProvider() {
    setModelCreation({ kind: "provider", provider: createModelProviderDraft() });
  }

  function beginAddModel(providerIndex: number) {
    const provider = modelConfig.models.providers[providerIndex];
    if (!provider) return;
    setModelCreation({ kind: "model", providerIndex, model: createModelDraft(provider) });
  }

  function updateNewProvider(patch: Partial<EditableModelProviderDraft>) {
    setModelCreation((current) => {
      if (!current || current.kind !== "provider") return current;
      const nextProvider = { ...current.provider, ...patch };
      nextProvider.models = nextProvider.models.map((m) => ({
        ...m,
        provider: nextProvider.id,
        providerLabel: nextProvider.label
      }));
      return { kind: "provider", provider: nextProvider };
    });
  }

  function updateNewModel(patch: Partial<EditableModelDraft>) {
    setModelCreation((current) => {
      if (!current) return current;
      if (current.kind === "provider") {
        return {
          kind: "provider",
          provider: { ...current.provider, models: [{ ...current.provider.models[0], ...patch }] }
        };
      }
      return { ...current, model: { ...current.model, ...patch } };
    });
  }

  function confirmModelCreation() {
    if (!modelCreation) return;
    if (modelCreation.kind === "provider") {
      onChange({
        ...modelConfig,
        models: { ...modelConfig.models, providers: [...modelConfig.models.providers, modelCreation.provider] }
      });
    } else {
      const providers = modelConfig.models.providers.map((item, idx) =>
        idx === modelCreation.providerIndex ? { ...item, models: [...item.models, modelCreation.model] } : item
      );
      onChange({ ...modelConfig, models: { ...modelConfig.models, providers } });
    }
    setModelCreation(null);
  }

  const modelCreationProvider =
    modelCreation?.kind === "provider"
      ? modelCreation.provider
      : modelCreation?.kind === "model"
        ? modelConfig.models.providers[modelCreation.providerIndex] ?? null
        : null;
  const modelCreationModel =
    modelCreation?.kind === "provider" ? modelCreation.provider.models[0] : modelCreation?.model ?? null;
  const configuredModelIds = new Set(
    modelConfig.models.providers.flatMap((provider) => provider.models.map((model) => model.id))
  );
  const modelCreationError =
    !modelCreation || !modelCreationProvider || !modelCreationModel
      ? null
      : !modelCreationProvider.id.trim() || !modelCreationModel.id.trim() || !modelCreationModel.model.trim()
        ? t(locale, "modelCreationRequired")
        : modelCreation.kind === "provider" &&
            modelConfig.models.providers.some((provider) => provider.id === modelCreationProvider.id)
          ? t(locale, "providerIdExists")
          : configuredModelIds.has(modelCreationModel.id)
            ? t(locale, "modelIdExists")
            : null;

  return (
    <div className="iv-settings-stack">
      <section className="settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading">
            <Sparkles size={17} />
            <strong>{zh ? "API 供应商与模型池" : "API Providers & Models"}</strong>
          </div>
          <button type="button" className="btn sm" onClick={beginAddProvider}>
            <Plus size={14} />
            <span>{t(locale, "addProvider")}</span>
          </button>
        </div>
        <p className="iv-panel-desc">
          {zh
            ? "在这里管理 API 供应商、密钥、出站代理与模型池；对话时切换运行引擎与模型请直接使用首页底部提交区的快捷选择器。"
            : "Manage API providers, keys, outbound proxies, and models here. Switch active runtime & model directly from the home composer bar."}
        </p>

        <div className="field-block">
          <span>{zh ? "默认 API 模型" : "Default API model"}</span>
          <MenuButton
            className="settings-select-menu"
            label={defaultApiModelText}
            menuLabel={t(locale, "defaultModel")}
            selectedValue={modelConfig.models.defaultModelId}
            options={editableModels.map((model) => ({ value: model.id, label: modelLabel(model) }))}
            onSelect={(value) =>
              onChange({ ...modelConfig, models: { ...modelConfig.models, defaultModelId: value } })
            }
          />
        </div>

        <div className="iv-provider-list">
          {modelConfig.models.providers.map((provider, providerIndex) => {
            const providerExpanded = Boolean(expandedProviders[providerIndex]);
            return (
              <section className="iv-provider-card" key={`${provider.id}-${providerIndex}`}>
                <div className="iv-provider-header">
                  <button
                    type="button"
                    className="iv-provider-toggle"
                    aria-expanded={providerExpanded}
                    onClick={() =>
                      setExpandedProviders((cur) => ({ ...cur, [providerIndex]: !cur[providerIndex] }))
                    }
                  >
                    {providerExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    <span>{provider.label || provider.id}</span>
                    <CardBadge>{provider.apiStyle}</CardBadge>
                    {provider.proxyMode === "env" ? (
                      <CardBadge>{zh ? "系统代理" : "Env Proxy"}</CardBadge>
                    ) : provider.proxyMode === "custom" ? (
                      <CardBadge>{zh ? "自定义代理" : "Custom Proxy"}</CardBadge>
                    ) : provider.proxyMode === "direct" ? (
                      <CardBadge>{zh ? "强制直连" : "Direct"}</CardBadge>
                    ) : null}
                    <CardBadge tone={provider.apiKey?.trim() ? "ok" : undefined}>
                      {provider.apiKey?.trim() ? "API Key ✓" : (zh ? "未填 Key" : "No Key")}
                    </CardBadge>
                  </button>
                  <div className="iv-provider-actions">
                    <button type="button" className="btn ghost sm" onClick={() => beginAddModel(providerIndex)}>
                      <Plus size={13} />
                      <span>{t(locale, "addModel")}</span>
                    </button>
                    <button
                      type="button"
                      className="icon-btn small danger"
                      onClick={() => removeProvider(providerIndex)}
                      disabled={modelConfig.models.providers.length <= 1}
                      title={t(locale, "removeProvider")}
                      aria-label={t(locale, "removeProvider")}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>

                {providerExpanded ? (
                  <div className="iv-provider-config">
                    <ProviderDraftFields
                      locale={locale}
                      provider={provider}
                      autoFocus={false}
                      onChange={(patch) => updateProvider(providerIndex, patch)}
                    />
                  </div>
                ) : null}

                <div className="iv-model-rows">
                  {provider.models.map((model, modelIndex) => {
                    const rowKey = `${providerIndex}:${modelIndex}`;
                    const modelExpanded = Boolean(expandedModels[rowKey]);
                    const isDefault = model.id === modelConfig.models.defaultModelId;
                    const ctxShort = formatContextShort(model.contextWindow);
                    return (
                      <div className="iv-model-row" key={`${model.id}-${modelIndex}`}>
                        <div className="iv-model-row-bar">
                          <button
                            type="button"
                            className="iv-model-row-trigger"
                            aria-expanded={modelExpanded}
                            onClick={() =>
                              setExpandedModels((cur) => ({ ...cur, [rowKey]: !cur[rowKey] }))
                            }
                          >
                            {modelExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                            <div className="iv-model-row-copy">
                              <strong>{model.label || model.model}</strong>
                              <span className="mono">{model.id} · {model.model}</span>
                            </div>
                          </button>
                          <div className="iv-model-row-right">
                            {isDefault ? <CardBadge tone="ok">{zh ? "默认" : "Default"}</CardBadge> : null}
                            {ctxShort ? <CardBadge>{ctxShort}</CardBadge> : null}
                            {model.thinking?.effort ? (
                              <CardBadge>{formatEffortLabel(model.thinking.effort)}</CardBadge>
                            ) : null}
                            <button
                              type="button"
                              className="icon-btn small danger"
                              onClick={() => removeModel(providerIndex, modelIndex)}
                              disabled={provider.models.length <= 1}
                              title={t(locale, "removeModel")}
                              aria-label={t(locale, "removeModel")}
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>
                        {modelExpanded ? (
                          <div className="iv-model-row-editor">
                            <ModelDraftFields
                              locale={locale}
                              provider={provider}
                              model={model}
                              runtimeOption={inkVoiceOptionById.get(model.id) ?? null}
                              onChange={(patch) => updateModel(providerIndex, modelIndex, patch)}
                            />
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      </section>

      <section className="settings-panel role-routing-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading">
            <Cpu size={17} />
            <strong>{zh ? "语音辅助模型" : "Voice Auxiliary Model"}</strong>
          </div>
        </div>
        <div className="role-routing-list">
          <div className={`role-routing-item${fastModelExpanded ? " expanded" : ""}`}>
            <button
              type="button"
              className="role-routing-row"
              aria-expanded={fastModelExpanded}
              onClick={() => setFastModelExpanded((cur) => !cur)}
            >
              <div className="role-routing-title">
                {fastModelExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                <div>
                  <strong>{zh ? "语音快判模型 (Fast)" : "Voice Fast Model"}</strong>
                  <span className="role-routing-sub">
                    {zh
                      ? "用于语音停顿断句快判与实时插话分流，可选更快的轻量模型"
                      : "Optional low-latency model for voice turn-check and live interruption triage"}
                  </span>
                </div>
              </div>
              <div className="role-routing-summary">
                <span className={`role-routing-value${!customFastModel ? " is-inherited" : ""}`}>
                  {!customFastModel
                    ? (zh ? `跟随默认 API 模型 · ${defaultApiModelText}` : `Default API · ${defaultApiModelText}`)
                    : (() => {
                        const found = editableModels.find((m) => m.id === auxiliaryModels.fastModelId);
                        return found ? modelLabel(found) : String(auxiliaryModels.fastModelId);
                      })()}
                </span>
                <CardBadge>{zh ? "API 模型池" : "API pool"}</CardBadge>
              </div>
            </button>
            {fastModelExpanded ? (
              <div className="role-routing-body">
                {!hasApiKeyConfigured ? (
                  <div className="runtime-transparency-banner" role="status">
                    <AlertTriangle size={14} className="runtime-transparency-icon" />
                    <span className="runtime-transparency-text">
                      {zh
                        ? "未配置 API Key 时会自动使用内置本地智能断句与规则分流（支持直接搭配 Codex / Claude Code / AGY / Pi CLI）；如需大模型语义快判，可在上方「API 供应商与模型池」按需添加。"
                        : "Without an API key, built-in local smart end-of-turn detection and rule-based triage work automatically with Codex / Claude Code / AGY / Pi CLI. Add an API provider above only if you want LLM-based fast triage."}
                    </span>
                  </div>
                ) : null}
                <div className="form-grid">
                  <div className="field-block">
                    <span>{zh ? "快速模型 (Fast · 语音前台 / 断句快判)" : "Fast model (Voice frontline / Turn check)"}</span>
                    <MenuButton
                      className="settings-select-menu"
                      label={
                        auxiliaryModels.fastModelId
                          ? (() => {
                              const found = editableModels.find((m) => m.id === auxiliaryModels.fastModelId);
                              return found ? modelLabel(found) : auxiliaryModels.fastModelId;
                            })()
                          : (zh ? `跟随默认 API 模型 (${defaultApiModelText})` : `Default API (${defaultApiModelText})`)
                      }
                      selectedValue={auxiliaryModels.fastModelId ?? "__default__"}
                      options={[
                        {
                          value: "__default__",
                          label: zh ? `跟随默认 API 模型 (${defaultApiModelText})` : `Default API (${defaultApiModelText})`
                        },
                        ...editableModels.map((model) => ({ value: model.id, label: modelLabel(model) }))
                      ]}
                      onSelect={(val) =>
                        onChange({
                          ...modelConfig,
                          voiceRuntime: null,
                          auxiliaryModels: { ...auxiliaryModels, fastModelId: val === "__default__" ? null : val }
                        })
                      }
                    />
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </section>

      <CliRuntimesStatusPanel locale={locale} boards={boards} />

      {modelCreation && modelCreationProvider && modelCreationModel ? (
        <Modal
          title={t(locale, modelCreation.kind === "provider" ? "addProvider" : "addModel")}
          subtitle={modelCreation.kind === "model" ? modelCreationProvider.label || modelCreationProvider.id : undefined}
          closeLabel={t(locale, "close")}
          onClose={() => setModelCreation(null)}
          className="model-create-modal"
          footer={
            <div className="modal-actions">
              <button type="button" className="btn" onClick={() => setModelCreation(null)}>
                {t(locale, "cancel")}
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={confirmModelCreation}
                disabled={Boolean(modelCreationError)}
              >
                <Plus size={16} /> {t(locale, modelCreation.kind === "provider" ? "addProvider" : "addModel")}
              </button>
            </div>
          }
        >
          <div className="model-create-form">
            {modelCreation.kind === "provider" ? (
              <ProviderDraftFields locale={locale} provider={modelCreationProvider} onChange={updateNewProvider} />
            ) : null}
            <div className="model-create-section-head">
              {t(locale, modelCreation.kind === "provider" ? "firstModel" : "modelSettings")}
            </div>
            <ModelDraftFields
              locale={locale}
              provider={modelCreationProvider}
              model={modelCreationModel}
              autoFocus={modelCreation.kind === "model"}
              onChange={updateNewModel}
            />
            {modelCreationError ? (
              <div className="inline-error">
                <AlertTriangle size={15} />
                <span>{modelCreationError}</span>
              </div>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
