import { Brain, Check, Cpu, LoaderCircle, RefreshCw, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ConfiguredModel, ConversationRuntimeMode, ModelThinkingEffort, RuntimeModelOption } from "../../shared/types.js";
import { formatEffortLabel, inkVoiceRuntimeModel } from "../../shared/runtimeModels.js";
import { type Locale, t } from "../i18n.js";

function isPositiveFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

const MOBILE_SHEET_MEDIA_QUERY = "(max-width: 720px), (hover: none) and (pointer: coarse) and (max-height: 500px)";

function blurActiveInput() {
  if (typeof document === "undefined") return;
  const active = document.activeElement;
  if (active instanceof HTMLElement) {
    active.blur();
  }
}

function isCoarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(hover: none) and (pointer: coarse)").matches || window.matchMedia("(pointer: coarse)").matches;
}

function useIsMobileSheetViewport(): boolean {
  const [isMobileSheet, setIsMobileSheet] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(MOBILE_SHEET_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(MOBILE_SHEET_MEDIA_QUERY);
    const update = () => setIsMobileSheet(mq.matches);
    update();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", update);
      return () => mq.removeEventListener("change", update);
    }
    mq.addListener(update);
    return () => mq.removeListener(update);
  }, []);

  return isMobileSheet;
}

function detectVoiceSkinPortalClass(triggerEl: HTMLElement | null): string {
  const voiceHome = triggerEl?.closest(".voice-home");
  if (!voiceHome) return "";
  if (voiceHome.classList.contains("skin-ink")) return "voice-skin-portal skin-ink";
  return "voice-skin-portal";
}

function usePopover(isPortalSheet = false) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    }
    if (!isPortalSheet) {
      window.addEventListener("pointerdown", onPointerDown);
    }
    window.addEventListener("keydown", onKey, true);
    return () => {
      if (!isPortalSheet) {
        window.removeEventListener("pointerdown", onPointerDown);
      }
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, isPortalSheet]);
  return { open, setOpen, ref };
}

function MobilePortalSheet({
  locale,
  title,
  onClose,
  scrimClassName = "",
  sheetClassName = "",
  headerActions,
  beforeBody,
  footer,
  children
}: {
  locale: Locale;
  title: string;
  onClose: () => void;
  scrimClassName?: string;
  sheetClassName?: string;
  headerActions?: ReactNode;
  beforeBody?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const dragStartYRef = useRef<number | null>(null);
  const startedInsideSheetRef = useRef(false);
  const [dragOffsetY, setDragOffsetY] = useState(0);

  function handleTouchStart(event: React.TouchEvent) {
    dragStartYRef.current = event.touches[0]?.clientY ?? null;
  }

  function handleTouchMove(event: React.TouchEvent) {
    if (dragStartYRef.current === null) return;
    const currentY = event.touches[0]?.clientY ?? dragStartYRef.current;
    const delta = Math.max(0, currentY - dragStartYRef.current);
    setDragOffsetY(delta);
  }

  function handleTouchEnd() {
    if (dragOffsetY > 64) onClose();
    dragStartYRef.current = null;
    setDragOffsetY(0);
  }

  const sheetNode = (
    <div
      className={`composer-sheet-scrim ${scrimClassName}`.trim()}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onPointerDown={(event) => {
        startedInsideSheetRef.current = event.target !== event.currentTarget;
      }}
      onClick={(event) => {
        const startedInside = startedInsideSheetRef.current;
        startedInsideSheetRef.current = false;
        if (!startedInside && event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className={`composer-sheet ${sheetClassName}`.trim()}
        style={dragOffsetY > 0 ? { transform: `translateY(${dragOffsetY}px)`, transition: "none" } : undefined}
      >
        <div
          className="composer-sheet-drag-zone"
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchEnd}
        >
          <div className="composer-sheet-handle" aria-hidden="true" />
          <header className="composer-sheet-head">
            <strong>{title}</strong>
            <div className="composer-sheet-head-actions">
              {headerActions}
              <button
                type="button"
                className="icon-btn composer-sheet-close"
                onClick={onClose}
                aria-label={t(locale, "close")}
                title={t(locale, "close")}
              >
                <X size={18} />
              </button>
            </div>
          </header>
        </div>
        {beforeBody}
        <div className="composer-sheet-body">{children}</div>
        {footer}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(sheetNode, document.body) : sheetNode;
}

export function RuntimeModeMenu({
  locale,
  selectedMode,
  defaultMode = "inkvoice",
  onModeChange,
  skipPermissionPrompts,
  onSkipPermissionPromptsChange,
  placement = "above"
}: {
  locale: Locale;
  selectedMode: ConversationRuntimeMode;
  defaultMode?: ConversationRuntimeMode;
  onModeChange: (mode: ConversationRuntimeMode) => void;
  skipPermissionPrompts?: boolean;
  onSkipPermissionPromptsChange?: (enabled: boolean) => void;
  placement?: "above" | "below" | "dialog";
}) {
  const zh = locale === "zh";
  const isMobileSheet = useIsMobileSheetViewport() || placement === "dialog";
  const { open, setOpen, ref } = usePopover(isMobileSheet);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [voiceSkinClass, setVoiceSkinClass] = useState("");
  const modes: Array<{ value: ConversationRuntimeMode; chipLabel: string; label: string; detail: string }> = [
    { value: "inkvoice", chipLabel: t(locale, "runtimeModeInkVoice"), label: t(locale, "runtimeModeInkVoiceApiKey"), detail: zh ? "内置主 Agent，使用已配置 API Key 与白板工具" : "Built-in Main Agent via configured API Key & whiteboard tools" },
    { value: "agy", chipLabel: "AGY", label: "AGY", detail: zh ? "在 AGY CLI 中运行主 Agent" : t(locale, "runtimeModeAgyDetail") },
    { value: "codex", chipLabel: "Codex", label: t(locale, "runtimeModeCodex"), detail: zh ? "在 Codex CLI 中运行主 Agent" : t(locale, "runtimeModeCodexDetail") },
    { value: "claude", chipLabel: "Claude", label: t(locale, "runtimeModeClaude"), detail: zh ? "在 Claude Code CLI 中运行主 Agent" : t(locale, "runtimeModeClaudeDetail") },
    { value: "pi", chipLabel: t(locale, "runtimeModePi"), label: t(locale, "runtimeModePi"), detail: zh ? "在本地 Pi CLI 中运行主 Agent" : t(locale, "runtimeModePiDetail") }
  ];
  const selected = modes.find((mode) => mode.value === selectedMode) ?? modes[0];
  const title = zh ? "运行方式" : t(locale, "runtimeMode");

  useEffect(() => {
    if (!open) return;
    setVoiceSkinClass(detectVoiceSkinPortalClass(triggerRef.current ?? ref.current));
  }, [open, ref]);

  function handleToggle() {
    if (!open) {
      blurActiveInput();
      setVoiceSkinClass(detectVoiceSkinPortalClass(triggerRef.current ?? ref.current));
    }
    setOpen((value) => !value);
  }

  return (
    <div className="pop-menu agent-pop-menu" ref={ref}>
      <button
        ref={triggerRef}
        type="button"
        className={`chip agent-chip runtime-mode-chip runtime-mode-${selectedMode}`}
        onClick={handleToggle}
        aria-expanded={open}
        aria-haspopup={isMobileSheet ? "dialog" : "menu"}
        title={`${t(locale, "runtimeMode")}: ${selected.label}`}
      >
        <Cpu size={13} />
        <span>{selected.chipLabel}</span>
      </button>
      {open ? (
        isMobileSheet ? (
          <MobilePortalSheet
            locale={locale}
            title={title}
            onClose={() => setOpen(false)}
            scrimClassName={`runtime-sheet-scrim ${placement === "dialog" ? "ink-picker" : voiceSkinClass}`.trim()}
            sheetClassName="runtime-sheet"
          >
            <section className="composer-sheet-section">
              <div className="composer-sheet-list">
                {modes.map((mode) => {
                  const active = mode.value === selectedMode;
                  return (
                    <button
                      type="button"
                      key={mode.value}
                      className={`composer-sheet-row${active ? " is-active" : ""}`}
                      onClick={() => {
                        onModeChange(mode.value);
                        setOpen(false);
                      }}
                    >
                      <Cpu size={16} className="composer-sheet-row-ico" />
                      <div className="composer-sheet-row-copy">
                        <span className="composer-sheet-row-title runtime-title-row">
                          <span>{mode.label}</span>
                          {mode.value === defaultMode ? <span className="runtime-default-badge">{t(locale, "defaultBadge")}</span> : null}
                        </span>
                        <span className="composer-sheet-row-sub">{mode.detail}</span>
                      </div>
                      {active ? <Check size={16} className="composer-sheet-check" /> : null}
                    </button>
                  );
                })}
              </div>
            </section>
            {onSkipPermissionPromptsChange && selectedMode !== "inkvoice" ? (
              <section className="composer-sheet-section">
                <div className="composer-sheet-list">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(skipPermissionPrompts)}
                    className="composer-sheet-row"
                    onClick={() => onSkipPermissionPromptsChange(!skipPermissionPrompts)}
                  >
                    <div className="composer-sheet-row-copy">
                      <span className="composer-sheet-row-title">{t(locale, "skipRuntimeApproval")}</span>
                      <span className="composer-sheet-row-sub">{zh ? "仅对 CLI 运行时生效" : t(locale, "skipRuntimeApprovalDetail")}</span>
                    </div>
                    <span className={`switch${skipPermissionPrompts ? " on" : ""}`} aria-hidden="true" />
                  </button>
                </div>
              </section>
            ) : null}
          </MobilePortalSheet>
        ) : (
          <div className={`pop-panel agent-pop runtime-pop ${placement === "below" ? "is-below" : ""}`.trim()}>
            <div className="pop-head">{title}</div>
            <div className="pop-panel-list">
              {modes.map((mode) => (
                <button
                  type="button"
                  key={mode.value}
                  className={`pop-item pop-row-item ${mode.value === selectedMode ? "active" : ""}`.trim()}
                  onClick={() => {
                    onModeChange(mode.value);
                    setOpen(false);
                  }}
                >
                  <Cpu size={14} className="pop-row-ico" />
                  <div className="pop-row-copy">
                    <span className="pop-item-title runtime-title-row">
                      <span>{mode.label}</span>
                      {mode.value === defaultMode ? <span className="runtime-default-badge">{t(locale, "defaultBadge")}</span> : null}
                    </span>
                    <span className="pop-item-sub">{mode.detail}</span>
                  </div>
                  {mode.value === selectedMode ? <Check size={13} className="pop-row-check" /> : null}
                </button>
              ))}
            </div>
            {onSkipPermissionPromptsChange && selectedMode !== "inkvoice" ? (
              <>
                <div className="pop-sep" />
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(skipPermissionPrompts)}
                  className="pop-item pop-row-item pop-switch-row"
                  onClick={() => onSkipPermissionPromptsChange(!skipPermissionPrompts)}
                >
                  <div className="pop-row-copy">
                    <span className="pop-item-title">{t(locale, "skipRuntimeApproval")}</span>
                    <span className="pop-item-sub">{zh ? "仅对 CLI 运行时生效" : t(locale, "skipRuntimeApprovalDetail")}</span>
                  </div>
                  <span className={`switch${skipPermissionPrompts ? " on" : ""}`} aria-hidden="true" />
                </button>
              </>
            ) : null}
          </div>
        )
      ) : null}
    </div>
  );
}

export function ModelMenu({
  locale,
  models,
  runtimeModels,
  selectedModel,
  onModelChange,
  selectedEffort,
  onThinkingEffortChange,
  placement = "above",
  loading = false,
  onRefresh
}: {
  locale: Locale;
  models: ConfiguredModel[];
  runtimeModels?: RuntimeModelOption[];
  selectedModel: ConfiguredModel | null;
  onModelChange: (modelId: string) => void;
  selectedEffort: ModelThinkingEffort;
  onThinkingEffortChange: (effort: ModelThinkingEffort) => void;
  placement?: "above" | "below" | "dialog";
  loading?: boolean;
  onRefresh?: () => void;
}) {
  const runtimeById = new Map((runtimeModels ?? []).map((item) => [item.id, item]));
  const options = models.map((item) => runtimeById.get(item.id) ?? inkVoiceRuntimeModel(item));
  const selected = selectedModel ? (runtimeById.get(selectedModel.id) ?? inkVoiceRuntimeModel(selectedModel)) : null;
  return (
    <RuntimeModelMenu
      locale={locale}
      models={options}
      selectedModel={selected}
      selectedEffort={selectedEffort}
      onModelChange={onModelChange}
      onThinkingEffortChange={(effort) => onThinkingEffortChange(effort as ModelThinkingEffort)}
      placement={placement}
      loading={loading}
      onRefresh={onRefresh}
    />
  );
}

export function RuntimeModelMenu({
  locale,
  models,
  selectedModel,
  selectedEffort,
  onModelChange,
  onThinkingEffortChange,
  placement = "above",
  loading,
  error,
  onRefresh
}: {
  locale: Locale;
  models: RuntimeModelOption[];
  selectedModel: RuntimeModelOption | null;
  selectedEffort: string | null;
  onModelChange: (id: string) => void;
  onThinkingEffortChange: (effort: string) => void;
  placement?: "above" | "below" | "dialog";
  loading?: boolean;
  error?: string | null;
  onRefresh?: () => void;
}) {
  const zh = locale === "zh";
  const isMobileSheet = useIsMobileSheetViewport() || placement === "dialog";
  const { open, setOpen, ref } = usePopover(isMobileSheet);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [voiceSkinClass, setVoiceSkinClass] = useState("");
  const efforts = selectedModel?.supportsThinking ? selectedModel.thinkingOptions : [];
  const activeEffort = efforts.find((option) => option.value === selectedEffort) ?? efforts[0];
  const title = zh ? "模型" : t(locale, "modelSelector");

  useEffect(() => {
    if (!open) return;
    setVoiceSkinClass(detectVoiceSkinPortalClass(triggerRef.current ?? ref.current));
  }, [open, ref]);

  function handleToggle() {
    if (!open) {
      blurActiveInput();
      setVoiceSkinClass(detectVoiceSkinPortalClass(triggerRef.current ?? ref.current));
    }
    setOpen((value) => !value);
  }

  const effortControls = efforts.length ? (
    <section className="composer-sheet-section">
      <div className="composer-sheet-section-head">
        <span>{t(locale, "thinkingEffort")}</span>
      </div>
      <div className="model-effort-grid" role="radiogroup" aria-label={t(locale, "thinkingEffort")}>
        {efforts.map((effort) => (
          <button
            type="button"
            role="radio"
            aria-checked={effort.value === selectedEffort}
            key={effort.value}
            title={effort.description}
            className={effort.value === selectedEffort ? "active" : ""}
            onClick={() => onThinkingEffortChange(effort.value)}
          >
            {thinkingEffortLabel(locale, effort.value, effort.label)}
          </button>
        ))}
      </div>
    </section>
  ) : null;

  return (
    <div className="pop-menu agent-pop-menu" ref={ref}>
      <button
        ref={triggerRef}
        type="button"
        className="chip agent-chip model-chip"
        onClick={handleToggle}
        disabled={!models.length && !onRefresh}
        aria-expanded={open}
        aria-haspopup={isMobileSheet ? "dialog" : "menu"}
        title={t(locale, "switchModel")}
      >
        {loading ? <LoaderCircle size={13} className="spin" /> : <Brain size={13} />}
        <span>{selectedModel?.label ?? t(locale, "modelSelector")}</span>
        {activeEffort ? (
          <span className="dim">
            · {thinkingEffortLabel(locale, activeEffort.value, activeEffort.label)}
          </span>
        ) : null}
      </button>
      {open ? (
        isMobileSheet ? (
          <MobilePortalSheet
            locale={locale}
            title={title}
            onClose={() => setOpen(false)}
            scrimClassName={`model-sheet-scrim ${placement === "dialog" ? "ink-picker" : voiceSkinClass}`.trim()}
            sheetClassName="model-sheet"
            footer={placement === "dialog" ? effortControls : null}
            headerActions={onRefresh ? (
              <button
                type="button"
                className="icon-btn composer-sheet-close"
                onClick={onRefresh}
                disabled={loading}
                title={t(locale, "refreshRuntimeCapabilities")}
                aria-label={t(locale, "refreshRuntimeCapabilities")}
              >
                <RefreshCw size={16} className={loading ? "spin" : undefined} />
              </button>
            ) : undefined}
          >
            {error ? (
              <div className="runtime-model-error" role="alert">
                <strong>{t(locale, "runtimeUnavailable")}</strong>
                <div>{error}</div>
              </div>
            ) : null}
            {loading ? <div className="composer-sheet-empty" role="status">{t(locale, "loadingRuntimeModels")}</div> : null}
            <section className="composer-sheet-section">
              {models.length ? (
                <div className="composer-sheet-list">
                  {models.map((model) => {
                    const win = formatContextWindowShort(model.contextWindow);
                    const active = model.id === selectedModel?.id;
                    return (
                      <button
                        type="button"
                        key={model.id}
                        className={`composer-sheet-row model-row-item${active ? " is-active" : ""}`}
                        onClick={() => {
                          onModelChange(model.id);
                          if (placement !== "dialog") setOpen(false);
                        }}
                      >
                        <Brain size={16} className="composer-sheet-row-ico" />
                        <div className="composer-sheet-row-copy">
                          <span className="composer-sheet-row-title mono model-row-name">{model.label}</span>
                          {model.providerLabel ? <span className="composer-sheet-row-sub">{model.providerLabel}</span> : null}
                        </div>
                        {win ? <span className="model-row-ctx workspace-number">{win}</span> : null}
                        {active ? <Check size={16} className="composer-sheet-check" /> : null}
                      </button>
                    );
                  })}
                </div>
              ) : !loading && !error ? (
                <div className="composer-sheet-empty">{t(locale, "noModelConfig")}</div>
              ) : null}
            </section>
            {placement !== "dialog" && effortControls}
          </MobilePortalSheet>
        ) : (
          <div className={`pop-panel agent-pop model-pop ${placement === "below" ? "is-below" : ""}`.trim()}>
            <div className="pop-head model-pop-head">
              <span>{title}</span>
              {onRefresh ? (
                <button
                  type="button"
                  className="icon-btn small"
                  onClick={onRefresh}
                  disabled={loading}
                  title={t(locale, "refreshRuntimeCapabilities")}
                  aria-label={t(locale, "refreshRuntimeCapabilities")}
                >
                  <RefreshCw size={13} className={loading ? "spin" : undefined} />
                </button>
              ) : null}
            </div>
            {error ? (
              <div className="runtime-model-error" role="alert">
                <strong>{t(locale, "runtimeUnavailable")}</strong>
                <div>{error}</div>
              </div>
            ) : null}
            {loading ? <div className="pop-empty" role="status">{t(locale, "loadingRuntimeModels")}</div> : null}
            <div className="pop-panel-list">
              {models.length ? (
                models.map((model) => {
                  const win = formatContextWindowShort(model.contextWindow);
                  return (
                    <button
                      type="button"
                      key={model.id}
                      className={`pop-item pop-row-item model-row-item ${model.id === selectedModel?.id ? "active" : ""}`.trim()}
                      onClick={() => {
                        onModelChange(model.id);
                        setOpen(false);
                      }}
                    >
                      <span className="mono model-row-name">{model.label}</span>
                      {win ? <span className="model-row-ctx workspace-number">{win}</span> : null}
                    </button>
                  );
                })
              ) : !loading && !error ? (
                <div className="pop-empty">{t(locale, "noModelConfig")}</div>
              ) : null}
            </div>
            {efforts.length ? (
              <>
                <div className="pop-sep" />
                <div className="pop-head">{t(locale, "thinkingEffort")}</div>
                <div className="model-effort-wrap">
                  <div className="model-effort-grid" role="radiogroup" aria-label={t(locale, "thinkingEffort")}>
                    {efforts.map((effort) => (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={effort.value === selectedEffort}
                        key={effort.value}
                        title={effort.description}
                        className={effort.value === selectedEffort ? "active" : ""}
                        onClick={() => onThinkingEffortChange(effort.value)}
                      >
                        {thinkingEffortLabel(locale, effort.value, effort.label)}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            ) : null}
          </div>
        )
      ) : null}
    </div>
  );
}


function formatContextWindowShort(contextWindow: number | null | undefined): string {
  if (!isPositiveFiniteNumber(contextWindow ?? null)) return "";
  const value = contextWindow!;
  if (value >= 1_000_000) return `${+(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}

function formatTokenCount(formatter: Intl.NumberFormat, value: number) {
  const normalized = Number.isFinite(value) ? Math.max(0, value) : 0;
  return formatter.format(normalized);
}

function thinkingEffortLabel(locale: Locale, effort: string, fallback?: string) {
  switch (effort) {
    case "none":
      return t(locale, "effortNone");
    case "minimal":
      return t(locale, "effortMinimal");
    case "low":
      return t(locale, "effortLow");
    case "medium":
      return t(locale, "effortMedium");
    case "high":
      return t(locale, "effortHigh");
    case "xhigh":
      return t(locale, "effortXHigh");
    case "max":
      return t(locale, "effortMax");
    case "off":
      return t(locale, "thinkingEffortOff");
    case "ultra":
      return t(locale, "thinkingEffortUltra");
    default:
      return fallback ?? formatEffortLabel(effort);
  }
}
