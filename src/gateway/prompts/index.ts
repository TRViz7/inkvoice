import type { PromptLocale, PromptSettings } from "../../shared/types.js";
import {
  DEFAULT_PROMPT_LANGUAGE_MODE,
  DEFAULT_PROMPT_STYLE_ID,
  DEFAULT_PROMPT_UI_LOCALE,
  getPromptStyle,
  hasPromptStyle,
  listPromptStyles,
  normalizePromptSettings,
  registerPromptStyle,
  resolveEffectivePromptLocale
} from "./registry.js";

export {
  DEFAULT_PROMPT_LANGUAGE_MODE,
  DEFAULT_PROMPT_STYLE_ID,
  DEFAULT_PROMPT_UI_LOCALE,
  getPromptStyle,
  hasPromptStyle,
  listPromptStyles,
  normalizePromptSettings,
  registerPromptStyle,
  resolveEffectivePromptLocale
};

export type {
  ExternalRuntimePromptInput,
  MainAgentSystemPromptInput,
  PromptStylePack
} from "./types.js";

export interface PromptRuntimeOptions {
  locale: PromptLocale;
  styleId?: string | null;
  customInstructions?: string | null;
}

export function promptRuntimeOptionsFromSettings(settings: PromptSettings): PromptRuntimeOptions {
  return {
    locale: settings.effectiveLocale,
    styleId: settings.styleId,
    customInstructions: settings.customInstructions
  };
}

export function isBuiltinDefaultMainAgentPrompt(
  prompt: string | null | undefined,
  knownBuiltins: readonly string[] = []
): boolean {
  const trimmed = prompt?.trim() ?? "";
  if (!trimmed) return true;
  if (knownBuiltins.some((builtin) => builtin.trim() === trimmed)) return true;
  return (
    (trimmed.startsWith("You are InkVoice's main agent.") ||
      trimmed.startsWith("You are InkVoice's product-level main agent.")) &&
    trimmed.includes("Use tools to inspect") &&
    trimmed.includes("Do not invent")
  );
}

export const promptSystemText = {
  maxTurnsFallback(locale: PromptLocale): string {
    return locale === "zh"
      ? "本轮已达到自动执行步数上限，我已保留当前进展与工具结果。请缩小范围或告诉我继续从当前进度推进。"
      : "I reached the automatic step limit while handling this request. I kept the progress and tool results captured so far. Please ask me to continue with a narrower scope if needed.";
  },

  userInputRequestedTitle(locale: PromptLocale): string {
    return locale === "zh" ? "待你确认" : "User input requested";
  },

  approvalGeneric(locale: PromptLocale, toolName: string, target: string | null): string {
    if (locale === "zh") {
      return target ? `${toolName} 请求对「${target}」执行操作，需要你的审批。` : `${toolName} 需要你的审批才能继续执行。`;
    }
    return target ? `${toolName} requested permission to act on "${target}".` : `${toolName} requires your approval to proceed.`;
  }
};
