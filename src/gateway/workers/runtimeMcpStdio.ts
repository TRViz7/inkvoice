import { createInterface } from "node:readline";
import { requestRuntimeMcp } from "./runtimeMcpClient.js";

const url = process.env.INKVOICE_RUNTIME_MCP_URL;
const token = process.env.INKVOICE_RUNTIME_MCP_TOKEN;
if (!url || !token) throw new Error("Missing InkVoice MCP connection.");

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", async (line) => {
  let message: { id?: unknown };
  try {
    message = JSON.parse(line);
  } catch {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON." } })}\n`);
    return;
  }
  try {
    const response = await requestRuntimeMcp({ url, token }, message);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  } catch (error) {
    if (message?.id === undefined) return;
    const payload = {
      jsonrpc: "2.0", id: message.id,
      error: { code: -32000, message: error instanceof Error ? error.message : "InkVoice MCP request failed." }
    };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  }
});
