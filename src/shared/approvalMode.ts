import type {
  ApprovalRequest,
  ApprovalRequestStatus,
  ConversationApprovalMode,
  ConversationRuntimeMode,
  InkVoiceToolName
} from "./types.js";
import { ALWAYS_REQUIRE_APPROVAL_TOOL_IDS, isMandatoryApprovalTool } from "./tools.js";

export type ApprovalModeResolutionSource =
  | "explicit"
  | "session"
  | "background_or_voice_default"
  | "global_default"
  | "fallback";

export interface SessionApprovalResolutionInput {
  runtimeMode: ConversationRuntimeMode;
  explicitSkipPermissionPrompts?: boolean;
  explicitApprovalMode?: ConversationApprovalMode;
  sessionPreferenceSkip?: boolean;
  globalDefaultSkip?: boolean;
  runtimeDefaultSkip?: boolean;
  isBackgroundOrVoice?: boolean;
}

export interface SessionApprovalResolution {
  skipPermissionPrompts: boolean;
  approvalMode: ConversationApprovalMode;
  source: ApprovalModeResolutionSource;
}

export type RuntimeApprovalSwitchAction = "noop" | "live_update" | "restart_and_resume";

export interface RuntimeApprovalSwitchInput {
  runtimeMode: ConversationRuntimeMode;
  previousSkip: boolean;
  nextSkip: boolean;
  processStartedWithSkip: boolean;
  hasActiveTurn: boolean;
  hasNativeSession: boolean;
  promptSubmitted: boolean;
}

export interface RuntimeApprovalSwitchDecision {
  changed: boolean;
  action: RuntimeApprovalSwitchAction;
  reason: string;
}

export interface ExecutedToolSummary {
  title: string;
  status?: string;
  detail?: string;
}

export interface RestartResumePromptInput {
  originalPrompt: string;
  hasNativeSession: boolean;
  promptSubmitted: boolean;
  nextSkipPermissionPrompts: boolean;
  executedTools: ExecutedToolSummary[];
}

export interface RestartResumePromptResult {
  prompt: string;
  replayedOriginalPrompt: boolean;
  skippedToolsCount: number;
}

export interface ApproveAndEnableAutoStateInput {
  currentStatus: ApprovalRequestStatus;
  decision: "approve" | "deny";
  enableAutoApprove?: boolean;
  isMandatoryTool: boolean;
}

export interface ApproveAndEnableAutoStateResult {
  alreadyResolved: boolean;
  shouldResolveApproval: boolean;
  shouldEnableAutoApprove: boolean;
  shouldAutoApproveOtherPending: boolean;
}

export function normalizeApprovalMode(
  value: unknown,
  fallback: ConversationApprovalMode = "ask"
): ConversationApprovalMode {
  if (value === "auto" || value === true) return "auto";
  if (value === "ask" || value === false) return "ask";
  return fallback;
}

export function approvalModeToSkipPermissions(mode: ConversationApprovalMode): boolean {
  return mode === "auto";
}

export function skipPermissionsToApprovalMode(skipPermissionPrompts: boolean): ConversationApprovalMode {
  return skipPermissionPrompts ? "auto" : "ask";
}

export function isMandatoryApprovalToolName(toolName: unknown): boolean {
  if (typeof toolName !== "string" || !toolName.trim()) return false;
  return ALWAYS_REQUIRE_APPROVAL_TOOL_IDS.has(toolName.trim() as InkVoiceToolName);
}

export function extractApprovalToolName(
  approval: Pick<ApprovalRequest, "toolName" | "payload" | "title">
): string | null {
  if (typeof approval.toolName === "string" && approval.toolName.trim()) {
    return approval.toolName.trim();
  }
  const payloadTool = approval.payload && typeof approval.payload.toolName === "string"
    ? approval.payload.toolName.trim()
    : "";
  if (payloadTool) return payloadTool;
  return null;
}

/**
 * Mandatory governance tools (merge/discard worktree, production deploy/rollback)
 * must always require explicit manual approval and cannot be bypassed via auto-approve.
 */
export function canSwitchApprovalToAuto(
  approval: Pick<ApprovalRequest, "toolName" | "payload" | "title">
): boolean {
  const toolName = extractApprovalToolName(approval);
  if (toolName && isMandatoryApprovalToolName(toolName)) return false;
  return true;
}

export function shouldAutoApproveToolCall(
  approvalMode: ConversationApprovalMode,
  toolName: InkVoiceToolName
): boolean {
  if (isMandatoryApprovalTool(toolName)) return false;
  return approvalMode === "auto";
}

/**
 * Resolves effective approval mode with strict priority:
 * 1. Explicit request/hot-toggle override
 * 2. Persisted per-session preference (never overwritten by later global default changes)
 * 3. Background/voice runtime default
 * 4. Global Main Agent default (`mainRuntime.skipPermissionPrompts`)
 * 5. Safe fallback (`ask` / `false`)
 */
export function resolveSessionApprovalMode(
  input: SessionApprovalResolutionInput
): SessionApprovalResolution {
  if (typeof input.explicitSkipPermissionPrompts === "boolean") {
    const skip = input.explicitSkipPermissionPrompts;
    return {
      skipPermissionPrompts: skip,
      approvalMode: skipPermissionsToApprovalMode(skip),
      source: "explicit"
    };
  }

  if (input.explicitApprovalMode === "auto" || input.explicitApprovalMode === "ask") {
    const skip = approvalModeToSkipPermissions(input.explicitApprovalMode);
    return {
      skipPermissionPrompts: skip,
      approvalMode: input.explicitApprovalMode,
      source: "explicit"
    };
  }

  if (typeof input.sessionPreferenceSkip === "boolean") {
    const skip = input.sessionPreferenceSkip;
    return {
      skipPermissionPrompts: skip,
      approvalMode: skipPermissionsToApprovalMode(skip),
      source: "session"
    };
  }

  if (input.isBackgroundOrVoice) {
    const skip = typeof input.runtimeDefaultSkip === "boolean"
      ? input.runtimeDefaultSkip
      : typeof input.globalDefaultSkip === "boolean"
        ? input.globalDefaultSkip
        : input.runtimeMode !== "inkvoice";
    return {
      skipPermissionPrompts: skip,
      approvalMode: skipPermissionsToApprovalMode(skip),
      source: "background_or_voice_default"
    };
  }

  if (typeof input.globalDefaultSkip === "boolean") {
    const skip = input.globalDefaultSkip;
    return {
      skipPermissionPrompts: skip,
      approvalMode: skipPermissionsToApprovalMode(skip),
      source: "global_default"
    };
  }

  if (typeof input.runtimeDefaultSkip === "boolean") {
    const skip = input.runtimeDefaultSkip;
    return {
      skipPermissionPrompts: skip,
      approvalMode: skipPermissionsToApprovalMode(skip),
      source: "global_default"
    };
  }

  return {
    skipPermissionPrompts: false,
    approvalMode: "ask",
    source: "fallback"
  };
}

/**
 * Determines whether switching approval mode during an active turn can take effect
 * live in-process or requires restarting/re-issuing the underlying CLI process/turn
 * with updated startup/turn policy arguments while resuming the native session.
 *
 * - `inkvoice`: OpenAI Agents SDK checks live approval mode dynamically before each tool call -> live_update.
 * - `pi`: RPC process has no approval startup flags; dialog handler reads live skipPermissionPrompts -> live_update.
 * - `codex`: `on-request -> auto` is handled live by gateway `onPermission` auto-accepting;
 *   `never -> ask` requires interrupting the `never` turn and resuming the saved `threadId` with `approvalPolicy: "on-request"`.
 * - `agy`: without `--dangerously-skip-permissions` (`ask -> auto`), gateway `onPermission` auto-approves live;
 *   with `--dangerously-skip-permissions` (`auto -> ask`), the CLI process must restart without the flag and resume the saved `sessionId`.
 */
export function evaluateRuntimeApprovalSwitch(
  input: RuntimeApprovalSwitchInput
): RuntimeApprovalSwitchDecision {
  const changed = input.previousSkip !== input.nextSkip;
  if (!input.hasActiveTurn) {
    return {
      changed,
      action: "noop",
      reason: "No active turn; updated preference will apply on the next turn."
    };
  }

  if (input.runtimeMode === "inkvoice") {
    return {
      changed,
      action: "live_update",
      reason: "InkVoice runtime evaluates approval mode dynamically before each tool call."
    };
  }

  if (input.runtimeMode === "pi") {
    return {
      changed,
      action: "live_update",
      reason: "Pi RPC updates confirmation dialog handling live without process restart."
    };
  }

  // Codex / AGY
  if (input.nextSkip) {
    return {
      changed,
      action: "live_update",
      reason: `${input.runtimeMode.toUpperCase()} permission callback auto-approves live without interrupting in-flight tools.`
    };
  }

  // Switching to ask (nextSkip === false)
  if (input.processStartedWithSkip) {
    return {
      changed: true,
      action: "restart_and_resume",
      reason: input.runtimeMode === "agy"
        ? "AGY started with --dangerously-skip-permissions; restarting process without the flag and resuming native session."
        : "Codex turn started with approvalPolicy=never; interrupting and resuming thread with approvalPolicy=on-request."
    };
  }

  return {
    changed,
    action: "live_update",
    reason: `${input.runtimeMode.toUpperCase()} is already receiving permission requests; gateway will now prompt for approval.`
  };
}

export function buildRuntimeRestartResumePrompt(
  input: RestartResumePromptInput
): RestartResumePromptResult {
  const dedupedTools: ExecutedToolSummary[] = [];
  const seen = new Set<string>();
  for (const tool of input.executedTools) {
    const title = tool.title.trim();
    if (!title) continue;
    const key = `${title}::${tool.status ?? ""}::${(tool.detail ?? "").slice(0, 80)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dedupedTools.push(tool);
  }

  if (!input.hasNativeSession || !input.promptSubmitted) {
    return {
      prompt: input.originalPrompt,
      replayedOriginalPrompt: true,
      skippedToolsCount: 0
    };
  }

  const policyNote = input.nextSkipPermissionPrompts
    ? "Approval mode was updated to auto-approve for routine tool calls (mandatory governance approvals still apply)."
    : "Approval mode was updated to require explicit user approval before tool/command executions.";

  const recentTools = dedupedTools.slice(-12);
  const toolGuardLines = recentTools.length > 0
    ? [
        "Already dispatched or completed tool calls before this seamless restart (DO NOT replay or re-execute completed side effects unless strictly required after verification):",
        ...recentTools.map((tool, index) => {
          const status = tool.status ? ` [${tool.status}]` : "";
          const detail = tool.detail?.trim() ? ` — ${tool.detail.trim().slice(0, 120)}` : "";
          return `${index + 1}. ${tool.title}${status}${detail}`;
        })
      ]
    : [
        "Do not repeat any tool calls or side effects already completed earlier in this session."
      ];

  const prompt = [
    "[System notice: Seamless runtime restart with updated approval settings]",
    policyNote,
    "Continue the interrupted task from the current native session state without restarting from scratch.",
    ...toolGuardLines
  ].join("\n");

  return {
    prompt,
    replayedOriginalPrompt: false,
    skippedToolsCount: dedupedTools.length
  };
}

export function resolveApproveAndEnableAutoState(
  input: ApproveAndEnableAutoStateInput
): ApproveAndEnableAutoStateResult {
  if (input.currentStatus !== "pending") {
    return {
      alreadyResolved: true,
      shouldResolveApproval: false,
      shouldEnableAutoApprove: false,
      shouldAutoApproveOtherPending: false
    };
  }

  const enableAuto = input.decision === "approve" && input.enableAutoApprove === true && !input.isMandatoryTool;
  return {
    alreadyResolved: false,
    shouldResolveApproval: true,
    shouldEnableAutoApprove: enableAuto,
    shouldAutoApproveOtherPending: enableAuto
  };
}
