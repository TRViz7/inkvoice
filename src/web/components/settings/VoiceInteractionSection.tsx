import { Activity, ArrowRight, AudioLines, Check, Ear, Hand, Mic, ShieldAlert, SlidersHorizontal } from "lucide-react";
import { useState } from "react";
import type { Locale } from "../../i18n.js";
import { t } from "../../i18n.js";
import {
  readInterruptionMode,
  readPttSubmitMode,
  readTurnPolicy,
  readVoiceInputPreset,
  storeInterruptionMode,
  storePttSubmitMode,
  storeTurnPolicyPreference,
  storeVoiceInputPreset,
  type InterruptionMode,
  type PttSubmitMode,
  type TurnPolicy,
  type VoiceInputPreset
} from "../../preferences.js";
import { MenuButton } from "../MenuButton.js";

export function VoiceInteractionSection({
  locale,
  models,
  autoDetectorModel,
  wakeEnabled,
  onWakeEnabledChange,
  onOpenSpeechServices,
  onPreferenceChange
}: {
  locale: Locale;
  models: Array<{ id: string; model: string; label?: string }>;
  autoDetectorModel?: string;
  wakeEnabled: boolean;
  onWakeEnabledChange: (enabled: boolean) => void;
  onOpenSpeechServices: () => void;
  onPreferenceChange: () => void;
}) {
  const zh = locale === "zh";
  const [inputPreset, setInputPreset] = useState<VoiceInputPreset>(() => readVoiceInputPreset());
  const [interruptionMode, setInterruptionMode] = useState<InterruptionMode>(() => readInterruptionMode());
  const [pttSubmitMode, setPttSubmitMode] = useState<PttSubmitMode>(() => readPttSubmitMode());
  const [turnPolicy, setTurnPolicy] = useState<TurnPolicy>(() => readTurnPolicy());

  const inputOptions: Array<{ value: VoiceInputPreset; label: string; desc: string; icon: typeof AudioLines }> = [
    {
      value: "live",
      label: zh ? "实时语音对话" : "Live conversation",
      desc: zh ? "免提持续聆听，自动判停断句并自然插话" : "Hands-free continuous dialogue with auto turn-taking",
      icon: AudioLines
    },
    {
      value: "hold",
      label: zh ? "按住说话" : "Hold to talk",
      desc: zh ? "按住空格键或麦克风按钮发言，松开后识别提交" : "Hold Space or mic button to speak, release to transcribe",
      icon: Hand
    },
    {
      value: "record",
      label: zh ? "点击录音发送" : "Tap to record",
      desc: zh ? "点击开始录音、再次点击停止并发送，适合长段口述" : "Click to start and stop recording for longer dictation",
      icon: Mic
    }
  ];

  const interruptionOptions: Array<{ value: InterruptionMode; label: string; desc: string }> = [
    {
      value: "smart",
      label: t(locale, "voiceInterruptionSmart"),
      desc: zh ? "自动过滤回声、杂音与简短附和，仅在有效发话时打断播报（推荐）" : "Filters echo, noise, and brief backchannels before interrupting (recommended)"
    },
    {
      value: "free",
      label: t(locale, "voiceInterruptionFree"),
      desc: zh ? "检测到人声后更快切入打断，适合极快节奏探讨" : "Interrupts playback more eagerly on detected speech"
    },
    {
      value: "manual",
      label: t(locale, "voiceInterruptionManual"),
      desc: zh ? "播报期间不自动监听打断，需手动点击停止或暂停" : "Never auto-interrupt while speaking; use manual stop/pause"
    }
  ];

  const turnModelOptions = [
    {
      value: "auto",
      label: `${zh ? "自动" : "Auto"} · ${autoDetectorModel ?? (zh ? "本地智能断句" : "Local smart")}`
    },
    {
      value: "local",
      label: zh ? "内置本地智能断句（免 API Key）" : "Built-in local smart (no API key)"
    },
    {
      value: "",
      label: zh ? "仅本地静音等待" : "Local silence only"
    },
    ...models.map((item) => ({
      value: item.id,
      label: item.label ? `${item.label} (${item.model})` : item.model
    }))
  ];

  const paceOptions: Array<{ value: TurnPolicy["pace"]; label: string; desc: string }> = [
    {
      value: "quick",
      label: zh ? "敏捷" : "Quick",
      desc: zh ? "短停顿后迅速接话，低延迟快节奏" : "Respond promptly after brief pauses"
    },
    {
      value: "natural",
      label: zh ? "自然" : "Natural",
      desc: zh ? "贴近日常交流的停顿等待（推荐）" : "Balanced conversational timing (recommended)"
    },
    {
      value: "thoughtful",
      label: zh ? "思考" : "Thoughtful",
      desc: zh ? "留出更长思考停顿，不易抢话打断思路" : "Allow longer pauses while thinking out loud"
    }
  ];

  function updateTurnPolicy(next: TurnPolicy) {
    setTurnPolicy(next);
    storeTurnPolicyPreference(next);
    onPreferenceChange();
  }

  return (
    <div className="iv-settings-stack">
      <section className="settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading">
            <Mic size={17} />
            <strong>{zh ? "默认说话方式" : "Default Input Mode"}</strong>
          </div>
        </div>
        <p className="iv-panel-desc">
          {zh
            ? "设置进入白板时的默认语音输入方式；在白板底部输入框右侧也可随时切换。"
            : "Set your preferred voice capture mode. You can still switch it anytime from the whiteboard composer dock."}
        </p>
        <div className="iv-choice-grid cols-3" role="radiogroup" aria-label={zh ? "默认说话方式" : "Default input mode"}>
          {inputOptions.map((option) => {
            const active = inputPreset === option.value;
            const Icon = option.icon;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={active}
                className={`iv-choice-card${active ? " active" : ""}`}
                onClick={() => {
                  setInputPreset(option.value);
                  storeVoiceInputPreset(option.value);
                  onPreferenceChange();
                }}
              >
                <div className="iv-choice-card-head">
                  <span className="iv-choice-card-title">
                    <Icon size={14} />
                    <span>{option.label}</span>
                  </span>
                  <span className="iv-choice-card-check" aria-hidden="true">
                    {active ? <Check size={11} /> : null}
                  </span>
                </div>
                <p className="iv-choice-card-desc">{option.desc}</p>
              </button>
            );
          })}
        </div>

        <div className="iv-setting-row">
          <div className="iv-setting-row-copy">
            <strong>{zh ? "按住松开后的提交方式" : "On hold-to-talk release"}</strong>
            <span>
              {zh
                ? "在「按住说话」模式下，决定松开后直接发送，还是先展示识别文本供编辑确认。"
                : "In Hold-to-Talk mode, either auto-send right away or let you review the transcript first."}
            </span>
          </div>
          <div className="segmented compact" role="radiogroup" aria-label={zh ? "按住松开后" : "On hold release"}>
            <button
              type="button"
              role="radio"
              aria-checked={pttSubmitMode === "auto"}
              className={pttSubmitMode === "auto" ? "active" : ""}
              onClick={() => {
                setPttSubmitMode("auto");
                storePttSubmitMode("auto");
                onPreferenceChange();
              }}
            >
              {zh ? "识别后自动发送" : "Auto-send"}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={pttSubmitMode === "confirm"}
              className={pttSubmitMode === "confirm" ? "active" : ""}
              onClick={() => {
                setPttSubmitMode("confirm");
                storePttSubmitMode("confirm");
                onPreferenceChange();
              }}
            >
              {zh ? "确认后发送" : "Review first"}
            </button>
          </div>
        </div>
      </section>

      <section className="settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading">
            <ShieldAlert size={17} />
            <strong>{t(locale, "voiceInterruptionMode")}</strong>
          </div>
        </div>
        <p className="iv-panel-desc">
          {zh
            ? "控制助手正在语音播报时，你开口说话的打断灵敏度。"
            : "Control how your speech interrupts the assistant during TTS playback."}
        </p>
        <div className="iv-choice-grid cols-3" role="radiogroup" aria-label={t(locale, "voiceInterruptionMode")}>
          {interruptionOptions.map((option) => {
            const active = interruptionMode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={active}
                className={`iv-choice-card${active ? " active" : ""}`}
                onClick={() => {
                  setInterruptionMode(option.value);
                  storeInterruptionMode(option.value);
                  onPreferenceChange();
                }}
              >
                <div className="iv-choice-card-head">
                  <span className="iv-choice-card-title">{option.label}</span>
                  <span className="iv-choice-card-check" aria-hidden="true">
                    {active ? <Check size={11} /> : null}
                  </span>
                </div>
                <p className="iv-choice-card-desc">{option.desc}</p>
              </button>
            );
          })}
        </div>
      </section>

      <section className="settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading">
            <SlidersHorizontal size={17} />
            <strong>{zh ? "断句与接话节奏" : "Turn-taking & Reply Pace"}</strong>
          </div>
        </div>
        <p className="iv-panel-desc">
          {zh
            ? "在实时对话中判断你是否已经说完，兼顾低延迟与不抢话体验。"
            : "Determine when you have finished speaking in live dialogue without cutting you off."}
        </p>

        <div className="field-block">
          <span>{zh ? "断句判断模型" : "End-of-turn detector"}</span>
          <MenuButton
            className="settings-select-menu"
            label={
              turnModelOptions.find((item) => item.value === turnPolicy.modelId)?.label ??
              turnPolicy.modelId
            }
            menuLabel={zh ? "断句判断模型" : "End-of-turn detector"}
            selectedValue={turnPolicy.modelId}
            options={turnModelOptions}
            onSelect={(modelId) => updateTurnPolicy({ ...turnPolicy, modelId })}
          />
          {models.length === 0 ? (
            <span className="iv-field-hint">
              {zh
                ? "未配置 API Key 时（如直接使用 Codex / Claude Code / AGY / Pi CLI），自动启用内置本地智能断句（0ms 延迟，免 API Key）。"
                : "Without an API key (e.g. using Codex / Claude Code / AGY / Pi CLI directly), built-in local smart end-of-turn detection is active automatically."}
            </span>
          ) : null}
        </div>

        <div className="iv-choice-grid cols-3" role="radiogroup" aria-label={zh ? "接话节奏" : "Reply pace"}>
          {paceOptions.map((option) => {
            const active = turnPolicy.pace === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={active}
                className={`iv-choice-card${active ? " active" : ""}`}
                onClick={() => updateTurnPolicy({ ...turnPolicy, pace: option.value })}
              >
                <div className="iv-choice-card-head">
                  <span className="iv-choice-card-title">
                    <Activity size={13} />
                    <span>{option.label}</span>
                  </span>
                  <span className="iv-choice-card-check" aria-hidden="true">
                    {active ? <Check size={11} /> : null}
                  </span>
                </div>
                <p className="iv-choice-card-desc">{option.desc}</p>
              </button>
            );
          })}
        </div>
      </section>

      <section className="settings-panel">
        <div className="settings-panel-head">
          <div className="voice-settings-heading">
            <Ear size={17} />
            <strong>{zh ? "唤醒监听与底层服务" : "Wake Listening & Speech Services"}</strong>
          </div>
        </div>
        <div className="iv-setting-list">
          <div className="iv-setting-row">
            <div className="iv-setting-row-copy">
              <strong>{t(locale, "enableWakeWord")}</strong>
              <span>
                {zh
                  ? "在白板待机时于本机浏览器监听唤醒词，命中后自动开启实时对话。"
                  : "Listen in standby mode for configured wake phrases to start a live voice call automatically."}
              </span>
            </div>
            <div className="iv-setting-row-control">
              <button
                type="button"
                role="switch"
                aria-checked={wakeEnabled}
                aria-label={t(locale, "enableWakeWord")}
                className={`switch${wakeEnabled ? " on" : ""}`}
                onClick={() => {
                  onWakeEnabledChange(!wakeEnabled);
                  onPreferenceChange();
                }}
              />
            </div>
          </div>

          <div className="iv-setting-row">
            <div className="iv-setting-row-copy">
              <strong>{zh ? "语音识别 (ASR)、语音合成 (TTS) 与指令词" : "ASR, TTS & Voice Phrases"}</strong>
              <span>
                {zh
                  ? "配置 FunASR、Edge TTS / Azure / MiniMax / 本地 GPU 语音服务、自定义唤醒词与自动朗读。"
                  : "Configure FunASR, Edge TTS / Azure / MiniMax / local TTS engines, custom wake phrases, and auto-speak."}
              </span>
            </div>
            <div className="iv-setting-row-control">
              <button type="button" className="btn sm" onClick={onOpenSpeechServices}>
                <span>{zh ? "前往语音服务" : "Open Speech Services"}</span>
                <ArrowRight size={13} />
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
