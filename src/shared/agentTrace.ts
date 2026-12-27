import type { RunStatus } from "./types.js";

export const AGENT_TRACE_CATEGORIES = ["conversation", "tools", "workers", "cards", "approvals", "runs"] as const;
export const AGENT_TRACE_STATUSES: RunStatus[] = ["queued", "running", "awaiting_approval", "completed", "failed", "cancelled"];
export const DEFAULT_AGENT_TRACE_LIMIT = 50;
export const MAX_AGENT_TRACE_LIMIT = 100;

export type AgentTraceCategory = (typeof AGENT_TRACE_CATEGORIES)[number];
export type AgentTraceCategoryFilter = "all" | AgentTraceCategory;
export type AgentTraceStatusFilter = "all" | RunStatus;

export type AgentTraceRunQueryInput = {
  cursor?: unknown;
  limit?: unknown;
  query?: unknown;
  category?: unknown;
  boardId?: unknown;
  agentId?: unknown;
  status?: unknown;
};

export type AgentTraceRunQuery = {
  cursor: string | null;
  limit: number;
  query: string;
  category: AgentTraceCategoryFilter;
  boardId: string;
  agentId: string;
  status: AgentTraceStatusFilter;
};

export type AgentTraceEntryQueryInput = {
  cursor?: unknown;
  limit?: unknown;
};

export type AgentTraceEntryQuery = {
  cursor: number | null;
  limit: number;
};

export type AgentTraceCounts = Record<AgentTraceCategory, number> & {
  errors: number;
};

export type AgentTraceRunSummary = {
  id: string;
  turnId: string | null;
  sessionId: string | null;
  workerRuntime?: string;
  boardId: string;
  agentId: string | null;
  status: RunStatus;
  mode: string;
  startedAt: string;
  completedAt: string | null;
  lastActivityAt: string;
  detailCount: number;
  counts: AgentTraceCounts;
  userText: string | null;
  assistantText: string | null;
};

export type AgentTraceEntrySummary = {
  id: string;
  runId: string;
  seq: number;
  category: AgentTraceCategory;
  kind: string;
  title: string;
  summary: string | null;
  status: string | null;
  hasError: boolean;
  bodyBytes: number;
  createdAt: string;
};

export type AgentTraceRunPage = {
  boards: Array<{ id: string; name: string }>;
  agents: Array<{ id: string; name: string }>;
  runs: AgentTraceRunSummary[];
  nextCursor: string | null;
  hasMore: boolean;
};

export type AgentTraceEntryPage = {
  run: AgentTraceRunSummary;
  entries: AgentTraceEntrySummary[];
  nextCursor: string | null;
  hasMore: boolean;
};

export type AgentTraceEntryBody = {
  entryId: string;
  contentType: "application/json" | "text/plain";
  content: unknown;
  totalBytes: number;
  truncated: boolean;
};

export function normalizeAgentTraceRunQuery(input: AgentTraceRunQueryInput = {}): AgentTraceRunQuery {
  return {
    cursor: normalizeNullableString(input.cursor),
    limit: Math.min(MAX_AGENT_TRACE_LIMIT, normalizePositiveInteger(input.limit, DEFAULT_AGENT_TRACE_LIMIT)),
    query: normalizeString(input.query),
    category: normalizeCategory(input.category),
    boardId: normalizeSelectValue(input.boardId),
    agentId: normalizeSelectValue(input.agentId),
    status: normalizeStatus(input.status)
  };
}

export function normalizeAgentTraceEntryQuery(input: AgentTraceEntryQueryInput = {}): AgentTraceEntryQuery {
  return {
    cursor: normalizeNonNegativeInteger(input.cursor),
    limit: Math.min(MAX_AGENT_TRACE_LIMIT, normalizePositiveInteger(input.limit, DEFAULT_AGENT_TRACE_LIMIT))
  };
}

function normalizePositiveInteger(value: unknown, fallback: number) {
  const numeric = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(1, Math.floor(numeric));
}

function normalizeNonNegativeInteger(value: unknown) {
  const numeric = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return Math.floor(numeric);
}

function normalizeString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeNullableString(value: unknown) {
  const normalized = normalizeString(value);
  return normalized || null;
}

function normalizeSelectValue(value: unknown) {
  return normalizeString(value) || "all";
}

function normalizeCategory(value: unknown): AgentTraceCategoryFilter {
  const normalized = normalizeString(value);
  return AGENT_TRACE_CATEGORIES.includes(normalized as AgentTraceCategory) ? (normalized as AgentTraceCategory) : "all";
}

function normalizeStatus(value: unknown): AgentTraceStatusFilter {
  const normalized = normalizeString(value);
  return AGENT_TRACE_STATUSES.includes(normalized as RunStatus) ? (normalized as RunStatus) : "all";
}
