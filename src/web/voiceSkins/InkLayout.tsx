import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  Activity, ArrowUp, AudioLines, BookmarkPlus, Check, ChevronDown, ChevronUp,
  Download, Ear, FileCode2, FileJson, FolderOpen, Hand, History, ImagePlus, Maximize2,
  MessageSquarePlus, Mic, MicOff, Minimize2, Moon, MoreHorizontal, PanelRight, PanelRightClose,
  Pause, PhoneOff, Play, RadioTower, Redo2, Send, Settings, Square,
  Sun, Trash2, Undo2, Volume2, VolumeX, Workflow, X
} from "lucide-react";
import { VoiceSubtitle } from "../components/VoiceSubtitle.js";
import { MenuButton } from '../components/MenuButton.js';
import { useConversationDraft, type ConversationDraftStore } from "../conversationDraftStore.js";
import { t } from "../i18n.js";
import type { VoiceCandidate } from "../voiceCandidate.js";
import { formatDurationCompact, type VoiceTurnLatency } from "../voiceLatency.js";
import { InkBoard, InkDrawingTools } from "./InkBoard.js";
import { InkChoice } from './InkChoice.js';
import { InkHistory } from './InkHistory.js';
import { formatInkSpeed, MAX_INK_SPEED, MIN_INK_SPEED, readInkSpeed, readTempo, tempos, type Tempo } from "./inkTempo.js";
import { storeInkSpeedPreference } from "../preferences.js";
import { InkMaterialContext, useInkMaterial } from "./InkMaterials.js";
import { InkWelcome } from "./InkWelcome.js";
import type { VoiceView } from "./types.js";
import { useVoiceLevel } from "./useVoiceLevel.js";

function Tool({ label, className = "", ...props }: ComponentProps<"button"> & { label: string }) {
  return <button type="button" className={`ink-pill ${className}`} title={label} aria-label={label} {...props} />;
}

function Timer({ running }: { running: boolean }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!running) return;
    const start = Date.now();
    setSeconds(0);
    const id = window.setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(id);
  }, [running]);
  return <time>{[Math.floor(seconds / 60), seconds % 60].map(part => String(part).padStart(2, "0")).join(":")}</time>;
}

function Waveform({ view }: { view: VoiceView }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const last = useRef(0);
  useVoiceLevel(view.meters, view.phase, ({ level, elapsed }) => {
    const canvas = ref.current;
    if (!canvas || elapsed - last.current < (view.active ? 0.04 : 0.25)) return;
    last.current = elapsed;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const moving = view.active && !view.paused && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const time = moving ? elapsed * 0.72 : 0;
    const count = w < 150 ? 12 : 32;
    const amplitude = view.micMuted && !view.talking ? 0.035 : 0.23 + (moving ? Math.min(0.14, level * 0.22) : 0);
    ctx.strokeStyle = getComputedStyle(canvas).color;
    ctx.lineCap = "round";
    for (let k = 0; k < count; k++) {
      const q = (k / (count - 1)) * 2 - 1;
      ctx.globalAlpha = 0.22 + 0.44 * Math.cos(q * 1.6) ** 2;
      ctx.beginPath();
      for (let i = 0; i <= w; i += 1.6) {
        const u = i / w;
        const envelope = Math.exp(-3.6 * (u * 2 - 1) ** 2) * (1 + 0.14 * Math.sin(3 * time + u * 5));
        const wave =
          Math.sin(12 * u + 1.25 * Math.sin(time) + 1.9 * q + 0.65 * Math.cos(time * 1.9 + q)) +
          0.29 * Math.sin(25 * u - time * 1.8 - 1.5 * q) +
          0.42 * q * Math.sin(7 * u + time);
        ctx.lineTo(i, h * (0.51 + amplitude * envelope * wave));
      }
      ctx.stroke();
    }
  });
  return <canvas className="ink-wave" ref={ref} aria-hidden="true" />;
}

/**
 * Editable candidate confirmation panel — ONLY rendered when a candidate explicitly awaits manual
 * review/editing (e.g. PTT confirm mode). No noisy internal verdict/correction jargon is shown.
 */
function VoiceCandidateEditor({ candidate, view, zh }: { candidate: VoiceCandidate; view: VoiceView; zh: boolean }) {
  return (
    <div className="ink-candidate" role="region" aria-label={zh ? "编辑语音内容" : "Edit voice message"}>
      <div className="ink-candidate-edit">
        <input
          type="text"
          className="ink-candidate-input"
          aria-label={zh ? "编辑语音识别候选" : "Edit voice transcript"}
          value={candidate.editedText}
          placeholder={zh ? "可修改识别文本后发送…" : "Edit transcript before sending…"}
          onChange={event => view.onEditCandidate?.(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              if (candidate.editedText.trim()) view.onSubmitCandidate?.(candidate.editedText);
            } else if (event.key === "Escape") {
              event.preventDefault();
              view.onDiscardCandidate?.();
            }
          }}
        />
        <button
          type="button"
          className="ink-candidate-send"
          disabled={!candidate.editedText.trim() || candidate.submittedOnce}
          title={zh ? "发送此条识别" : "Send transcript"}
          aria-label={zh ? "发送此条识别" : "Send transcript"}
          onClick={() => view.onSubmitCandidate?.(candidate.editedText)}
        >
          <Send /><span>{zh ? "发送" : "Send"}</span>
        </button>
        <button
          type="button"
          className="ink-pill ink-candidate-discard"
          title={zh ? "丢弃此条候选" : "Discard candidate"}
          aria-label={zh ? "丢弃此条候选" : "Discard candidate"}
          onClick={() => view.onDiscardCandidate?.()}
        >
          <Trash2 />
        </button>
      </div>
    </div>
  );
}

function LatencyRows({ latency, zh }: { latency: VoiceTurnLatency; zh: boolean }) {
  return (
    <>
      <div className="ink-latency-row"><span>{zh ? "语音识别" : "Recognition"}</span><b>{formatDurationCompact(latency.sttMs)}</b></div>
      {latency.turnCheckMs != null && <div className="ink-latency-row"><span>{zh ? "断句确认" : "Turn check"}</span><b>{formatDurationCompact(latency.turnCheckMs)}</b></div>}
      <div className="ink-latency-row"><span>{zh ? "模型首响应" : "Model first token"}</span><b>{formatDurationCompact(latency.modelResponseMs)}</b></div>
      <div className="ink-latency-row"><span>{zh ? "首绘图指令" : "First draw action"}</span><b>{formatDurationCompact(latency.firstDrawActionMs)}</b></div>
      <div className="ink-latency-row"><span>{zh ? "第一笔落纸" : "First stroke painted"}</span><b>{formatDurationCompact(latency.firstStrokeMs)}</b></div>
      {latency.speechToDrawMs != null && (
        <div className="ink-latency-row is-total">
          <span>{zh ? "发话→首绘指令" : "Speech → Draw"}</span>
          <b>{formatDurationCompact(latency.speechToDrawMs)}</b>
        </div>
      )}
      {latency.speechToFirstStrokeMs != null && (
        <div className="ink-latency-row is-total">
          <span>{zh ? "发话→首笔落纸" : "Speech → Stroke"}</span>
          <b>{formatDurationCompact(latency.speechToFirstStrokeMs)}</b>
        </div>
      )}
    </>
  );
}

function latencyHeadline(latency: VoiceTurnLatency, zh: boolean): string {
  return latency.speechToFirstStrokeMs != null
    ? `${zh ? "首笔" : "Stroke"} ${formatDurationCompact(latency.speechToFirstStrokeMs)}`
    : latency.speechToDrawMs != null
      ? `${zh ? "首绘" : "Draw"} ${formatDurationCompact(latency.speechToDrawMs)}`
      : latency.firstStrokeMs != null
        ? `${zh ? "首笔" : "Stroke"} ${formatDurationCompact(latency.firstStrokeMs)}`
        : latency.modelResponseMs != null
          ? `${zh ? "响应" : "TTFT"} ${formatDurationCompact(latency.modelResponseMs)}`
          : `${zh ? "识别" : "STT"} ${formatDurationCompact(latency.sttMs)}`;
}

function hasLatencyData(latency?: VoiceTurnLatency | null): latency is VoiceTurnLatency {
  return Boolean(
    latency &&
      (latency.sttMs != null ||
        latency.modelResponseMs != null ||
        latency.firstDrawActionMs != null ||
        latency.firstStrokeMs != null)
  );
}

function Preferences({ view, close, children }: { view: VoiceView; close: () => void; children: ReactNode }) {
  const zh = view.locale === "zh";
  const control = view.turnControl;
  const title = t(view.locale, 'settings');
  const [voice, setVoice] = useState(false);
  return (
    <section className="ink-preferences" role="dialog" aria-modal="true" aria-label={title}>
      <header>
        <strong>{title}</strong>
        <Tool autoFocus label={zh ? "关闭设置" : "Close settings"} onClick={close}><X /></Tool>
      </header>
      <div className="ink-pref-tabs" role="group" aria-label={title}>
        <button type="button" aria-pressed={!voice} onClick={() => setVoice(false)}>{zh ? '工作台' : 'Desk'}</button>
        <button type="button" aria-pressed={voice} onClick={() => setVoice(true)}>{zh ? '对话设置' : 'Conversation settings'}</button>
      </div>
      {!voice ? <div className="ink-pref-body ink-pref-actions" key="desk">{children}</div> : <div className="ink-pref-body" key="voice">
        <div className="ink-switch" role="radiogroup" aria-label={zh ? "运笔节奏" : "Drawing pace"}>
          <span>{zh ? "运笔节奏" : "Drawing pace"}</span>
          {(Object.keys(tempos) as Tempo[]).map(id => (
            <button type="button" key={id} role="radio" aria-checked={view.desk?.tempo === id} onClick={() => view.desk?.setTempo?.(id)}>
              {tempos[id][zh ? 0 : 1]}
            </button>
          ))}
        </div>
        <label className="ink-speed-row">
          <span>{zh ? "绘制倍率" : "Draw speed"} · <b>{formatInkSpeed(view.desk?.drawSpeed ?? 1)}</b></span>
          <input
            type="range"
            min={MIN_INK_SPEED}
            max={MAX_INK_SPEED}
            step={0.1}
            value={view.desk?.drawSpeed ?? 1}
            aria-label={zh ? "绘制速度倍率" : "Drawing speed multiplier"}
            onChange={e => view.desk?.setDrawSpeed?.(e.target.valueAsNumber)}
          />
        </label>
        <InkChoice label={t(view.locale, 'voiceInterruptionMode')} value={view.interruptionMode}
          options={['smart', 'free', 'manual'].map((value, i) => ({ value, label: t(view.locale, (['voiceInterruptionSmart', 'voiceInterruptionFree', 'voiceInterruptionManual'] as const)[i]) }))}
          change={value => view.onInterruptionModeChange(value as VoiceView['interruptionMode'])} />
        {view.onPttSubmitModeChange && <InkChoice label={zh ? '按住松开后' : 'On hold release'} value={view.pttSubmitMode ?? 'auto'}
          options={[{ value: 'auto', label: zh ? '识别后自动发送' : 'Auto-send' }, { value: 'confirm', label: zh ? '确认后发送' : 'Review before sending' }]}
          change={value => view.onPttSubmitModeChange?.(value as 'auto' | 'confirm')} />}
        {control && (
          <>
            <InkChoice label={zh ? '断句模型' : 'End of turn'} value={control.value.modelId}
              options={[
                { value: 'auto', label: `${zh ? '自动' : 'Auto'} · ${control.auto ?? (zh ? '本地智能断句' : 'Local smart')}` },
                { value: 'local', label: zh ? '本地智能断句（免 API）' : 'Local smart (no API)' },
                { value: '', label: zh ? '仅静音计时' : 'Silence only' },
                ...control.models.map(m => ({ value: m.id, label: m.model }))
              ]}
              change={modelId => control.change({ ...control.value, modelId })} />
            <InkChoice label={zh ? '接话节奏' : 'Reply pace'} value={control.value.pace}
              options={[{ value: 'quick', label: zh ? '敏捷' : 'Quick' }, { value: 'natural', label: zh ? '自然' : 'Natural' }, { value: 'thoughtful', label: zh ? '思考' : 'Thoughtful' }]}
              change={pace => control.change({ ...control.value, pace: pace as typeof control.value.pace })} />
          </>
        )}
        <button type="button" disabled={view.wakeDisabled} aria-pressed={view.wakeEnabled} onClick={view.onToggleWake}>
          <Ear />{view.wakeEnabled ? view.labels.disableWake : view.labels.enableWake}
        </button>
        {view.onToggleWorkerFollow && (
          <button type="button" disabled={view.workerFollowDisabled} aria-pressed={view.workerFollowOn} onClick={view.onToggleWorkerFollow}>
            <RadioTower />{view.workerFollowOn ? view.labels.disableWorkerFollow : view.labels.enableWorkerFollow}
          </button>
        )}
        <button type="button" disabled={view.resetContextDisabled} onClick={() => { view.onResetContext(); close(); }}>
          <MessageSquarePlus />{view.labels.newTopic}
        </button>
        {view.desk?.reloadDesk && (
          <button type="button" disabled={view.resetContextDisabled} onClick={view.desk.reloadDesk}>
            <FolderOpen />{zh ? "备份本地白板并加载云端版本" : "Back up local drawings and load server version"}
          </button>
        )}
        {hasLatencyData(view.latency) && (
          <details className="ink-latency">
            <summary><Activity />{zh ? '延迟明细' : 'Latency'} · {latencyHeadline(view.latency, zh)}</summary>
            <LatencyRows latency={view.latency} zh={zh} />
          </details>
        )}
      </div>}
    </section>
  );
}

function InkTextComposer({
  locale,
  zh,
  busy,
  draftStore,
  inputRef,
  shouldFocus,
  leftControls,
  rightControls,
  onSubmit
}: {
  locale: VoiceView["locale"];
  zh: boolean;
  busy: boolean;
  draftStore: ConversationDraftStore;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  shouldFocus: boolean;
  leftControls?: ReactNode;
  rightControls?: ReactNode;
  onSubmit: (text?: string) => void;
}) {
  const value = useConversationDraft(draftStore);
  useEffect(() => {
    if (shouldFocus) inputRef.current?.focus();
  }, [shouldFocus, inputRef]);
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(136, Math.max(48, el.scrollHeight))}px`;
  }, [value, inputRef]);
  return (
    <form
      className="ink-input-form ink-composer-card"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && value.trim()) onSubmit(value);
      }}
    >
      <textarea
        ref={inputRef}
        rows={2}
        value={value}
        aria-label={t(locale, "voiceFolioTextToggle")}
        placeholder={zh ? "说说你的想法，或在白板上接着聊…（Enter 发送，Shift+Enter 换行）" : "Share an idea or sketch on the whiteboard… (Enter to send, Shift+Enter for newline)"}
        onChange={(event) => draftStore.setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            if (!busy && value.trim()) onSubmit(value);
          }
        }}
      />
      <div className="ink-composer-toolbar">
        <div className="ink-composer-meta">{leftControls}</div>
        <div className="ink-composer-actions">
          {rightControls}
          <button
            type="submit"
            className="ink-send-btn"
            disabled={busy || !value.trim()}
            title={t(locale, "voiceFolioTextSend")}
            aria-label={t(locale, "voiceFolioTextSend")}
          >
            <ArrowUp />
          </button>
        </div>
      </div>
    </form>
  );
}

export function InkLayout({ view }: { view: VoiceView }) {
  const zh = view.locale === "zh";
  const [tempo, setTempo] = useState(readTempo);
  const [drawSpeed, setDrawSpeedState] = useState(readInkSpeed);
  useEffect(() => {
    const sync = () => {
      setTempo(readTempo());
      setDrawSpeedState(readInkSpeed());
    };
    window.addEventListener("inkvoice-preferences-changed", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("inkvoice-preferences-changed", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  const desk = {
    ...view.desk!,
    tempo,
    drawSpeed,
    setDrawSpeed: (next: number) => {
      const clamped = storeInkSpeedPreference(next);
      setDrawSpeedState(clamped);
    },
    setTempo: (next: Tempo) => {
      setTempo(next);
      try { localStorage.setItem("inkvoice.ink.tempo", next); } catch { /* Session only. */ }
    }
  };
  const page = desk.activeFolio;
  const reading = Boolean(!page && desk.preview);
  const input = desk.textInput;

  const [pagesOpen, setPagesOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const topBarRef = useRef<HTMLDivElement>(null);
  const rightBarRef = useRef<HTMLDivElement>(null);
  const airRef = useRef<HTMLElement>(null);
  const [cardCollapsed, setCardCollapsed] = useState(false);
  const cardBodyRef = useRef<HTMLDivElement>(null);
  const stickBodyBottomRef = useRef(true);
  const [settings, setSettings] = useState(false);
  const hasUnifiedSettings = Boolean(view.onOpenFullSettings);
  const materials = useInkMaterial();
  const importRef = useRef<HTMLInputElement>(null);
  const referenceInput = useRef<HTMLInputElement>(null);
  const reference = view.referenceRequest;
  const [focus, setFocus] = useState(false);
  const sheet = page ?? desk.draftPage ?? (reading && desk.preview?.kind === "whiteboard" ? desk.preview : null);
  const [dark, setDark] = useState(() => typeof document !== "undefined" && document.documentElement.dataset.theme === "dark");
  const material = desk.material ?? materials.material;
  const appearance = useMemo(() => ({ material, dark }), [material, dark]);
  const name = zh ? "工作台" : "Desk";
  const prefs = t(view.locale, 'settings');
  const [heldTalk, setHeldTalk] = useState(false);
  const [pttEngaged, setPttEngaged] = useState(false);
  const talkPointer = useRef<number | null>(null);
  const mic = view.micMuted ? (zh ? "打开麦克风" : "Unmute") : (zh ? "关闭麦克风" : "Mute");
  const collapse = zh ? "收起工作台" : "Hide desk";
  const textRef = useRef<HTMLTextAreaElement>(null);
  const live = view.conversationOn;
  const recordOnly = view.talkMode?.recordOnly && !live;
  const hold = view.talkMode?.held && !live;
  const recordLabel = view.recording ? t(view.locale, 'stopRecordingAndSend') : (zh ? '开始录音' : 'Start recording');
  const show = desk.visible;

  useLayoutEffect(() => {
    const dock = airRef.current;
    if (!show || !dock || typeof ResizeObserver === 'undefined') return;
    const update = () => dock.parentElement?.style.setProperty('--voice-height', `${dock.offsetHeight}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(dock);
    return () => observer.disconnect();
  }, [show]);

  // Keep the dialogue card strictly focused on user input, thinking feedback, and assistant replies.
  // Never surface empty/silent prompts or internal pipeline verdict jargon ("有效接话" / "忽略噪音" etc.).
  // Editable confirmation form ONLY shows when user explicitly enabled PTT confirm mode.
  const effectiveCandidate = view.candidate && view.candidate.verdict !== "empty" ? view.candidate : null;
  const editableCandidate =
    effectiveCandidate &&
    effectiveCandidate.source === "ptt" &&
    effectiveCandidate.status === "reviewing" &&
    !effectiveCandidate.submittedOnce
      ? effectiveCandidate
      : null;
  const livePartialText =
    effectiveCandidate && effectiveCandidate.status === "transcribing"
      ? (effectiveCandidate.editedText || effectiveCandidate.correctedText || effectiveCandidate.rawText).trim()
      : "";

  useEffect(() => {
    if (!view.talkMode?.held) {
      setPttEngaged(false);
      return;
    }
    if (heldTalk || view.recording) setPttEngaged(true);
  }, [view.talkMode?.held, heldTalk, view.recording]);

  const voiceActive = Boolean(
    live ||
    heldTalk ||
    view.recording ||
    view.phase === "hearing" ||
    view.phase === "transcribing" ||
    view.talking ||
    view.paused ||
    view.checkingInterruption
  );
  const noticeText = desk.whisper || view.contextNotice;
  const isTranscribing = view.phase === "transcribing";
  const isTurnBusy = Boolean(
    !editableCandidate &&
    !isTranscribing &&
    (view.thinking || view.mainTaskRunning || desk.canvasStreaming || (!view.frontlineActive && Boolean(desk.whisper)))
  );
  const modelWaiting = Boolean(isTurnBusy && (view.captionOwn || !view.caption));
  const modelReplying = Boolean(isTurnBusy && !modelWaiting);
  const modelThinking = Boolean(modelWaiting || modelReplying);
  const queuedCount = view.queuedPrompts?.length ?? 0;
  const hasDialogueContent = Boolean(view.caption || livePartialText || editableCandidate);
  const hasCardBody = Boolean(view.error || hasDialogueContent || voiceActive || modelThinking || pttEngaged);
  const voiceCardOpen = Boolean(voiceActive || hasDialogueContent || modelThinking || noticeText || view.error || queuedCount > 0 || pttEngaged);
  const showHeaderThinkingDots = Boolean(isTranscribing || modelThinking);
  const whisperMergedInHeader = Boolean(!view.draftControls && !view.frontlineActive && desk.whisper && modelThinking);
  const replyingStatusText = whisperMergedInHeader
    ? desk.whisper!
    : modelReplying
      ? desk.canvasStreaming
        ? (zh ? "正在白板绘制中" : "Drawing on whiteboard")
        : (zh ? "正在回复中" : "Replying")
      : (zh ? "正在等待回复" : "Waiting for reply");

  // Auto-expand the floating dialogue card only on a NEW turn / candidate / error — never hijack manual collapse mid-stream
  const dialogueTurnKey = view.captionOwn
    ? `u:${view.caption}`
    : `a:${view.captionPrompt ?? ""}:${Boolean(view.caption)}`;
  useEffect(() => {
    if (view.caption) {
      setCardCollapsed(false);
      stickBodyBottomRef.current = true;
    }
  }, [dialogueTurnKey]);
  useEffect(() => {
    if (editableCandidate?.id || view.error) {
      setCardCollapsed(false);
      stickBodyBottomRef.current = true;
    }
  }, [editableCandidate?.id, view.error]);

  // Keep the unified floating dialogue body smoothly scrolled to the latest streamed words unless user scrolled up
  useEffect(() => {
    const body = cardBodyRef.current;
    if (!body || cardCollapsed || !stickBodyBottomRef.current) return;
    body.scrollTop = body.scrollHeight;
  }, [view.caption, livePartialText, modelThinking, cardCollapsed]);

  useEffect(() => {
    if (!pagesOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (topBarRef.current && !topBarRef.current.contains(event.target as Node)) {
        setPagesOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPagesOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [pagesOpen]);

  useEffect(() => {
    if (!actionsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rightBarRef.current && !rightBarRef.current.contains(event.target as Node)) {
        setActionsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setActionsOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [actionsOpen]);

  useEffect(() => {
    if (!view.talkMode?.held) { setHeldTalk(false); return; }
    const keydown = (event: KeyboardEvent) => {
      if (document.querySelector(".iv-settings-page")) return;
      if (event.code !== "Space" || event.repeat || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || view.recordDisabled) return;
      const target = event.target as HTMLElement | null;
      if (target?.isContentEditable || target?.closest("input,textarea,select,button:not(.ink-ptt),a,[role=dialog],[data-space-key-disabled]")) return;
      event.preventDefault();
      if (!heldTalk) { setHeldTalk(true); view.talkMode?.start(); }
    };
    const keyup = (event: KeyboardEvent) => {
      if (event.code !== "Space" || !heldTalk) return;
      event.preventDefault(); setHeldTalk(false); view.talkMode?.finish();
    };
    const blur = () => { if (heldTalk) { setHeldTalk(false); view.talkMode?.finish(); } };
    const hidden = () => { if (document.hidden) blur(); };
    window.addEventListener("keydown", keydown);
    window.addEventListener("keyup", keyup);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("keyup", keyup);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [view.recordDisabled, view.talkMode?.held, view.talkMode?.start, view.talkMode?.finish, heldTalk]);

  const openSettings = () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setPagesOpen(false);
    setActionsOpen(false);
    if (view.onOpenFullSettings) {
      view.onOpenFullSettings();
      return;
    }
    setSettings(!settings);
  };

  const toggleTheme = () => {
    const theme = dark ? "light" : "dark";
    document.documentElement.dataset.theme = theme;
    setDark(!dark);
    try { localStorage.setItem("inkvoice.theme", theme); } catch { /* Session only. */ }
  };
  const themeButton = (
    <Tool label={t(view.locale, dark ? 'lightMode' : 'darkMode')} onClick={toggleTheme}>
      {dark ? <Sun /> : <Moon />}
    </Tool>
  );

  useEffect(() => {
    if (!show || (!page && !reading)) setFocus(false);
  }, [show, page, reading]);

  useEffect(() => {
    if (!focus && !settings) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || view.historyOpen || document.querySelector(".pop-panel,.menu-popover,.composer-sheet-scrim,.voice-skin-portal,.ink-paper-panel,.ink-editing,.ink-inline-text")) return;
      event.preventDefault();
      setSettings(false);
      setFocus(false);
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [settings, focus, view.historyOpen]);

  const toggleDesk = () => {
    setSettings(false);
    setActionsOpen(false);
    setFocus(false);
    desk.onToggleDesk();
  };

  const pageDrawing = Boolean(page && (page.kind === "whiteboard" || page.diagram));
  const revisions = show && (sheet?.kind === 'whiteboard' || sheet?.diagram || (focus && page)) && (
    <div className="ink-revisions" role="group" aria-label={zh ? '撤销与重做' : 'Undo and redo'}>
      <Tool label={zh ? '撤销修改' : 'Undo'} disabled={reading || !desk.canUndo || desk.inkBusy} onClick={() => desk.onRevision(-1)}><Undo2 /></Tool>
      <Tool label={zh ? '重做' : 'Redo'} disabled={reading || !desk.canRedo || desk.inkBusy} onClick={() => desk.onRevision(1)}><Redo2 /></Tool>
    </div>
  );
  const savedCard = Boolean(page && desk.savedCardFolioId === page.id);
  const saveLabel = desk.savingCard
    ? t(view.locale, "voiceFolioSavingCard")
    : savedCard
      ? t(view.locale, "voiceFolioSavedCard")
      : t(view.locale, "voiceFolioSaveCard");
  const historyLabel = zh ? '白板历史' : 'Whiteboard history';
  const workspace = view.workspace;

  const currentTitle =
    page?.title ||
    desk.preview?.title ||
    (zh ? "手写白板" : "Whiteboard");

  const voiceAction = recordOnly ? (
    <Tool className={`ink-mic${view.recording ? ' is-recording' : ''}`} label={recordLabel}
      disabled={view.recordDisabled && !view.recording} onClick={view.onToggleRecording}>
      {view.recording ? <Square fill="currentColor" /> : <Mic />}
    </Tool>
  ) : hold ? (
    <Tool className={`ink-mic ink-ptt${heldTalk ? ' is-held' : ''}`}
      label={zh ? '按住说话 · 空格' : 'Hold to talk · Space'} disabled={view.recordDisabled && !view.recording}
      onPointerDown={event => {
        if (event.button !== 0 || heldTalk) return;
        event.preventDefault();
        talkPointer.current = event.pointerId;
        event.currentTarget.setPointerCapture(event.pointerId);
        setHeldTalk(true);
        view.talkMode?.start();
      }}
      onPointerUp={event => {
        if (talkPointer.current !== event.pointerId) return;
        talkPointer.current = null;
        setHeldTalk(false);
        view.talkMode?.finish();
      }}
      onLostPointerCapture={event => {
        if (talkPointer.current !== event.pointerId) return;
        talkPointer.current = null;
        setHeldTalk(false);
        view.talkMode?.finish(true);
      }}
      onContextMenu={event => event.preventDefault()}>
      <AudioLines />
    </Tool>
  ) : (
    <Tool className={`ink-mic${live ? ' is-live' : ''}`} label={live ? mic : view.labels.startConversation}
      disabled={!live && view.conversationDisabled} onClick={live ? view.onToggleMicMute : view.onToggleConversation}>
      {live && view.micMuted ? <MicOff /> : <AudioLines />}
    </Tool>
  );

  const work = (
    <section className="ink-work" aria-label={name}>
      {sheet ? (
        <InkBoard
          key={sheet.sceneV2 ? `v2:${sheet.id}` : (desk.inkCursor?.key ?? sheet.id)}
          page={sheet}
          desk={{ ...desk, onMaterial: ({ paper, pen, color, pressure, grain }) => {
            const next = { paper, pen, color, pressure, grain, custom: true };
            materials.change(next);
            desk.onMaterial?.(next);
          } }}
          zh={zh}
          preview={reading || Boolean(desk.canvasStreaming)}
          drawing
        />
      ) : (
        <InkBoard desk={desk} zh={zh}>{null}</InkBoard>
      )}
      {focus && revisions}
      {focus && (
        <div className="ink-focus-bar">
          {voiceAction}
          {themeButton}
          <Tool label={zh ? "退出专注" : "Exit focus"} onClick={() => setFocus(false)}><Minimize2 /></Tool>
        </div>
      )}
      {focus && view.error && <div className="ink-error ink-focus-error" role="alert">{view.error}</div>}
    </section>
  );

  return (
    <InkMaterialContext.Provider value={appearance}>
      <div className={`ink-scene ${page ? "has-folio" : ""} ${focus ? "is-folio-fullscreen" : ""}`}>
        <input
          ref={importRef}
          type="file"
          hidden
          accept=".json"
          onChange={e => {
            const f = e.target.files?.[0];
            if (f) desk.onImportPage?.(f);
            e.target.value = "";
          }}
        />

        <div className="ink-top">
          <nav ref={topBarRef} className="ink-navigation" aria-label={name}>
          {view.brandSlot !== undefined ? view.brandSlot : (
            <span className="ink-brand" title={view.workspaceLabel} aria-label={view.workspaceLabel}>
              <Workflow />
            </span>
          )}
          {workspace && (
            <div className="ink-workspace" title={workspace.disabledReason} onClick={() => setPagesOpen(false)}>
              <MenuButton label={workspace.name} menuLabel={t(view.locale, 'switchWorkspace')} selectedValue={workspace.id}
                disabled={!!workspace.disabledReason} options={workspace.options.map(option => ({ value: option.id, label: option.name }))}
                onSelect={id => { if (id !== workspace.id) workspace.change(id); }} />
            </div>
          )}
          {show && (
            <>
              <i className="ink-divider" />
              <div className="ink-page-wrap">
                <button type="button" className="ink-pill ink-page-trigger" aria-expanded={pagesOpen} aria-haspopup="dialog"
                  title={`${historyLabel} · ${currentTitle}`} aria-label={historyLabel}
                  onClick={() => {
                    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
                    if (!pagesOpen) void desk.refreshDesk?.();
                    setPagesOpen(open => !open);
                  }}>
                  <History />{reading && <i className="ink-live-dot" aria-hidden="true" />}
                  <span className="ink-page-title">{page || reading ? currentTitle : historyLabel}</span><ChevronDown className="ink-caret" />
                </button>
                {pagesOpen && <InkHistory desk={desk} workspaceName={workspace?.name} zh={zh} close={() => setPagesOpen(false)} importFile={() => importRef.current?.click()}>
                  <InkWelcome desk={desk} zh={zh} start={prompt => {
                    if (!input.draftStore.getDraft()) input.draftStore.setDraft(prompt);
                    textRef.current?.focus();
                  }} />
                </InkHistory>}
              </div>
              {!focus && revisions && <><i className="ink-divider" />{revisions}</>}
            </>
          )}
          </nav>
          <div ref={rightBarRef} className="ink-right">
            {hasUnifiedSettings && (
              <div className="ink-actions-wrap">
                <Tool
                  label={zh ? "工作台操作" : "Desk actions"}
                  aria-haspopup="menu"
                  aria-expanded={actionsOpen}
                  onClick={() => {
                    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
                    setPagesOpen(false);
                    setActionsOpen((open) => !open);
                  }}
                >
                  <MoreHorizontal />
                </Tool>
                {actionsOpen && (
                  <div className="ink-actions-popover" role="menu" aria-label={zh ? "工作台操作" : "Desk actions"}>
                    <div className="ink-actions-section">
                      <strong>{zh ? "会话与工作台" : "Session & Desk"}</strong>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setActionsOpen(false);
                          view.onOpenHistory();
                        }}
                      >
                        <History />
                        <span>{zh ? "对话记录" : "Voice history"}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        disabled={view.resetContextDisabled}
                        onClick={() => {
                          setActionsOpen(false);
                          view.onResetContext();
                        }}
                      >
                        <MessageSquarePlus />
                        <span>{view.labels.newTopic}</span>
                      </button>
                      <button type="button" role="menuitem" onClick={toggleDesk}>
                        {show ? <PanelRightClose /> : <PanelRight />}
                        <span>{show ? collapse : (zh ? "展开工作台" : "Show desk")}</span>
                      </button>
                      {desk.reloadDesk && (
                        <button
                          type="button"
                          role="menuitem"
                          disabled={view.resetContextDisabled}
                          onClick={() => {
                            setActionsOpen(false);
                            desk.reloadDesk?.();
                          }}
                        >
                          <FolderOpen />
                          <span>{zh ? "备份本地白板并加载云端版本" : "Back up & load server version"}</span>
                        </button>
                      )}
                    </div>

                    {show && (page || reading) && (
                      <div className="ink-actions-section">
                        <strong>{zh ? "当前白板" : "Current board"}</strong>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setActionsOpen(false);
                            setFocus(true);
                          }}
                        >
                          <Maximize2 />
                          <span>{zh ? "专注查看" : "Focus"}</span>
                        </button>
                      </div>
                    )}

                    {show && page && (
                      <div className="ink-actions-section">
                        <strong>{zh ? "保存与导出" : "Save & Export"}</strong>
                        {desk.onSaveFolioAsCard && (
                          <button
                            type="button"
                            role="menuitem"
                            disabled={desk.savingCard || savedCard}
                            onClick={() => desk.onSaveFolioAsCard?.(page)}
                          >
                            {savedCard ? <Check /> : <BookmarkPlus />}
                            <span>{saveLabel}</span>
                          </button>
                        )}
                        {pageDrawing && desk.onExportPng && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setActionsOpen(false);
                              desk.onExportPng?.(page);
                            }}
                          >
                            <Download />
                            <span>{zh ? "导出 PNG" : "Export PNG"}</span>
                          </button>
                        )}
                        {pageDrawing && desk.onExportSvg && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setActionsOpen(false);
                              desk.onExportSvg?.(page);
                            }}
                          >
                            <FileCode2 />
                            <span>{zh ? "导出 SVG" : "Export SVG"}</span>
                          </button>
                        )}
                        {(page.ink || page.sceneV2) && desk.onExportSource && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setActionsOpen(false);
                              desk.onExportSource?.(page);
                            }}
                          >
                            <FileJson />
                            <span>{zh ? "导出源文件 (JSON)" : "Source (JSON)"}</span>
                          </button>
                        )}
                      </div>
                    )}

                    {hasLatencyData(view.latency) && (
                      <div className="ink-actions-section">
                        <details className="ink-latency">
                          <summary>
                            <Activity />
                            {zh ? "延迟明细" : "Latency"} · {latencyHeadline(view.latency, zh)}
                          </summary>
                          <LatencyRows latency={view.latency} zh={zh} />
                        </details>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            {themeButton}
            {hasUnifiedSettings ? (
              <Tool label={prefs} onClick={openSettings}>
                <Settings />
              </Tool>
            ) : (
              <Tool label={prefs} aria-haspopup="dialog" aria-expanded={settings} onClick={openSettings}>
                <Settings />
              </Tool>
            )}
          </div>
        </div>

        {/* Full-bleed whiteboard canvas with floating bottom voice + dialogue + composer dock */}
        <div className={`ink-layout ${show ? "" : "is-solo"}`}>
          <InkDrawingTools>
            {show && (focus && typeof document !== "undefined" ? createPortal(<div className="ink-focus">{work}</div>, document.body) : work)}
          </InkDrawingTools>

          <section ref={airRef} className={`ink-air ${show ? (voiceCardOpen ? "has-voice-card" : "is-compact-bar") : ""}`.trim()}>
            {/* Solo mode (when whiteboard is collapsed): centered voice surface */}
            {!show && (
              <>
                <header>
                  {recordOnly ? <Mic /> : <AudioLines />}
                  <strong>{recordOnly ? (zh ? '录音' : 'Recording') : hold ? (zh ? '按住说话' : 'Hold to talk') : (zh ? '实时对话' : 'Live conversation')}</strong>
                  <Timer running={live || view.recording} />
                </header>
                <div className="ink-main">
                  <Waveform view={view} />
                  <div className={`ink-state${live && !view.micMuted ? " is-on" : ""}${showHeaderThinkingDots ? " ink-thinking" : ""}`}>
                    {showHeaderThinkingDots ? (
                      <span className="ink-thinking-dots" aria-hidden="true"><i /><i /><i /></span>
                    ) : (
                      <i />
                    )}
                    <span>{view.micMuted && !view.talking ? (zh ? "麦克风已关闭" : "Muted") : (modelThinking && desk.whisper ? desk.whisper : view.status)}</span>
                  </div>
                  <div className="ink-dialogue">
                    {view.caption ? (
                      <VoiceSubtitle
                        text={view.caption}
                        source={view.captionOwn ? "user" : "assistant"}
                        prompt={view.captionPrompt}
                        receding={view.captionReceding}
                      />
                    ) : livePartialText ? (
                      <p className="ink-live-partial">{livePartialText}</p>
                    ) : !modelThinking ? (
                      <div className="ink-hint">
                        {(recordOnly || hold ? view.recordDisabled : view.conversationDisabled) && !view.active
                          ? t(view.locale, "voiceHomeSpeechUnavailable")
                          : view.active
                            ? (zh ? "说说你的想法…" : "What’s on your mind?")
                            : recordOnly ? recordLabel : hold ? (zh ? '按住说话' : 'Hold to talk') : view.hint}
                      </div>
                    ) : null}
                  </div>
                </div>
                {editableCandidate && <VoiceCandidateEditor candidate={editableCandidate} view={view} zh={zh} />}
              </>
            )}

            {/* Whiteboard Desk Mode: Fixed-height floating dialogue & voice card over whiteboard (never squeezes or jumps) */}
            {show && voiceCardOpen && (
              <div className={`ink-voice-card${cardCollapsed ? " is-collapsed" : ""}${modelThinking ? " is-replying" : ""}`} role="status" aria-live="polite">
                <div className="ink-voice-card-head">
                  <div className="ink-voice-card-lead">
                    {voiceActive ? (
                      <>
                        <Waveform view={view} />
                        <div className={`ink-state${live && !view.micMuted ? " is-on" : ""}${showHeaderThinkingDots ? " ink-thinking" : ""}`}>
                          {showHeaderThinkingDots ? (
                            <span className="ink-thinking-dots" aria-hidden="true"><i /><i /><i /></span>
                          ) : (
                            <i />
                          )}
                          <span className={whisperMergedInHeader ? "ink-whisper" : undefined}>
                            {view.micMuted && !view.talking
                              ? (zh ? "麦克风已关闭" : "Muted")
                              : whisperMergedInHeader
                                ? desk.whisper
                                : view.status}
                          </span>
                        </div>
                      </>
                    ) : modelThinking ? (
                      <div className="ink-state is-thinking ink-thinking">
                        <span className="ink-thinking-dots" aria-hidden="true"><i /><i /><i /></span>
                        <span className={whisperMergedInHeader ? "ink-whisper" : undefined}>
                          {replyingStatusText}
                        </span>
                      </div>
                    ) : hasDialogueContent ? (
                      <div className="ink-state is-dialogue">
                        <i className={editableCandidate || view.captionOwn ? "is-user" : "is-assistant"} />
                        <span>
                          {editableCandidate
                            ? (zh ? "确认发送" : "Confirm")
                            : view.captionOwn
                              ? (zh ? "你" : "You")
                              : "InkVoice"}
                        </span>
                      </div>
                    ) : pttEngaged ? (
                      <div className="ink-state">
                        <i />
                        <span>{zh ? "按住说话" : "Hold to talk"}</span>
                      </div>
                    ) : (
                      <div className={`ink-state${view.error ? " is-error" : " is-notice"}`}>
                        <i />
                      </div>
                    )}
                    {view.frontlineActive && view.mainTaskRunning && (
                      <span className="ink-main-busy-chip" title={zh ? "主对话流正在后台继续执行，未被当前语音打断" : "Main flow running uninterrupted in background"}>
                        <i aria-hidden="true" />
                        <span>{desk.whisper || (zh ? "主任务进行中" : "Main task running")}</span>
                      </span>
                    )}
                    {noticeText && !view.draftControls && !whisperMergedInHeader && !(view.frontlineActive && view.mainTaskRunning) && (
                      <span className="ink-whisper">{noticeText}</span>
                    )}
                    {queuedCount > 0 && view.queuedPrompts && (
                      <span className="ink-queue-chip">
                        <span>{zh ? `待执行 ${queuedCount}` : `Queued ${queuedCount}`}</span>
                        {view.onCancelQueuedPrompt && (
                          <button
                            type="button"
                            className="ink-queue-clear"
                            title={zh ? "取消最新排队任务" : "Cancel queued task"}
                            aria-label={zh ? "取消最新排队任务" : "Cancel queued task"}
                            onClick={() => view.onCancelQueuedPrompt?.(view.queuedPrompts![view.queuedPrompts!.length - 1].id)}
                          >
                            <X />
                          </button>
                        )}
                      </span>
                    )}
                    {view.frontlineActive && !view.mainTaskRunning && view.canReturnToMain && view.onDismissFrontline && (
                      <button
                        type="button"
                        className="ink-pill ink-back-main-btn"
                        title={zh ? "切回主对话回复" : "Back to main reply"}
                        onClick={view.onDismissFrontline}
                      >
                        <span>{zh ? "回主对话" : "Main"}</span>
                      </button>
                    )}
                    {cardCollapsed && view.caption && (
                      <span className="ink-collapsed-preview">{view.caption}</span>
                    )}
                  </div>

                  <div className="ink-voice-card-actions">
                    {(live || (recordOnly && view.recording)) && !view.draftControls && <Timer running />}
                    {view.draftControls && <>
                      <Tool label={zh ? '丢弃语音草稿' : 'Discard voice draft'} disabled={view.draftControls.busy} onClick={view.draftControls.discard}><Trash2 /></Tool>
                      <Tool label={zh ? '发送语音草稿' : 'Send voice draft'} disabled={view.draftControls.busy || !view.draftControls.canSend} onClick={view.draftControls.send}><Send /></Tool>
                    </>}
                    {view.talkMode?.held && voiceActive && view.onPttSubmitModeChange && (
                      <button
                        type="button"
                        className="ink-pill ink-ptt-mode-btn"
                        title={zh ? "切换按住松开后的提交方式" : "Toggle release behavior"}
                        onClick={() => view.onPttSubmitModeChange?.(view.pttSubmitMode === "confirm" ? "auto" : "confirm")}
                      >
                        <span>{view.pttSubmitMode === "confirm" ? (zh ? "松开确认" : "Confirm") : (zh ? "松开发送" : "Auto-send")}</span>
                      </button>
                    )}
                    {view.canPause && !view.draftControls && (
                      <Tool
                        label={t(view.locale, view.paused ? "voiceResumeSpeech" : "voicePauseSpeech")}
                        disabled={view.checkingInterruption}
                        onClick={view.onTogglePause}
                      >
                        {view.paused ? <Play /> : <Pause />}
                      </Tool>
                    )}
                    {view.canInterrupt && (
                      <Tool label={view.labels.stopGeneration} onClick={view.onInterrupt}>
                        <Square />
                      </Tool>
                    )}
                    {hasCardBody && (
                      <Tool
                        className="ink-card-collapse"
                        aria-expanded={!cardCollapsed}
                        label={cardCollapsed ? (zh ? "展开对话" : "Expand dialogue") : (zh ? "收起对话" : "Collapse dialogue")}
                        onClick={() => setCardCollapsed(c => !c)}
                      >
                        {cardCollapsed ? <ChevronUp /> : <ChevronDown />}
                      </Tool>
                    )}
                  </div>
                </div>

                {hasCardBody && !cardCollapsed && (
                  <div
                    ref={cardBodyRef}
                    className="ink-voice-card-body"
                    onScroll={event => {
                      const el = event.currentTarget;
                      stickBodyBottomRef.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 16;
                    }}
                  >
                    {view.error && <div className="ink-error" role="alert">{view.error}</div>}
                    {view.onRetryQueuedPrompt && <Tool label={zh ? '重试待办' : 'Retry queued task'} onClick={view.onRetryQueuedPrompt}><Redo2 />{zh ? '重试' : 'Retry'}</Tool>}
                    {editableCandidate ? (
                      <VoiceCandidateEditor candidate={editableCandidate} view={view} zh={zh} />
                    ) : (
                      <div className="ink-dialogue">
                        {view.caption ? (
                          <VoiceSubtitle
                            text={view.caption}
                            source={view.captionOwn ? "user" : "assistant"}
                            prompt={view.captionPrompt}
                            receding={view.captionReceding}
                          />
                        ) : livePartialText ? (
                          <p className="ink-live-partial">{livePartialText}</p>
                        ) : !modelThinking && !isTranscribing && (voiceActive || pttEngaged) && !view.error ? (
                          <p className="ink-voice-listening-hint">
                            {recordOnly ? view.status : view.micMuted && !view.talking
                              ? (zh ? "麦克风已静音" : "Microphone muted")
                              : view.talkMode?.held
                                ? (zh ? "按住空格或右侧按钮说话，松开自动发送…" : "Hold Space or the mic button to talk…")
                                : (zh ? "直接说话，对话内容会显示在这里，并同步在白板上绘制…" : "Speak anytime — replies appear here alongside the whiteboard…")}
                          </p>
                        ) : null}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Integrated bottom text composer & voice trigger dock */}
            <div className="ink-commands">
              {reference && <div className="ink-reference-actions">
                {reference.selected && <button type="button" disabled={reference.busy} onClick={() => reference.send()}>
                  <Send />{zh ? '用选中原型继续' : 'Use selection'}
                </button>}
                {reference.canUpload && <>
                  <input hidden ref={referenceInput} type="file" accept="image/png,image/jpeg,image/webp" onChange={event => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    if (file) reference.send(file);
                  }} />
                  <button type="button" disabled={reference.busy} onClick={() => referenceInput.current?.click()}>
                    <ImagePlus />{zh ? '发送参考图' : 'Send image'}
                  </button>
                </>}
                <Tool label={zh ? '取消本次续画' : 'Cancel drawing request'} disabled={reference.busy} onClick={reference.cancel}><X /></Tool>
              </div>}
              {!show && (
                view.error ? (
                  <div className="ink-error" role="alert">{view.error}</div>
                ) : noticeText ? (
                  <div className="ink-whisper">{noticeText}</div>
                ) : null
              )}

              <div className="ink-composer-row">
                <InkTextComposer
                  locale={view.locale}
                  zh={zh}
                  busy={input.busy}
                  draftStore={input.draftStore}
                  inputRef={textRef}
                  shouldFocus={!focus && !settings && !pagesOpen && !actionsOpen && input.open}
                  onSubmit={input.onSubmit}
                  leftControls={
                    <>
                      {(view.runtimeMenu || view.modelMenu) && (
                        <div className="ink-composer-models">
                          {view.runtimeMenu}
                          {view.modelMenu}
                        </div>
                      )}
                      {view.onToggleAutoSpeak && (
                        <>
                          {(view.runtimeMenu || view.modelMenu) && (
                            <i className="ink-composer-sep" aria-hidden="true" />
                          )}
                          <button
                            type="button"
                            role="switch"
                            aria-checked={view.autoSpeak !== false}
                            className={`ink-tts-toggle${view.autoSpeak !== false ? " is-on" : ""}`}
                            title={
                              view.autoSpeak !== false
                                ? (zh ? "语音播报已开启（点击关闭后不调用 TTS）" : "Voice playback on (click to mute TTS)")
                                : (zh ? "语音播报已关闭（点击开启 TTS 播报）" : "Voice playback off (click to enable TTS)")
                            }
                            aria-label={zh ? "语音播报开关" : "Toggle voice playback"}
                            onClick={view.onToggleAutoSpeak}
                          >
                            {view.autoSpeak !== false ? <Volume2 /> : <VolumeX />}
                            <span>{view.autoSpeak !== false ? (zh ? "播报" : "Voice") : (zh ? "静音" : "Muted")}</span>
                          </button>
                        </>
                      )}
                    </>
                  }
                  rightControls={
                    <div className="ink-dock">
                      {!voiceActive && modelThinking && (
                        <div className="ink-replying-pill" role="status" aria-live="polite">
                          <span className="ink-thinking-dots" aria-hidden="true"><i /><i /><i /></span>
                          <span>{replyingStatusText}</span>
                          {view.canInterrupt && (
                            <button
                              type="button"
                              className="ink-replying-stop"
                              title={view.labels.stopGeneration}
                              aria-label={view.labels.stopGeneration}
                              onClick={view.onInterrupt}
                            >
                              <Square />
                            </button>
                          )}
                        </div>
                      )}
                      {view.talkMode && !recordOnly && !live && (
                        <MenuButton className="ink-talk-mode" label={hold ? (zh ? '按住' : 'Hold') : (zh ? '实时' : 'Live')}
                          menuLabel={zh ? '语音模式' : 'Voice mode'} selectedValue={hold ? 'hold' : 'live'}
                          disabled={heldTalk || view.recording || isTranscribing}
                          options={[
                            { value: 'live', icon: <Activity />, label: zh ? '实时语音' : 'Live voice' },
                            { value: 'hold', icon: <Hand />, label: zh ? '按住说话' : 'Hold to talk' }
                          ]} onSelect={value => { if ((value === 'hold') !== hold) view.talkMode?.change(value === 'hold'); }} />
                      )}
                      {live ? <>
                        {voiceAction}
                        <Tool label={view.labels.stopConversation} className="ink-end" onClick={view.onToggleConversation}>
                          <PhoneOff />
                        </Tool>
                      </> : <div className="ink-voice-action">
                        {voiceAction}
                        {view.talkMode && <MenuButton className="ink-input-mode" label="" menuLabel={zh ? '切换输入方式' : 'Input method'}
                          selectedValue={recordOnly ? 'record' : 'voice'} disabled={heldTalk || view.recording || isTranscribing}
                          options={[
                            { value: 'voice', icon: <AudioLines />, label: zh ? '语音输入' : 'Voice input' },
                            { value: 'record', icon: <Mic />, label: zh ? '录音' : 'Recording' }
                          ]} onSelect={value => view.talkMode?.changeInput(value === 'record')} />}
                      </div>}
                      {!show && view.canPause && (
                        <Tool
                          label={t(view.locale, view.paused ? "voiceResumeSpeech" : "voicePauseSpeech")}
                          disabled={view.checkingInterruption}
                          onClick={view.onTogglePause}
                        >
                          {view.paused ? <Play /> : <Pause />}
                        </Tool>
                      )}
                      {!show && view.canInterrupt && (
                        <Tool label={view.labels.stopGeneration} onClick={view.onInterrupt}>
                          <Square />
                        </Tool>
                      )}
                    </div>
                  }
                />
              </div>
            </div>
          </section>
        </div>

        {!hasUnifiedSettings && settings && typeof document !== "undefined" && createPortal(
          <div className="ink-scrim" onClick={event => { if (event.target === event.currentTarget) setSettings(false); }}>
            <Preferences view={{ ...view, desk }} close={() => setSettings(false)}>
              <div className="ink-action-group">
                <button type="button" title={view.labels.openHistory} onClick={() => { setSettings(false); view.onOpenHistory(); }}>
                  <History />{zh ? '对话记录' : 'Voice history'}
                </button>
                <button type="button" onClick={toggleDesk}>
                  {show ? <PanelRightClose /> : <PanelRight />}{show ? collapse : (zh ? '展开工作台' : 'Show desk')}
                </button>
                {view.onOpenFullSettings && <button type="button" onClick={() => { setSettings(false); view.onOpenFullSettings?.(); }}>
                  <Settings />{view.fullSettingsLabel ?? (zh ? '系统设置' : 'System settings')}
                </button>}
              </div>
              {show && (page || reading) && <div className="ink-action-group">
                <strong>{zh ? '白板' : 'Whiteboard'}</strong>
                {(page || reading) && <button type="button" onClick={() => { setSettings(false); setFocus(true); }}><Maximize2 />{zh ? '专注查看' : 'Focus'}</button>}
              </div>}
              {show && page && <div className="ink-action-group">
                <strong>{zh ? '保存与导出' : 'Save & export'}</strong>
                {desk.onSaveFolioAsCard && <button type="button" disabled={desk.savingCard || savedCard} onClick={() => desk.onSaveFolioAsCard?.(page)}>
                  {savedCard ? <Check /> : <BookmarkPlus />}{saveLabel}
                </button>}
                {pageDrawing && desk.onExportPng && <button type="button" onClick={() => desk.onExportPng?.(page)}><Download />PNG</button>}
                {pageDrawing && desk.onExportSvg && <button type="button" onClick={() => desk.onExportSvg?.(page)}><FileCode2 />SVG</button>}
                {(page.ink || page.sceneV2) && desk.onExportSource && <button type="button" onClick={() => desk.onExportSource?.(page)}><FileJson />{zh ? '源文件 (JSON)' : 'Source (JSON)'}</button>}
              </div>}
            </Preferences>
          </div>,
          document.body
        )}
      </div>
    </InkMaterialContext.Provider>
  );
}
