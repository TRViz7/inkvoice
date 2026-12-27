import type { BoardMessageMode, ConversationRuntimeMode, ConversationSessionPurpose, TaskExecutionMode } from "./types.js";

export const TASK_EXECUTION_MODES = ["auto", "card", "direct"] as const;
export const DEFAULT_TASK_EXECUTION_MODE: TaskExecutionMode = "auto";

export type ExplicitTaskExecutionOverride = "card" | "direct";

export interface TaskExecutionDecisionInput {
  /** Whether the request is pure read-only (research, code reading, Q&A, alignment) with no writes or long-running tracking. */
  isReadOnly: boolean;
  /** Session or per-message preference: auto (default dual-track), card (always card), direct (direct chat). */
  taskExecutionMode?: TaskExecutionMode | null;
  /** Explicit override stated by the user in the current turn ("建卡做" -> "card", "不用建卡直接做" -> "direct"). */
  explicitUserOverride?: ExplicitTaskExecutionOverride | null;
  /** Whether fulfilling the task requires modifying repository files or running mutating commands. */
  requiresWorkspaceWrite?: boolean;
}

export interface TaskExecutionDecision {
  action: "create_card" | "respond_direct";
  shouldCreateCard: boolean;
  /** Whether direct execution in the main repository workspace is permitted for this decision. */
  allowDirectWorkspaceWrite: boolean;
  requiresWorktreeCardForWrite: boolean;
  effectiveMode: TaskExecutionMode;
  decidedBy: "explicit_user_override" | "task_execution_mode" | "default_dual_track";
}

/**
 * Normalize a task execution mode with backward compatibility for legacy BoardMessageMode ("chat" | "task" | "auto").
 */
export function normalizeTaskExecutionMode(
  value?: unknown,
  fallbackLegacyMode?: unknown
): TaskExecutionMode {
  const direct = parseTaskExecutionModeToken(value);
  if (direct) return direct;
  const legacy = parseTaskExecutionModeToken(fallbackLegacyMode);
  if (legacy) return legacy;
  return DEFAULT_TASK_EXECUTION_MODE;
}

function parseTaskExecutionModeToken(value: unknown): TaskExecutionMode | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "auto") return "auto";
  if (normalized === "card" || normalized === "task") return "card";
  if (normalized === "direct" || normalized === "chat") return "direct";
  return null;
}

export function legacyBoardMessageModeForTaskExecutionMode(mode: TaskExecutionMode): BoardMessageMode {
  if (mode === "card") return "task";
  if (mode === "direct") return "chat";
  return "auto";
}

/**
 * Resolve the effective execution mode for a conversation turn.
 * Priority: explicit message taskExecutionMode > non-auto legacy mode > session taskExecutionMode > "auto".
 * Background event sessions always stay on "auto" so card lifecycle automation is never suppressed by foreground chat preferences.
 */
export function resolveTurnTaskExecutionMode(input: {
  requestedMode?: unknown;
  legacyMode?: unknown;
  sessionMode?: unknown;
  sessionPurpose?: ConversationSessionPurpose | null;
}): TaskExecutionMode {
  if (input.sessionPurpose === "background_event") return "auto";
  const explicit = parseTaskExecutionModeToken(input.requestedMode);
  if (explicit) return explicit;
  const legacy = parseTaskExecutionModeToken(input.legacyMode);
  if (legacy && legacy !== "auto") return legacy;
  const session = parseTaskExecutionModeToken(input.sessionMode);
  if (session) return session;
  return DEFAULT_TASK_EXECUTION_MODE;
}

/**
 * Deterministic dual-track routing decision used by both tests and prompt policy alignment.
 *
 * Evaluation order:
 * 1. Classify whether the task is pure read-only vs mutating/long-running execution.
 * 2. Check override precedence: current-turn explicit user instruction > taskExecutionMode preference > default dual-track rule.
 * 3. In `direct` mode (or when explicitly asked by the user to handle a request directly), allow direct CLI-style execution in the current workspace while preserving Card Worker boundaries.
 */
export function resolveTaskExecutionDecision(input: TaskExecutionDecisionInput): TaskExecutionDecision {
  const effectiveMode = normalizeTaskExecutionMode(input.taskExecutionMode);
  const requiresWrite = input.requiresWorkspaceWrite ?? !input.isReadOnly;

  let action: "create_card" | "respond_direct";
  let decidedBy: TaskExecutionDecision["decidedBy"];

  if (input.explicitUserOverride === "card") {
    action = "create_card";
    decidedBy = "explicit_user_override";
  } else if (input.explicitUserOverride === "direct") {
    action = "respond_direct";
    decidedBy = "explicit_user_override";
  } else if (effectiveMode === "card") {
    action = "create_card";
    decidedBy = "task_execution_mode";
  } else if (effectiveMode === "direct") {
    action = "respond_direct";
    decidedBy = "task_execution_mode";
  } else {
    action = input.isReadOnly ? "respond_direct" : "create_card";
    decidedBy = "default_dual_track";
  }

  const shouldCreateCard = action === "create_card";
  const allowDirectWorkspaceWrite = !shouldCreateCard && (effectiveMode === "direct" || input.explicitUserOverride === "direct");
  return {
    action,
    shouldCreateCard,
    allowDirectWorkspaceWrite,
    requiresWorktreeCardForWrite: !shouldCreateCard && requiresWrite && !allowDirectWorkspaceWrite,
    effectiveMode,
    decidedBy
  };
}

/**
 * Single authoritative dual-track routing policy referenced by built-in Main Agent prompts and CLI runtime prompts.
 */
export const DUAL_TRACK_TASK_ROUTING_POLICY = [
  "Task execution policy (authoritative; evaluate strictly in order):",
  "Step 1 — Classify task nature by read-only vs workspace-mutating work:",
  "  - Pure read-only: quick research/lookups, reading code or logs to diagnose, requirement discussion, plan alignment, Q&A explanations, or whiteboard brainstorming with no repository writes.",
  "  - Execution / mutating: editing code, writing/deleting repository files, or running build/test/validation commands.",
  "Step 2 — Respect explicit user instructions and active mode:",
  "  1) Current-turn explicit user instructions always take precedence (e.g., asking for discussion only vs asking to edit files directly).",
  "  2) Use InkVoice MCP tools (`canvas_draw`, `canvas_diagram`, `canvas_edit`, `canvas_board`, `research_web_search`, `agent_ask_user`) when visual presentation helps.",
  "Step 3 — Workspace guardrails:",
  "  - Never perform destructive Git operations or overwrite user files without explicit intent; follow repository AGENTS.md validation rules (e.g. typecheck, test, build) after code changes."
].join("\n");

export function buildTaskExecutionModeDirectives(options: {
  mode?: TaskExecutionMode | null;
  canStartWorkers?: boolean;
  isVoice?: boolean;
}): string[] {
  const mode = normalizeTaskExecutionMode(options.mode);

  if (mode === "card") {
    return [
      `Active task execution mode: card (structured planning).`,
      `Break complex tasks into clear milestones, confirm key decisions via agent_ask_user when needed, and present diagrams visually on the whiteboard when helpful.`
    ];
  }

  if (mode === "direct") {
    return [
      `Active task execution mode: direct (native CLI direct execution).`,
      "Execute the request directly in the current workspace like an interactive CLI session (you may read/edit workspace files, run git/build/validation commands, and use InkVoice MCP tools directly).",
      "Guardrails: follow repository AGENTS.md validation rules before finishing."
    ];
  }

  return [
    `Active task execution mode: auto.`,
    options.isVoice
      ? "Answer read-only lookups and questions directly (using whiteboard tools when visual diagrams help). Keep spoken answers brief and avoid blocking live voice turns with long commands."
      : "Answer pure read-only queries directly; for workspace edits or multi-step implementation, use the whiteboard tools when visual collaboration helps and follow repository AGENTS.md validation rules."
  ];
}

export function buildCliOrchestrationBoundary(options: {
  mode?: TaskExecutionMode | null;
  canStartWorkers: boolean;
  isVoice: boolean;
  runtimeMode?: ConversationRuntimeMode;
  toolsEnabled?: boolean;
}): string {
  const mode = normalizeTaskExecutionMode(options.mode);
  const modeDirectives = buildTaskExecutionModeDirectives({
    mode,
    canStartWorkers: options.canStartWorkers,
    isVoice: options.isVoice
  });

  if (mode === "direct" && !options.isVoice) {
    return [
      "Main Agent direct CLI mode: You are acting directly as the user's interactive CLI engineer in this workspace's working directory.",
      ...modeDirectives,
      "The InkVoice MCP tools (`canvas_draw`, `canvas_diagram`, `canvas_edit`, `canvas_board`, `research_web_search`, `agent_ask_user`) remain available whenever visual presentation helps."
    ].join("\n");
  }

  return [
    "Main Agent orchestration boundary: You are acting as InkVoice's Main Agent for this workspace.",
    DUAL_TRACK_TASK_ROUTING_POLICY,
    ...modeDirectives,
    "The InkVoice MCP tools operate on the current whiteboard. Use `canvas_draw` / `canvas_diagram` / `canvas_edit` / `canvas_board` for sketches and diagrams, and `agent_ask_user` when explicit user decisions are needed."
  ].join("\n");
}
