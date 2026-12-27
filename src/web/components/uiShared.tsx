import { Check, Settings, X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Agent, BootstrapPayload, ConfiguredModel, EditableInkVoiceConfig } from "../../shared/types.js";
import { type Locale, t } from "../i18n.js";
export { MenuButton } from "./MenuButton.js";

const openModalStack: string[] = [];

export type EditableModelProviderDraft = EditableInkVoiceConfig["models"]["providers"][number];
export type EditableModelDraft = EditableModelProviderDraft["models"][number];

export function formatDateTime(locale: Locale, iso: string, style: "full" | "compact" = "full") {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return "—";
  return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    ...(style === "full" ? { second: "2-digit", timeZoneName: "short" } : {})
  }).format(timestamp);
}


export function defaultConfiguredModel(config: BootstrapPayload["config"]) {
  const models = configuredModelsFromConfig(config);
  return models.find((model) => model.id === config.models.defaultModelId) ?? models[0] ?? null;
}

export function configuredModelsFromConfig(config: BootstrapPayload["config"]) {
  return config.models.providers.flatMap((provider) => provider.models);
}

export function modelLabel(model: Pick<ConfiguredModel, "label" | "provider" | "model">) {
  return model.label ? `${model.provider}/${model.label} (${model.model})` : `${model.provider}/${model.model}`;
}

export function ModelOverrideField({
  locale,
  label,
  defaultValue,
  enabled,
  onEnabledChange,
  children
}: {
  locale: Locale;
  label: string;
  defaultValue: string;
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  children: ReactNode;
}) {
  return (
    <div className="field-block model-override-field">
      <div className="model-override-head">
        <span>{label}</span>
        <button
          type="button"
          className={`btn tiny model-override-toggle ${enabled ? "active" : ""}`.trim()}
          aria-pressed={enabled}
          onClick={() => onEnabledChange(!enabled)}
        >
          {enabled ? <Check size={13} /> : <Settings size={13} />}
          <span>{enabled ? t(locale, "useCustomValue") : t(locale, "useDefaultValue")}</span>
        </button>
      </div>
      <div className="model-override-default">
        <span>{t(locale, "defaultValue")}</span>
        <code>{defaultValue || t(locale, "emptyDefaultValue")}</code>
      </div>
      {enabled ? <div className="model-override-control">{children}</div> : null}
    </div>
  );
}

export function createModelProviderDraft(): EditableInkVoiceConfig["models"]["providers"][number] {
  const suffix = Date.now().toString(36);
  const providerId = `provider-${suffix}`;
  const modelId = `${providerId}:model-${suffix}`;
  return {
    id: providerId,
    label: providerId,
    baseUrl: "",
    apiKey: "",
    apiStyle: "responses",
    proxyMode: null,
    proxyUrl: null,
    models: [
      {
        id: modelId,
        label: "Model",
        provider: providerId,
        providerLabel: providerId,
        model: "model-name",
        baseUrl: null,
        apiKey: null,
        apiStyle: null,
        contextWindow: 128000,
        thinking: { effort: "medium", summary: "auto" },
        fallbackModels: []
      }
    ]
  };
}

export function createModelDraft(provider: EditableInkVoiceConfig["models"]["providers"][number]): EditableInkVoiceConfig["models"]["providers"][number]["models"][number] {
  const suffix = Date.now().toString(36);
  return {
    id: `${provider.id}:model-${suffix}`,
    label: "Model",
    provider: provider.id,
    providerLabel: provider.label,
    model: "model-name",
    baseUrl: null,
    apiKey: null,
    apiStyle: null,
    contextWindow: 128000,
    thinking: { effort: "medium", summary: "auto" },
    fallbackModels: []
  };
}

export function withValidDefaultModel(config: EditableInkVoiceConfig): EditableInkVoiceConfig {
  const modelIds = config.models.providers.flatMap((provider) => provider.models.map((model) => model.id));
  const nextDefaultModelId = modelIds.includes(config.models.defaultModelId) ? config.models.defaultModelId : modelIds[0] ?? "";
  return {
    ...config,
    models: {
      ...config.models,
      defaultModelId: nextDefaultModelId
    },
    mainRuntime: config.mainRuntime
      ? {
          ...config.mainRuntime,
          modelId:
            config.mainRuntime.mode === "inkvoice" && config.mainRuntime.modelId && !modelIds.includes(config.mainRuntime.modelId)
              ? null
              : config.mainRuntime.modelId ?? null
        }
      : config.mainRuntime,
    backgroundRuntime: config.backgroundRuntime
      ? {
          ...config.backgroundRuntime,
          modelId:
            config.backgroundRuntime.mode === "inkvoice" && config.backgroundRuntime.modelId && !modelIds.includes(config.backgroundRuntime.modelId)
              ? null
              : config.backgroundRuntime.modelId ?? null
        }
      : config.backgroundRuntime ?? null
  };
}


export function isProductMainAgent(agent: Pick<Agent, "isProductMain"> | null | undefined) {
  return agent?.isProductMain === true;
}


export function isSameDraft<T>(left: T, right: T) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function CardBadge({ children, tone }: { children: ReactNode; tone?: string }) {
  const toneClass = tone === "var(--ok)" || tone === "ok"
    ? " ok"
    : tone === "var(--warn)" || tone === "warn"
      ? " warn"
      : tone === "var(--err)" || tone === "err"
        ? " err"
        : tone === "var(--run)" || tone === "run"
          ? " run"
          : "";
  const style = tone && !toneClass
    ? {
        color: tone,
        borderColor: `color-mix(in srgb, ${tone} 35%, transparent)`,
        background: `color-mix(in srgb, ${tone} 10%, transparent)`
      }
    : undefined;
  return (
    <span className={`badge${toneClass || (tone ? " badge-tone" : "")}`} style={style}>
      {children}
    </span>
  );
}


export function blurActiveInput() {
  if (typeof document === "undefined") return;
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) {
    active.blur();
  }
}

export function shouldAutoFocus() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(hover: hover) and (pointer: fine)").matches && window.innerWidth > 768;
}

export function useIsMobileOverlayViewport() {
  const [mobile, setMobile] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(max-width: 720px), (hover: none) and (pointer: coarse)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 720px), (hover: none) and (pointer: coarse)");
    const sync = () => setMobile(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  return mobile;
}

export function Modal({
  title,
  subtitle,
  headerActions,
  headerDetails,
  navigation,
  footer,
  children,
  closeLabel,
  onClose,
  className = "",
  layerClassName = "",
  layout,
  portal = false,
  disableEscape = false,
  lockBodyScroll = false
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  headerActions?: ReactNode;
  headerDetails?: ReactNode;
  navigation?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  closeLabel: string;
  onClose: () => void;
  className?: string;
  layerClassName?: string;
  layout?: "modal" | "drawer";
  portal?: boolean;
  disableEscape?: boolean;
  lockBodyScroll?: boolean;
}) {
  const titleId = useId();
  const modalStackId = useId();
  const backdropPointerDownRef = useRef(false);
  const baseLayerClass = layout === "drawer" ? "modal-layer drawer-right-layer" : layout === "modal" ? "modal-layer" : `modal-layer${navigation ? " drawer-layer" : ""}`;
  const layerClass = `${baseLayerClass}${layerClassName ? ` ${layerClassName}` : ""}`;

  useEffect(() => {
    blurActiveInput();
    openModalStack.push(modalStackId);
    return () => {
      const idx = openModalStack.lastIndexOf(modalStackId);
      if (idx >= 0) openModalStack.splice(idx, 1);
    };
  }, [modalStackId]);

  useEffect(() => {
    if (!lockBodyScroll || typeof document === "undefined") return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [lockBodyScroll]);
  useEffect(() => {
    if (disableEscape) return;
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (openModalStack[openModalStack.length - 1] !== modalStackId) return;
      if (document.querySelector(".confirm-shell")) return;
      if (document.querySelector(".card-desc-editor-modal")) return;
      event.preventDefault();
      onClose();
    }
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [disableEscape, modalStackId, onClose]);

  const modalNode = (
    <div
      className={layerClass}
      role="presentation"
      onPointerDown={(event) => {
        backdropPointerDownRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (backdropPointerDownRef.current && event.target === event.currentTarget) {
          onClose();
        }
        backdropPointerDownRef.current = false;
      }}
    >
      <section className={`modal-shell ${className}`.trim()} role="dialog" aria-modal="true" aria-labelledby={titleId}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}>
        <header className="modal-head">
          <div className="modal-heading">
            <h2 id={titleId}>{title}</h2>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          <div className="modal-head-actions">
            {headerActions}
            <button type="button" className="icon-btn" onClick={onClose} title={closeLabel} aria-label={closeLabel}>
              <X size={16} />
            </button>
          </div>
          {headerDetails}
        </header>
        {navigation}
        <div className="modal-body">{children}</div>
        {footer ? <footer className="modal-foot">{footer}</footer> : null}
      </section>
    </div>
  );
  void portal;
  return typeof document !== "undefined" ? createPortal(modalNode, document.body) : modalNode;
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  secondaryLabel,
  danger,
  portal = false,
  layerClassName = "",
  onConfirm,
  onSecondary,
  onCancel
}: {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  secondaryLabel?: string;
  danger?: boolean;
  portal?: boolean;
  layerClassName?: string;
  onConfirm: () => void;
  onSecondary?: () => void;
  onCancel: () => void;
}) {
  const confirmStackId = useId();
  const backdropPointerDownRef = useRef(false);

  useEffect(() => {
    blurActiveInput();
    openModalStack.push(confirmStackId);
    return () => {
      const idx = openModalStack.lastIndexOf(confirmStackId);
      if (idx >= 0) openModalStack.splice(idx, 1);
    };
  }, [confirmStackId]);

  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (openModalStack[openModalStack.length - 1] !== confirmStackId) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      } else if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
        onConfirm();
      }
    }
    window.addEventListener("keydown", handleKey, true);
    return () => window.removeEventListener("keydown", handleKey, true);
  }, [confirmStackId, onCancel, onConfirm]);

  const confirmNode = (
    <div
      className={`modal-layer confirm-layer${layerClassName ? ` ${layerClassName}` : ""}`}
      role="presentation"
      onPointerDown={(event) => {
        backdropPointerDownRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (backdropPointerDownRef.current && event.target === event.currentTarget) {
          onCancel();
        }
        backdropPointerDownRef.current = false;
      }}
    >
      <section className="modal-shell confirm-shell" role="alertdialog" aria-modal="true"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}>
        <header className="modal-head">
          <div>
            <h2>{title}</h2>
          </div>
        </header>
        <div className="modal-body">
          <p className="confirm-message">{message}</p>
          <div className="confirm-actions">
            <button type="button" className="btn sm" onClick={onCancel} autoFocus={shouldAutoFocus()}>
              {cancelLabel}
            </button>
            {secondaryLabel && onSecondary ? (
              <button type="button" className="btn sm" onClick={onSecondary}>
                {secondaryLabel}
              </button>
            ) : null}
            <button type="button" className={`btn sm ${danger ? "danger-solid" : "primary"}`} onClick={onConfirm}>
              {confirmLabel}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
  void portal;
  return typeof document !== "undefined" ? createPortal(confirmNode, document.body) : confirmNode;
}

