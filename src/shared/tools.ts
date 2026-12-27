import type { InkVoiceToolName } from "./types.js";

export type ToolGroup = "board" | "agent" | "research" | "folio";

export interface ToolCatalogEntry {
  id: InkVoiceToolName;
  group: ToolGroup;
  mainAgentOnly: boolean;
  mandatoryApproval: boolean;
}

export const MAIN_AGENT_ONLY_TOOL_IDS = new Set<InkVoiceToolName>([]);

export const ALWAYS_REQUIRE_APPROVAL_TOOL_IDS = new Set<string>([]);

export function isMandatoryApprovalTool(name: string): boolean {
  return ALWAYS_REQUIRE_APPROVAL_TOOL_IDS.has(name);
}

export const WORKER_TOOL_ALIASES: Partial<Record<InkVoiceToolName, InkVoiceToolName>> = {};

export function toolListIncludes(toolIds: readonly string[], name: InkVoiceToolName) {
  if (toolIds.includes(name)) return true;
  const alias = WORKER_TOOL_ALIASES[name];
  return Boolean(alias && toolIds.includes(alias));
}

// Exhaustive list of every standalone InkVoice tool name.
const TOOL_IDS = [
  "board.list_boards",
  "board.get_board",
  "agent.ask_user",
  "research.web_search",
  "folio.present",
  "canvas.draw",
  "canvas.diagram",
  "canvas.edit",
  "canvas.board"
] as const satisfies readonly InkVoiceToolName[];

type MissingToolIds = Exclude<InkVoiceToolName, (typeof TOOL_IDS)[number]>;
const _exhaustiveToolIds: MissingToolIds extends never ? true : MissingToolIds = true;
void _exhaustiveToolIds;

function toolGroup(id: InkVoiceToolName): ToolGroup {
  const prefix = id.split(".")[0];
  if (prefix === "canvas") return "folio";
  if (prefix === "board" || prefix === "agent" || prefix === "research" || prefix === "folio") {
    return prefix;
  }
  return "board";
}

export const TOOL_CATALOG: ToolCatalogEntry[] = TOOL_IDS.map((id) => ({
  id,
  group: toolGroup(id),
  mainAgentOnly: MAIN_AGENT_ONLY_TOOL_IDS.has(id),
  mandatoryApproval: ALWAYS_REQUIRE_APPROVAL_TOOL_IDS.has(id)
}));

export const TOOL_GROUPS: ToolGroup[] = ["board", "agent", "research", "folio"];
