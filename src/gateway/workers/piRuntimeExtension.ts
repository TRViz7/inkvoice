import { requestRuntimeMcp } from "./runtimeMcpClient.js";

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

type ToolContent = { type: "text"; text: string };
interface McpReply {
  error?: { message: string };
  result?: { tools?: Tool[]; content?: ToolContent[]; isError?: boolean; structuredContent?: unknown };
}

interface PiExtension {
  registerTool(tool: {
    name: string; label: string; description: string; parameters: Record<string, unknown>;
    execute: (callId: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{
      content: ToolContent[]; details: unknown;
    }>;
  }): void;
}

export default async function registerInkVoiceTools(pi: PiExtension) {
  const settings = process.env.INKVOICE_PI_RUNTIME_MCP;
  if (!settings) return;
  const connection = JSON.parse(settings) as { url: string; token: string };
  const response = await requestRuntimeMcp<McpReply>(connection, { jsonrpc: "2.0", id: 1, method: "tools/list" }, AbortSignal.timeout(10_000));
  const tools = response?.result?.tools;
  if (!Array.isArray(tools)) throw new Error("Unable to discover InkVoice workspace tools.");
  for (const tool of tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      async execute(id, params, signal) {
        const message = { jsonrpc: "2.0", id, method: "tools/call", params: { name: tool.name, arguments: params } };
        const reply = await requestRuntimeMcp<McpReply>(connection, message, signal);
        if (reply?.error || reply?.result?.isError) {
          throw new Error(reply?.error?.message ?? reply?.result?.content?.[0]?.text ?? "InkVoice workspace tool failed.");
        }
        return { content: reply?.result?.content ?? [], details: reply?.result?.structuredContent ?? null };
      }
    });
  }
}
