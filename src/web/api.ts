// Standalone InkVoice web API client
import type {
  ApprovalRequest,
  Board,
  BootstrapPayload,
  ConversationApprovalMode,
  ConversationSession,
  CreateBoardInput,
  EditableInkVoiceConfig,
  UpdateBoardInput
} from "../shared/types.js";
import { createInkVoiceApi } from "./sdkApi.js";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(path, { ...init, headers });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new Error(body.message ?? body.error ?? `HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
}

const baseApi = createInkVoiceApi();

export const api = {
  ...baseApi,
  login(input: { username: string; password: string }) {
    return request<{ ok: boolean; disabled?: boolean }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify(input)
    });
  },
  bootstrap(boardId?: string) {
    const params = new URLSearchParams();
    if (boardId) params.set("boardId", boardId);
    const search = params.toString() ? `?${params.toString()}` : "";
    return request<BootstrapPayload>(`/api/bootstrap${search}`);
  },
  boards() {
    return request<Board[]>("/api/boards");
  },
  createBoard(input: CreateBoardInput) {
    return request<Board>("/api/boards", {
      method: "POST",
      body: JSON.stringify(input)
    });
  },
  updateBoard(boardId: string, input: UpdateBoardInput) {
    return request<Board>(`/api/boards/${encodeURIComponent(boardId)}`, {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  },
  modelConfig() {
    return request<EditableInkVoiceConfig>("/api/settings/models");
  },
  updateModelConfig(input: EditableInkVoiceConfig) {
    return request<EditableInkVoiceConfig>("/api/settings/models", {
      method: "PUT",
      body: JSON.stringify(input)
    });
  },
  pendingApprovals(boardId?: string) {
    const query = boardId ? `?boardId=${encodeURIComponent(boardId)}` : "";
    return request<ApprovalRequest[]>(`/api/approvals${query}`);
  },
  updateSessionApprovalMode(sessionId: string, approvalMode: ConversationApprovalMode) {
    return request<ConversationSession>(`/api/sessions/${encodeURIComponent(sessionId)}/approval-mode`, {
      method: "PATCH",
      body: JSON.stringify({ approvalMode })
    });
  }
};
