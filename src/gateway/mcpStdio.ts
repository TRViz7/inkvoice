import { createInterface } from "node:readline";

const baseUrl = (process.env.INKVOICE_MCP_URL ?? process.env.INKVOICE_URL ?? "http://127.0.0.1:4318")
  .trim()
  .replace(/\/+$/, "");
const endpoint = baseUrl.endsWith("/mcp") ? baseUrl : `${baseUrl}/mcp`;
const defaultBoardId = process.env.INKVOICE_MCP_BOARD_ID?.trim() || undefined;
const authHeader = (() => {
  const explicit = process.env.INKVOICE_MCP_AUTH?.trim();
  if (explicit) return explicit;
  const user = process.env.INKVOICE_AUTH_USERNAME?.trim();
  const pass = process.env.INKVOICE_AUTH_PASSWORD?.trim();
  if (user && pass) {
    return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
  }
  return undefined;
})();

function injectBoardId(message: unknown): unknown {
  if (!defaultBoardId || !message || typeof message !== "object") return message;
  const record = message as Record<string, unknown>;
  if (record.method !== "tools/call" || !record.params || typeof record.params !== "object") return message;
  const params = record.params as Record<string, unknown>;
  const args =
    params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
      ? ({ ...(params.arguments as Record<string, unknown>) })
      : {};
  if (args.boardId === undefined) args.boardId = defaultBoardId;
  return { ...record, params: { ...params, arguments: args } };
}

async function forwardMcpRequest(payload: unknown): Promise<unknown> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json"
  };
  if (authHeader) headers.Authorization = authHeader;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload)
    });
  } catch (error) {
    const code = (error as { cause?: { code?: string } })?.cause?.code;
    if (code === "ECONNREFUSED") {
      throw new Error(
        `Cannot connect to InkVoice server at ${endpoint}. Start InkVoice first with "inkvoice start" (or "npm start"), then retry.`
      );
    }
    throw error;
  }

  if (response.status === 202 || response.status === 204) return undefined;
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`InkVoice MCP server returned HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  return text.trim() ? JSON.parse(text) : undefined;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message: { id?: unknown };
  try {
    message = JSON.parse(trimmed) as { id?: unknown };
  } catch {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON." } })}\n`
    );
    return;
  }
  try {
    const response = await forwardMcpRequest(injectBoardId(message));
    if (response !== undefined) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  } catch (error) {
    if (message?.id === undefined) return;
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : "InkVoice MCP bridge error."
        }
      })}\n`
    );
  }
});
