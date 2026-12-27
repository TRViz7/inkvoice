import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ConversationApprovalMode, ConversationTurn, InkVoiceToolName } from "../shared/types.js";
import { toolListIncludes } from "../shared/tools.js";
import { getMcpToolDefinitions } from "./mcpProtocol.js";

const extraProperties: Partial<Record<InkVoiceToolName, Record<string, unknown>>> = {};

const requiredOverrides: Partial<Record<InkVoiceToolName, string[]>> = {
  "agent.ask_user": ["question"],
  "research.web_search": ["query"],
  "folio.present": [],
  "canvas.draw": ["frameId", "layerId"],
  "canvas.diagram": [],
  "canvas.edit": ["action"],
  "canvas.board": ["action"]
};

const strippedPropertiesByTool: Partial<Record<InkVoiceToolName, string[]>> = {
  "research.web_search": ["cardId"],
  "folio.present": ["cardId"],
  "canvas.draw": ["cardId"],
  "canvas.diagram": ["cardId"],
  "canvas.edit": ["cardId"],
  "canvas.board": ["cardId"]
};

const names: InkVoiceToolName[] = [
  "board.get_board",
  "agent.ask_user",
  "research.web_search",
  "folio.present",
  "canvas.draw",
  "canvas.diagram",
  "canvas.edit",
  "canvas.board"
];

const definitions = getMcpToolDefinitions().filter((tool) => names.includes(tool.name)).map((tool) => {
  const rawProperties = (tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {};
  const { boardId: _boardId, turnId: _turnId, agentId: _agentId, ...baseProperties } = rawProperties;
  for (const key of strippedPropertiesByTool[tool.name] ?? []) {
    delete baseProperties[key];
  }
  const scoped = Object.hasOwn(tool.inputSchema, "properties") &&
    (tool.inputSchema.required as string[] | undefined)?.includes("boardId");
  const required = requiredOverrides[tool.name] ??
    (scoped ? (tool.inputSchema.required as string[]).filter((key) => key !== "boardId") : []);
  return {
    name: tool.name.replaceAll(".", "_"),
    internalName: tool.name,
    description: scoped ? tool.description.split(/\. (?:Provide|Requires)/)[0] + ". Uses the current InkVoice workspace." :
      `${tool.description} Uses the current InkVoice workspace.`,
    inputSchema: {
      type: "object",
      properties: { ...baseProperties, ...extraProperties[tool.name] },
      required,
      additionalProperties: false
    }
  };
});

export function runtimeMcpTools(toolIds: InkVoiceToolName[]) {
  return definitions.filter(({ internalName }) => toolListIncludes(toolIds, internalName));
}

type Binding = {
  turn: ConversationTurn;
  approvalMode: ConversationApprovalMode;
  readOnly: boolean;
  tail: Promise<unknown>;
};

export class RuntimeMcpBindings {
  private readonly secret = randomBytes(32);
  private readonly active = new Map<string, Binding>();

  constructor(private readonly baseUrl: string) {}

  bind(turn: ConversationTurn, approvalMode: ConversationApprovalMode, readOnly: boolean) {
    const id = turn.sessionId;
    const token = `${id}.${this.signature(id)}`;
    this.active.set(id, { turn, approvalMode, readOnly, tail: Promise.resolve() });
    return { url: `${this.baseUrl}/mcp/runtime`, token };
  }

  get(token: string | null) {
    if (!token) return null;
    const [id, supplied, ...extra] = token.split(".");
    if (!id || !supplied || extra.length) return null;
    const actual = Buffer.from(supplied);
    const expected = Buffer.from(this.signature(id));
    return actual.length === expected.length && timingSafeEqual(actual, expected) ? this.active.get(id) ?? null : null;
  }

  release(turn: ConversationTurn) {
    if (this.active.get(turn.sessionId)?.turn.id === turn.id) this.active.delete(turn.sessionId);
  }

  private signature(id: string) {
    return createHmac("sha256", this.secret).update(id).digest("base64url");
  }
}

export function runtimeMcpResult(value: unknown, isError = false, image?: string) {
  return {
    content: [
      { type: "text", text: typeof value === "string" ? value : JSON.stringify(value) },
      ...(image ? [{ type: "image", mimeType: "image/png", data: image.split(",")[1] }] : [])
    ],
    isError
  };
}

export function runtimeToolArguments(tool: ReturnType<typeof runtimeMcpTools>[number], input: Record<string, unknown>) {
  const properties = tool.inputSchema.properties;
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(properties, key)) throw new Error(`Unsupported argument: ${key}.`);
  }
  for (const key of tool.inputSchema.required) {
    const value = input[key];
    const type = (properties[key] as { type?: string } | undefined)?.type;
    const valid = type === "object"
      ? value !== null && typeof value === "object" && !Array.isArray(value)
      : type === "boolean"
        ? typeof value === "boolean"
        : type === "integer" || type === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : type === "array"
            ? Array.isArray(value)
            : typeof value === "string" && Boolean(value.trim());
    if (!valid) throw new Error(`Provide ${key}.`);
  }
  return input;
}

export function runtimeMcpReadOnly(name: InkVoiceToolName) {
  return name === "board.get_board" ||
    name === "research.web_search" ||
    name === "folio.present" ||
    name === "canvas.draw" ||
    name === "canvas.diagram" ||
    name === "canvas.edit" ||
    name === "canvas.board";
}
