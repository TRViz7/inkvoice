import type { WorkerEventItem } from "./types.js";

const SILENT_RUNTIME_STATUS_TITLES = new Set([
  "usermessage",
  "user_message",
  "codex thread ready",
  "codex turn started",
  "codex turn completed",
  "turn started",
  "turn completed",
  "codex runtime attached",
  "agy runtime attached",
  "pi runtime attached",
  "pi runtime started",
  "pi runtime settled",
  "pi compaction started",
  "pi compaction completed",
  "pi retry started",
  "pi retry completed",
  "codex approval mode updated",
  "agy approval mode updated",
  "warning",
  "configwarning"
]);

function hasToolCallIdentity(item: WorkerEventItem): boolean {
  const metadata = item.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  return Boolean(
    (typeof metadata.toolCallId === "string" && metadata.toolCallId.trim()) ||
    (typeof metadata.tool_call_id === "string" && metadata.tool_call_id.trim()) ||
    (typeof metadata.callId === "string" && metadata.callId.trim()) ||
    (typeof metadata.call_id === "string" && metadata.call_id.trim())
  );
}

/**
 * Identifies internal CLI runtime lifecycle / attach / mode-sync status events that
 * should stay completely silent in the user-facing conversation stream (never rendered
 * as fake tool calls). Failed events and real tool calls with toolCallId are preserved.
 */
export function isSilentConversationRuntimeStatusItem(item: WorkerEventItem): boolean {
  if (item.kind !== "status") return false;
  if (item.status === "failed") return false;
  if (hasToolCallIdentity(item)) return false;
  const normalizedTitle = item.title.trim().toLowerCase();
  if (!normalizedTitle) return false;
  return SILENT_RUNTIME_STATUS_TITLES.has(normalizedTitle);
}
