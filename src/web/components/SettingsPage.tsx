import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Cpu,
  Globe,
  LoaderCircle,
  Mic,
  Moon,
  PenTool,
  RotateCcw,
  Sliders,
  Sun,
  Volume2,
  Workflow
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { EditableInkVoiceConfig, MainAgentRuntimeConfig, SpeechSettings } from "../../shared/types.js";
import { formatEffectiveRuntimeSummary } from "../../shared/executionDisplay.js";
import { api } from "../api.js";
import { type Locale, t } from "../i18n.js";
import {
  applyThemePreference,
  readWakeEnabledPreference,
  setLocalePreference,
  setWakeEnabledPreference,
  useThemePreference
} from "../preferences.js";
import { VoiceSettingsForm } from "./VoiceSettingsForm.js";
import { GeneralSettingsSection } from "./settings/GeneralSettingsSection.js";
import { ModelsSettingsSection } from "./settings/ModelsSettingsSection.js";
import { VoiceInteractionSection } from "./settings/VoiceInteractionSection.js";
import { WhiteboardSettingsSection } from "./settings/WhiteboardSettingsSection.js";
import { isSameDraft, withValidDefaultModel } from "./uiShared.js";

export type SettingsSectionId =
  | "general"
  | "whiteboard"
  | "voice-interaction"
  | "models"
  | "speech";

const VALID_SECTIONS = new Set<SettingsSectionId>([
  "general",
  "whiteboard",
  "voice-interaction",
  "models",
  "speech"
]);

function readInitialSection(): SettingsSectionId {
  if (typeof window === "undefined") return "general";
  try {
    const raw = new URLSearchParams(window.location.search).get("section");
    if (raw === "voice") return "speech";
    if (raw && VALID_SECTIONS.has(raw as SettingsSectionId)) {
      return raw as SettingsSectionId;
    }
  } catch {
    // Ignore malformed query string.
  }
  return "general";
}

function writeSectionQuery(section: SettingsSectionId) {
  if (typeof window === "undefined" || typeof window.history?.replaceState !== "function") return;
  try {
    const url = new URL(window.location.href);
    if (section === "general") url.searchParams.delete("section");
    else url.searchParams.set("section", section);
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // Ignore history restrictions.
  }
}

function isLoopbackUrl(raw: string | null | undefined): boolean {
  const value = raw?.trim();
  if (!value) return false;
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

function ttsProviderDisplayName(locale: Locale, provider: SpeechSettings["synthesis"]["provider"]): string {
  switch (provider) {
    case "off":
      return t(locale, "ttsOff");
    case "edgetts":
      return t(locale, "edgeTts");
    case "openai":
      return t(locale, "openAiTts");
    case "azure":
      return t(locale, "azureSpeech");
    case "minimax":
      return t(locale, "miniMax");
    case "sherpaonnx":
      return t(locale, "sherpaOnnx");
    case "cosyvoice":
      return t(locale, "cosyVoice");
    case "kittentts":
      return t(locale, "kittenTts");
  }
}

export function SettingsPage({
  locale,
  initialSection
}: {
  locale: Locale;
  initialSection?: SettingsSectionId;
}) {
  const zh = locale === "zh";
  const queryClient = useQueryClient();
  const { mode: themeMode, effective: effectiveTheme } = useThemePreference();

  const [activeSection, setActiveSection] = useState<SettingsSectionId>(() => initialSection ?? readInitialSection());
  const [modelDraft, setModelDraft] = useState<EditableInkVoiceConfig | null>(null);
  const [speechDraft, setSpeechDraft] = useState<SpeechSettings | null>(null);
  const [savingModels, setSavingModels] = useState(false);
  const [savingSpeech, setSavingSpeech] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveToast, setSaveToast] = useState<string | null>(null);
  const [instantSaved, setInstantSaved] = useState(false);
  const [wakeEnabled, setWakeEnabledState] = useState(() => readWakeEnabledPreference());

  const pageRef = useRef<HTMLDivElement>(null);
  const instantTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bootstrapQuery = useQuery({ queryKey: ["bootstrap", "default"], queryFn: () => api.bootstrap() });
  const modelConfigQuery = useQuery({ queryKey: ["modelConfig"], queryFn: () => api.modelConfig() });
  const speechSettingsQuery = useQuery({ queryKey: ["speechSettings"], queryFn: () => api.speechSettings() });
  const speechHealthQuery = useQuery({
    queryKey: ["speechHealth"],
    queryFn: () => api.speechHealth(),
    staleTime: 15_000
  });

  const boards = bootstrapQuery.data?.boards ?? [];

  useEffect(() => {
    if (modelConfigQuery.data && !modelDraft) setModelDraft(modelConfigQuery.data);
  }, [modelConfigQuery.data, modelDraft]);

  useEffect(() => {
    if (speechSettingsQuery.data && !speechDraft) setSpeechDraft(speechSettingsQuery.data);
  }, [speechSettingsQuery.data, speechDraft]);

  useEffect(() => {
    return () => {
      if (instantTimerRef.current) clearTimeout(instantTimerRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const selectSection = useCallback((section: SettingsSectionId) => {
    setActiveSection(section);
    setSaveError(null);
    writeSectionQuery(section);
    if (pageRef.current) pageRef.current.scrollTop = 0;
  }, []);

  const flashInstantSaved = useCallback(() => {
    setInstantSaved(true);
    if (instantTimerRef.current) clearTimeout(instantTimerRef.current);
    instantTimerRef.current = setTimeout(() => {
      setInstantSaved(false);
      instantTimerRef.current = null;
    }, 1_800);
  }, []);

  const flashSaveToast = useCallback((message: string) => {
    setSaveToast(message);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setSaveToast(null);
      toastTimerRef.current = null;
    }, 3_200);
  }, []);

  const modelConfig = modelDraft ?? modelConfigQuery.data ?? null;
  const speechSettings = speechDraft ?? speechSettingsQuery.data ?? null;
  const modelConfigChanged = Boolean(
    modelConfig && modelConfigQuery.data && !isSameDraft(modelConfig, modelConfigQuery.data)
  );
  const speechSettingsChanged = Boolean(
    speechSettings && speechSettingsQuery.data && !isSameDraft(speechSettings, speechSettingsQuery.data)
  );

  const editableModels = useMemo(
    () => modelConfig?.models.providers.flatMap((provider) => provider.models) ?? [],
    [modelConfig]
  );

  const autoDetectorModel = useMemo(() => {
    const fastId = modelConfig?.auxiliaryModels?.fastModelId;
    const hit =
      editableModels.find((m) => m.id === fastId) ??
      editableModels.find((m) => /deepseek.*flash/i.test(m.model));
    return hit?.model;
  }, [editableModels, modelConfig?.auxiliaryModels?.fastModelId]);

  const modelConfigValid = Boolean(
    modelConfig &&
      modelConfig.models.providers.length > 0 &&
      editableModels.length > 0 &&
      modelConfig.models.providers.every(
        (provider) =>
          provider.id.trim() &&
          provider.models.length > 0 &&
          provider.models.every((model) => model.id.trim() && model.model.trim())
      )
  );

  const speechSettingsValid = Boolean(
    speechSettings &&
      speechSettings.wakeWords.length > 0 &&
      speechSettings.wakeWords.every((wakeWord) => wakeWord.trim()) &&
      speechSettings.endConversationWords.length > 0 &&
      speechSettings.endConversationWords.every((endWord) => endWord.trim()) &&
      speechSettings.longFormTriggerWords.length > 0 &&
      speechSettings.longFormTriggerWords.every((word) => word.trim()) &&
      speechSettings.longFormFinishWords.length > 0 &&
      speechSettings.longFormFinishWords.every((word) => word.trim()) &&
      (speechSettings.transcription.provider === "off" ||
        speechSettings.transcription.provider === "local" ||
        Boolean(speechSettings.transcription.model.trim())) &&
      (speechSettings.synthesis.provider !== "edgetts" || Boolean(speechSettings.synthesis.edgetts.voice.trim())) &&
      (speechSettings.synthesis.provider !== "openai" ||
        Boolean(
          speechSettings.synthesis.openai?.baseUrl.trim() &&
            speechSettings.synthesis.openai?.model.trim() &&
            speechSettings.synthesis.openai?.voice.trim()
        ))
  );

  const setModelConfig = (next: EditableInkVoiceConfig) => {
    setModelDraft(withValidDefaultModel(next));
  };

  const setWakeEnabled = (next: boolean) => {
    setWakeEnabledPreference(next);
    setWakeEnabledState(next);
  };

  async function onSaveModelConfig() {
    if (!modelConfig || !modelConfigValid || savingModels) return;
    setSavingModels(true);
    setSaveError(null);
    try {
      const payload: EditableInkVoiceConfig = { ...modelConfig, voiceRuntime: null };
      const saved = await api.updateModelConfig(payload);
      setModelDraft(saved);
      queryClient.setQueryData(["modelConfig"], saved);
      await queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
      flashSaveToast(zh ? "模型与运行引擎配置已保存并立即生效。" : "Model and runtime configuration saved.");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingModels(false);
    }
  }

  async function onSaveSpeechSettings() {
    if (!speechSettings || !speechSettingsValid || savingSpeech) return;
    setSavingSpeech(true);
    setSaveError(null);
    try {
      const saved = await api.updateSpeechSettings(speechSettings);
      setSpeechDraft(saved);
      queryClient.setQueryData(["speechSettings"], saved);
      window.dispatchEvent(new Event("inkvoice-settings-updated"));
      flashSaveToast(zh ? "语音服务配置已保存并立即生效。" : "Speech service settings saved.");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSpeech(false);
    }
  }

  function resetModelsDraft() {
    if (modelConfigQuery.data) setModelDraft(modelConfigQuery.data);
    setSaveError(null);
  }

  function resetSpeechDraft() {
    if (speechSettingsQuery.data) setSpeechDraft(speechSettingsQuery.data);
    setSaveError(null);
  }

  // Live system status summaries for the sidebar footer
  const activeEngineSummary = useMemo(() => {
    if (!modelConfig) return "—";
    const mainRuntime: MainAgentRuntimeConfig = modelConfig.mainRuntime ?? {
      mode: "inkvoice",
      modelId: null,
      thinkingEffort: null,
      skipPermissionPrompts: false
    };
    const publicModels = editableModels.map((m) => ({
      id: m.id,
      label: m.label,
      provider: m.provider,
      providerLabel: m.providerLabel,
      model: m.model,
      apiStyle: m.apiStyle ?? "responses",
      contextWindow: m.contextWindow,
      thinking: m.thinking,
      fallbackModels: m.fallbackModels
    }));
    const target = modelConfig.voiceRuntime ?? mainRuntime;
    return formatEffectiveRuntimeSummary(
      locale,
      target,
      mainRuntime,
      publicModels,
      modelConfig.models.defaultModelId
    ).compactSummary;
  }, [editableModels, locale, modelConfig]);

  const speechHealth = speechHealthQuery.data;
  const activeAsrProvider =
    speechSettings?.transcription.provider ??
    (speechSettings?.transcription.baseUrl?.trim() ? "remote" : "off");
  const activeLocalTtsDown = Boolean(
    speechSettings &&
      speechHealth &&
      ((speechSettings.synthesis.provider === "sherpaonnx" && !speechHealth.sherpaonnx?.running) ||
        (speechSettings.synthesis.provider === "cosyvoice" && !speechHealth.cosyvoice?.running) ||
        (speechSettings.synthesis.provider === "kittentts" && !speechHealth.kittentts?.running))
  );
  const asrDown = Boolean(
    speechSettings &&
      speechHealth?.transcription &&
      ((activeAsrProvider === "local" && !speechHealth.transcription.running) ||
        (activeAsrProvider === "remote" &&
          speechSettings.transcription.baseUrl &&
          isLoopbackUrl(speechSettings.transcription.baseUrl) &&
          speechHealth.transcription.isLocal !== false &&
          !speechHealth.transcription.running))
  );
  const speechHasWarning = asrDown || activeLocalTtsDown;
  const speechCompletelyOff = Boolean(
    speechSettings && activeAsrProvider === "off" && speechSettings.synthesis.provider === "off"
  );
  const speechStatusText = !speechSettings
    ? "—"
    : speechCompletelyOff
      ? t(locale, "speechOffSummary")
      : speechSettings.synthesis.provider === "off"
        ? activeAsrProvider === "local"
          ? t(locale, "asrModeBuiltinLocal")
          : t(locale, "asrSettings")
        : ttsProviderDisplayName(locale, speechSettings.synthesis.provider);

  const navGroups: Array<{
    groupLabel: string;
    items: Array<{
      id: SettingsSectionId;
      label: string;
      icon: typeof Sliders;
      dirty?: boolean;
      warn?: boolean;
      count?: number;
    }>;
  }> = [
    {
      groupLabel: zh ? "偏好与体验" : "Preferences",
      items: [
        { id: "general", label: zh ? "通用与外观" : "General", icon: Sliders },
        { id: "whiteboard", label: zh ? "白板与笔迹" : "Whiteboard", icon: PenTool },
        { id: "voice-interaction", label: zh ? "语音交互" : "Voice Interaction", icon: Mic }
      ]
    },
    {
      groupLabel: zh ? "引擎与服务" : "Engines & Services",
      items: [
        { id: "models", label: zh ? "模型与引擎" : "Models & Runtimes", icon: Cpu, dirty: modelConfigChanged },
        {
          id: "speech",
          label: zh ? "语音服务" : "Speech Services",
          icon: Volume2,
          dirty: speechSettingsChanged,
          warn: speechHasWarning
        }
      ]
    }
  ];

  const sectionMeta: Record<SettingsSectionId, { title: string; subtitle: string; instant?: boolean }> = {
    general: {
      title: zh ? "通用与外观" : "General & Appearance",
      subtitle: zh
        ? "管理主题明暗、界面语言与常用快捷键，修改后立即在全站生效。"
        : "Manage appearance, interface language, and keyboard shortcuts. Changes apply immediately.",
      instant: true
    },
    whiteboard: {
      title: zh ? "白板与笔迹" : "Whiteboard & Ink",
      subtitle: zh
        ? "配置运笔节奏与默认纸笔材质，打造顺手的手写讲解体验。"
        : "Customize stroke tempo and default paper/pen materials for new boards.",
      instant: true
    },
    "voice-interaction": {
      title: zh ? "语音交互" : "Voice Interaction",
      subtitle: zh
        ? "调整说话方式、语音打断灵敏度、断句接话节奏与唤醒监听，修改即时生效。"
        : "Tune speaking mode, interruption sensitivity, turn-taking pace, and wake word listening.",
      instant: true
    },
    models: {
      title: zh ? "模型与引擎" : "Models & Runtimes",
      subtitle: zh
        ? "管理 API 供应商与模型池、语音快判辅助模型及本地 CLI 状态；对话时切换引擎与模型请直接使用首页提交区。"
        : "Configure API providers & model pool, voice fast model, and local CLI status. Switch active runtime & model directly in the home composer."
    },
    speech: {
      title: zh ? "语音服务 (ASR / TTS)" : "Speech Services (ASR / TTS)",
      subtitle: zh
        ? "配置语音识别服务、语音合成引擎与音色、唤醒/结束指令词及自动朗读。"
        : "Configure speech recognition, TTS engines & voices, custom trigger phrases, and auto-speak."
    }
  };

  const currentMeta = sectionMeta[activeSection];
  const isModelsDirty = activeSection === "models" && modelConfigChanged && Boolean(modelConfig) && !modelConfigQuery.isLoading;
  const isSpeechDirty = activeSection === "speech" && speechSettingsChanged && Boolean(speechSettings) && !speechSettingsQuery.isLoading;

  const modelConfigError = modelConfigQuery.error instanceof Error ? modelConfigQuery.error.message : null;
  const speechSettingsError = speechSettingsQuery.error instanceof Error ? speechSettingsQuery.error.message : null;

  return (
    <div ref={pageRef} className="iv-settings-page">
      <header className="iv-settings-topbar">
        <div className="iv-settings-topbar-inner">
          <div className="iv-settings-topbar-left">
            <Link to="/" className="btn ghost sm iv-settings-back">
              <ArrowLeft size={15} />
              <span>{zh ? "返回白板" : "Back to Whiteboard"}</span>
            </Link>
            <i className="iv-settings-sep" aria-hidden="true" />
            <div className="iv-settings-crumb">
              <span className="iv-settings-brand-mark" aria-hidden="true">
                <Workflow size={14} />
              </span>
              <strong>InkVoice</strong>
              <span>/ {t(locale, "settings")}</span>
            </div>
          </div>
          <div className="iv-settings-topbar-right">
            <button
              type="button"
              className="btn ghost sm"
              title={zh ? "切换界面语言" : "Switch language"}
              aria-label={zh ? "切换界面语言" : "Switch language"}
              onClick={() => setLocalePreference(zh ? "en" : "zh")}
            >
              <Globe size={14} />
              <span>{zh ? "EN" : "中文"}</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t(locale, effectiveTheme === "dark" ? "lightMode" : "darkMode")}
              aria-label={t(locale, effectiveTheme === "dark" ? "lightMode" : "darkMode")}
              onClick={() => applyThemePreference(effectiveTheme === "dark" ? "light" : "dark")}
            >
              {effectiveTheme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
            </button>
          </div>
        </div>
      </header>

      <div className="iv-settings-body">
        <aside className="iv-settings-rail" aria-label={t(locale, "settings")}>
          <nav className="iv-settings-nav" role="tablist" aria-orientation="vertical">
            {navGroups.map((group) => (
              <div className="iv-settings-nav-group" key={group.groupLabel}>
                <div className="iv-settings-nav-label">{group.groupLabel}</div>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = activeSection === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className={`iv-settings-nav-item${active ? " active" : ""}`}
                      onClick={() => selectSection(item.id)}
                    >
                      <Icon size={15} />
                      <span>{item.label}</span>
                      {(item.dirty || item.warn || item.count !== undefined) ? (
                        <span className="iv-nav-meta">
                          {item.dirty ? (
                            <i
                              className="iv-nav-dot is-dirty"
                              title={zh ? "有未保存修改" : "Unsaved changes"}
                              aria-label={zh ? "有未保存修改" : "Unsaved changes"}
                            />
                          ) : null}
                          {!item.dirty && item.warn ? (
                            <i
                              className="iv-nav-dot is-warn"
                              title={zh ? "本地语音服务未启动" : "Local speech service offline"}
                              aria-label={zh ? "本地语音服务未启动" : "Local speech service offline"}
                            />
                          ) : null}
                          {item.count !== undefined ? <span className="iv-nav-count">{item.count}</span> : null}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>

          <section className="iv-settings-status-card" aria-label={zh ? "运行状态摘要" : "Runtime summary"}>
            <div className="iv-settings-status-title">{zh ? "当前状态" : "Active setup"}</div>
            <div className="iv-settings-status-row">
              <span className="iv-settings-status-key">{zh ? "引擎" : "Engine"}</span>
              <span className="iv-settings-status-val" title={activeEngineSummary}>
                {activeEngineSummary}
              </span>
            </div>
            <div className="iv-settings-status-row">
              <span className="iv-settings-status-key">{zh ? "语音" : "Speech"}</span>
              <span className="iv-settings-status-val" title={speechStatusText}>
                <i
                  className={`iv-status-led ${speechHasWarning ? "is-warn" : speechSettings && !speechCompletelyOff ? "is-ok" : ""}`}
                  aria-hidden="true"
                />
                <span>{speechStatusText}</span>
              </span>
            </div>
          </section>
        </aside>

        <main className="iv-settings-content">
          <header className="iv-settings-section-head">
            <div className="iv-settings-section-copy">
              <h1>{currentMeta.title}</h1>
              <p>{currentMeta.subtitle}</p>
            </div>
            <div className="iv-settings-section-actions">
              {currentMeta.instant ? (
                <span className={`iv-instant-pill${instantSaved ? " is-saved" : ""}`} role="status">
                  {instantSaved ? <Check size={12} /> : null}
                  <span>
                    {instantSaved
                      ? (zh ? "已自动保存" : "Saved")
                      : (zh ? "本地即时生效" : "Applies instantly")}
                  </span>
                </span>
              ) : null}
              {isModelsDirty ? (
                <>
                  <button type="button" className="btn ghost sm" disabled={savingModels} onClick={resetModelsDraft}>
                    <RotateCcw size={13} />
                    <span>{zh ? "还原" : "Reset"}</span>
                  </button>
                  <button
                    type="button"
                    className="btn primary sm"
                    disabled={!modelConfigValid || savingModels}
                    onClick={() => void onSaveModelConfig()}
                  >
                    {savingModels ? <LoaderCircle size={13} className="spin" /> : <Check size={14} />}
                    <span>{t(locale, "saveModelConfig")}</span>
                  </button>
                </>
              ) : null}
              {isSpeechDirty ? (
                <>
                  <button type="button" className="btn ghost sm" disabled={savingSpeech} onClick={resetSpeechDraft}>
                    <RotateCcw size={13} />
                    <span>{zh ? "还原" : "Reset"}</span>
                  </button>
                  <button
                    type="button"
                    className="btn primary sm"
                    disabled={!speechSettingsValid || savingSpeech}
                    onClick={() => void onSaveSpeechSettings()}
                  >
                    {savingSpeech ? <LoaderCircle size={13} className="spin" /> : <Check size={14} />}
                    <span>{t(locale, "saveSpeechSettings")}</span>
                  </button>
                </>
              ) : null}
            </div>
          </header>

          {saveError ? (
            <div className="inline-error" role="alert">
              <AlertTriangle size={15} />
              <span>{saveError}</span>
            </div>
          ) : null}

          {saveToast ? (
            <div className="iv-settings-toast" role="status">
              <Check size={14} />
              <span>{saveToast}</span>
            </div>
          ) : null}

          {activeSection === "general" ? (
            <GeneralSettingsSection
              locale={locale}
              themeMode={themeMode}
              onPreferenceChange={flashInstantSaved}
            />
          ) : activeSection === "whiteboard" ? (
            <WhiteboardSettingsSection
              locale={locale}
              dark={effectiveTheme === "dark"}
              onPreferenceChange={flashInstantSaved}
            />
          ) : activeSection === "voice-interaction" ? (
            <VoiceInteractionSection
              locale={locale}
              models={editableModels.map(({ id, model, label }) => ({ id, model, label }))}
              autoDetectorModel={autoDetectorModel}
              wakeEnabled={wakeEnabled}
              onWakeEnabledChange={setWakeEnabled}
              onOpenSpeechServices={() => selectSection("speech")}
              onPreferenceChange={flashInstantSaved}
            />
          ) : activeSection === "models" ? (
            modelConfigQuery.isLoading && !modelConfig ? (
              <div className="empty-events">
                <LoaderCircle size={20} className="spin" />
                <p>{t(locale, "modelConfigLoading")}</p>
              </div>
            ) : modelConfigError && !modelConfig ? (
              <div className="inline-error">
                <AlertTriangle size={16} />
                <span>{modelConfigError}</span>
              </div>
            ) : modelConfig ? (
              <ModelsSettingsSection
                locale={locale}
                boards={boards}
                modelConfig={modelConfig}
                editableModels={editableModels}
                onChange={setModelConfig}
              />
            ) : null
          ) : (
            speechSettingsQuery.isLoading && !speechSettings ? (
              <div className="empty-events">
                <LoaderCircle size={20} className="spin" />
                <p>{t(locale, "speechSettingsLoading")}</p>
              </div>
            ) : speechSettingsError && !speechSettings ? (
              <div className="inline-error">
                <AlertTriangle size={16} />
                <span>{speechSettingsError}</span>
              </div>
            ) : speechSettings ? (
              <VoiceSettingsForm
                locale={locale}
                settings={speechSettings}
                wakeEnabled={wakeEnabled}
                autoSpeakEnabled={speechSettings.autoSpeak}
                onChange={setSpeechDraft}
                onWakeEnabledChange={setWakeEnabled}
                onAutoSpeakChange={(enabled) => setSpeechDraft({ ...speechSettings, autoSpeak: enabled })}
                fetchSpeechHealth={() => api.speechHealth()}
                localAsrApi={api}
                onLocalAsrChanged={() => {
                  setSpeechDraft(null);
                  void queryClient.invalidateQueries({ queryKey: ["speechSettings"] });
                  void queryClient.invalidateQueries({ queryKey: ["speechHealth"] });
                  window.dispatchEvent(new Event("inkvoice-settings-updated"));
                }}
              />
            ) : null
          )}

          {isModelsDirty ? (
            <div className="iv-savebar" role="region" aria-label={t(locale, "saveModelConfig")}>
              <span className="iv-savebar-hint">
                <i className="iv-nav-dot is-dirty" aria-hidden="true" />
                <span>{zh ? "模型与运行引擎配置有未保存修改" : "Unsaved model & runtime changes"}</span>
              </span>
              <div className="iv-savebar-actions">
                <button type="button" className="btn ghost sm" disabled={savingModels} onClick={resetModelsDraft}>
                  <RotateCcw size={13} />
                  <span>{zh ? "还原" : "Reset"}</span>
                </button>
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={() => void onSaveModelConfig()}
                  disabled={!modelConfigValid || savingModels}
                >
                  {savingModels ? <LoaderCircle size={13} className="spin" /> : <Check size={14} />}
                  <span>{t(locale, "saveModelConfig")}</span>
                </button>
              </div>
            </div>
          ) : null}

          {isSpeechDirty ? (
            <div className="iv-savebar" role="region" aria-label={t(locale, "saveSpeechSettings")}>
              <span className="iv-savebar-hint">
                <i className="iv-nav-dot is-dirty" aria-hidden="true" />
                <span>{zh ? "语音服务配置有未保存修改" : "Unsaved speech service changes"}</span>
              </span>
              <div className="iv-savebar-actions">
                <button type="button" className="btn ghost sm" disabled={savingSpeech} onClick={resetSpeechDraft}>
                  <RotateCcw size={13} />
                  <span>{zh ? "还原" : "Reset"}</span>
                </button>
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={() => void onSaveSpeechSettings()}
                  disabled={!speechSettingsValid || savingSpeech}
                >
                  {savingSpeech ? <LoaderCircle size={13} className="spin" /> : <Check size={14} />}
                  <span>{t(locale, "saveSpeechSettings")}</span>
                </button>
              </div>
            </div>
          ) : null}
        </main>
      </div>
    </div>
  );
}
