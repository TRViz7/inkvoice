import type {
  BoardMessageReference,
  ConversationRuntimeMode,
  PromptLocale,
  PromptStyleDescriptor,
  TaskExecutionMode
} from "../../shared/types.js";

export interface MainAgentSystemPromptInput {
  locale: PromptLocale;
  customAgentSystemPrompt?: string | null;
  isDefaultProductMain?: boolean;
  toolsEnabled?: boolean;
  progressInstructions?: string[];
  customGlobalInstructions?: string | null;
}

export interface ExternalRuntimePromptInput {
  reuseInstructions?: boolean;
  locale: PromptLocale;
  baseMessage: string;
  hasMcp: boolean;
  canStartWorkers: boolean;
  isVoice?: boolean;
  runtimeMode?: ConversationRuntimeMode;
  taskExecutionMode?: TaskExecutionMode;
  toolsEnabled?: boolean;
  progressInstructions?: string[];
  attachmentLines?: string[];
  historyContext?: string | null;
  references?: BoardMessageReference[];
  customAgentSystemPrompt?: string | null;
  isDefaultProductMain?: boolean;
  customGlobalInstructions?: string | null;
}

export interface PromptStylePack {
  readonly meta: PromptStyleDescriptor;

  buildLanguageDirective(locale: PromptLocale): string;
  buildAskUserGuidelines(locale: PromptLocale): string;
  buildVoiceResponseInstructions(locale: PromptLocale): string;
  buildVoicePlainProseHint(locale: PromptLocale): string;
  buildMainAgentSystemPrompt(input: MainAgentSystemPromptInput): string;
  buildExternalRuntimePrompt(input: ExternalRuntimePromptInput): string;
}
