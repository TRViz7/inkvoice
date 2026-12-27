import { spawn, type ChildProcessByStdio } from "node:child_process";
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import { formatEffortLabel } from "../../shared/runtimeModels.js";
import type { ConversationTurnUsage, WorkerEventItem } from "../../shared/types.js";
import type { RuntimeCatalog } from "../runtimeCapabilities.js";
import { isFolioPresentToolName } from "../voiceFolioPreview.js";
import { isCanvasPreviewToolName } from "../canvasStreamPreview.js";

type JsonRpcId = string | number;
type JsonObject = Record<string, unknown>;
export type PiRawMessage = JsonObject & {
  id?: JsonRpcId;
  type?: string;
  command?: string;
  success?: boolean;
  data?: unknown;
  error?: unknown;
  message?: unknown;
};

export type PiWorkerEvent =
  | { type: "session"; sessionFile: string | null; sessionId: string | null }
  | { type: "assistant.delta"; delta: string }
  | { type: "reasoning.delta"; delta: string }
  | { type: "reasoning.done" }
  | { type: "toolcall.delta"; toolCallId: string; toolName?: string; delta?: string; arguments?: unknown }
  | { type: "worker.event"; item: WorkerEventItem };

export interface PiWorkerRunInput {
  allowNewSession?: boolean;
  onPromptSubmitted?: () => void;
  promptForNewSession?: () => string;
  prompt: string;
  cwd: string;
  sessionPath?: string | null;
  sessionName?: string | null;
  modelId?: string | null;
  thinkingEffort?: string | null;
  skipPermissionPrompts?: boolean;
  mcp?: { url: string; token: string };
}

export interface PiWorkerRunResult {
  finalMessage: string | null;
  streamedAssistantText: boolean;
  sessionFile: string | null;
  sessionId: string | null;
  sessionName: string | null;
  usage: ConversationTurnUsage | null;
  rawState: Record<string, unknown> | null;
}

export type PiWorkerEventSink = (event: PiWorkerEvent) => void;
type PiConfirmation = { title: string; message: string };
type PiDialogHandlers = {
  skipPermissionPrompts: boolean;
  onEvent: PiWorkerEventSink;
  onConfirm?: (confirmation: PiConfirmation, expired: AbortSignal) => Promise<"approve" | "deny" | null>;
};

export interface PiWorkerAdapterOptions {
  idleTimeoutMs?: number;
  maxIdleClients?: number;
}

const DEFAULT_PI_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_PI_MAX_IDLE_CLIENTS = 8;

function piMcpKey(mcp?: PiWorkerRunInput["mcp"]) {
  return mcp ? `${mcp.url}\0${mcp.token}` : "";
}

export class PiWorkerAdapter {
  /** Optional protocol extension; undefined uses atomic interrupt/queue continuation. */
  steer?: (workerRunId: string, message: string) => Promise<boolean>;
  private readonly clients = new Map<string, PiRpcClient>();
  private readonly idleTimers = new Map<string, { timer: NodeJS.Timeout; lastUsedAt: number }>();
  private readonly activeSessions = new Set<string>();
  private readonly cancelledSessions = new Set<string>();
  private readonly interrupts = new Map<string, Promise<void>>();
  private readonly idleTimeoutMs: number;
  private readonly maxIdleClients: number;

  constructor(options: PiWorkerAdapterOptions = {}) {
    this.idleTimeoutMs = Math.max(0, options.idleTimeoutMs ?? DEFAULT_PI_IDLE_TIMEOUT_MS);
    this.maxIdleClients = Math.max(0, options.maxIdleClients ?? DEFAULT_PI_MAX_IDLE_CLIENTS);
  }

  async getCapabilities(cwd: string) {
    const client = new PiRpcClient({ cwd, probe: true });
    const timer = setTimeout(() => client.close(new Error("Pi model discovery timed out.")), 15_000);
    try {
      const state = await client.connect();
      const available = await client.request("get_available_models");
      return parsePiCatalog(state, available);
    } finally {
      clearTimeout(timer);
      client.close();
    }
  }

  async runTurn(
    sessionKey: string, input: PiWorkerRunInput, onEvent: PiWorkerEventSink, onConfirm?: PiDialogHandlers["onConfirm"]
  ): Promise<PiWorkerRunResult> {
    if (this.activeSessions.has(sessionKey)) throw new Error("Pi runtime is already running in this session.");
    this.activeSessions.add(sessionKey);
    this.cancelledSessions.delete(sessionKey);
    this.clearIdleTimer(sessionKey);

    try {
      let sessionPath = input.sessionPath;
      if (sessionPath && input.allowNewSession) {
        try {
          await stat(sessionPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          this.closeSession(sessionKey);
          sessionPath = null;
        }
      }

      const execute = async (allowRetry: boolean): Promise<PiWorkerRunResult> => {
        let streamedAssistantText = false;
        let finalMessage = "";
        let submitted = false;
        const { client, reused } = await this.clientFor(sessionKey, input, {
          skipPermissionPrompts: input.skipPermissionPrompts === true, onEvent, onConfirm
        });

        try {
          const sameSession = Boolean(
            reused &&
            client.hasInitializedTurn &&
            (!sessionPath || sessionPath === client.currentSessionFile)
          );
          let initialSession: { sessionFile: string | null; sessionId: string | null };
          if (sameSession) {
            initialSession = { sessionFile: client.currentSessionFile, sessionId: client.currentSessionId };
            onEvent({ type: "session", ...initialSession });
          } else {
            if (sessionPath) await switchPiSession(client, sessionPath);
            const initialState = await client.request("get_state").then(asRecordOrNull);
            initialSession = { sessionFile: asOptionalString(initialState?.sessionFile), sessionId: asOptionalString(initialState?.sessionId) };
            client.currentSessionFile = initialSession.sessionFile;
            client.currentSessionId = initialSession.sessionId;
            client.currentSessionName = null;
            client.currentModelKey = null;
            client.currentThinkingLevel = null;
            onEvent({ type: "session", ...initialSession });
          }

          if (input.sessionName && (!sameSession || input.sessionName !== client.currentSessionName)) {
            await client.request("set_session_name", { name: input.sessionName }).catch(() => null);
            client.currentSessionName = input.sessionName;
          }
          if (input.modelId && (!sameSession || input.modelId !== client.currentModelKey)) {
            const model = await piModelSelection(client, input.modelId);
            await client.request("set_model", model);
            client.currentModelKey = input.modelId;
          }
          const thinkingLevel = piThinkingLevel(input.thinkingEffort);
          if (thinkingLevel && (!sameSession || thinkingLevel !== client.currentThinkingLevel)) {
            await client.request("set_thinking_level", { level: thinkingLevel });
            client.currentThinkingLevel = thinkingLevel;
          }
          client.hasInitializedTurn = true;

          if (this.cancelledSessions.has(sessionKey)) throw new Error("Pi turn cancelled before prompt submission.");
          const message = !sessionPath || initialSession.sessionFile !== sessionPath
            ? input.promptForNewSession?.() ?? input.prompt : input.prompt;

          let unsubscribe = () => {};
          const settled = new Promise<void>((resolve, reject) => {
            let done = false;
            const finish = (error?: Error) => {
              if (done) return;
              done = true;
              unsubscribe();
              error ? reject(error) : resolve();
            };
            unsubscribe = client.subscribe((raw) => {
              for (const event of normalizePiRawEvent(raw)) {
                if (event.type === "assistant.delta") {
                  streamedAssistantText = true;
                  finalMessage += event.delta;
                }
                onEvent(event);
              }
              const error = fatalPiError(raw);
              if (error) {
                finish(new Error(error));
                return;
              }
              if (raw.type === "agent_settled") finish();
            });
          });

          try {
            submitted = true;
            input.onPromptSubmitted?.();
            await Promise.all([client.request("prompt", { message }), settled]);
          } finally {
            unsubscribe();
          }

          const state = await client.request("get_state").then(asRecordOrNull).catch(() => null);
          const usage = await client.request("get_session_stats").then(piUsageFromStats).catch(() => null);
          const lastAssistantText = await client.request("get_last_assistant_text").then(lastAssistantTextFromResponse).catch(() => null);
          const outputText = lastAssistantText ?? (finalMessage.trim() ? finalMessage.trim() : null);
          const session = {
            sessionFile: asOptionalString(state?.sessionFile) ?? initialSession.sessionFile,
            sessionId: asOptionalString(state?.sessionId) ?? initialSession.sessionId
          };
          client.currentSessionFile = session.sessionFile;
          client.currentSessionId = session.sessionId;
          if (session.sessionFile !== initialSession.sessionFile || session.sessionId !== initialSession.sessionId) {
            onEvent({ type: "session", ...session });
          }

          return {
            finalMessage: outputText,
            streamedAssistantText,
            ...session,
            sessionName: asOptionalString(state?.sessionName),
            usage,
            rawState: state
          };
        } catch (error) {
          if (allowRetry && reused && !submitted && !this.cancelledSessions.has(sessionKey)) {
            this.closeSession(sessionKey);
            return execute(false);
          }
          throw error;
        }
      };

      return await execute(true);
    } finally {
      const interrupt = this.interrupts.get(sessionKey);
      if (interrupt) await interrupt;
      const client = this.clients.get(sessionKey);
      client?.clearDialogs();
      this.activeSessions.delete(sessionKey);
      const wasCancelled = this.cancelledSessions.delete(sessionKey);
      if (client && !client.closed && !wasCancelled && this.idleTimeoutMs > 0 && this.maxIdleClients > 0) {
        this.scheduleIdleClose(sessionKey, client);
      } else if (client && (client.closed || this.idleTimeoutMs === 0 || this.maxIdleClients === 0)) {
        this.closeSession(sessionKey);
      }
    }
  }

  closeSession(sessionKey: string) {
    this.clearIdleTimer(sessionKey);
    this.clients.get(sessionKey)?.close();
    this.clients.delete(sessionKey);
  }

  closeAll() {
    for (const key of [...this.clients.keys()]) {
      this.closeSession(key);
    }
  }

  setSkipPermissionPrompts(sessionKey: string, skipPermissionPrompts: boolean) {
    this.clients.get(sessionKey)?.setSkipPermissionPrompts(skipPermissionPrompts);
  }

  async cancel(sessionKey: string) {
    if (!this.activeSessions.has(sessionKey)) return false;
    this.cancelledSessions.add(sessionKey);
    const client = this.clients.get(sessionKey);
    if (!client || client.closed) return false;
    const previous = this.interrupts.get(sessionKey);
    if (previous) {
      await previous;
      return true;
    }
    client.clearDialogs();
    const timeout = setTimeout(() => client.close(new Error("Pi did not acknowledge the abort.")), 3000);
    const interrupt = client.request("abort").then(() => {}, () => {}).finally(() => {
      clearTimeout(timeout);
      this.interrupts.delete(sessionKey);
    });
    this.interrupts.set(sessionKey, interrupt);
    await interrupt;
    return true;
  }

  private clearIdleTimer(sessionKey: string) {
    const entry = this.idleTimers.get(sessionKey);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.idleTimers.delete(sessionKey);
  }

  private scheduleIdleClose(sessionKey: string, client: PiRpcClient) {
    this.clearIdleTimer(sessionKey);
    const timer = setTimeout(() => {
      this.idleTimers.delete(sessionKey);
      if (this.activeSessions.has(sessionKey)) return;
      if (this.clients.get(sessionKey) !== client) return;
      this.clients.delete(sessionKey);
      client.close();
    }, this.idleTimeoutMs);
    timer.unref?.();
    this.idleTimers.set(sessionKey, { timer, lastUsedAt: Date.now() });
    this.evictExcessIdleClients(sessionKey);
  }

  private evictExcessIdleClients(protectedKey: string) {
    while (this.idleTimers.size > this.maxIdleClients) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [key, entry] of this.idleTimers) {
        if (key === protectedKey || this.activeSessions.has(key)) continue;
        if (entry.lastUsedAt < oldestTime) {
          oldestTime = entry.lastUsedAt;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      this.closeSession(oldestKey);
    }
  }

  private async clientFor(sessionKey: string, input: PiWorkerRunInput, handlers: PiDialogHandlers) {
    const existing = this.clients.get(sessionKey);
    const expectedMcpKey = piMcpKey(input.mcp);
    if (existing && !existing.closed && existing.cwd === input.cwd && existing.mcpKey === expectedMcpKey) {
      existing.setDialogHandlers(handlers);
      return { client: existing, reused: true };
    }
    this.clearIdleTimer(sessionKey);
    existing?.close();
    const client = new PiRpcClient(input);
    client.setDialogHandlers(handlers);
    this.clients.set(sessionKey, client);
    try {
      await client.connect();
      return { client, reused: false };
    } catch (error) {
      this.clients.delete(sessionKey);
      client.close();
      throw error;
    }
  }
}

class PiRpcClient {
  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private stdoutBuffer = "";
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly listeners = new Set<(message: PiRawMessage) => void>();
  private dialogHandlers?: PiDialogHandlers;
  private readonly pendingDialogs = new Set<JsonRpcId>();
  closed = false;
  hasInitializedTurn = false;
  currentSessionFile: string | null = null;
  currentSessionId: string | null = null;
  currentSessionName: string | null = null;
  currentModelKey: string | null = null;
  currentThinkingLevel: string | null = null;
  readonly mcpKey: string;

  constructor(private readonly options: { cwd: string; sessionName?: string | null; probe?: boolean; mcp?: PiWorkerRunInput["mcp"] }) {
    this.mcpKey = piMcpKey(options.mcp);
  }

  get cwd() { return this.options.cwd; }

  setDialogHandlers(handlers: PiDialogHandlers) {
    this.dialogHandlers = handlers;
  }

  setSkipPermissionPrompts(skipPermissionPrompts: boolean) {
    if (this.dialogHandlers) this.dialogHandlers.skipPermissionPrompts = skipPermissionPrompts;
  }

  clearDialogs() {
    this.dialogHandlers = undefined;
    for (const id of this.pendingDialogs) this.respondToDialog(id, { cancelled: true });
    this.pendingDialogs.clear();
  }

  async connect() {
    if (this.child && !this.closed) return this.request("get_state");
    const args = piArgs(this.options);
    const mcp = this.options.mcp;
    const child = spawn(process.env.INKVOICE_PI_BIN?.trim() || "pi", args, {
      cwd: this.options.cwd,
      env: mcp ? { ...process.env, INKVOICE_PI_RUNTIME_MCP: JSON.stringify(mcp) } : process.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.child = child;
    this.closed = false;

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => this.handleStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) console.error(`[pi rpc] ${text}`);
    });
    child.once("error", (error) => this.failAll(error));
    child.once("close", (code) => this.failAll(new Error(`Pi RPC process exited with code ${code}.`)));
    child.stdin.on("error", (error) => this.failAll(error));

    return this.request("get_state");
  }

  close(error = new Error("Pi RPC connection closed.")) {
    this.failAll(error);
    this.child?.kill();
  }

  request(type: string, params: JsonObject = {}): Promise<unknown> {
    const child = this.child;
    if (!child || this.closed) throw new Error("Pi RPC process is not running.");
    const id = this.nextId++;
    const payload = { id, type, ...params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (!error) return;
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  subscribe(listener: (message: PiRawMessage) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private handleStdout(chunk: string) {
    this.stdoutBuffer += chunk;
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const rawLine = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      this.handleLine(line);
    }
  }

  private handleLine(line: string) {
    if (!line.trim()) return;
    let message: PiRawMessage;
    try {
      message = JSON.parse(line) as PiRawMessage;
    } catch {
      return;
    }

    if (message.type === "extension_ui_request") {
      void this.handleDialog(message).catch((error) => this.close(error instanceof Error ? error : new Error("Pi extension dialog failed.")));
      return;
    }

    if (message.type === "response" && message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.success === false) pending.reject(new Error(responseErrorMessage(message)));
      else pending.resolve(message.data ?? null);
      return;
    }

    for (const listener of this.listeners) listener(message);
  }

  private async handleDialog(request: PiRawMessage) {
    const { id, method } = request;
    if ((typeof id !== "string" && typeof id !== "number") || this.pendingDialogs.has(id)) return;
    const handlers = this.dialogHandlers;
    const title = asOptionalString(request.title);
    const message = asOptionalString(request.message);
    if (method === "confirm") {
      if (handlers?.skipPermissionPrompts) {
        this.respondToDialog(id, { confirmed: true });
        return;
      }
      this.pendingDialogs.add(id);
      const expiry = new AbortController();
      const timeout = typeof request.timeout === "number" && request.timeout > 0
        ? setTimeout(() => expiry.abort(), request.timeout)
        : undefined;
      try {
        const decision = await handlers?.onConfirm?.({ title: title ?? "Confirm Pi extension action", message: message ?? "" }, expiry.signal);
        if (this.pendingDialogs.delete(id) && !expiry.signal.aborted) {
          this.respondToDialog(id, decision ? { confirmed: decision === "approve" } : { cancelled: true });
        }
      } finally {
        clearTimeout(timeout);
      }
    } else if (method === "select" || method === "input" || method === "editor") {
      this.respondToDialog(id, { cancelled: true });
      const options = Array.isArray(request.options) ? request.options.filter((option) => typeof option === "string") : [];
      handlers?.onEvent({
        type: "worker.event",
        item: {
          kind: "status", title: title ?? "Pi extension requested input", status: "completed",
          detail: [message, ...options, "Reply in the conversation to provide your input."].filter(Boolean).join("\n")
        }
      });
    }
  }

  private respondToDialog(id: JsonRpcId, response: JsonObject) {
    if (!this.closed) this.child?.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id, ...response })}\n`);
  }

  private failAll(error: Error) {
    if (this.closed) return;
    this.closed = true;
    this.clearDialogs();
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    const event: PiRawMessage = { type: "error", message: error.message };
    for (const listener of this.listeners) listener(event);
    this.listeners.clear();
  }
}

function piArgs({ sessionName, probe, mcp }: { sessionName?: string | null; probe?: boolean; mcp?: PiWorkerRunInput["mcp"] }) {
  const args = ["--mode", "rpc"];
  const provider = process.env.INKVOICE_PI_PROVIDER?.trim();
  const model = process.env.INKVOICE_PI_MODEL?.trim();
  const sessionDir = process.env.INKVOICE_PI_SESSION_DIR?.trim();
  if (provider) args.push("--provider", provider);
  if (model) args.push("--model", model);
  if (sessionName) args.push("--name", sessionName.slice(0, 96));
  if (sessionDir) args.push("--session-dir", sessionDir);
  if (probe) args.push("--no-session");
  if (mcp) args.push("--extension", fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./piRuntimeExtension.ts" : "./piRuntimeExtension.js", import.meta.url)));
  return args;
}

async function switchPiSession(client: PiRpcClient, sessionPath: string) {
  const result = await client.request("switch_session", { sessionPath }).then(asRecordOrNull);
  if (result?.cancelled === true) throw new Error("Pi session switch was cancelled.");
}

function piThinkingLevel(value: string | null | undefined) {
  if (!value) return null;
  return value === "none" ? "off" : value;
}

async function piModelSelection(client: PiRpcClient, selected: string) {
  const separator = selected.indexOf("/");
  if (separator > 0) return { provider: selected.slice(0, separator), modelId: selected.slice(separator + 1) };
  const data = asRecordOrNull(await client.request("get_available_models"));
  const matches = Array.isArray(data?.models) ? data.models.map(asRecordOrNull).filter((model) => model?.id === selected) : [];
  const provider = matches.length === 1 ? asOptionalString(matches[0]?.provider) : null;
  if (!provider) throw new Error(`Select Pi model ${selected} with its provider.`);
  return { provider, modelId: selected };
}

const PI_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function parsePiCatalog(rawState: unknown, rawModels: unknown): RuntimeCatalog {
  const state = asRecordOrNull(rawState);
  const current = asRecordOrNull(state?.model);
  const available = asRecordOrNull(rawModels);
  const rows = Array.isArray(available?.models) ? available.models : [];
  const models = rows.flatMap((row) => {
    const model = asRecordOrNull(row);
    const provider = asOptionalString(model?.provider);
    const rawModelId = asOptionalString(model?.id);
    if (!model || !provider || !rawModelId) return [];
    const selected = current?.provider === provider && current.id === rawModelId;
    const map = asRecordOrNull(model.thinkingLevelMap ?? (selected ? current?.thinkingLevelMap : null));
    const values = !model.reasoning ? [] : map
      ? [...new Set([...PI_THINKING, ...Object.keys(map)])].filter((value) => map[value] != null)
      : PI_THINKING.slice(0, -1);
    const configured = selected ? asOptionalString(state?.thinkingLevel) : null;
    return [{
      id: `${provider}/${rawModelId}`, provider, rawModelId, label: asOptionalString(model.name) ?? rawModelId,
      contextWindow: typeof model.contextWindow === "number" ? model.contextWindow : null,
      supportsThinking: Boolean(model.reasoning),
      thinkingOptions: values.map((value) => ({ value, label: formatEffortLabel(value) })),
      defaultThinkingValue: configured && values.includes(configured) ? configured : values.find((value) => value === "medium") ?? values[0] ?? null
    }];
  });
  const selected = models.find((model) => model.provider === current?.provider && model.rawModelId === current?.id) ?? models[0];
  return { models, defaultModelId: selected?.id ?? null, defaultThinkingValue: selected?.defaultThinkingValue ?? null, extraOptions: [] };
}

export function normalizePiRawEvent(raw: PiRawMessage): PiWorkerEvent[] {
  const type = typeof raw.type === "string" ? raw.type : "";
  if (type === "message_update") return normalizePiMessageUpdate(raw);
  if (type === "toolcall_start" || type === "toolcall_end") {
    return [{ type: "worker.event", item: normalizePiToolCallEvent(raw, raw, type) }];
  }
  if (type === "tool_execution_start" || type === "tool_execution_update" || type === "tool_execution_end") {
    return [{ type: "worker.event", item: normalizePiToolEvent(raw, type) }];
  }
  if (type === "bash_execution_update") {
    const delta = typeof raw.delta === "string" ? raw.delta : "";
    return [
      {
        type: "worker.event",
        item: {
          kind: "command",
          title: "bash",
          status: "running",
          detail: trimDetail(delta),
          metadata: raw
        }
      }
    ];
  }
  if (type === "agent_start") return [{ type: "worker.event", item: { kind: "status", title: "Pi runtime started", status: "running", metadata: raw } }];
  if (type === "agent_settled") return [{ type: "worker.event", item: { kind: "status", title: "Pi runtime settled", status: "completed", metadata: raw } }];
  if (type === "compaction_start") return [{ type: "worker.event", item: { kind: "status", title: "Pi compaction started", status: "running", metadata: raw } }];
  if (type === "compaction_end") return [{ type: "worker.event", item: { kind: "status", title: "Pi compaction completed", status: "completed", metadata: raw } }];
  if (type === "auto_retry_start") return [{ type: "worker.event", item: { kind: "status", title: "Pi retry started", status: "running", metadata: raw } }];
  if (type === "auto_retry_end") return [{ type: "worker.event", item: { kind: "status", title: "Pi retry completed", status: raw.success === false ? "failed" : "completed", metadata: raw } }];
  if (type === "extension_error") {
    return [{ type: "worker.event", item: { kind: "status", title: "Pi extension error", status: "failed", detail: textFromPayload(raw), metadata: raw } }];
  }
  return [];
}

function normalizePiMessageUpdate(raw: PiRawMessage): PiWorkerEvent[] {
  const event = asRecordOrNull(raw.assistantMessageEvent);
  const eventType = typeof event?.type === "string" ? event.type : "";
  if (eventType === "text_delta") {
    const delta = typeof event?.delta === "string" ? event.delta : "";
    return delta ? [{ type: "assistant.delta", delta }] : [];
  }
  if (eventType === "thinking_delta") {
    const delta = typeof event?.delta === "string" ? event.delta : "";
    return delta ? [{ type: "reasoning.delta", delta }] : [];
  }
  if (eventType === "thinking_end") return [{ type: "reasoning.done" }];
  if (eventType === "toolcall_delta") {
    const toolCall = asRecordOrNull(event?.toolCall);
    const partial = asRecordOrNull(event?.partial);
    const content = Array.isArray(partial?.content) ? partial.content : [];
    const contentIndex = typeof event?.contentIndex === "number" ? event.contentIndex : -1;
    const indexedTool = contentIndex >= 0 ? asRecordOrNull(content[contentIndex]) : null;
    const lastTool = [...content].reverse().map(asRecordOrNull).find(item => item?.type === "toolCall") ?? null;
    const resolvedTool = toolCall ?? (indexedTool?.type === "toolCall" ? indexedTool : lastTool);
    const toolName = asOptionalString(resolvedTool?.name) ?? asOptionalString(event?.name) ?? undefined;
    // Only emit incremental toolcall.delta events for live whiteboard/folio previews;
    // regular file/command tool argument deltas must not flood or persist as worker events.
    if (!isFolioPresentToolName(toolName) && !isCanvasPreviewToolName(toolName)) return [];
    const toolCallId = asOptionalString(resolvedTool?.id) ?? asOptionalString(event?.toolCallId) ?? asOptionalString(event?.id) ?? String(contentIndex >= 0 ? contentIndex : 0);
    const delta = typeof event?.delta === "string" ? event.delta : undefined;
    const args = resolvedTool?.arguments ?? event?.arguments ?? event?.partialArgs;
    if (delta || args !== undefined) {
      return [{ type: "toolcall.delta", toolCallId, toolName, delta, arguments: args }];
    }
    return [];
  }
  if (eventType === "toolcall_start" || eventType === "toolcall_end") {
    const toolCall = asRecordOrNull(event?.toolCall);
    const toolCallId = asOptionalString(toolCall?.id) ?? asOptionalString(event?.toolCallId) ?? "0";
    const toolName = asOptionalString(toolCall?.name) ?? asOptionalString(event?.name) ?? undefined;
    const args = toolCall?.arguments ?? event?.arguments;
    const events: PiWorkerEvent[] = [{ type: "worker.event", item: normalizePiToolCallEvent(raw, event, eventType) }];
    if (isFolioPresentToolName(toolName) || isCanvasPreviewToolName(toolName)) {
      events.push({ type: "toolcall.delta", toolCallId, toolName, arguments: args });
    }
    return events;
  }
  return [];
}

function normalizePiToolCallEvent(raw: PiRawMessage, event: Record<string, unknown> | null, type: string): WorkerEventItem {
  const toolCall = asRecordOrNull(event?.toolCall);
  const toolName = asOptionalString(toolCall?.name) ?? asOptionalString(event?.name) ?? "tool";
  const args = piToolArguments(toolCall, event);
  const result = asRecordOrNull(event?.result) ?? asRecordOrNull(event?.output);
  const isError = event?.isError === true;
  const status = type === "toolcall_end" ? (isError ? "failed" : "completed") : "running";
  const detail = type === "toolcall_end" ? trimDetail(textFromToolResult(result) || textFromPayload(result)) : "";
  const kind = piToolKind(toolName);
  return {
    kind,
    title: piToolTitle(toolName, args),
    status,
    detail: detail || undefined,
    path: piToolPath(args) ?? undefined,
    metadata: raw
  };
}

function normalizePiToolEvent(raw: PiRawMessage, type: string): WorkerEventItem {
  const toolName = asOptionalString(raw.toolName) ?? "tool";
  const args = asRecordOrNull(raw.args) ?? {};
  const result = asRecordOrNull(raw.result) ?? asRecordOrNull(raw.partialResult);
  const isError = raw.isError === true;
  const status = type === "tool_execution_end" ? (isError ? "failed" : "completed") : "running";
  const kind = piToolKind(toolName);
  const detail = trimDetail(textFromToolResult(result));
  return {
    kind,
    title: piToolTitle(toolName, args),
    status,
    detail: detail || undefined,
    path: piToolPath(args) ?? undefined,
    metadata: raw
  };
}

function piToolKind(toolName: string): WorkerEventItem["kind"] {
  const normalized = toolName.toLowerCase();
  if (normalized === "bash" || normalized.includes("shell") || normalized.includes("command")) return "command";
  if (normalized.includes("edit") || normalized.includes("write") || normalized.includes("file")) return "file_change";
  return "artifact";
}

function piToolTitle(toolName: string, args: Record<string, unknown>) {
  if (toolName === "bash") return asOptionalString(args.command) ?? "bash";
  return piToolPath(args) ?? toolName;
}

function piToolArguments(toolCall: Record<string, unknown> | null, event: Record<string, unknown> | null) {
  return (
    asRecordOrNull(toolCall?.arguments) ??
    parseJsonRecord(toolCall?.arguments) ??
    asRecordOrNull(toolCall?.args) ??
    asRecordOrNull(event?.arguments) ??
    parseJsonRecord(event?.arguments) ??
    asRecordOrNull(event?.args) ??
    {}
  );
}

function piToolPath(args: Record<string, unknown>) {
  return asOptionalString(args.path) ?? asOptionalString(args.filePath) ?? asOptionalString(args.file) ?? asOptionalString(args.target);
}

function fatalPiError(raw: PiRawMessage) {
  const type = typeof raw.type === "string" ? raw.type : "";
  if (type === "error") return textFromPayload(raw) || "Pi runtime failed.";
  if (type !== "message_update") return null;
  const event = asRecordOrNull(raw.assistantMessageEvent);
  if (event?.type !== "error") return null;
  return textFromPayload(event) || "Pi runtime failed.";
}

function piUsageFromStats(value: unknown): ConversationTurnUsage | null {
  const payload = asRecordOrNull(value);
  const tokens = asRecordOrNull(payload?.tokens);
  const inputTokens = tokenCount(tokens?.input);
  const outputTokens = tokenCount(tokens?.output);
  const totalTokens = tokenCount(tokens?.total ?? tokens?.totalTokens);
  return inputTokens == null || outputTokens == null || totalTokens == null ? null : { inputTokens, outputTokens, totalTokens };
}

function lastAssistantTextFromResponse(value: unknown) {
  const payload = asRecordOrNull(value);
  return asOptionalString(payload?.text);
}

function textFromToolResult(value: unknown) {
  const payload = asRecordOrNull(value);
  if (!payload) return "";
  const content = Array.isArray(payload.content) ? payload.content : [];
  const text = content
    .map((item) => {
      const part = asRecordOrNull(item);
      return asOptionalString(part?.text) ?? "";
    })
    .filter(Boolean)
    .join("\n");
  return text || textFromPayload(payload);
}

function textFromPayload(value: unknown): string {
  if (typeof value === "string") return value;
  const payload = asRecordOrNull(value);
  if (!payload) return "";
  for (const key of ["message", "error", "reason", "detail", "delta", "text"]) {
    const text = asOptionalString(payload[key]);
    if (text) return text;
    const nested = asRecordOrNull(payload[key]);
    const nestedMessage = asOptionalString(nested?.message);
    if (nestedMessage) return nestedMessage;
  }
  try {
    return JSON.stringify(payload);
  } catch {
    return "";
  }
}

function responseErrorMessage(message: PiRawMessage) {
  return textFromPayload(message.error) || textFromPayload(message) || `Pi ${message.command ?? "command"} failed.`;
}

function tokenCount(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function asOptionalString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asRecordOrNull(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    return asRecordOrNull(JSON.parse(value));
  } catch {
    return null;
  }
}

function trimDetail(value: string, limit = 8000) {
  return value.length <= limit ? value : `${value.slice(0, limit)}... [truncated ${value.length - limit} char(s)]`;
}
