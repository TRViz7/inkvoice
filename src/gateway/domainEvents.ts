import type {
  BackgroundEvent,
  BackgroundEventPriority,
  BackgroundEventScope,
  BackgroundEventSource,
  GatewayEvent
} from "../shared/types.js";
import type { InkVoiceStore } from "./store.js";

export type DomainEventSink = (event: GatewayEvent | { type: string; payload: unknown }) => void;

export interface DomainEventInput {
  type: DomainEventType;
  boardId: string;
  cardId?: string | null;
  assignedAgentId?: string | null;
  workerRunId?: string | null;
  mentionId?: string | null;
  approvalId?: string | null;
  sessionId?: string | null;
  turnId?: string | null;
  source: BackgroundEventSource;
  title: string;
  body?: string;
  payload?: Record<string, unknown>;
  priority?: BackgroundEventPriority;
  responseMode?: BackgroundEvent["responseMode"];
  queueStatus?: BackgroundEvent["status"];
  dedupeKey?: string | null;
}

export type DomainEventType = "user.input.requested" | "user.input.answered";

interface DomainEventPolicy {
  scope: BackgroundEventScope;
  priority?: BackgroundEventPriority;
  queue: boolean;
}

const DOMAIN_EVENT_POLICIES: Record<DomainEventType, DomainEventPolicy> = {
  "user.input.answered": { scope: "board", priority: "high", queue: true },
  "user.input.requested": { scope: "board", priority: "high", queue: true }
};

export interface DomainEventResult {
  queued: BackgroundEvent | null;
}

export function recordDomainEvent(store: InkVoiceStore, emit: DomainEventSink, input: DomainEventInput): DomainEventResult {
  const policy = DOMAIN_EVENT_POLICIES[input.type];
  const frames: Array<GatewayEvent | { type: string; payload: unknown }> = [];

  let queued: BackgroundEvent | null = null;
  if (policy.queue) {
    queued = store.enqueueBackgroundEvent({
      type: input.type,
      scope: policy.scope,
      assignedAgentId: input.assignedAgentId,
      source: input.source,
      boardId: input.boardId,
      cardId: null,
      workerRunId: null,
      mentionId: null,
      approvalId: input.approvalId ?? null,
      sessionId: input.sessionId ?? null,
      turnId: input.turnId ?? null,
      title: input.title,
      body: input.body,
      payload: input.payload,
      priority: input.priority ?? policy.priority,
      responseMode: input.responseMode,
      status: input.queueStatus,
      dedupeKey: input.dedupeKey ?? null
    });
    if (queued) {
      const kind = input.dedupeKey && queued.occurrenceCount > 1 ? "background.event.updated" : "background.event.created";
      frames.push({ type: kind, payload: queued });
    }
  }

  for (const frame of frames) emit(frame);
  return { queued };
}

export function emitBackgroundEventChanged(
  emit: DomainEventSink,
  event: BackgroundEvent | null,
  kind: "created" | "updated" = "updated"
) {
  if (!event) return null;
  emit({ type: kind === "created" ? "background.event.created" : "background.event.updated", payload: event });
  return event;
}
