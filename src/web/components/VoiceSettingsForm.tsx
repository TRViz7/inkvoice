import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Cpu,
  Download,
  Ear,
  Gauge,
  HardDrive,
  LoaderCircle,
  Mic,
  Plus,
  Power,
  Radio,
  RefreshCw,
  Trash2,
  Volume2,
  X
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  LocalAsrStatus,
  SpeechAsrProvider,
  SpeechOpenAiTtsSettings,
  SpeechServicesHealth,
  SpeechSettings,
  SpeechTtsProvider
} from "../../shared/speechTypes.js";
import { type Locale, t } from "../i18n.js";
import { getInkVoiceApi } from "../sdkApi.js";
import { MenuButton } from "./MenuButton.js";

const DEFAULT_OPENAI_TTS: SpeechOpenAiTtsSettings = {
  baseUrl: "https://api.openai.com/v1",
  apiKey: null,
  model: "gpt-4o-mini-tts",
  voice: "alloy",
  speed: 1
};

const LOCAL_TTS_PROVIDERS = new Set<SpeechTtsProvider>(["sherpaonnx", "cosyvoice", "kittentts"]);

function isLocalTtsProvider(provider: SpeechTtsProvider): boolean {
  return LOCAL_TTS_PROVIDERS.has(provider);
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

function normalizeUrlCompare(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resolveAsrProvider(settings: SpeechSettings["transcription"]): SpeechAsrProvider {
  if (settings.provider === "off" || settings.provider === "local" || settings.provider === "remote") {
    return settings.provider;
  }
  return settings.baseUrl?.trim() ? "remote" : "off";
}

export function VoiceSettingsForm({
  locale,
  settings,
  wakeEnabled,
  autoSpeakEnabled,
  onChange,
  onWakeEnabledChange,
  onAutoSpeakChange,
  fetchSpeechHealth,
  localAsrApi,
  onLocalAsrChanged
}: {
  locale: Locale;
  settings: SpeechSettings;
  wakeEnabled: boolean;
  autoSpeakEnabled: boolean;
  onChange: (settings: SpeechSettings) => void;
  onWakeEnabledChange: (enabled: boolean) => void;
  onAutoSpeakChange: (enabled: boolean) => void;
  fetchSpeechHealth?: () => Promise<SpeechServicesHealth>;
  localAsrApi?: Pick<
    ReturnType<typeof getInkVoiceApi>,
    "localAsrStatus" | "installLocalAsr" | "cancelLocalAsrInstall" | "uninstallLocalAsr"
  >;
  onLocalAsrChanged?: () => void;
}) {
  const zh = locale === "zh";
  const queryClient = useQueryClient();
  const [showLocalTts, setShowLocalTts] = useState(() => isLocalTtsProvider(settings.synthesis.provider));
  const [localAsrActionPending, setLocalAsrActionPending] = useState(false);
  const [localAsrActionError, setLocalAsrActionError] = useState<string | null>(null);
  const prevLocalAsrReadyRef = useRef<boolean | null>(null);

  const updateTranscription = (patch: Partial<SpeechSettings["transcription"]>) => {
    onChange({ ...settings, transcription: { ...settings.transcription, ...patch } });
  };
  const updateSynthesis = (patch: Partial<SpeechSettings["synthesis"]>) => {
    const nextProvider = patch.provider ?? settings.synthesis.provider;
    let nextAutoSpeak = settings.autoSpeak;
    if (patch.provider !== undefined) {
      if (patch.provider === "off") nextAutoSpeak = false;
      else if (settings.synthesis.provider === "off") nextAutoSpeak = true;
    }
    onChange({
      ...settings,
      autoSpeak: nextAutoSpeak,
      synthesis: { ...settings.synthesis, ...patch, provider: nextProvider }
    });
  };
  const openaiTts: SpeechOpenAiTtsSettings = settings.synthesis.openai ?? DEFAULT_OPENAI_TTS;
  const updateOpenAiTts = (patch: Partial<SpeechOpenAiTtsSettings>) => {
    updateSynthesis({ openai: { ...openaiTts, ...patch } });
  };
  const updateCosyVoice = (patch: Partial<SpeechSettings["synthesis"]["cosyvoice"]>) => {
    updateSynthesis({ cosyvoice: { ...settings.synthesis.cosyvoice, ...patch } });
  };
  const updateEdgeTts = (patch: Partial<SpeechSettings["synthesis"]["edgetts"]>) => {
    updateSynthesis({ edgetts: { ...settings.synthesis.edgetts, ...patch } });
  };
  const updateAzure = (patch: Partial<SpeechSettings["synthesis"]["azure"]>) => {
    updateSynthesis({ azure: { ...settings.synthesis.azure, ...patch } });
  };

  const asrPresets = [
    {
      id: "groq",
      label: zh ? "Groq（免费高速）" : "Groq (Free & Fast)",
      baseUrl: "https://api.groq.com/openai/v1",
      model: "whisper-large-v3-turbo",
      clearKey: false,
      hint: zh
        ? "免费注册即可获得 API Key（console.groq.com），无需绑卡，浏览器直传识别极快。"
        : "Free API key at console.groq.com (no credit card required), ultra-fast Whisper v3 Turbo."
    },
    {
      id: "siliconflow",
      label: zh ? "硅基流动（国内直连）" : "SiliconFlow (CN)",
      baseUrl: "https://api.siliconflow.cn/v1",
      model: "FunAudioLLM/SenseVoiceSmall",
      clearKey: false,
      hint: zh
        ? "国内直连低延迟，SenseVoiceSmall 中文识别准确且免费/极低成本（siliconflow.cn）。"
        : "Direct access in mainland China with SenseVoiceSmall."
    },
    {
      id: "openai",
      label: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini-transcribe",
      clearKey: false,
      hint: zh
        ? "OpenAI 官方语音转写接口，也可替换为你自己的 OpenAI 兼容中转地址。"
        : "Official OpenAI transcription API or any compatible /audio/transcriptions proxy."
    },
    {
      id: "local-funasr",
      label: zh ? "本地 FunASR" : "Local FunASR",
      baseUrl: "http://127.0.0.1:8000",
      model: "sensevoice",
      clearKey: true,
      hint: zh
        ? "纯离线本机识别，需先在本机启动 FunASR HTTP 服务（无需 API Key）。"
        : "Fully offline local ASR; requires running a local FunASR HTTP service (no API key)."
    }
  ] as const;

  const openAiTtsVoicePresets = [
    { value: "alloy", label: "alloy" },
    { value: "ash", label: "ash" },
    { value: "coral", label: "coral" },
    { value: "echo", label: "echo" },
    { value: "fable", label: "fable" },
    { value: "nova", label: "nova" },
    { value: "onyx", label: "onyx" },
    { value: "sage", label: "sage" },
    { value: "shimmer", label: "shimmer" }
  ];

  const azureVoicePresets = [
    { value: "zh-CN-XiaoxiaoNeural", label: zh ? "晓晓 · 温暖女声（支持聊天风格）" : "Xiaoxiao · Warm Female (chat style)" },
    { value: "zh-CN-YunxiNeural", label: zh ? "云希 · 阳光男声（支持聊天风格）" : "Yunxi · Bright Male (chat style)" },
    { value: "zh-CN-XiaoyiNeural", label: zh ? "晓伊 · 活泼女声（支持情感风格）" : "Xiaoyi · Lively Female" },
    { value: "zh-CN-YunjianNeural", label: zh ? "云健 · 沉稳男声" : "Yunjian · Steady Male" },
    { value: "zh-CN-XiaoxiaoMultilingualNeural", label: zh ? "晓晓多语种 · 中英无缝混读" : "Xiaoxiao Multilingual" },
    { value: "zh-CN-Xiaoxiao:DragonHDLatestNeural", label: zh ? "晓晓 DragonHD · 高清大模型（S0 付费）" : "Xiaoxiao DragonHD (S0)" },
    { value: "en-US-AvaMultilingualNeural", label: zh ? "Ava · 多语种女声（中英双语）" : "Ava · Multilingual Female" },
    { value: "en-US-AndrewMultilingualNeural", label: zh ? "Andrew · 多语种男声（中英双语）" : "Andrew · Multilingual Male" }
  ];
  const azureStylePresets = [
    { value: "chat", label: zh ? "日常聊天 · chat（推荐）" : "Chat (recommended)" },
    { value: "assistant", label: zh ? "智能助手 · assistant" : "Assistant" },
    { value: "cheerful", label: zh ? "愉悦活泼 · cheerful" : "Cheerful" },
    { value: "gentle", label: zh ? "温柔舒缓 · gentle" : "Gentle" },
    { value: "affectionate", label: zh ? "亲切温暖 · affectionate" : "Affectionate" },
    { value: "calm", label: zh ? "沉稳平静 · calm" : "Calm" },
    { value: "", label: zh ? "默认（不指定风格）" : "Default (none)" }
  ];
  const updateSherpaOnnx = (patch: Partial<SpeechSettings["synthesis"]["sherpaonnx"]>) => {
    updateSynthesis({ sherpaonnx: { ...settings.synthesis.sherpaonnx, ...patch } });
  };
  const sherpaModelPresets = [
    { value: "kokoro", label: zh ? "Kokoro-82M v1.1-zh（24kHz 中英双语 103音色）" : "Kokoro-82M v1.1-zh (24kHz zh+en)" },
    { value: "vits", label: zh ? "VITS-Piper 小雅（22kHz 极速中文 ~90ms）" : "VITS-Piper Xiaoya (22kHz ultra-fast)" },
    { value: "matcha", label: zh ? "Matcha-TTS zh-en（16kHz 中英双语）" : "Matcha-TTS zh-en (16kHz bilingual)" }
  ];
  const edgeTtsVoicePresets = [
    { value: "zh-CN-XiaoxiaoNeural", label: zh ? "晓晓 · 温暖女声（中英双语）" : "Xiaoxiao · Warm Female (zh-CN)" },
    { value: "zh-CN-YunxiNeural", label: zh ? "云希 · 阳光男声（中英双语）" : "Yunxi · Bright Male (zh-CN)" },
    { value: "zh-CN-XiaoyiNeural", label: zh ? "晓伊 · 活泼女声（中英双语）" : "Xiaoyi · Lively Female (zh-CN)" },
    { value: "zh-CN-YunjianNeural", label: zh ? "云健 · 沉稳男声（中英双语）" : "Yunjian · Steady Male (zh-CN)" },
    { value: "zh-CN-YunyangNeural", label: zh ? "云扬 · 专业播报（中英双语）" : "Yunyang · News Male (zh-CN)" },
    { value: "en-US-EmmaMultilingualNeural", label: zh ? "Emma · 多语种女声（中英双语）" : "Emma · Multilingual Female (en-US)" },
    { value: "en-US-AndrewMultilingualNeural", label: zh ? "Andrew · 多语种男声（中英双语）" : "Andrew · Multilingual Male (en-US)" },
    { value: "en-US-AvaMultilingualNeural", label: zh ? "Ava · 多语种女声（中英双语）" : "Ava · Multilingual Female (en-US)" },
    { value: "en-US-JennyNeural", label: zh ? "Jenny · 美式女声（仅英文，中文将自动回退）" : "Jenny · US Female (English only)" },
    { value: "en-US-GuyNeural", label: zh ? "Guy · 美式男声（仅英文，中文将自动回退）" : "Guy · US Male (English only)" }
  ];
  const updateMiniMax = (patch: Partial<SpeechSettings["synthesis"]["minimax"]>) => {
    updateSynthesis({ minimax: { ...settings.synthesis.minimax, ...patch } });
  };

  const asrProvider = resolveAsrProvider(settings.transcription);
  const asrIsOff = asrProvider === "off";
  const asrIsBuiltinLocal = asrProvider === "local";
  const asrIsRemote = asrProvider === "remote";
  const asrIsLocalHttp = asrIsRemote && isLoopbackUrl(settings.transcription.baseUrl);
  const asrIsCloud = asrIsRemote && Boolean(settings.transcription.baseUrl?.trim()) && !asrIsLocalHttp;
  const asrHasApiKey = Boolean(settings.transcription.apiKey?.trim());
  const ttsIsLocal = isLocalTtsProvider(settings.synthesis.provider);
  const shouldProbeLocalHealth = asrIsLocalHttp || ttsIsLocal || showLocalTts;

  const resolvedLocalAsrApi = localAsrApi ?? getInkVoiceApi();

  const localAsrQuery = useQuery<LocalAsrStatus>({
    queryKey: ["localAsrStatus"],
    queryFn: async () => {
      if (!resolvedLocalAsrApi.localAsrStatus) {
        throw new Error("Local ASR API is unavailable.");
      }
      return resolvedLocalAsrApi.localAsrStatus();
    },
    enabled: asrIsBuiltinLocal,
    refetchInterval: (query) => {
      const state = query.state.data?.state;
      return state === "installing_runtime" || state === "downloading_model" || state === "verifying"
        ? 800
        : false;
    }
  });
  const localAsrStatus = localAsrQuery.data;
  const localAsrBusy =
    localAsrStatus?.state === "installing_runtime" ||
    localAsrStatus?.state === "downloading_model" ||
    localAsrStatus?.state === "verifying";

  useEffect(() => {
    if (!localAsrStatus) return;
    if (prevLocalAsrReadyRef.current === false && localAsrStatus.ready) {
      onLocalAsrChanged?.();
    }
    prevLocalAsrReadyRef.current = localAsrStatus.ready;
  }, [localAsrStatus, onLocalAsrChanged]);

  async function handleInstallLocalAsr() {
    if (!resolvedLocalAsrApi.installLocalAsr || localAsrActionPending) return;
    setLocalAsrActionPending(true);
    setLocalAsrActionError(null);
    try {
      const next = await resolvedLocalAsrApi.installLocalAsr({ enableAfterInstall: true });
      queryClient.setQueryData(["localAsrStatus"], next);
      if (next.ready) {
        onLocalAsrChanged?.();
      }
    } catch (err) {
      setLocalAsrActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalAsrActionPending(false);
    }
  }

  async function handleCancelLocalAsr() {
    if (!resolvedLocalAsrApi.cancelLocalAsrInstall || localAsrActionPending) return;
    setLocalAsrActionPending(true);
    setLocalAsrActionError(null);
    try {
      const next = await resolvedLocalAsrApi.cancelLocalAsrInstall();
      queryClient.setQueryData(["localAsrStatus"], next);
    } catch (err) {
      setLocalAsrActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalAsrActionPending(false);
    }
  }

  async function handleUninstallLocalAsr() {
    if (!resolvedLocalAsrApi.uninstallLocalAsr || localAsrActionPending) return;
    setLocalAsrActionPending(true);
    setLocalAsrActionError(null);
    try {
      const next = await resolvedLocalAsrApi.uninstallLocalAsr();
      queryClient.setQueryData(["localAsrStatus"], next);
      updateTranscription({ provider: "off" });
      onLocalAsrChanged?.();
    } catch (err) {
      setLocalAsrActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalAsrActionPending(false);
    }
  }

  const healthQuery = useQuery({
    queryKey: ["speechHealth"],
    queryFn: () => (fetchSpeechHealth ? fetchSpeechHealth() : getInkVoiceApi().speechHealth()),
    enabled: shouldProbeLocalHealth,
    refetchInterval: shouldProbeLocalHealth ? 15_000 : false
  });
  const health = healthQuery.data;
  const asrHealth = asrIsLocalHttp ? health?.transcription : null;
  const activeLocalTtsHealth =
    settings.synthesis.provider === "sherpaonnx"
      ? health?.sherpaonnx
      : settings.synthesis.provider === "cosyvoice"
        ? health?.cosyvoice
        : settings.synthesis.provider === "kittentts"
          ? health?.kittentts
          : null;
  const activeLocalTtsConfiguredUrl =
    settings.synthesis.provider === "sherpaonnx"
      ? settings.synthesis.sherpaonnx.baseUrl
      : settings.synthesis.provider === "cosyvoice"
        ? settings.synthesis.cosyvoice.baseUrl
        : settings.synthesis.provider === "kittentts"
          ? settings.synthesis.kittentts.baseUrl
          : null;

  const activeAsrPreset = asrIsRemote
    ? asrPresets.find(
        (preset) => normalizeUrlCompare(preset.baseUrl) === normalizeUrlCompare(settings.transcription.baseUrl)
      )
    : undefined;

  const localProviderBadge =
    settings.synthesis.provider === "sherpaonnx"
      ? t(locale, "sherpaOnnx")
      : settings.synthesis.provider === "cosyvoice"
        ? t(locale, "cosyVoice")
        : settings.synthesis.provider === "kittentts"
          ? t(locale, "kittenTts")
          : null;

  const asrStatusClass = asrIsOff
    ? ""
    : asrIsBuiltinLocal
      ? localAsrStatus?.ready
        ? "is-ready"
        : "is-warn"
      : !settings.transcription.baseUrl
        ? ""
        : asrIsCloud
          ? asrHasApiKey
            ? "is-ready"
            : "is-warn"
          : asrHealth
            ? asrHealth.running
              ? "is-ready"
              : "is-warn"
            : "is-ready";

  const asrStatusText = asrIsOff
    ? t(locale, "ttsOff")
    : asrIsBuiltinLocal
      ? localAsrStatus?.ready
        ? t(locale, "asrLocalReady")
        : localAsrBusy
          ? `${t(locale, "asrLocalDownloading")} ${localAsrStatus?.percent ?? 0}%`
          : t(locale, "asrLocalNotInstalled")
      : !settings.transcription.baseUrl
        ? t(locale, "notConfigured")
        : asrIsCloud
          ? asrHasApiKey
            ? t(locale, "asrCloudReady")
            : t(locale, "asrCloudNeedsKey")
          : asrHealth
            ? asrHealth.running
              ? t(locale, "serviceRunning")
              : t(locale, "serviceStopped")
            : t(locale, "configured");

  return (
    <div className="voice-settings-layout">
      <section className="settings-panel voice-settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading"><Mic size={17} /><strong>{t(locale, "voiceWakeSettings")}</strong></div>
          <span className="settings-status-dot" data-active={wakeEnabled} />
        </div>
        <div className="form-grid two-col">
          <PhraseWordsEditor
            locale={locale}
            words={settings.wakeWords}
            labelKey="wakeWords"
            placeholderKey="wakeWordPlaceholder"
            addKey="addWakeWord"
            removeKey="removeWakeWord"
            onChange={(wakeWords) => onChange({ ...settings, wakeWords })}
          />
          <label className="check-row voice-setting-check">
            <input type="checkbox" checked={wakeEnabled} onChange={(event) => onWakeEnabledChange(event.target.checked)} />
            <span><Ear size={15} /> {t(locale, "enableWakeWord")}</span>
          </label>
        </div>
        <div className="form-grid two-col">
          <PhraseWordsEditor
            locale={locale}
            words={settings.endConversationWords}
            labelKey="endConversationWords"
            placeholderKey="endConversationWordPlaceholder"
            addKey="addEndConversationWord"
            removeKey="removeEndConversationWord"
            onChange={(endConversationWords) => onChange({ ...settings, endConversationWords })}
          />
          <PhraseWordsEditor
            locale={locale}
            words={settings.longFormTriggerWords}
            labelKey="longFormTriggerWords"
            placeholderKey="longFormTriggerWordPlaceholder"
            addKey="addLongFormTriggerWord"
            removeKey="removeLongFormTriggerWord"
            onChange={(longFormTriggerWords) => onChange({ ...settings, longFormTriggerWords })}
          />
          <PhraseWordsEditor
            locale={locale}
            words={settings.longFormFinishWords}
            labelKey="longFormFinishWords"
            placeholderKey="longFormFinishWordPlaceholder"
            addKey="addLongFormFinishWord"
            removeKey="removeLongFormFinishWord"
            onChange={(longFormFinishWords) => onChange({ ...settings, longFormFinishWords })}
          />
        </div>
      </section>

      <section className="settings-panel voice-settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading"><Radio size={17} /><strong>{t(locale, "asrSettings")}</strong></div>
          <span className={`settings-state-label ${asrStatusClass}`}>{asrStatusText}</span>
        </div>

        <div className="iv-asr-presets" role="group" aria-label={t(locale, "asrPresetsLabel")}>
          <span className="iv-asr-presets-label">{t(locale, "asrPresetsLabel")}</span>
          <div className="iv-asr-presets-pills">
            <button
              type="button"
              className={`iv-preset-pill${asrIsOff ? " active" : ""}`}
              aria-pressed={asrIsOff}
              onClick={() => updateTranscription({ provider: "off" })}
            >
              <Power size={12} />
              <span>{t(locale, "asrModeOff")}</span>
            </button>
            <button
              type="button"
              className={`iv-preset-pill${asrIsBuiltinLocal ? " active" : ""}`}
              aria-pressed={asrIsBuiltinLocal}
              onClick={() => updateTranscription({ provider: "local", model: "sensevoice-int8" })}
            >
              <Cpu size={12} />
              <span>{t(locale, "asrModeBuiltinLocal")}</span>
            </button>
            {asrPresets.map((preset) => {
              const active = activeAsrPreset?.id === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`iv-preset-pill${active ? " active" : ""}`}
                  aria-pressed={active}
                  onClick={() =>
                    updateTranscription({
                      provider: "remote",
                      baseUrl: preset.baseUrl,
                      model: preset.model,
                      ...(preset.clearKey ? { apiKey: null } : {})
                    })
                  }
                >
                  {preset.clearKey ? <HardDrive size={12} /> : <Cloud size={12} />}
                  <span>{preset.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {asrIsOff ? (
          <p className="iv-inline-note">{t(locale, "asrModeOffHint")}</p>
        ) : null}

        {asrIsBuiltinLocal ? (
          <div className="iv-local-asr-card">
            <div className="iv-local-asr-head">
              <div className="iv-local-asr-meta">
                <div className="iv-local-asr-title">
                  <Cpu size={14} />
                  <span>{localAsrStatus?.modelName ?? "SenseVoiceSmall INT8 (ONNX)"}</span>
                </div>
                <p className="iv-inline-note">
                  {localAsrStatus?.ready ? t(locale, "asrLocalInstalledDesc") : t(locale, "asrModeBuiltinLocalHint")}
                </p>
                {localAsrStatus?.modelDir ? (
                  <span className="iv-local-asr-path">{localAsrStatus.modelDir}</span>
                ) : null}
              </div>
              <div className="iv-local-asr-actions">
                {localAsrBusy ? (
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={localAsrActionPending}
                    onClick={() => void handleCancelLocalAsr()}
                  >
                    <X size={13} />
                    <span>{t(locale, "asrLocalCancelBtn")}</span>
                  </button>
                ) : localAsrStatus?.ready ? (
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={localAsrActionPending}
                    onClick={() => void handleUninstallLocalAsr()}
                  >
                    <Trash2 size={13} />
                    <span>{t(locale, "asrLocalUninstallBtn")}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn primary sm"
                    disabled={localAsrActionPending}
                    onClick={() => void handleInstallLocalAsr()}
                  >
                    {localAsrActionPending ? <LoaderCircle size={13} className="spin" /> : <Download size={13} />}
                    <span>
                      {localAsrStatus?.state === "error"
                        ? t(locale, "asrLocalRetryBtn")
                        : t(locale, "asrLocalInstallBtn")}
                    </span>
                  </button>
                )}
              </div>
            </div>

            {localAsrBusy && localAsrStatus ? (
              <div className="iv-local-asr-progress" role="status">
                <div className="iv-local-asr-progress-meta">
                  <span>
                    {localAsrStatus.state === "installing_runtime"
                      ? t(locale, "asrLocalInstallingRuntime")
                      : localAsrStatus.state === "verifying"
                        ? t(locale, "asrLocalVerifying")
                        : `${formatMegabytes(localAsrStatus.downloadedBytes)} / ${formatMegabytes(localAsrStatus.totalBytes)}${localAsrStatus.source ? ` · ${localAsrStatus.source}` : ""}`}
                  </span>
                  <strong>{localAsrStatus.percent}%</strong>
                </div>
                <div className="iv-progress-track">
                  <div className="iv-progress-fill" style={{ width: `${Math.max(4, localAsrStatus.percent)}%` }} />
                </div>
              </div>
            ) : null}

            {(localAsrActionError || (localAsrStatus?.state === "error" && localAsrStatus.error)) ? (
              <div className="voice-service-status-banner is-warn" role="alert">
                <AlertTriangle size={14} />
                <div className="voice-service-status-copy">
                  <strong>{zh ? "下载或安装失败" : "Download failed"}</strong>
                  <span>{localAsrActionError || localAsrStatus?.error}</span>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {asrIsRemote && activeAsrPreset ? (
          <p className="iv-inline-note">{activeAsrPreset.hint}</p>
        ) : null}

        {asrIsCloud && !asrHasApiKey ? (
          <div className="voice-service-status-banner is-warn" role="status">
            <AlertTriangle size={14} />
            <div className="voice-service-status-copy">
              <strong>{t(locale, "asrCloudNeedsKey")}</strong>
              <span>{t(locale, "asrCloudNeedsKeyHint")}</span>
            </div>
          </div>
        ) : null}

        {asrIsLocalHttp && asrHealth && !asrHealth.running ? (
          <div className="voice-service-status-banner is-warn" role="status">
            <AlertTriangle size={14} />
            <div className="voice-service-status-copy">
              <strong>{t(locale, "serviceStopped")}</strong>
              <span>
                {t(locale, "asrServiceStoppedHint")}
                {asrHealth.baseUrl ? ` (${asrHealth.baseUrl})` : ""}
              </span>
            </div>
            <button
              type="button"
              className="icon-btn small"
              title={t(locale, "recheckServiceStatus")}
              aria-label={t(locale, "recheckServiceStatus")}
              onClick={() => void healthQuery.refetch()}
            >
              <RefreshCw size={13} className={healthQuery.isFetching ? "spin" : ""} />
            </button>
          </div>
        ) : null}

        {asrIsRemote ? (
          <div className="form-grid two-col">
            <label className="field-block">
              <span>{t(locale, "asrBaseUrl")}</span>
              <input
                className="input"
                value={settings.transcription.baseUrl ?? ""}
                onChange={(event) => updateTranscription({ provider: "remote", baseUrl: event.target.value || null })}
                placeholder="https://api.groq.com/openai/v1"
              />
            </label>
            <label className="field-block">
              <span>{t(locale, "apiKey")}</span>
              <input
                className="input"
                type="password"
                value={settings.transcription.apiKey ?? ""}
                onChange={(event) => updateTranscription({ apiKey: event.target.value || null })}
                placeholder={asrIsLocalHttp ? t(locale, "asrApiKeyHintLocal") : "gsk_... / sk-..."}
              />
            </label>
            <label className="field-block">
              <span>{t(locale, "asrModel")}</span>
              <input
                className="input"
                value={settings.transcription.model}
                onChange={(event) => updateTranscription({ model: event.target.value })}
                placeholder="whisper-large-v3-turbo"
              />
            </label>
            <label className="field-block">
              <span>{t(locale, "requestTimeout")}</span>
              <input
                className="input"
                type="number"
                min={1000}
                step={1000}
                value={settings.transcription.timeoutMs}
                onChange={(event) => updateTranscription({ timeoutMs: Number(event.target.value) || 1000 })}
              />
            </label>
          </div>
        ) : null}
      </section>

      <section className="settings-panel voice-settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading"><Volume2 size={17} /><strong>{t(locale, "ttsSettings")}</strong></div>
          <div className="segmented compact voice-tts-provider-tabs">
            <button
              type="button"
              className={settings.synthesis.provider === "off" ? "active" : ""}
              onClick={() => updateSynthesis({ provider: "off" })}
            >
              {t(locale, "ttsOff")}
            </button>
            <button
              type="button"
              className={settings.synthesis.provider === "edgetts" ? "active" : ""}
              onClick={() => updateSynthesis({ provider: "edgetts" })}
            >
              {t(locale, "edgeTts")}
            </button>
            <button
              type="button"
              className={settings.synthesis.provider === "openai" ? "active" : ""}
              onClick={() => updateSynthesis({ provider: "openai", openai: openaiTts })}
            >
              {t(locale, "openAiTts")}
            </button>
            <button
              type="button"
              className={settings.synthesis.provider === "azure" ? "active" : ""}
              onClick={() => updateSynthesis({ provider: "azure" })}
            >
              {t(locale, "azureSpeech")}
            </button>
            <button
              type="button"
              className={settings.synthesis.provider === "minimax" ? "active" : ""}
              onClick={() => updateSynthesis({ provider: "minimax" })}
            >
              {t(locale, "miniMax")}
            </button>
          </div>
        </div>

        <div className={`iv-local-disclosure${showLocalTts ? " expanded" : ""}`}>
          <button
            type="button"
            className="iv-local-disclosure-head"
            aria-expanded={showLocalTts}
            onClick={() => setShowLocalTts((cur) => !cur)}
          >
            <span className="iv-local-disclosure-title">
              {showLocalTts ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <HardDrive size={13} />
              <span>{t(locale, "localTtsDisclosureTitle")}</span>
            </span>
            {localProviderBadge ? (
              <span className="iv-local-disclosure-badge">{localProviderBadge}</span>
            ) : null}
          </button>
          {showLocalTts ? (
            <div className="iv-local-disclosure-body">
              <p className="iv-inline-note">{t(locale, "localTtsDisclosureDesc")}</p>
              <div className="segmented compact voice-tts-provider-tabs">
                <button
                  type="button"
                  className={settings.synthesis.provider === "sherpaonnx" ? "active" : ""}
                  onClick={() => updateSynthesis({ provider: "sherpaonnx" })}
                >
                  {t(locale, "sherpaOnnx")}
                  {health?.sherpaonnx ? <span className={`voice-provider-dot ${health.sherpaonnx.running ? "is-ok" : "is-off"}`} aria-hidden="true" /> : null}
                </button>
                <button
                  type="button"
                  className={settings.synthesis.provider === "cosyvoice" ? "active" : ""}
                  onClick={() => updateSynthesis({ provider: "cosyvoice" })}
                >
                  {t(locale, "cosyVoice")}
                  {health?.cosyvoice ? <span className={`voice-provider-dot ${health.cosyvoice.running ? "is-ok" : "is-off"}`} aria-hidden="true" /> : null}
                </button>
                <button
                  type="button"
                  className={settings.synthesis.provider === "kittentts" ? "active" : ""}
                  onClick={() => updateSynthesis({ provider: "kittentts" })}
                >
                  {t(locale, "kittenTts")}
                  {health?.kittentts ? <span className={`voice-provider-dot ${health.kittentts.running ? "is-ok" : "is-off"}`} aria-hidden="true" /> : null}
                </button>
              </div>
            </div>
          ) : null}
        </div>

        {activeLocalTtsHealth ? (
          <div className={`voice-service-status-banner ${activeLocalTtsHealth.running ? "is-ok" : "is-warn"}`} role="status">
            {activeLocalTtsHealth.running ? <Check size={14} /> : <AlertTriangle size={14} />}
            <div className="voice-service-status-copy">
              <strong>{activeLocalTtsHealth.running ? t(locale, "serviceRunning") : t(locale, "serviceStopped")}</strong>
              <span>
                {activeLocalTtsHealth.running
                  ? activeLocalTtsHealth.baseUrl
                  : !activeLocalTtsConfiguredUrl
                    ? t(locale, "serviceUnconfiguredHint")
                    : `${t(locale, "serviceStoppedHint")}${activeLocalTtsHealth.baseUrl ? ` (${activeLocalTtsHealth.baseUrl})` : ""}`}
              </span>
            </div>
            <button
              type="button"
              className="icon-btn small"
              title={t(locale, "recheckServiceStatus")}
              aria-label={t(locale, "recheckServiceStatus")}
              onClick={() => void healthQuery.refetch()}
            >
              <RefreshCw size={13} className={healthQuery.isFetching ? "spin" : ""} />
            </button>
          </div>
        ) : null}

        {settings.synthesis.provider === "off" ? (
          <p className="iv-inline-note">{t(locale, "ttsOffHint")}</p>
        ) : settings.synthesis.provider === "edgetts" ? (
          <>
            <p className="iv-inline-note">{t(locale, "edgeTtsZeroSetupHint")}</p>
            <div className="form-grid two-col">
              <div className="field-block">
                <span>{t(locale, "edgeTtsVoicePreset")}</span>
                <MenuButton
                  className="settings-select-menu"
                  label={edgeTtsVoicePresets.find((item) => item.value === settings.synthesis.edgetts.voice)?.label ?? settings.synthesis.edgetts.voice}
                  menuLabel={t(locale, "edgeTtsVoicePreset")}
                  selectedValue={settings.synthesis.edgetts.voice}
                  options={edgeTtsVoicePresets}
                  onSelect={(value) => updateEdgeTts({ voice: value })}
                />
              </div>
              <label className="field-block">
                <span>{t(locale, "edgeTtsVoice")}</span>
                <input
                  className="input"
                  value={settings.synthesis.edgetts.voice}
                  onChange={(event) => updateEdgeTts({ voice: event.target.value })}
                  placeholder="zh-CN-XiaoxiaoNeural"
                />
              </label>
              <label className="field-block">
                <span>{t(locale, "speechSpeed")}</span>
                <input
                  className="input"
                  value={settings.synthesis.edgetts.rate}
                  onChange={(event) => updateEdgeTts({ rate: event.target.value })}
                  placeholder="+0%"
                />
              </label>
              <label className="field-block">
                <span>{t(locale, "speechPitch")}</span>
                <input
                  className="input"
                  value={settings.synthesis.edgetts.pitch}
                  onChange={(event) => updateEdgeTts({ pitch: event.target.value })}
                  placeholder="+0Hz"
                />
              </label>
              <label className="field-block">
                <span>{t(locale, "speechVolume")}</span>
                <input
                  className="input"
                  value={settings.synthesis.edgetts.volume}
                  onChange={(event) => updateEdgeTts({ volume: event.target.value })}
                  placeholder="+0%"
                />
              </label>
              <label className="field-block">
                <span>{t(locale, "edgeTtsProxy")}</span>
                <input
                  className="input"
                  value={settings.synthesis.edgetts.proxy ?? ""}
                  onChange={(event) => updateEdgeTts({ proxy: event.target.value || null })}
                  placeholder={t(locale, "edgeTtsProxyPlaceholder")}
                />
              </label>
            </div>
          </>
        ) : settings.synthesis.provider === "openai" ? (
          <div className="form-grid two-col">
            <label className="field-block">
              <span>{t(locale, "openAiTtsBaseUrl")}</span>
              <input
                className="input"
                value={openaiTts.baseUrl}
                onChange={(event) => updateOpenAiTts({ baseUrl: event.target.value })}
                placeholder="https://api.openai.com/v1"
              />
            </label>
            <label className="field-block">
              <span>{t(locale, "apiKey")}</span>
              <input
                className="input"
                type="password"
                value={openaiTts.apiKey ?? ""}
                onChange={(event) => updateOpenAiTts({ apiKey: event.target.value || null })}
                placeholder="sk-..."
              />
            </label>
            <label className="field-block">
              <span>{t(locale, "ttsModel")}</span>
              <input
                className="input"
                value={openaiTts.model}
                onChange={(event) => updateOpenAiTts({ model: event.target.value })}
                placeholder="gpt-4o-mini-tts"
              />
            </label>
            <div className="field-block">
              <span>{t(locale, "edgeTtsVoicePreset")}</span>
              <MenuButton
                className="settings-select-menu"
                label={openaiTts.voice}
                menuLabel={t(locale, "openAiTtsVoice")}
                selectedValue={openaiTts.voice}
                options={openAiTtsVoicePresets}
                onSelect={(value) => updateOpenAiTts({ voice: value })}
              />
            </div>
            <label className="field-block">
              <span>{t(locale, "openAiTtsVoice")}</span>
              <input
                className="input"
                value={openaiTts.voice}
                onChange={(event) => updateOpenAiTts({ voice: event.target.value })}
                placeholder="alloy"
              />
            </label>
            <label className="field-block">
              <span>{t(locale, "speechSpeed")}</span>
              <input
                className="input"
                type="number"
                min={0.25}
                max={4}
                step={0.05}
                value={openaiTts.speed}
                onChange={(event) => updateOpenAiTts({ speed: Math.max(0.25, Math.min(4, Number(event.target.value) || 1)) })}
              />
            </label>
          </div>
        ) : settings.synthesis.provider === "azure" ? (
          <div className="form-grid two-col">
            <label className="field-block">
              <span>{t(locale, "azureEndpoint")}</span>
              <input
                className="input"
                value={settings.synthesis.azure.endpoint}
                onChange={(event) => updateAzure({ endpoint: event.target.value })}
                placeholder={t(locale, "azureEndpointPlaceholder")}
              />
            </label>
            <label className="field-block">
              <span>{t(locale, "apiKey")}</span>
              <input
                className="input"
                type="password"
                value={settings.synthesis.azure.apiKey ?? ""}
                onChange={(event) => updateAzure({ apiKey: event.target.value || null })}
                placeholder="Azure Speech Key"
              />
            </label>
            <div className="field-block">
              <span>{t(locale, "edgeTtsVoicePreset")}</span>
              <MenuButton
                className="settings-select-menu"
                label={azureVoicePresets.find((item) => item.value === settings.synthesis.azure.voice)?.label ?? settings.synthesis.azure.voice}
                menuLabel={t(locale, "edgeTtsVoicePreset")}
                selectedValue={settings.synthesis.azure.voice}
                options={azureVoicePresets}
                onSelect={(value) => updateAzure({ voice: value })}
              />
            </div>
            <label className="field-block">
              <span>{t(locale, "azureVoice")}</span>
              <input
                className="input"
                value={settings.synthesis.azure.voice}
                onChange={(event) => updateAzure({ voice: event.target.value })}
                placeholder="zh-CN-XiaoxiaoNeural"
              />
            </label>
            <div className="field-block">
              <span>{t(locale, "azureStyle")}</span>
              <MenuButton
                className="settings-select-menu"
                label={azureStylePresets.find((item) => item.value === settings.synthesis.azure.style)?.label ?? (settings.synthesis.azure.style || (zh ? "默认" : "Default"))}
                menuLabel={t(locale, "azureStyle")}
                selectedValue={settings.synthesis.azure.style}
                options={azureStylePresets}
                onSelect={(value) => updateAzure({ style: value })}
              />
            </div>
            <label className="field-block">
              <span>{t(locale, "speechSpeed")}</span>
              <input
                className="input"
                value={settings.synthesis.azure.rate}
                onChange={(event) => updateAzure({ rate: event.target.value })}
                placeholder="+0%"
              />
            </label>
            <label className="field-block">
              <span>{t(locale, "speechPitch")}</span>
              <input
                className="input"
                value={settings.synthesis.azure.pitch}
                onChange={(event) => updateAzure({ pitch: event.target.value })}
                placeholder="+0Hz"
              />
            </label>
            <label className="field-block">
              <span>{t(locale, "speechVolume")}</span>
              <input
                className="input"
                value={settings.synthesis.azure.volume}
                onChange={(event) => updateAzure({ volume: event.target.value })}
                placeholder="+0%"
              />
            </label>
          </div>
        ) : settings.synthesis.provider === "sherpaonnx" ? (
          <div className="form-grid two-col">
            <label className="field-block">
              <span>{t(locale, "sherpaOnnxBaseUrl")}</span>
              <input
                className="input"
                value={settings.synthesis.sherpaonnx.baseUrl ?? ""}
                onChange={(event) => updateSherpaOnnx({ baseUrl: event.target.value || null })}
                placeholder="http://127.0.0.1:50002"
              />
            </label>
            <div className="field-block">
              <span>{t(locale, "sherpaOnnxModel")}</span>
              <MenuButton
                className="settings-select-menu"
                label={sherpaModelPresets.find((item) => item.value === settings.synthesis.sherpaonnx.model)?.label ?? settings.synthesis.sherpaonnx.model}
                menuLabel={t(locale, "sherpaOnnxModel")}
                selectedValue={settings.synthesis.sherpaonnx.model}
                options={sherpaModelPresets}
                onSelect={(value) => {
                  const model = value as SpeechSettings["synthesis"]["sherpaonnx"]["model"];
                  updateSherpaOnnx({
                    model,
                    speakerId: model === "kokoro" ? 50 : 0,
                    sampleRate: model === "matcha" ? 16_000 : model === "vits" ? 22_050 : 24_000
                  });
                }}
              />
            </div>
            <label className="field-block">
              <span>{t(locale, "sherpaOnnxSpeakerId")}</span>
              <input
                className="input"
                type="number"
                min={0}
                max={512}
                step={1}
                value={settings.synthesis.sherpaonnx.speakerId}
                onChange={(event) => updateSherpaOnnx({ speakerId: Math.max(0, Math.trunc(Number(event.target.value) || 0)) })}
              />
            </label>
            <label className="field-block">
              <span>{t(locale, "speechSpeed")}</span>
              <input
                className="input"
                type="number"
                min={0.5}
                max={2}
                step={0.1}
                value={settings.synthesis.sherpaonnx.speed}
                onChange={(event) => updateSherpaOnnx({ speed: Math.max(0.5, Math.min(2, Number(event.target.value) || 1)) })}
              />
            </label>
          </div>
        ) : settings.synthesis.provider === "cosyvoice" ? (
          <div className="form-grid two-col">
            <label className="field-block">
              <span>{t(locale, "ttsBaseUrl")}</span>
              <input className="input" value={settings.synthesis.cosyvoice.baseUrl ?? ""} onChange={(event) => updateCosyVoice({ baseUrl: event.target.value || null })} placeholder="http://127.0.0.1:50000" />
            </label>
            <div className="field-block">
              <span>{t(locale, "voiceMode")}</span>
              <MenuButton
                className="settings-select-menu"
                label={settings.synthesis.cosyvoice.mode === "zero_shot" ? "Zero-shot" : "SFT"}
                menuLabel={t(locale, "voiceMode")}
                selectedValue={settings.synthesis.cosyvoice.mode}
                options={[
                  { value: "sft", label: "SFT" },
                  { value: "zero_shot", label: "Zero-shot" }
                ]}
                onSelect={(value) => updateCosyVoice({ mode: value as SpeechSettings["synthesis"]["cosyvoice"]["mode"] })}
              />
            </div>
            <label className="field-block">
              <span>{t(locale, "speaker")}</span>
              <input className="input" value={settings.synthesis.cosyvoice.speaker} onChange={(event) => updateCosyVoice({ speaker: event.target.value })} />
            </label>
            <label className="field-block">
              <span>{t(locale, "sampleRate")}</span>
              <input className="input" type="number" min={1} step={1000} value={settings.synthesis.cosyvoice.sampleRate} onChange={(event) => updateCosyVoice({ sampleRate: Number(event.target.value) || 22050 })} />
            </label>
            {settings.synthesis.cosyvoice.mode === "zero_shot" ? (
              <>
                <label className="field-block">
                  <span>{t(locale, "promptWavPath")}</span>
                  <input className="input" value={settings.synthesis.cosyvoice.promptWavPath ?? ""} onChange={(event) => updateCosyVoice({ promptWavPath: event.target.value || null })} />
                </label>
                <label className="field-block">
                  <span>{t(locale, "promptText")}</span>
                  <input className="input" value={settings.synthesis.cosyvoice.promptText} onChange={(event) => updateCosyVoice({ promptText: event.target.value })} />
                </label>
              </>
            ) : null}
          </div>
        ) : settings.synthesis.provider === "kittentts" ? (
          <div className="form-grid two-col">
            <label className="field-block">
              <span>{t(locale, "kittenTtsBaseUrl")}</span>
              <input className="input" value={settings.synthesis.kittentts.baseUrl ?? ""} onChange={(event) => updateSynthesis({ kittentts: { ...settings.synthesis.kittentts, baseUrl: event.target.value || null } })} placeholder="http://127.0.0.1:50001" />
            </label>
            <label className="field-block">
              <span>{t(locale, "speaker")}</span>
              <input className="input" value={settings.synthesis.kittentts.speaker} onChange={(event) => updateSynthesis({ kittentts: { ...settings.synthesis.kittentts, speaker: event.target.value } })} placeholder="Bella" />
            </label>
            <label className="field-block">
              <span>{t(locale, "sampleRate")}</span>
              <input className="input" type="number" min={1} step={1000} value={settings.synthesis.kittentts.sampleRate} onChange={(event) => updateSynthesis({ kittentts: { ...settings.synthesis.kittentts, sampleRate: Number(event.target.value) || 24000 } })} />
            </label>
            <div className="field-block">
              <span>{t(locale, "kittenTtsBackend")}</span>
              <MenuButton
                className="settings-select-menu"
                label={settings.synthesis.kittentts.backend === "vllm" ? "vLLM" : "PyTorch"}
                menuLabel={t(locale, "kittenTtsBackend")}
                selectedValue={settings.synthesis.kittentts.backend}
                options={[
                  { value: "pytorch", label: "PyTorch" },
                  { value: "vllm", label: "vLLM" }
                ]}
                onSelect={(value) => updateSynthesis({ kittentts: { ...settings.synthesis.kittentts, backend: value as "pytorch" | "vllm" } })}
              />
            </div>
          </div>
        ) : (
          <div className="form-grid two-col">
            <label className="field-block">
              <span>{t(locale, "ttsEndpoint")}</span>
              <input className="input" value={settings.synthesis.minimax.endpoint} onChange={(event) => updateMiniMax({ endpoint: event.target.value })} />
            </label>
            <label className="field-block">
              <span>{t(locale, "apiKey")}</span>
              <input className="input" type="password" value={settings.synthesis.minimax.apiKey ?? ""} onChange={(event) => updateMiniMax({ apiKey: event.target.value || null })} />
            </label>
            <label className="field-block">
              <span>{t(locale, "groupId")}</span>
              <input className="input" value={settings.synthesis.minimax.groupId ?? ""} onChange={(event) => updateMiniMax({ groupId: event.target.value || null })} />
            </label>
            <label className="field-block">
              <span>{t(locale, "ttsModel")}</span>
              <input className="input" value={settings.synthesis.minimax.model} onChange={(event) => updateMiniMax({ model: event.target.value })} />
            </label>
            <label className="field-block">
              <span>{t(locale, "voiceId")}</span>
              <input className="input" value={settings.synthesis.minimax.voiceId} onChange={(event) => updateMiniMax({ voiceId: event.target.value })} />
            </label>
            <label className="field-block">
              <span>{t(locale, "languageBoost")}</span>
              <input className="input" value={settings.synthesis.minimax.languageBoost} onChange={(event) => updateMiniMax({ languageBoost: event.target.value })} />
            </label>
            <label className="field-block">
              <span>{t(locale, "speechSpeed")}</span>
              <input className="input" type="number" min={0.5} max={2} step={0.1} value={settings.synthesis.minimax.speed} onChange={(event) => updateMiniMax({ speed: Number(event.target.value) || 1 })} />
            </label>
            <label className="field-block">
              <span>{t(locale, "speechPitch")}</span>
              <input className="input" type="number" min={-12} max={12} step={1} value={settings.synthesis.minimax.pitch} onChange={(event) => updateMiniMax({ pitch: Number(event.target.value) || 0 })} />
            </label>
            <label className="field-block">
              <span>{t(locale, "speechVolume")}</span>
              <input className="input" type="number" min={0.01} max={10} step={0.1} value={settings.synthesis.minimax.volume} onChange={(event) => updateMiniMax({ volume: Number(event.target.value) || 1 })} />
            </label>
            <label className="field-block">
              <span>{t(locale, "sampleRate")}</span>
              <input className="input" type="number" min={1} step={1000} value={settings.synthesis.minimax.sampleRate} onChange={(event) => updateMiniMax({ sampleRate: Number(event.target.value) || 32000 })} />
            </label>
          </div>
        )}
        {settings.synthesis.provider !== "off" ? (
          <div className="form-grid two-col voice-advanced-fields">
            <label className="field-block">
              <span>{t(locale, "requestTimeout")}</span>
              <input className="input" type="number" min={1000} step={1000} value={settings.synthesis.timeoutMs} onChange={(event) => updateSynthesis({ timeoutMs: Number(event.target.value) || 1000 })} />
            </label>
            <label className="field-block">
              <span>{t(locale, "maxAudioResponseMb")}</span>
              <input className="input" type="number" min={1} max={200} step={1} value={Math.round(settings.synthesis.maxResponseBytes / 1024 / 1024)} onChange={(event) => updateSynthesis({ maxResponseBytes: (Number(event.target.value) || 1) * 1024 * 1024 })} />
            </label>
          </div>
        ) : null}
      </section>

      <section className="settings-panel voice-settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading"><Gauge size={17} /><strong>{t(locale, "voicePlaybackSettings")}</strong></div>
        </div>
        <label className="check-row voice-setting-check">
          <input type="checkbox" checked={autoSpeakEnabled} onChange={(event) => onAutoSpeakChange(event.target.checked)} />
          <span><Volume2 size={15} /> {t(locale, "autoSpeak")}</span>
        </label>
      </section>
    </div>
  );
}

function PhraseWordsEditor({
  locale,
  words,
  labelKey,
  placeholderKey,
  addKey,
  removeKey,
  onChange
}: {
  locale: Locale;
  words: string[];
  labelKey: Parameters<typeof t>[1];
  placeholderKey: Parameters<typeof t>[1];
  addKey: Parameters<typeof t>[1];
  removeKey: Parameters<typeof t>[1];
  onChange: (words: string[]) => void;
}) {
  const [draft, setDraft] = useState("");

  function addWord() {
    const next = draft.trim();
    if (!next || words.some((word) => word.toLocaleLowerCase() === next.toLocaleLowerCase())) return;
    onChange([...words, next]);
    setDraft("");
  }

  return (
    <div className="field-block wake-words-editor">
      <span>{t(locale, labelKey)}</span>
      <div className="wake-word-list">
        {words.map((word, index) => (
          <span className="wake-word-chip" key={`${word}-${index}`}>
            <span>{word}</span>
            <button
              type="button"
              onClick={() => onChange(words.filter((_, itemIndex) => itemIndex !== index))}
              disabled={words.length <= 1}
              title={t(locale, removeKey)}
              aria-label={`${t(locale, removeKey)}: ${word}`}
            >
              <X size={12} />
            </button>
          </span>
        ))}
      </div>
      <div className="wake-word-entry">
        <input
          className="input"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            addWord();
          }}
          placeholder={t(locale, placeholderKey)}
        />
        <button type="button" className="icon-btn" onClick={addWord} disabled={!draft.trim()} title={t(locale, addKey)} aria-label={t(locale, addKey)}>
          <Plus size={15} />
        </button>
      </div>
    </div>
  );
}
