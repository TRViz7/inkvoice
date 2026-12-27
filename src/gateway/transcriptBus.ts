import type { GatewayEvent, TranscriptEvent } from "../shared/types.js";

type TranscriptEventHandler = (event: TranscriptEvent) => void;

const subscribers = new Map<string, Set<TranscriptEventHandler>>();

export function subscribeTranscript(sessionId: string, handler: TranscriptEventHandler) {
  const handlers = subscribers.get(sessionId) ?? new Set<TranscriptEventHandler>();
  handlers.add(handler);
  subscribers.set(sessionId, handlers);

  return () => {
    handlers.delete(handler);
    if (handlers.size === 0) subscribers.delete(sessionId);
  };
}

export function transcriptSubscriberCount(sessionId: string) {
  return subscribers.get(sessionId)?.size ?? 0;
}

export function isTranscriptObserved(sessionId: string) {
  return transcriptSubscriberCount(sessionId) > 0;
}

export function publishTranscript(event: TranscriptEvent) {
  const handlers = subscribers.get(event.sessionId);
  if (!handlers) return;
  for (const handler of handlers) handler(event);
}

// Previews are ephemeral. They have no transcript sequence or replay history.
type Preview = Extract<GatewayEvent, { type: "voice.folio.preview" }>["payload"];
const previews = new Map<string, Set<(preview: Preview) => void>>();

export function subscribeFolioPreview(sessionId: string, handler: (preview: Preview) => void) {
  const handlers = previews.get(sessionId) ?? new Set<typeof handler>();
  handlers.add(handler);
  previews.set(sessionId, handlers);
  return () => {
    handlers.delete(handler);
    if (!handlers.size) previews.delete(sessionId);
  };
}

export function publishFolioPreview(preview: Preview) {
  previews.get(preview.sessionId)?.forEach(handler => handler(preview));
}

type CanvasPreview = Extract<GatewayEvent, { type: "voice.canvas.preview" }>["payload"];
const canvasPreviews = new Map<string, Set<(preview: CanvasPreview) => void>>();

export function subscribeCanvasPreview(sessionId: string, handler: (preview: CanvasPreview) => void) {
  const handlers = canvasPreviews.get(sessionId) ?? new Set<typeof handler>();
  handlers.add(handler);
  canvasPreviews.set(sessionId, handlers);
  return () => {
    handlers.delete(handler);
    if (!handlers.size) canvasPreviews.delete(sessionId);
  };
}

export function publishCanvasPreview(preview: CanvasPreview) {
  canvasPreviews.get(preview.sessionId)?.forEach((handler) => handler(preview));
}

type CanvasCommit = Extract<GatewayEvent, { type: "voice.canvas.commit" }>["payload"];
const canvasCommits = new Map<string, Set<(commit: CanvasCommit) => void>>();
const globalCanvasCommits = new Set<(commit: CanvasCommit) => void>();

export function subscribeCanvasCommit(boardId: string, handler: (commit: CanvasCommit) => void) {
  const handlers = canvasCommits.get(boardId) ?? new Set<typeof handler>();
  handlers.add(handler);
  canvasCommits.set(boardId, handlers);
  return () => {
    handlers.delete(handler);
    if (!handlers.size) canvasCommits.delete(boardId);
  };
}

export function subscribeAllCanvasCommits(handler: (commit: CanvasCommit) => void) {
  globalCanvasCommits.add(handler);
  return () => {
    globalCanvasCommits.delete(handler);
  };
}

export function publishCanvasCommit(commit: CanvasCommit) {
  canvasCommits.get(commit.boardId)?.forEach((handler) => handler(commit));
  globalCanvasCommits.forEach((handler) => handler(commit));
}
