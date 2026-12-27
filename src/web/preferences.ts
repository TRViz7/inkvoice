import { useSyncExternalStore } from "react";
import type { InkMode } from "../shared/voiceInk.js";
import { getPreferredLocale, isLocale, type Locale } from "./i18n.js";
import { readWakeEnabledPreference, setWakeEnabledPreference } from "./useVoiceWake.js";
import { readPttSubmitMode, storePttSubmitMode, type PttSubmitMode } from "./voiceCandidate.js";
import { readInterruptionMode, storeInterruptionMode, type InterruptionMode } from "./voiceInterruption.js";
import { readTurnPolicy, type TurnPolicy } from "./voiceTurn.js";
import { DEFAULT_INK_MATERIAL, readStoredInkMaterial, type InkMaterial } from "./voiceSkins/InkMaterials.js";
import { readInkSpeed, readTempo, storeInkSpeed, type Tempo } from "./voiceSkins/inkTempo.js";

export type ThemeMode = "light" | "dark" | "system";
export type VoiceInputPreset = "live" | "hold" | "record";

export const PREFERENCES_CHANGED_EVENT = "inkvoice-preferences-changed";

const THEME_KEY = "inkvoice.theme";
const LOCALE_KEY = "inkvoice.locale";
const BOARD_ID_KEY = "inkvoice.boardId";
const INK_MODE_KEY = "inkvoice.ink.mode";
const INK_TEMPO_KEY = "inkvoice.ink.tempo";
const INK_MATERIAL_KEY = "inkvoice:ink-material:v2";
const VOICE_INPUT_MODE_KEY = "inkvoice.voice.input-mode";
const VOICE_TALK_MODE_KEY = "inkvoice.voice.talk-mode";
const VOICE_TURN_KEY = "inkvoice:voice-turn";

function notifyPreferencesChanged() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(PREFERENCES_CHANGED_EVENT));
  }
}

export function subscribePreferences(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onChange = () => listener();
  window.addEventListener(PREFERENCES_CHANGED_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(PREFERENCES_CHANGED_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

export function readThemePreference(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Storage may be disabled.
  }
  return "system";
}

export function resolveEffectiveTheme(mode: ThemeMode = readThemePreference()): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

export function applyThemePreference(mode: ThemeMode): "light" | "dark" {
  try {
    if (mode === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, mode);
  } catch {
    // Storage may be disabled.
  }
  const effective = resolveEffectiveTheme(mode);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = effective;
  }
  notifyPreferencesChanged();
  return effective;
}

export function initThemeSync(): () => void {
  if (typeof window === "undefined") return () => undefined;
  const sync = () => {
    const effective = resolveEffectiveTheme(readThemePreference());
    document.documentElement.dataset.theme = effective;
  };
  sync();
  if (typeof window.matchMedia !== "function") return () => undefined;
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const onSchemeChange = () => {
    if (readThemePreference() === "system") {
      sync();
      notifyPreferencesChanged();
    }
  };
  mq.addEventListener("change", onSchemeChange);
  return () => mq.removeEventListener("change", onSchemeChange);
}

export function setLocalePreference(locale: Locale) {
  try {
    localStorage.setItem(LOCALE_KEY, locale);
  } catch {
    // Storage may be disabled.
  }
  notifyPreferencesChanged();
}

export function usePreferredLocale(): Locale {
  return useSyncExternalStore(
    subscribePreferences,
    () => {
      try {
        const saved = localStorage.getItem(LOCALE_KEY);
        if (isLocale(saved)) return saved;
      } catch {
        // Fallback to browser language.
      }
      return getPreferredLocale();
    },
    () => "zh"
  );
}

export function useThemePreference(): { mode: ThemeMode; effective: "light" | "dark" } {
  const mode = useSyncExternalStore(subscribePreferences, readThemePreference, () => "system" as ThemeMode);
  const effective = resolveEffectiveTheme(mode);
  return { mode, effective };
}

export function readActiveBoardId(): string | undefined {
  try {
    return localStorage.getItem(BOARD_ID_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export function useActiveBoardId(): string | undefined {
  return useSyncExternalStore(subscribePreferences, readActiveBoardId, () => undefined);
}

export function storeActiveBoardId(boardId: string) {
  try {
    localStorage.setItem(BOARD_ID_KEY, boardId);
  } catch {
    // Storage may be disabled.
  }
  notifyPreferencesChanged();
}

export function readInkModePreference(): InkMode {
  try {
    const mode = localStorage.getItem(INK_MODE_KEY);
    if (mode === "sketch" || mode === "precision" || mode === "wash") return mode;
  } catch {
    // Session only.
  }
  return "auto";
}

export function storeInkModePreference(mode: InkMode) {
  try {
    localStorage.setItem(INK_MODE_KEY, mode);
  } catch {
    // Session only.
  }
  notifyPreferencesChanged();
}

export function storeTempoPreference(tempo: Tempo) {
  try {
    localStorage.setItem(INK_TEMPO_KEY, tempo);
  } catch {
    // Session only.
  }
  notifyPreferencesChanged();
}

export function storeInkSpeedPreference(speed: number): number {
  const stored = storeInkSpeed(speed);
  notifyPreferencesChanged();
  return stored;
}

export function storeInkMaterialPreference(material: InkMaterial) {
  try {
    localStorage.setItem(INK_MATERIAL_KEY, JSON.stringify(material));
  } catch {
    // Session only.
  }
  notifyPreferencesChanged();
}

export function readVoiceInputPreset(): VoiceInputPreset {
  try {
    if (localStorage.getItem(VOICE_INPUT_MODE_KEY) === "record") return "record";
    if (localStorage.getItem(VOICE_TALK_MODE_KEY) === "hold") return "hold";
  } catch {
    // Session only.
  }
  return "live";
}

export function storeVoiceInputPreset(preset: VoiceInputPreset) {
  try {
    if (preset === "record") {
      localStorage.setItem(VOICE_INPUT_MODE_KEY, "record");
    } else {
      localStorage.setItem(VOICE_INPUT_MODE_KEY, "voice");
      localStorage.setItem(VOICE_TALK_MODE_KEY, preset === "hold" ? "hold" : "live");
    }
  } catch {
    // Session only.
  }
  notifyPreferencesChanged();
}

export function storeTurnPolicyPreference(policy: TurnPolicy) {
  try {
    localStorage.setItem(VOICE_TURN_KEY, JSON.stringify(policy));
  } catch {
    // Session only.
  }
  notifyPreferencesChanged();
}

export {
  DEFAULT_INK_MATERIAL,
  readInkSpeed,
  readInterruptionMode,
  readPttSubmitMode,
  readStoredInkMaterial,
  readTempo,
  readTurnPolicy,
  readWakeEnabledPreference,
  setWakeEnabledPreference,
  storeInterruptionMode,
  storePttSubmitMode,
  type InkMaterial,
  type InkMode,
  type InterruptionMode,
  type PttSubmitMode,
  type Tempo,
  type TurnPolicy
};
