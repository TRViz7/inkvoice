import type {
  ContextBoundaryReason,
  ConversationMessage,
  ConversationSession,
  ConversationTurn,
  ConversationTurnUsage,
  TranscriptEvent,
  WorkerRun
} from "../shared/types.js";
import { projectMessagesFromEvents } from "./store.js";

export const GLOBAL_VOICE_SESSION_KEY = "voice_home";

export interface VoiceContextPolicy {
  /** Max completed turns in the current segment before rolling compaction triggers (recommended 16-20). */
  maxTurnsPerSegment: number;
  /** Context utilization ratio (0..1) above which rolling compaction triggers (default 0.65). */
  maxContextRatio: number;
  /** Number of most recent turns preserved verbatim when rolling compaction runs. */
  keepRecentTurns: number;
  /** Fallback model context window size in tokens when model metadata omits it. */
  defaultContextWindow: number;
  /** Maximum characters retained in the persisted rolling summary. */
  maxSummaryChars: number;
  /** Optional IANA timezone for local calendar day boundaries (defaults to host local timezone). */
  timeZone?: string;
}

export const DEFAULT_VOICE_CONTEXT_POLICY: VoiceContextPolicy = {
  maxTurnsPerSegment: 18,
  maxContextRatio: 0.65,
  keepRecentTurns: 4,
  defaultContextWindow: 128_000,
  maxSummaryChars: 2_400
};

export type SessionBoundaryState = Pick<
  ConversationSession,
  "contextBoundarySeq" | "contextResetAt" | "contextSummary" | "contextSummaryUpdatedAt" | "contextSummaryThroughSeq"
>;

export interface SegmentTurnSnapshot {
  turnId: string;
  startSeq: number;
  endSeq: number;
  firstAt: string;
  lastAt: string;
  userText: string;
  assistantText: string;
}

export type VoiceContextBoundaryDecision =
  | { action: "none" }
  | {
      action: "cross_day";
      previousDay: string;
      currentDay: string;
      label: string;
    }
  | {
      action: "compaction";
      trigger: "turn_limit" | "context_ratio";
      turnCount: number;
      estimatedTokens: number;
      contextWindow: number;
      usageRatio: number;
      summary: string;
      summaryThroughSeq: number;
      compactedTurnCount: number;
      keptTurnCount: number;
      label: string;
    };

export interface EvaluateVoiceContextInput {
  session: SessionBoundaryState;
  events: TranscriptEvent[];
  turns?: ConversationTurn[];
  activeTurnId?: string | null;
  contextWindow?: number | null;
  now?: Date;
  policy?: Partial<VoiceContextPolicy>;
  /** Set false for non-voice text conversations that should compact when long without clearing across days. */
  allowCrossDay?: boolean;
}

export function resolveVoiceContextPolicy(overrides?: Partial<VoiceContextPolicy>): VoiceContextPolicy {
  const maxTurnsRaw = overrides?.maxTurnsPerSegment ?? DEFAULT_VOICE_CONTEXT_POLICY.maxTurnsPerSegment;
  const maxRatioRaw = overrides?.maxContextRatio ?? DEFAULT_VOICE_CONTEXT_POLICY.maxContextRatio;
  const keepRecentRaw = overrides?.keepRecentTurns ?? DEFAULT_VOICE_CONTEXT_POLICY.keepRecentTurns;
  const defaultWindowRaw = overrides?.defaultContextWindow ?? DEFAULT_VOICE_CONTEXT_POLICY.defaultContextWindow;
  const maxSummaryRaw = overrides?.maxSummaryChars ?? DEFAULT_VOICE_CONTEXT_POLICY.maxSummaryChars;

  return {
    maxTurnsPerSegment: Math.max(2, Math.trunc(maxTurnsRaw)),
    maxContextRatio: Math.min(0.95, Math.max(0.1, maxRatioRaw)),
    keepRecentTurns: Math.max(0, Math.trunc(keepRecentRaw)),
    defaultContextWindow: Math.max(1_024, Math.trunc(defaultWindowRaw)),
    maxSummaryChars: Math.max(300, Math.trunc(maxSummaryRaw)),
    timeZone: overrides?.timeZone
  };
}

export function localCalendarDayKey(dateInput: Date | string | null | undefined, timeZone?: string): string | null {
  if (!dateInput) return null;
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) return null;
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      ...(timeZone ? { timeZone } : {}),
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    });
    const parts = formatter.formatToParts(date);
    const year = parts.find((part) => part.type === "year")?.value;
    const month = parts.find((part) => part.type === "month")?.value;
    const day = parts.find((part) => part.type === "day")?.value;
    if (year && month && day) return `${year}-${month}-${day}`;
  } catch {
    // Fallback to local calendar fields below.
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function isDifferentLocalDay(previousIso: string, currentNow: Date | string, timeZone?: string): boolean {
  const prevDay = localCalendarDayKey(previousIso, timeZone);
  const currDay = localCalendarDayKey(currentNow, timeZone);
  if (!prevDay || !currDay) return false;
  return prevDay !== currDay;
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }
  return Math.ceil(cjkCount * 1.25 + otherCount / 3.5);
}

export function extractSegmentTurns(
  events: TranscriptEvent[],
  afterSeq: number,
  excludeTurnId?: string | null
): SegmentTurnSnapshot[] {
  const ordered = [...events]
    .filter((event) => event.seq > afterSeq && event.turnId !== excludeTurnId && event.type !== "context_boundary")
    .sort((a, b) => a.seq - b.seq);

  const byTurn = new Map<string, SegmentTurnSnapshot>();
  const order: string[] = [];

  for (const event of ordered) {
    let snapshot = byTurn.get(event.turnId);
    const isContentEvent =
      event.type === "user_message" ||
      event.type === "assistant_text_delta" ||
      event.type === "assistant_message_start";
    if (!isContentEvent) {
      if (snapshot) {
        snapshot.endSeq = Math.max(snapshot.endSeq, event.seq);
        if (event.createdAt > snapshot.lastAt) snapshot.lastAt = event.createdAt;
      }
      continue;
    }

    if (!snapshot) {
      snapshot = {
        turnId: event.turnId,
        startSeq: event.seq,
        endSeq: event.seq,
        firstAt: event.createdAt,
        lastAt: event.createdAt,
        userText: "",
        assistantText: ""
      };
      byTurn.set(event.turnId, snapshot);
      order.push(event.turnId);
    } else {
      snapshot.startSeq = Math.min(snapshot.startSeq, event.seq);
      snapshot.endSeq = Math.max(snapshot.endSeq, event.seq);
      if (event.createdAt < snapshot.firstAt) snapshot.firstAt = event.createdAt;
      if (event.createdAt > snapshot.lastAt) snapshot.lastAt = event.createdAt;
    }

    if (event.type === "user_message") {
      snapshot.userText = snapshot.userText ? `${snapshot.userText}\n${event.text}` : event.text;
    } else if (event.type === "assistant_text_delta") {
      snapshot.assistantText += event.delta;
    }
  }

  return order
    .map((turnId) => byTurn.get(turnId)!)
    .filter((turn) => turn.userText.trim().length > 0 || turn.assistantText.trim().length > 0);
}

export function estimateSegmentTokens(
  turns: SegmentTurnSnapshot[],
  existingSummary: string | null,
  turnsById?: Map<string, ConversationTurn>
): number {
  let heuristicTokens = existingSummary ? estimateTextTokens(existingSummary) + 32 : 0;
  for (const turn of turns) {
    heuristicTokens += estimateTextTokens(turn.userText) + estimateTextTokens(turn.assistantText) + 24;
  }

  if (!turnsById || turns.length === 0) return heuristicTokens;

  let latestUsageIndex = -1;
  let latestUsage: ConversationTurnUsage | null = null;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const usage = turnsById.get(turns[i].turnId)?.usage ?? null;
    if (usage && (usage.inputTokens > 0 || usage.totalTokens > 0)) {
      latestUsageIndex = i;
      latestUsage = usage;
      break;
    }
  }

  if (!latestUsage || latestUsageIndex < 0) return heuristicTokens;

  let reportedPlusTail = Math.max(latestUsage.inputTokens, latestUsage.totalTokens);
  for (let i = latestUsageIndex + 1; i < turns.length; i += 1) {
    reportedPlusTail += estimateTextTokens(turns[i].userText) + estimateTextTokens(turns[i].assistantText) + 24;
  }
  return Math.max(heuristicTokens, reportedPlusTail);
}

export function buildRollingCompactionSummary(input: {
  previousSummary: string | null;
  turnsToCompact: SegmentTurnSnapshot[];
  maxChars?: number;
}): string {
  const maxChars = Math.max(300, Math.trunc(input.maxChars ?? DEFAULT_VOICE_CONTEXT_POLICY.maxSummaryChars));
  const lines: string[] = [];

  if (input.previousSummary?.trim()) {
    const prevLines = input.previousSummary
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    lines.push(...prevLines);
  }

  for (const turn of input.turnsToCompact) {
    const userPart = condenseSnippet(turn.userText, 120);
    const assistantPart = condenseSnippet(turn.assistantText, 160);
    if (!userPart && !assistantPart) continue;
    if (userPart && assistantPart) {
      lines.push(`- User: ${userPart} -> Assistant: ${assistantPart}`);
    } else if (userPart) {
      lines.push(`- User: ${userPart}`);
    } else {
      lines.push(`- Assistant: ${assistantPart}`);
    }
  }

  if (!lines.length) return input.previousSummary?.trim() ?? "";

  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    const addition = line.length + (kept.length ? 1 : 0);
    if (kept.length > 0 && used + addition > maxChars) break;
    kept.unshift(line);
    used += addition;
  }

  let result = kept.join("\n");
  if (result.length > maxChars) {
    result = `${result.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  return result;
}

export function formatContextBoundaryLabel(
  reason: ContextBoundaryReason,
  options?: { currentDay?: string; compactedTurnCount?: number }
): string {
  if (reason === "cross_day") {
    return options?.currentDay
      ? `新的一天 (${options.currentDay}) · 已自动开启新上下文`
      : "新的一天 · 已自动开启新上下文";
  }
  if (reason === "compaction") {
    return options?.compactedTurnCount
      ? `已自动压缩早期 ${options.compactedTurnCount} 轮对话 · 上下文无感接力`
      : "已自动压缩早期对话 · 上下文无感接力";
  }
  return "新话题 · 已重置上下文";
}

export function evaluateVoiceContextBoundary(input: EvaluateVoiceContextInput): VoiceContextBoundaryDecision {
  const policy = resolveVoiceContextPolicy(input.policy);
  const now = input.now ?? new Date();
  const currentDay = localCalendarDayKey(now, policy.timeZone);
  const boundarySeq = input.session.contextBoundarySeq ?? 0;
  const summaryThroughSeq = input.session.contextSummaryThroughSeq ?? 0;
  const existingSummary = input.session.contextSummary?.trim() || null;

  const segmentTurns = extractSegmentTurns(input.events, boundarySeq, input.activeTurnId);
  const latestSegmentTurn = segmentTurns.at(-1) ?? null;

  // 1. Cross-day check: if enabled (voice sessions) and the previous turn in the active segment
  // (or an active rolling summary) happened on an earlier local calendar day, start a clean context for the new day.
  if (input.allowCrossDay !== false) {
    if (latestSegmentTurn && currentDay) {
      const previousDay = localCalendarDayKey(latestSegmentTurn.lastAt, policy.timeZone);
      if (previousDay && previousDay !== currentDay) {
        return {
          action: "cross_day",
          previousDay,
          currentDay,
          label: formatContextBoundaryLabel("cross_day", { currentDay })
        };
      }
    } else if (existingSummary && currentDay) {
      const summaryAnchor = input.session.contextSummaryUpdatedAt ?? input.session.contextResetAt ?? null;
      const summaryDay = localCalendarDayKey(summaryAnchor, policy.timeZone);
      if (summaryDay && summaryDay !== currentDay) {
        return {
          action: "cross_day",
          previousDay: summaryDay,
          currentDay,
          label: formatContextBoundaryLabel("cross_day", { currentDay })
        };
      }
    }
  }

  if (segmentTurns.length === 0) {
    return { action: "none" };
  }

  // 2. Same-day rolling compaction check: triggered when turn count reaches maxTurnsPerSegment
  // OR estimated/reported context token utilization reaches maxContextRatio.
  const carryoverAfterSeq = existingSummary && summaryThroughSeq > 0 ? summaryThroughSeq : boundarySeq;
  const carryoverTurns = extractSegmentTurns(input.events, carryoverAfterSeq, input.activeTurnId);
  const turnsById = input.turns ? new Map(input.turns.map((turn) => [turn.id, turn])) : undefined;
  const estimatedTokens = estimateSegmentTokens(carryoverTurns, existingSummary, turnsById);
  const contextWindow =
    typeof input.contextWindow === "number" && Number.isFinite(input.contextWindow) && input.contextWindow >= 1_024
      ? Math.trunc(input.contextWindow)
      : policy.defaultContextWindow;
  const usageRatio = estimatedTokens / contextWindow;

  const hitTurnLimit = segmentTurns.length >= policy.maxTurnsPerSegment;
  const hitContextRatio = usageRatio >= policy.maxContextRatio;

  if (!hitTurnLimit && !hitContextRatio) {
    return { action: "none" };
  }

  const keepCount =
    carryoverTurns.length <= 1
      ? 0
      : Math.min(policy.keepRecentTurns, Math.max(0, carryoverTurns.length - 1));
  const turnsToCompact = carryoverTurns.slice(0, carryoverTurns.length - keepCount);
  if (!turnsToCompact.length) {
    return { action: "none" };
  }

  const summary = buildRollingCompactionSummary({
    previousSummary: existingSummary,
    turnsToCompact,
    maxChars: policy.maxSummaryChars
  });
  const nextSummaryThroughSeq = turnsToCompact[turnsToCompact.length - 1].endSeq;

  return {
    action: "compaction",
    trigger: hitTurnLimit ? "turn_limit" : "context_ratio",
    turnCount: segmentTurns.length,
    estimatedTokens,
    contextWindow,
    usageRatio,
    summary,
    summaryThroughSeq: nextSummaryThroughSeq,
    compactedTurnCount: turnsToCompact.length,
    keptTurnCount: keepCount,
    label: formatContextBoundaryLabel("compaction", { compactedTurnCount: turnsToCompact.length })
  };
}

export type CliPreviousRunRef = {
  turnId: string | null;
  startedAt: string;
  completedAt?: string | null;
};

export function isCliWorkerRunReusableAfterBoundary(
  run: CliPreviousRunRef | null,
  runLastSeq: number,
  session: Pick<ConversationSession, "contextBoundarySeq" | "contextResetAt">
): boolean {
  if (!run) return false;
  const boundarySeq = session.contextBoundarySeq ?? 0;
  if (boundarySeq > 0) {
    if (runLastSeq > 0) return runLastSeq > boundarySeq;
    if (session.contextResetAt) return run.startedAt > session.contextResetAt;
    return false;
  }
  if (session.contextResetAt) {
    return run.startedAt > session.contextResetAt;
  }
  return true;
}

export function effectiveContextAfterSeq(session: SessionBoundaryState): number {
  const boundarySeq = session.contextBoundarySeq ?? 0;
  const summary = session.contextSummary?.trim();
  const summaryThroughSeq = session.contextSummaryThroughSeq ?? 0;
  if (summary && summaryThroughSeq > 0) {
    return summaryThroughSeq;
  }
  return boundarySeq;
}

export function buildBoundedInkVoiceContext(input: {
  session: SessionBoundaryState;
  events: TranscriptEvent[];
  activeTurnId?: string | null;
  maxMessages?: number;
}): {
  summary: string | null;
  messages: Array<{ role: "user" | "assistant"; text: string }>;
} {
  const maxMessages = input.maxMessages ?? 12;
  const summary = input.session.contextSummary?.trim() || null;
  const afterSeq = effectiveContextAfterSeq(input.session);
  const filteredEvents = input.events.filter(
    (event) => event.seq > afterSeq && event.turnId !== input.activeTurnId && event.type !== "context_boundary"
  );
  const projected = projectMessagesFromEvents(filteredEvents)
    .filter((message) => message.turnId !== input.activeTurnId)
    .slice(-maxMessages)
    .map((message) => ({ role: message.role, text: extractConversationMessageText(message) }))
    .filter((item) => item.text.trim().length > 0);

  return {
    summary,
    messages: projected
  };
}

export function buildBoundedCliHistoryContext(input: {
  session: SessionBoundaryState;
  events: TranscriptEvent[];
  activeTurnId: string;
  previousRun: CliPreviousRunRef | null;
  previousRunReusable: boolean;
  maxMessages?: number;
  maxTotalChars?: number;
  maxItemChars?: number;
}): string | null {
  const maxMessages = input.maxMessages ?? 16;
  const maxTotalChars = input.maxTotalChars ?? 8_000;
  const maxItemChars = input.maxItemChars ?? 1_200;
  const boundarySeq = input.session.contextBoundarySeq ?? 0;
  const summary = input.session.contextSummary?.trim() || null;
  const afterSeq = input.previousRunReusable ? boundarySeq : effectiveContextAfterSeq(input.session);

  const boundedEvents = input.events.filter(
    (event) => event.seq > afterSeq && event.turnId !== input.activeTurnId && event.type !== "context_boundary"
  );
  const priorMessages = projectMessagesFromEvents(boundedEvents).filter(
    (message) => message.turnId !== input.activeTurnId
  );

  let relevant: ConversationMessage[];
  if (!input.previousRunReusable || !input.previousRun) {
    relevant = priorMessages.slice(-maxMessages);
  } else {
    let lastNativeIdx = -1;
    if (input.previousRun.turnId) {
      for (let i = priorMessages.length - 1; i >= 0; i -= 1) {
        if (priorMessages[i].turnId === input.previousRun.turnId) {
          lastNativeIdx = i;
          break;
        }
      }
    }
    if (lastNativeIdx >= 0) {
      relevant = priorMessages.slice(lastNativeIdx + 1).slice(-maxMessages);
    } else {
      const cutoff = input.previousRun.completedAt ?? input.previousRun.startedAt;
      relevant = priorMessages
        .filter((message) => message.turnId !== input.previousRun!.turnId && message.createdAt > cutoff)
        .slice(-maxMessages);
    }
    if (!relevant.length) return null;
  }

  const formatted: string[] = [];
  let usedChars = 0;
  for (let i = relevant.length - 1; i >= 0; i -= 1) {
    const msg = relevant[i];
    const rawText = extractConversationMessageText(msg);
    if (!rawText) continue;
    const text = rawText.length > maxItemChars ? `${rawText.slice(0, maxItemChars)}…` : rawText;
    const line = `${msg.role === "user" ? "User" : "Assistant"}: ${text}`;
    if (formatted.length > 0 && usedChars + line.length > maxTotalChars) break;
    formatted.unshift(line);
    usedChars += line.length;
  }

  const includeSummary = !input.previousRunReusable && Boolean(summary);
  if (!includeSummary && !formatted.length) return null;

  const sections: string[] = [];
  if (includeSummary && summary) {
    sections.push(`Summary of earlier turns in this conversation (compacted for continuity):\n${summary}`);
  }
  if (formatted.length) {
    sections.push(
      [
        includeSummary
          ? "Most recent turns after the compacted summary (continue seamlessly):"
          : "Conversation history from earlier turns in this session (including turns handled by other runtimes; use this for continuity):",
        ...formatted
      ].join("\n\n")
    );
  }
  return sections.join("\n\n");
}

export function extractConversationMessageText(message: ConversationMessage): string {
  return message.parts
    .map((part) => {
      if (part.type === "text" || part.type === "reasoning_summary") return part.text;
      if (part.type === "card_update") return `${part.title}: ${part.body}`;
      if (part.type === "worker_event") return `${part.item.title}${part.item.detail ? `: ${part.item.detail}` : ""}`;
      if (part.type === "error") return part.message;
      return "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

function condenseSnippet(raw: string, maxLen: number): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized;
}
