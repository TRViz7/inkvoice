import type { ApprovalRequest, BackgroundEvent, WorkerWatch } from "../shared/types.js";
import { type Locale, t } from "./i18n.js";

export type VoiceProactiveNotificationKind = "approval" | "user_input" | "worker_watch";
export type VoiceProactiveNotificationDelivery = "speech" | "model_turn";

export interface VoiceProactiveNotification {
  id: string;
  kind: VoiceProactiveNotificationKind;
  delivery: VoiceProactiveNotificationDelivery;
  text: string;
  expectsCommand: boolean;
  boardId: string | null;
  sourceUpdatedAt: string;
  approvalId?: string;
  backgroundEventId?: string | null;
  workerWatchId?: string;
  sessionId?: string | null;
  turnId?: string | null;
}

export function buildVoiceProactiveNotifications(input: {
  locale: Locale;
  boardId: string | null;
  pendingApprovals: ApprovalRequest[];
  backgroundEvents: BackgroundEvent[];
  workerWatches: WorkerWatch[];
}) {
  const notifications: VoiceProactiveNotification[] = [];
  const boardId = input.boardId;
  for (const approval of input.pendingApprovals) {
    if (approval.status !== "pending") continue;
    if (boardId && approval.boardId !== boardId) continue;
    notifications.push({
      id: `approval:${approval.id}`,
      kind: "approval",
      delivery: "speech",
      text: approvalPromptText(input.locale, approval),
      expectsCommand: true,
      boardId: approval.boardId,
      sourceUpdatedAt: approval.createdAt,
      approvalId: approval.id,
      sessionId: approval.sessionId,
      turnId: approval.turnId
    });
  }

  for (const event of input.backgroundEvents) {
    if (boardId && event.boardId !== boardId) continue;
    if (event.status === "awaiting_user" && event.type === "user.input.requested") {
      notifications.push({
        id: `background:${event.id}:user_input`,
        kind: "user_input",
        delivery: "speech",
        text: userInputPromptText(input.locale, event),
        expectsCommand: false,
        boardId: event.boardId,
        sourceUpdatedAt: event.updatedAt,
        backgroundEventId: event.id,
        sessionId: event.sessionId,
        turnId: event.turnId
      });
    }
  }

  for (const watch of input.workerWatches) {
    if (boardId && watch.boardId !== boardId) continue;
    if (watch.status !== "notified") continue;
    const backgroundEvent = watch.terminalEventId
      ? input.backgroundEvents.find((event) => event.id === watch.terminalEventId) ?? null
      : input.backgroundEvents.find((event) => event.workerRunId === watch.workerRunId && (event.type === "worker.completed" || event.type === "worker.failed")) ?? null;
    notifications.push({
      id: `worker-watch:${watch.id}`,
      kind: "worker_watch",
      delivery: "model_turn",
      text: "",
      expectsCommand: true,
      boardId: watch.boardId,
      sourceUpdatedAt: watch.updatedAt,
      workerWatchId: watch.id,
      backgroundEventId: backgroundEvent?.id ?? null,
      sessionId: watch.sessionId,
      turnId: watch.createdTurnId
    });
  }

  const priority: Record<VoiceProactiveNotificationKind, number> = {
    approval: 0,
    user_input: 1,
    worker_watch: 2
  };

  return notifications.sort((left, right) => {
    const byPriority = priority[left.kind] - priority[right.kind];
    if (byPriority) return byPriority;
    return right.sourceUpdatedAt.localeCompare(left.sourceUpdatedAt);
  });
}

function approvalPromptText(locale: Locale, approval: ApprovalRequest) {
  const body = approval.body.trim();
  const prompt = t(locale, "voiceProactiveApproval").replace("{title}", approval.title);
  return body ? `${prompt} ${body}` : prompt;
}

function userInputPromptText(locale: Locale, event: BackgroundEvent) {
  const body = event.body.trim();
  const prompt = t(locale, "voiceProactiveQuestion").replace("{title}", event.title);
  return body ? `${prompt} ${body}` : prompt;
}

/**
 * Suppresses duplicate proactive TTS for a `user.input.requested` event when it originated
 * from the active voice session's current turn and the assistant's reply for that turn has
 * already been spoken (keeping UI question cards and voice reply waiting intact).
 */
export function shouldSuppressDuplicateAskUserSpeech(
  notification: Pick<VoiceProactiveNotification, "kind" | "sessionId" | "turnId">,
  context: {
    sessionId: string | null;
    spokenTurnIds: ReadonlySet<string>;
  }
): boolean {
  if (notification.kind !== "user_input") return false;
  if (!context.sessionId || !notification.sessionId || notification.sessionId !== context.sessionId) return false;
  if (!notification.turnId) return false;
  return context.spokenTurnIds.has(notification.turnId);
}
