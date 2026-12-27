import type {
  PromptLanguageMode,
  PromptLocale,
  PromptSettings,
  PromptStyleDescriptor
} from "../../shared/types.js";
import type { PromptStylePack } from "./types.js";
import { concisePromptStyle } from "./styles/concise.js";

export const DEFAULT_PROMPT_STYLE_ID = concisePromptStyle.meta.id;
export const DEFAULT_PROMPT_LANGUAGE_MODE: PromptLanguageMode = "follow_ui";
export const DEFAULT_PROMPT_UI_LOCALE: PromptLocale = "zh";

const styleRegistry = new Map<string, PromptStylePack>();

export function registerPromptStyle(pack: PromptStylePack) {
  styleRegistry.set(pack.meta.id, pack);
}

registerPromptStyle(concisePromptStyle);

export function listPromptStyles(): PromptStyleDescriptor[] {
  return [...styleRegistry.values()].map((pack) => pack.meta);
}

export function hasPromptStyle(styleId: string | null | undefined): boolean {
  return Boolean(styleId && styleRegistry.has(styleId));
}

export function getPromptStyle(styleId?: string | null): PromptStylePack {
  if (styleId && styleRegistry.has(styleId)) {
    return styleRegistry.get(styleId)!;
  }
  return styleRegistry.get(DEFAULT_PROMPT_STYLE_ID) ?? concisePromptStyle;
}

export function resolveEffectivePromptLocale(
  languageMode: PromptLanguageMode,
  uiLocale: PromptLocale
): PromptLocale {
  return languageMode === "follow_ui" ? uiLocale : languageMode;
}

export function normalizePromptSettings(raw: unknown): PromptSettings {
  const record = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};

  const languageMode: PromptLanguageMode =
    record.languageMode === "zh" || record.languageMode === "en" || record.languageMode === "follow_ui"
      ? record.languageMode
      : DEFAULT_PROMPT_LANGUAGE_MODE;
  const uiLocale: PromptLocale =
    record.uiLocale === "en" ? "en" : DEFAULT_PROMPT_UI_LOCALE;
  const rawStyleId = typeof record.styleId === "string" ? record.styleId.trim() : "";
  const styleId = hasPromptStyle(rawStyleId) ? rawStyleId : DEFAULT_PROMPT_STYLE_ID;
  const customInstructions =
    typeof record.customInstructions === "string"
      ? record.customInstructions.trim().slice(0, 4000)
      : "";

  return {
    languageMode,
    uiLocale,
    effectiveLocale: resolveEffectivePromptLocale(languageMode, uiLocale),
    styleId,
    customInstructions
  };
}
