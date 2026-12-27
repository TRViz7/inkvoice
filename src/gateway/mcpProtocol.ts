import { inkParameter } from "../shared/voiceInk.js";
import {
  CANVAS_BOARD_PROPERTIES,
  CANVAS_DIAGRAM_PROPERTIES,
  CANVAS_DRAW_PROPERTIES,
  CANVAS_EDIT_PROPERTIES
} from "../shared/canvasV2/toolSchemas.js";
import type { GatewayEvent, InkVoiceToolName } from "../shared/types.js";
import type { InkVoiceStore } from "./store.js";
import { executeToolRequest, type TranscriptAppender } from "./tools.js";

type JsonRpcId = string | number | null;

type JsonRpcRequest = {
  jsonrpc?: "2.0";
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
};

type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string; data?: unknown } };

type McpToolDefinition = {
  name: InkVoiceToolName;
  description: string;
  inputSchema: Record<string, unknown>;
};

type EmitFn = (event: GatewayEvent | { type: string; payload: unknown }) => void;

const toolDefinitions: McpToolDefinition[] = [
  standaloneTool("board.list_boards", "List workspaces available in InkVoice.", {}, []),
  standaloneTool("board.get_board", "Get workspace metadata. Provide boardId from board.list_boards.", { boardId: { type: "string" } }, ["boardId"]),
  tool(
    "agent.ask_user",
    "Ask the user for a concise decision or missing information. Lead with a single-sentence `question`, place brief background in optional `context`, and provide 2-4 clickable `options` whenever choices apply.",
    {
      question: stringProperty("Single-sentence core question for the user to answer (never a wall of text)."),
      context: stringProperty("Optional brief context or blocker (1-2 short sentences or up to 3 bullets, without raw logs or internal IDs)."),
      options: {
        type: "array",
        description: "Optional 2-4 clickable reply options for one-step confirmation.",
        items: {
          anyOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                label: stringProperty("Short clickable option label."),
                description: stringProperty("Optional brief one-line rationale or trade-off."),
                recommended: { type: "boolean", description: "Set true to mark the recommended option." }
              },
              required: ["label"]
            }
          ]
        }
      }
    }
  ),
  tool("research.web_search", "Run a fast web search via AGY and return structured findings and verified source links.", {
    query: stringProperty("Search query or research question."),
    focus: stringProperty("Optional angle or focus area."),
    language: stringProperty("Optional response language."),
    maxSources: { type: "integer", description: "Optional max number of sources (1-8)." }
  }),
  tool("folio.present", "Present, update, or clear a whiteboard ink sketch on the voice desk (whiteboard-only; prefer canvas_draw / canvas_diagram).", {
    mode: { type: "string", enum: ["push", "update", "clear"], description: "push a new whiteboard page, update in place, or clear the desk." },
    kind: { type: "string", enum: ["whiteboard"], description: "Whiteboard layout." },
    title: stringProperty("Concise display title for the whiteboard."),
    ink: inkParameter
  }),
  tool("canvas.draw", "Draw or update vector/freehand/technical/UI/illustration strokes and local labels on a named whiteboard frame and idempotent semantic layer.", CANVAS_DRAW_PROPERTIES),
  tool("canvas.diagram", "Declaratively upsert flowchart, system architecture, mind map nodes/edges/groups, math function plots, and emphasis marks on the whiteboard.", CANVAS_DIAGRAM_PROPERTIES),
  tool("canvas.edit", "Move, scale, rotate, rename, recolor, or delete an existing whiteboard frame, layer, or diagram object while respecting user locks.", CANVAS_EDIT_PROPERTIES),
  tool("canvas.board", "Clear the active whiteboard page, open a fresh page, or inspect the authoritative board manifest.", CANVAS_BOARD_PROPERTIES)
];

type McpToolScope = {
  list: () => Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  call: (name: string, input: Record<string, unknown>) => Promise<unknown>;
};

export function createMcpJsonRpcHandler(store: InkVoiceStore, emit: EmitFn, appendTranscript: TranscriptAppender) {
  return async function handleMcpJsonRpc(message: unknown, _publicBaseUrl?: string, scope?: McpToolScope): Promise<JsonRpcResponse | undefined> {
    if (!isRecord(message)) return errorResponse(null, -32600, "Invalid JSON-RPC message.");
    const request = message as JsonRpcRequest;
    const id = request.id ?? null;
    if (typeof request.method !== "string") return errorResponse(id, -32600, "JSON-RPC method is required.");

    try {
      switch (request.method) {
        case "initialize":
          return resultResponse(id, {
            protocolVersion: negotiateProtocolVersion(request.params),
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: "inkvoice", version: "0.3.0" }
          });
        case "notifications/initialized":
          return undefined;
        case "ping":
          return resultResponse(id, {});
        case "tools/list":
          return resultResponse(id, { tools: scope?.list() ?? toolDefinitions.map(externalToolDefinition) });
        case "tools/call": {
          if (scope) {
            const { name, arguments: input } = isRecord(request.params) ? request.params : {};
            return resultResponse(id, await scope.call(typeof name === "string" ? name : "", isRecord(input) ? input : {}));
          }
          return resultResponse(id, await callTool(store, emit, appendTranscript, request.params));
        }
        case "resources/list":
          return resultResponse(id, { resources: [] });
        case "prompts/list":
          return resultResponse(id, { prompts: [] });
        default:
          return errorResponse(id, -32601, `Unknown MCP method: ${request.method}`);
      }
    } catch (error) {
      return errorResponse(id, -32000, error instanceof Error ? error.message : "MCP request failed.");
    }
  };
}

export async function handleMcpJsonRpcPayload(
  payload: unknown,
  handler: (message: unknown) => Promise<JsonRpcResponse | undefined>
) {
  if (Array.isArray(payload)) {
    const responses = (await Promise.all(payload.map((message) => handler(message)))).filter(
      (response): response is JsonRpcResponse => Boolean(response)
    );
    return responses.length ? responses : undefined;
  }
  return handler(payload);
}

export function getMcpToolDefinitions() {
  return toolDefinitions;
}

async function callTool(store: InkVoiceStore, emit: EmitFn, appendTranscript: TranscriptAppender, params: unknown) {
  const payload = isRecord(params) ? params : {};
  const externalName = typeof payload.name === "string" ? payload.name : "";
  const name = internalToolName(externalName);
  const definition = name ? toolDefinitions.find((item) => item.name === name) : undefined;
  if (!definition) throw new Error(`Unknown InkVoice tool: ${externalName}`);
  const args = isRecord(payload.arguments) ? payload.arguments : {};
  if (name === "board.list_boards") {
    const boards = store.getBoards();
    return { content: [{ type: "text", text: JSON.stringify(boards, null, 2) }], structuredContent: { boards } };
  }
  if (name === "board.get_board") {
    const boardId = typeof args.boardId === "string" ? args.boardId : "";
    const board = store.getBoard(boardId);
    if (!board) throw new Error("Workspace not found.");
    const result = { board };
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result };
  }
  const turnId = resolveOptionalString(args.turnId);
  if (!turnId) throw new Error("InkVoice MCP tool calls require turnId.");
  const turn = store.getTurn(turnId);
  if (!turn) throw new Error("Turn not found.");
  const result = await executeToolRequest(
    store,
    { name: definition.name, input: args },
    { turnId: turn.id, agentId: resolveAgentId(args) ?? turn.agentId },
    emit,
    appendTranscript
  );
  const structuredContent = {
    summary: result.output?.summary ?? (result.approval ? "Approval requested." : `${definition.name} completed.`),
    output: result.output,
    approval: result.approval,
    toolCall: result.toolCall
  };
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
    isError: result.toolCall.status === "failed"
  };
}

function tool(name: InkVoiceToolName, description: string, extraProperties: Record<string, unknown> = {}): McpToolDefinition {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties: {
        turnId: { type: "string", description: "Required InkVoice conversation turn id." },
        boardId: { type: "string", description: "Optional workspace id." },
        ...extraProperties
      },
      required: ["turnId"]
    }
  };
}

function standaloneTool(name: InkVoiceToolName, description: string, properties: Record<string, unknown>, required: string[]): McpToolDefinition {
  return { name, description, inputSchema: { type: "object", properties, ...(required.length ? { required } : {}) } };
}

function stringProperty(description: string) { return { type: "string", description }; }

function internalToolName(value: string): InkVoiceToolName | null {
  const candidate = value.includes(".") ? value : value.replace("_", ".");
  return toolDefinitions.some((definition) => definition.name === candidate) ? candidate as InkVoiceToolName : null;
}

function sanitizeMcpSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeMcpSchemaNode);
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "format" || key === "additionalProperties") continue;
    if (key === "required" && Array.isArray(value) && value.length === 0) continue;
    if (key === "type" && Array.isArray(value)) {
      out[key] = value.find((entry) => entry !== "null") ?? "string";
      continue;
    }
    out[key] = sanitizeMcpSchemaNode(value);
  }
  return out;
}

function externalToolDefinition(definition: McpToolDefinition) {
  let description = definition.description;
  for (const item of toolDefinitions) description = description.replaceAll(item.name, item.name.replaceAll(".", "_"));
  const rawProperties = isRecord(definition.inputSchema.properties) ? definition.inputSchema.properties : {};
  const properties = Object.fromEntries(Object.entries(rawProperties).map(([key, value]) => {
    const property = sanitizeMcpSchemaNode(isRecord(value) ? { ...value } : { type: "string" }) as Record<string, unknown>;
    if (typeof property.description !== "string") property.description = `${key} parameter.`;
    if (isRecord(property.items) && typeof property.items.description !== "string") property.items = { ...property.items, description: `${key} item.` };
    return [key, property];
  }));
  const required = Array.isArray(definition.inputSchema.required) ? definition.inputSchema.required : [];
  const inputSchema = { type: "object", properties, ...(required.length ? { required } : {}) };
  return { ...definition, name: definition.name.replaceAll(".", "_"), description, inputSchema };
}

function negotiateProtocolVersion(params: unknown): string {
  const requested = isRecord(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : "";
  return requested === "2025-03-26" || requested === "2024-11-05" ? requested : "2025-03-26";
}

function resolveAgentId(args: Record<string, unknown>) {
  if (typeof args.agentId === "string" && args.agentId.trim()) return args.agentId;
  if (typeof args.authorAgentId === "string" && args.authorAgentId.trim()) return args.authorAgentId;
  if (typeof args.fromAgentId === "string" && args.fromAgentId.trim()) return args.fromAgentId;
  return null;
}

function resolveOptionalString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function resultResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, data } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
