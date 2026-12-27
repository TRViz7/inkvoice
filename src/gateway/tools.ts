import type {
  AgentToolCall,
  AgentToolRequest,
  ApprovalRequest,
  ConversationTurn,
  GatewayEvent,
  InkVoiceToolName,
  TranscriptEvent,
  TranscriptEventInput
} from "../shared/types.js";
import { isMandatoryApprovalTool, MAIN_AGENT_ONLY_TOOL_IDS, toolListIncludes } from "../shared/tools.js";
import { assertCompleteInk, normalizeInk, withInkBrushes } from "../shared/voiceInk.js";
import {
  summarizeLayerStrokes,
  validateBoardOp,
  validateDiagramOp,
  validateDrawOp,
  validateEditOp
} from "../shared/canvasV2/index.js";
import { commitCanvasToolOp, readBoardCanvasState } from "./canvasStore.js";
import { publishCanvasCommit } from "./transcriptBus.js";
import { inspectDrawing, needsInkReview } from "../shared/inkDiagnostics.js";
import { normalizeVoiceFolioPayload, voiceFolioArguments } from "../shared/voiceFolio.js";
import { normalizeUserQuestionOptions } from "../shared/userQuestions.js";
import { promptSystemText } from "./prompts/index.js";
import { runAgyWebSearch } from "./agyResearch.js";
import { recordDomainEvent } from "./domainEvents.js";
import type { InkVoiceStore } from "./store.js";

export type ToolEventSink = (event: GatewayEvent | { type: string; payload: unknown }) => void;
export type TranscriptAppender = (event: TranscriptEventInput) => TranscriptEvent;

export interface ToolExecutionContext {
  approvalPayload?: Record<string, unknown>;
  turnId: string;
  agentId?: string | null;
  skipApproval?: boolean;
  alreadyApproved?: boolean;
  pendingToolCallId?: string;
  suppressToolTranscript?: boolean;
  additionalToolIds?: InkVoiceToolName[];
}

export interface ToolExecutionResult {
  toolCall: AgentToolCall;
  output: Record<string, unknown> | null;
  card: null;
  evidence: null;
  comment: null;
  mention: null;
  workerRun: null;
  approval: ApprovalRequest | null;
}

const KNOWN_TOOLS: InkVoiceToolName[] = [
  "board.list_boards",
  "board.get_board",
  "agent.ask_user",
  "research.web_search",
  "folio.present",
  "canvas.draw",
  "canvas.diagram",
  "canvas.edit",
  "canvas.board"
];

function nowIso() {
  return new Date().toISOString();
}

function asString(value: unknown, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function asOptionalString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function asNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown) {
  return value === true || value === "true" || value === "yes" || value === "1";
}


function cardIdFrom(request: AgentToolRequest) {
  return request.cardId ?? asOptionalString(request.input.cardId);
}

function assertKnownTool(name: string): asserts name is InkVoiceToolName {
  if (!KNOWN_TOOLS.includes(name as InkVoiceToolName)) throw new Error(`Unknown tool: ${name}`);
}

function ensureAgentCanUseTool(
  store: InkVoiceStore,
  boardId: string,
  agentId: string | null | undefined,
  name: InkVoiceToolName,
  additionalToolIds: InkVoiceToolName[] = []
) {
  if (MAIN_AGENT_ONLY_TOOL_IDS.has(name)) {
    if (!agentId) throw new Error(`${name} can only be used by the main agent.`);
    const agent = store.getAgent(agentId);
    if (!agent) throw new Error("Agent not found.");
    if (!agent.isProductMain) throw new Error(`${name} can only be used by the main agent.`);
    if (!toolListIncludes(agent.toolIds, name) && !toolListIncludes(additionalToolIds, name)) throw new Error(`${agent.name} cannot use ${name}.`);
    return;
  }
  if (!agentId) return;
  const agent = store.getAgent(agentId);
  if (!agent) throw new Error("Agent not found.");
  if (agent.boardId && agent.boardId !== boardId) throw new Error("Agent is not scoped to this board.");
  if (!toolListIncludes(agent.toolIds, name) && !toolListIncludes(additionalToolIds, name)) throw new Error(`${agent.name} cannot use ${name}.`);
}

export function requiresToolApproval(store: InkVoiceStore, agentId: string | null | undefined, name: InkVoiceToolName) {
  if (isMandatoryApprovalTool(name)) return true;
  const agent = agentId ? store.getAgent(agentId) : null;
  return Boolean(agent && toolListIncludes(agent.permissions.approvalRequiredTools, name));
}

function trimToolString(value: string, limit: number) {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}... [truncated ${value.length - limit} char(s)]`;
}

export function canRequestMandatoryApproval(_store: InkVoiceStore, _turn: ConversationTurn, _request: AgentToolRequest): boolean {
  return true;
}

export async function executeToolRequest(
  store: InkVoiceStore,
  request: AgentToolRequest,
  context: ToolExecutionContext,
  emit: ToolEventSink,
  appendTranscript: TranscriptAppender
): Promise<ToolExecutionResult> {
  assertKnownTool(request.name);
  const turn = store.getTurn(context.turnId);
  if (!turn) throw new Error("Tool calls require a valid turnId.");
  if (turn.status !== "running") throw new Error(`Cannot execute tools while turn is ${turn.status}.`);
  const agentId = context.agentId ?? turn.agentId;
  ensureAgentCanUseTool(store, turn.boardId, agentId, request.name, context.additionalToolIds);

  const pending = context.pendingToolCallId
    ? store.getToolCall(context.pendingToolCallId)
    : store.startToolCall({
        sessionId: turn.sessionId,
        turnId: turn.id,
        boardId: turn.boardId,
        cardId: null,
        agentId,
        name: request.name,
        toolInput: request.input
      });
  if (!pending) throw new Error("Tool call could not be started.");
  if (pending.turnId !== turn.id || pending.name !== request.name) throw new Error("Pending tool call does not match this request.");
  if (pending.status !== "pending") throw new Error(`Cannot execute tool call while it is ${pending.status}.`);

  if (!context.pendingToolCallId && !context.suppressToolTranscript) {
    appendTranscript({
      type: "tool_call_start",
      sessionId: turn.sessionId,
      turnId: turn.id,
      boardId: turn.boardId,
      toolCallId: pending.id,
      name: pending.name,
      input: pending.input
    });
  }

  const turnSession = store.getSession(turn.sessionId);
  const isForegroundMainSession = turnSession?.purpose !== "background_event";
  const allowFullTrustSkip = Boolean(context.skipApproval && isForegroundMainSession);
  const mustApprove = isMandatoryApprovalTool(request.name)
    ? (!context.alreadyApproved && !allowFullTrustSkip)
    : (!context.skipApproval && !context.alreadyApproved && requiresToolApproval(store, agentId, request.name));

  if (mustApprove) {
    const approval = store.createApprovalRequest({
      sessionId: turn.sessionId,
      turnId: turn.id,
      boardId: turn.boardId,
      agentId,
      toolCallId: pending.id,
      title: `Approve ${request.name}`,
      body: formatToolApprovalBody(store, request.name, request.input),
      payload: { ...context.approvalPayload, toolName: request.name, input: request.input, cardId: null },
      expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24).toISOString()
    });
    if (!approval) throw new Error("Approval request could not be created.");
    const enrichedApproval = store.enrichApprovals([approval])[0] ?? approval;
    const updatedTurn = store.transitionTurn(turn.id, "awaiting_approval");
    if (updatedTurn) emit({ type: "turn.updated", payload: updatedTurn });
    emit({ type: "approval.created", payload: enrichedApproval });
    appendTranscript({
      type: "approval_requested",
      sessionId: turn.sessionId,
      turnId: turn.id,
      boardId: turn.boardId,
      approvalId: approval.id,
      toolCallId: pending.id,
      title: approval.title,
      body: approval.body,
      payload: approval.payload
    });
    return emptyResult(pending, { approval });
  }

  return executePendingToolCall(store, pending, emit, appendTranscript, context.suppressToolTranscript);
}

export async function executeApprovedToolCall(
  store: InkVoiceStore,
  approval: ApprovalRequest,
  emit: ToolEventSink,
  appendTranscript: TranscriptAppender
) {
  const toolCall = store.getToolCall(approval.toolCallId);
  if (!toolCall) throw new Error("Approved tool call was not found.");
  if (toolCall.status !== "pending") return emptyResult(toolCall, { approval });
  return executePendingToolCall(store, toolCall, emit, appendTranscript);
}

async function executePendingToolCall(
  store: InkVoiceStore,
  pending: AgentToolCall,
  emit: ToolEventSink,
  appendTranscript: TranscriptAppender,
  suppressToolTranscript = false
): Promise<ToolExecutionResult> {
  try {
    const result = await applyToolMutation(store, pending, emit, appendTranscript);
    const completed = store.completeToolCall(pending.id, result.output, null) ?? pending;
    emit({ type: "tool.completed", payload: completed });
    if (!suppressToolTranscript) {
      appendTranscript({
        type: "tool_call_done",
        sessionId: pending.sessionId,
        turnId: pending.turnId,
        boardId: pending.boardId,
        toolCallId: pending.id,
        output: result.output
      });
    }
    return {
      toolCall: completed,
      output: result.output,
      card: null,
      evidence: null,
      comment: null,
      mention: null,
      workerRun: null,
      approval: null
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Tool failed.";
    const failed = store.completeToolCall(pending.id, null, message) ?? pending;
    emit({ type: "tool.completed", payload: failed });
    if (!suppressToolTranscript) {
      appendTranscript({
        type: "tool_call_failed",
        sessionId: pending.sessionId,
        turnId: pending.turnId,
        boardId: pending.boardId,
        toolCallId: pending.id,
        error: message
      });
    }
    return {
      toolCall: failed,
      output: null,
      card: null,
      evidence: null,
      comment: null,
      mention: null,
      workerRun: null,
      approval: null
    };
  }
}

function emptyResult(toolCall: AgentToolCall, extra: { approval?: ApprovalRequest | null } = {}): ToolExecutionResult {
  return {
    toolCall,
    output: null,
    card: null,
    evidence: null,
    comment: null,
    mention: null,
    workerRun: null,
    approval: extra.approval ?? null
  };
}

async function applyToolMutation(
  store: InkVoiceStore,
  toolCall: AgentToolCall,
  emit: ToolEventSink,
  _appendTranscript: TranscriptAppender
): Promise<{
  output: Record<string, unknown>;
  card: null;
  evidence: null;
  comment: null;
  mention: null;
  workerRun: null;
}> {
  if (toolCall.name === "agy.permission" || toolCall.name === "pi.permission" || toolCall.name === "codex.permission" || toolCall.name === "claude.permission") {
    throw new Error("CLI permissions are resolved by the conversation runtime.");
  }
  const input = toolCall.input;
  const boardId = toolCall.boardId;
  const agentId = toolCall.agentId;
  const turnId = toolCall.turnId;
  const sessionId = toolCall.sessionId;

  switch (toolCall.name) {
    case "board.list_boards": {
      const boards = store.getBoards();
      return outputOnly({
        summary: `Found ${boards.length} board(s).`,
        boards
      });
    }


    case "board.get_board": {
      const targetBoardId = asOptionalString(input.boardId) ?? boardId;
      const board = store.getBoard(targetBoardId);
      if (!board) throw new Error("Workspace not found.");
      return outputOnly({
        summary: `Loaded workspace ${board.name}.`,
        board
      });
    }

    case "agent.ask_user": {
      const question =
        asOptionalString(input.question) ??
        asOptionalString(input.message) ??
        asOptionalString(input.body) ??
        asOptionalString(input.content);
      if (!question) throw new Error("A user question is required.");
      const promptLocale = store.getPromptLocale();
      const context =
        asOptionalString(input.context) ??
        asOptionalString(input.background) ??
        asOptionalString(input.summary) ??
        undefined;
      const options = normalizeUserQuestionOptions(input.options ?? input.choices);
      const structured = {
        question,
        ...(context && context !== question ? { context } : {}),
        options
      };
      const { queued: event } = recordDomainEvent(store, emit, {
        type: "user.input.requested",
        source: "system",
        boardId,
        cardId: null,
        sessionId,
        turnId,
        title: promptSystemText.userInputRequestedTitle(promptLocale),
        body: question,
        payload: {
          suspensionKind: "question",
          question,
          ...(structured.context ? { context: structured.context } : {}),
          ...(options.length > 0 ? { options } : {}),
          agentId: agentId ?? null,
          sessionId,
          turnId,
          cardId: null,
          commentId: null
        },
        queueStatus: "awaiting_user"
      });
      return resultWith(
        { summary: "User input requested.", eventId: event?.id ?? null, question },
        null, null, null, null, null
      );
    }

    case "research.web_search": {
      const query = asOptionalString(input.query) ?? asOptionalString(input.topic) ?? asOptionalString(input.prompt);
      if (!query) throw new Error("Search query is required.");
      const result = await runAgyWebSearch({
        query,
        focus: asOptionalString(input.focus) ?? asOptionalString(input.angle) ?? undefined,
        language: asOptionalString(input.language) ?? undefined,
        maxSources: asNumber(input.maxSources) ?? undefined
      });
      return resultWith(
        {
          engine: "AGY (Google Web Search)",
          summary: result.summary,
          query: result.query,
          findings: result.findings,
          sources: result.sources,
          durationSeconds: result.durationSeconds
        },
        null,
        null,
        null,
        null,
        null
      );
    }

    case "folio.present": {
      const payload = normalizeVoiceFolioPayload(input, {
        fallbackId: `folio-${toolCall.id}`,
        now: nowIso()
      });
      const page = payload.folio;
      if (payload.mode !== "clear" && !page) {
        throw new Error("Only whiteboard drawings are supported. Use canvas_draw or canvas_diagram.");
      }
      const ink = voiceFolioArguments(input).ink;
      if (page && (ink || !page.diagram)) {
        assertCompleteInk(ink, normalizeInk(ink));
        if (page.ink) page.ink = withInkBrushes(page.ink);
      }
      const summary = payload.mode === "clear"
        ? "Cleared the active whiteboard from the voice desk."
        : payload.mode === "update"
          ? `Updated whiteboard: ${payload.folio?.title ?? "Untitled"}.`
          : `Presented whiteboard: ${payload.folio?.title ?? "Untitled"}.`;
      return resultWith(
        {
          summary,
          mode: payload.mode,
          folio: payload.folio,
          ...(page?.ink && {inkWarnings:inspectDrawing(page.ink),reviewDrawing:!page.ink.more && page.ink.style !== 'sketch' && needsInkReview(page.ink)}),
          ...(page?.ink?.steps[0]?.viewBox && { composed: true })
        },
        null,
        null,
        null,
        null,
        null
      );
    }

    case "canvas.draw": {
      const turnPageId = `page-${turnId}`;
      const state = readBoardCanvasState(store, boardId, turnPageId);
      const validated = validateDrawOp(state.activeScene, input);
      if (!validated.ok) throw new Error(validated.error);
      const committed = commitCanvasToolOp(store, boardId, validated.value, nowIso(), turnPageId);
      publishCanvasCommit({
        sessionId: toolCall.sessionId,
        boardId,
        turnId,
        deskRevision: committed.deskRevision,
        activePageId: committed.desk.activePageId,
        scene: committed.scene,
        action: "draw"
      });
      const frame = committed.scene.frames[validated.value.frameId];
      const totalStrokes = frame
        ? frame.layerOrder.reduce((sum, lid) => sum + (frame.layers[lid]?.strokes.length ?? 0), 0)
        : 0;
      const shouldReview =
        !validated.value.more &&
        committed.scene.style !== "sketch" &&
        totalStrokes >= 2;
      const committedLayer = frame?.layers[validated.value.layerId];
      const layerStrokes = committedLayer && committedLayer.strokes.length <= 96
        ? summarizeLayerStrokes(committedLayer)
        : undefined;
      return resultWith(
        {
          summary: `Drew layer "${validated.value.layerId}" on frame "${validated.value.frameId}" (${validated.value.strokes.length} strokes, ${validated.value.labels.length} labels).`,
          action: "draw",
          pageId: committed.scene.id,
          revision: committed.scene.revision,
          deskRevision: committed.deskRevision,
          frameId: validated.value.frameId,
          layerId: validated.value.layerId,
          acceptedStrokes: validated.value.strokes.length,
          acceptedLabels: validated.value.labels.length,
          warnings: validated.warnings,
          ...(layerStrokes ? { layerStrokes } : {}),
          manifest: committed.manifest,
          scene: committed.scene,
          ...(shouldReview ? { reviewDrawing: true } : {}),
          ...(validated.value.more ? { next: `Continue adding layers to frame "${validated.value.frameId}" with canvas_draw (omit viewBox). Set more:false on the final layer.` } : {})
        },
        null,
        null,
        null,
        null,
        null
      );
    }

    case "canvas.diagram": {
      const turnPageId = `page-${turnId}`;
      const state = readBoardCanvasState(store, boardId, turnPageId);
      const validated = validateDiagramOp(state.activeScene, input);
      if (!validated.ok) throw new Error(validated.error);
      const committed = commitCanvasToolOp(store, boardId, validated.value, nowIso(), turnPageId);
      publishCanvasCommit({
        sessionId: toolCall.sessionId,
        boardId,
        turnId,
        deskRevision: committed.deskRevision,
        activePageId: committed.desk.activePageId,
        scene: committed.scene,
        action: "diagram"
      });
      return resultWith(
        {
          summary: `Updated whiteboard diagram (${validated.value.nodes.length} nodes, ${validated.value.edges.length} edges, ${validated.value.plots.length} plots).`,
          action: "diagram",
          pageId: committed.scene.id,
          revision: committed.scene.revision,
          deskRevision: committed.deskRevision,
          warnings: validated.warnings,
          manifest: committed.manifest,
          scene: committed.scene
        },
        null,
        null,
        null,
        null,
        null
      );
    }

    case "canvas.edit": {
      const state = readBoardCanvasState(store, boardId);
      const validated = validateEditOp(state.activeScene, input);
      if (!validated.ok) throw new Error(validated.error);
      const committed = commitCanvasToolOp(store, boardId, validated.value, nowIso());
      publishCanvasCommit({
        sessionId: toolCall.sessionId,
        boardId,
        turnId,
        deskRevision: committed.deskRevision,
        activePageId: committed.desk.activePageId,
        scene: committed.scene,
        action: "edit"
      });
      return resultWith(
        {
          summary: `Applied canvas ${validated.value.action} on ${validated.value.targetFrameId ?? validated.value.targetNodeId}.`,
          action: "edit",
          pageId: committed.scene.id,
          revision: committed.scene.revision,
          deskRevision: committed.deskRevision,
          warnings: validated.warnings,
          manifest: committed.manifest,
          scene: committed.scene
        },
        null,
        null,
        null,
        null,
        null
      );
    }

    case "canvas.board": {
      const validated = validateBoardOp(input);
      if (!validated.ok) throw new Error(validated.error);
      const committed = commitCanvasToolOp(store, boardId, validated.value, nowIso());
      if (validated.value.action !== "inspect") {
        publishCanvasCommit({
          sessionId: toolCall.sessionId,
          boardId,
          turnId,
          deskRevision: committed.deskRevision,
          activePageId: committed.desk.activePageId,
          scene: committed.scene,
          action: validated.value.action
        });
      }
      const inspectFrame = validated.value.action === "inspect" && validated.value.frameId
        ? committed.scene.frames[validated.value.frameId]
        : undefined;
      const frameLayerStrokes = inspectFrame
        ? Object.fromEntries(
            inspectFrame.layerOrder
              .map((lid) => inspectFrame.layers[lid])
              .filter(Boolean)
              .map((layer) => [layer.id, summarizeLayerStrokes(layer)])
          )
        : undefined;
      return resultWith(
        {
          summary:
            validated.value.action === "clear"
              ? "Cleared the active whiteboard."
              : validated.value.action === "new_page"
                ? `Opened a fresh whiteboard page: ${committed.scene.title}.`
                : `Inspected whiteboard (${committed.manifest.frames.length} frames, ${committed.manifest.nodes.length} nodes).`,
          action: validated.value.action,
          pageId: committed.scene.id,
          revision: committed.scene.revision,
          deskRevision: committed.deskRevision,
          manifest: committed.manifest,
          ...(frameLayerStrokes ? { frameLayerStrokes } : {}),
          ...(validated.value.action !== "inspect" ? { scene: committed.scene } : {})
        },
        null,
        null,
        null,
        null,
        null
      );
    }


    default:
      throw new Error(`Unsupported tool: ${String(toolCall.name)}`);
  }
}

function outputOnly(output: Record<string, unknown>) {
  return resultWith(output, null, null, null, null, null);
}

function resultWith(
  output: Record<string, unknown>,
  _card: null,
  _evidence: null,
  _comment: null,
  _mention: null,
  _workerRun: null
) {
  return { output, card: null, evidence: null, comment: null, mention: null, workerRun: null };
}

export function formatToolApprovalBody(store: InkVoiceStore, name: string, input: Record<string, unknown>) {
  const locale = store.getPromptLocale();
  const target = asOptionalString(input.title) ?? asOptionalString(input.path) ?? asOptionalString(input.query);
  return promptSystemText.approvalGeneric(locale, name, target);
}
