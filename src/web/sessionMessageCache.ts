import type { InfiniteData, QueryClient, QueryKey } from "@tanstack/react-query";
import type {
  ApprovalRequest,
  ConversationMessage,
  ConversationTurn,
  GatewayEvent,
  MessagePart,
  SessionMessagesPayload,
  SubmitMessageResult,
  TranscriptEvent
} from "../shared/types.js";

export type SessionMessagesInfiniteData = InfiniteData<SessionMessagesPayload, unknown>;
type QuerySnapshot<T> = Array<[QueryKey, T | undefined]>;

export function optimisticallyResolveApprovalInSessionCaches(
  queryClient: QueryClient,
  approvalId: string,
  decision: "approve" | "deny"
) {
  const sessionMessagesSnapshot = queryClient.getQueriesData<SessionMessagesPayload>({ queryKey: ["sessionMessages"] });
  const cardSessionMessagesSnapshot = queryClient.getQueriesData<SessionMessagesInfiniteData>({ queryKey: ["cardSessionMessages"] });
  const eventCenterSessionSnapshot = queryClient.getQueriesData<SessionMessagesInfiniteData>({ queryKey: ["eventCenterSession"] });
  const pendingApprovalsSnapshot = queryClient.getQueriesData<ApprovalRequest[]>({ queryKey: ["pendingApprovals"] });

  queryClient.setQueriesData<SessionMessagesPayload>({ queryKey: ["sessionMessages"] }, (current) => applyOptimisticApprovalDecision(current, approvalId, decision));
  queryClient.setQueriesData<SessionMessagesInfiniteData>({ queryKey: ["cardSessionMessages"] }, (current) =>
    applyOptimisticApprovalDecisionToInfiniteData(current, approvalId, decision)
  );
  queryClient.setQueriesData<SessionMessagesInfiniteData>({ queryKey: ["eventCenterSession"] }, (current) =>
    applyOptimisticApprovalDecisionToInfiniteData(current, approvalId, decision)
  );
  queryClient.setQueriesData<ApprovalRequest[]>({ queryKey: ["pendingApprovals"] }, (current) => removePendingApproval(current, approvalId));

  return () => {
    restoreQuerySnapshot(queryClient, sessionMessagesSnapshot);
    restoreQuerySnapshot(queryClient, cardSessionMessagesSnapshot);
    restoreQuerySnapshot(queryClient, eventCenterSessionSnapshot);
    restoreQuerySnapshot(queryClient, pendingApprovalsSnapshot);
  };
}

export function applyApprovalToPendingApprovals(current: ApprovalRequest[] | undefined, approval: ApprovalRequest): ApprovalRequest[] | undefined {
  if (!current) return approval.status === "pending" ? [approval] : current;
  if (approval.status !== "pending") return removePendingApproval(current, approval.id);
  const next = current.some((item) => item.id === approval.id)
    ? current.map((item) => (item.id === approval.id ? approval : item))
    : [approval, ...current];
  return next.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export function applySessionEvent(current: SessionMessagesPayload | undefined, event: GatewayEvent): SessionMessagesPayload | undefined {
  if (!current) return current;

  switch (event.type) {
    case "conversation.session.deleted":
      return event.payload.id === current.session.id ? undefined : current;
    case "conversation.session.updated":
      return event.payload.id === current.session.id ? { ...current, session: event.payload } : current;
    case "turn.created":
    case "turn.updated":
    case "turn.completed":
      if (event.payload.sessionId !== current.session.id) return current;
      return {
        ...current,
        turns: upsertTurn(current.turns, event.payload),
        activeTurn: isActiveTurnStatus(event.payload.status)
          ? event.payload
          : current.activeTurn?.id === event.payload.id
            ? null
            : current.activeTurn
      };
    case "transcript.event":
      if (event.payload.sessionId !== current.session.id || event.payload.seq <= current.latestSeq) return current;
      return {
        ...current,
        messages: applyTranscriptEventToMessages(current.messages, event.payload),
        latestSeq: event.payload.seq
      };
    case "approval.created":
    case "approval.updated":
      if (event.payload.sessionId !== current.session.id) return current;
      return { ...current, approvalRequests: upsertApproval(current.approvalRequests, event.payload) };
    default:
      return current;
  }
}

export function applySessionEventToInfiniteData<TPageParam>(
  current: InfiniteData<SessionMessagesPayload, TPageParam> | undefined,
  event: GatewayEvent
): InfiniteData<SessionMessagesPayload, TPageParam> | undefined {
  if (!current?.pages.length) return current;
  const latestPage = applySessionEvent(current.pages[0], event);
  if (latestPage === current.pages[0]) return current;
  if (!latestPage) return undefined;
  return { ...current, pages: [latestPage, ...current.pages.slice(1)] };
}

export function applyOptimisticApprovalDecision(
  current: SessionMessagesPayload | undefined,
  approvalId: string,
  decision: "approve" | "deny"
): SessionMessagesPayload | undefined {
  if (!current) return current;

  const status: ApprovalRequest["status"] = decision === "approve" ? "approved" : "denied";
  const resolvedAt = new Date().toISOString();
  let changed = false;
  const approvalRequests = current.approvalRequests.map((approval) => {
    if (approval.id !== approvalId || approval.status !== "pending") return approval;
    changed = true;
    return { ...approval, status, resolvedAt: approval.resolvedAt ?? resolvedAt };
  });
  const messages = current.messages.map((message) => {
    let messageChanged = false;
    const parts = message.parts.map((part) => {
      if (part.type !== "approval" || part.approvalId !== approvalId || part.status !== "pending") return part;
      messageChanged = true;
      return { ...part, status };
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...message, parts, updatedAt: message.updatedAt > resolvedAt ? message.updatedAt : resolvedAt };
  });

  return changed ? { ...current, approvalRequests, messages } : current;
}

export function applyOptimisticApprovalDecisionToInfiniteData<TPageParam>(
  current: InfiniteData<SessionMessagesPayload, TPageParam> | undefined,
  approvalId: string,
  decision: "approve" | "deny"
): InfiniteData<SessionMessagesPayload, TPageParam> | undefined {
  if (!current?.pages.length) return current;
  const latestPage = applyOptimisticApprovalDecision(current.pages[0], approvalId, decision);
  if (latestPage === current.pages[0]) return current;
  if (!latestPage) return undefined;
  return { ...current, pages: [latestPage, ...current.pages.slice(1)] };
}

function restoreQuerySnapshot<T>(queryClient: QueryClient, snapshot: QuerySnapshot<T>) {
  for (const [queryKey, data] of snapshot) queryClient.setQueryData(queryKey, data);
}

function removePendingApproval(current: ApprovalRequest[] | undefined, approvalId: string): ApprovalRequest[] | undefined {
  return current?.filter((approval) => approval.id !== approvalId);
}

export function mergeSessionMessagesFromSubmit(current: SessionMessagesPayload | undefined, result: SubmitMessageResult): SessionMessagesPayload {
  const seeded = sessionMessagesFromSubmit(result);
  if (!current || current.session.id !== result.session.id) return seeded;

  return {
    ...current,
    session: result.session,
    turns: upsertTurn(current.turns, result.turn),
    activeTurn: isActiveTurnStatus(result.turn.status)
      ? result.turn
      : current.activeTurn?.id === result.turn.id
        ? null
        : current.activeTurn,
    messages: mergeConversationMessages(current.messages, result.messages),
    approvalRequests: current.approvalRequests,
    latestSeq: current.latestSeq,
    oldestSeq: current.oldestSeq,
    hasMoreBefore: current.hasMoreBefore
  };
}

export function mergeSessionMessagesFromHistory(current: SessionMessagesPayload | undefined, incoming: SessionMessagesPayload): SessionMessagesPayload {
  if (!current || current.session.id !== incoming.session.id) return incoming;
  return {
    ...current,
    session: incoming.session,
    turns: mergeConversationTurns(incoming.turns, current.turns),
    activeTurn: incoming.activeTurn ?? current.activeTurn,
    messages: mergeConversationMessages(incoming.messages, current.messages),
    approvalRequests: mergeApprovals(incoming.approvalRequests, current.approvalRequests),
    latestSeq: Math.max(current.latestSeq, incoming.latestSeq),
    oldestSeq: incoming.oldestSeq || current.oldestSeq,
    hasMoreBefore: incoming.hasMoreBefore
  };
}

function isActiveTurnStatus(status: ConversationTurn["status"]) {
  return status === "queued" || status === "running" || status === "awaiting_approval";
}

function upsertTurn(turns: ConversationTurn[], turn: ConversationTurn) {
  const next = turns.some((item) => item.id === turn.id) ? turns.map((item) => (item.id === turn.id ? turn : item)) : [turn, ...turns];
  return next.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
}

function upsertApproval(approvals: ApprovalRequest[], approval: ApprovalRequest) {
  const next = approvals.some((item) => item.id === approval.id)
    ? approvals.map((item) => (item.id === approval.id ? approval : item))
    : [approval, ...approvals];
  return next.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

function applyTranscriptEventToMessages(messages: ConversationMessage[], event: TranscriptEvent): ConversationMessage[] {
  if (event.type === "context_boundary") {
    if (messages.some((message) => message.id === event.id)) return messages;
    return insertConversationMessage(messages, {
      id: event.id,
      sessionId: event.sessionId,
      boardId: event.boardId,
      turnId: event.turnId,
      agentId: null,
      role: "assistant",
      status: "complete",
      parts: [{ type: "context_boundary", reason: event.reason, label: event.label, summary: event.summary ?? null }],
      createdAt: event.createdAt,
      updatedAt: event.createdAt
    });
  }

  if (event.type === "user_message") {
    if (messages.some((message) => message.id === event.id)) return messages;
    return insertConversationMessage(messages, {
      id: event.id,
      sessionId: event.sessionId,
      boardId: event.boardId,
      turnId: event.turnId,
      agentId: null,
      role: "user",
      status: "complete",
      parts: [{ type: "text", text: event.text }],
      references: event.refs ?? [],
      createdAt: event.createdAt,
      updatedAt: event.createdAt
    });
  }

  if (event.type === "assistant_message_start") {
    if (messages.some((message) => message.id === event.messageId)) return messages;
    return insertConversationMessage(messages, {
      id: event.messageId,
      sessionId: event.sessionId,
      boardId: event.boardId,
      turnId: event.turnId,
      agentId: event.agentId,
      role: "assistant",
      status: "streaming",
      parts: [],
      createdAt: event.createdAt,
      updatedAt: event.createdAt
    });
  }

  const assistantId = "messageId" in event && typeof event.messageId === "string" ? event.messageId : null;
  const index = assistantId
    ? messages.findIndex((message) => message.id === assistantId)
    : findLatestAssistantMessageIndex(messages, event.turnId);
  if (index < 0) return messages;

  const next = messages.slice();
  const current = next[index];
  const assistant: ConversationMessage = { ...current, parts: current.parts.map((part) => ({ ...part }) as MessagePart), updatedAt: event.createdAt };
  next[index] = assistant;

  switch (event.type) {
    case "assistant_text_delta": {
      const last = assistant.parts.at(-1);
      if (last?.type === "text") last.text += event.delta;
      else assistant.parts.push({ type: "text", text: event.delta });
      break;
    }
    case "assistant_message_done":
      assistant.status = "complete";
      break;
    case "reasoning_summary":
      assistant.parts.push({ type: "reasoning_summary", text: event.text });
      break;
    case "reasoning_summary_delta": {
      const last = assistant.parts.at(-1);
      if (last?.type === "reasoning_summary" && last.streaming) last.text += event.delta;
      else assistant.parts.push({ type: "reasoning_summary", text: event.delta, streaming: true });
      break;
    }
    case "reasoning_summary_done": {
      const last = assistant.parts.at(-1);
      if (last?.type === "reasoning_summary" && last.streaming) delete last.streaming;
      break;
    }
    case "tool_call_start":
      assistant.parts.push({ type: "tool_call", toolCallId: event.toolCallId, name: event.name, input: event.input, status: "pending" });
      break;
    case "tool_call_done":
      assistant.parts = assistant.parts.map((part): MessagePart =>
        part.type === "tool_call" && part.toolCallId === event.toolCallId ? { ...part, status: "success" } : part
      );
      assistant.parts.push({ type: "tool_result", toolCallId: event.toolCallId, output: event.output, error: null });
      break;
    case "tool_call_failed":
      assistant.parts = assistant.parts.map((part): MessagePart =>
        part.type === "tool_call" && part.toolCallId === event.toolCallId ? { ...part, status: "failed" } : part
      );
      assistant.parts.push({ type: "tool_result", toolCallId: event.toolCallId, output: null, error: event.error });
      break;
    case "approval_requested":
      assistant.parts.push({
        type: "approval",
        approvalId: event.approvalId,
        toolCallId: event.toolCallId,
        title: event.title,
        body: event.body,
        status: "pending",
        payload: event.payload
      });
      break;
    case "approval_resolved":
      assistant.parts = assistant.parts.map((part): MessagePart =>
        part.type === "approval" && part.approvalId === event.approvalId
          ? { ...part, status: event.decision === "approve" ? "approved" : event.decision === "deny" ? "denied" : event.decision }
          : part
      );
      break;
    case "card_event":
      assistant.parts.push({ type: "card_update", eventType: event.eventType, cardId: event.cardId, title: event.title, body: event.body, payload: event.payload });
      break;
    case "worker_run_event":
      assistant.parts.push({ type: "worker_event", workerRunId: event.workerRunId, item: event.item });
      break;
    case "worker_run_failed": {
      const lastPart = assistant.parts.at(-1);
      if (!(lastPart?.type === "error" && lastPart.message === event.error)) {
        assistant.parts.push({ type: "error", message: event.error });
      }
      break;
    }
    case "turn_failed": {
      assistant.status = event.error === "Turn cancelled." ? "complete" : "failed";
      const lastPart = assistant.parts.at(-1);
      if (!(lastPart?.type === "error" && lastPart.message === event.error)) {
        assistant.parts.push({ type: "error", message: event.error });
      }
      break;
    }
    case "turn_done":
    case "tool_call_delta":
    case "worker_run_start":
    case "worker_run_done":
      break;
  }

  return next;
}

function findLatestAssistantMessageIndex(messages: ConversationMessage[], turnId: string) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.turnId === turnId && message.role === "assistant") return index;
  }
  return -1;
}

function insertConversationMessage(messages: ConversationMessage[], message: ConversationMessage) {
  const next = messages.slice();
  const index = next.findIndex((item) => item.createdAt > message.createdAt);
  if (index < 0) {
    next.push(message);
  } else {
    next.splice(index, 0, message);
  }
  return next;
}

function sessionMessagesFromSubmit(result: SubmitMessageResult): SessionMessagesPayload {
  return {
    session: result.session,
    turns: [result.turn],
    activeTurn: isActiveTurnStatus(result.turn.status) ? result.turn : null,
    messages: result.messages,
    approvalRequests: [],
    latestSeq: 0,
    oldestSeq: 0,
    hasMoreBefore: false
  };
}

function mergeConversationMessages(current: ConversationMessage[], incoming: ConversationMessage[]) {
  const next = current.slice();
  const indexById = new Map(next.map((message, index) => [message.id, index]));

  for (const message of incoming) {
    const existingIndex = indexById.get(message.id);
    if (existingIndex === undefined) {
      indexById.set(message.id, next.length);
      next.push(message);
      continue;
    }
    next[existingIndex] = fresherConversationMessage(next[existingIndex], message);
  }

  return next;
}

function mergeConversationTurns(...groups: ConversationTurn[][]) {
  const byId = new Map<string, ConversationTurn>();
  for (const group of groups) {
    for (const turn of group) byId.set(turn.id, fresherTurn(byId.get(turn.id), turn));
  }
  return Array.from(byId.values()).sort((left, right) => right.startedAt.localeCompare(left.startedAt));
}

function fresherTurn(current: ConversationTurn | undefined, incoming: ConversationTurn) {
  if (!current) return incoming;
  if ((incoming.completedAt ?? incoming.startedAt) >= (current.completedAt ?? current.startedAt)) return incoming;
  return current;
}

function mergeApprovals(...groups: ApprovalRequest[][]) {
  const byId = new Map<string, ApprovalRequest>();
  for (const group of groups) {
    for (const approval of group) byId.set(approval.id, approval);
  }
  return Array.from(byId.values()).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

function fresherConversationMessage(current: ConversationMessage, incoming: ConversationMessage) {
  if (incoming.updatedAt > current.updatedAt) return incoming;
  if (incoming.updatedAt < current.updatedAt) return current;
  return incoming.parts.length > current.parts.length ? incoming : current;
}
