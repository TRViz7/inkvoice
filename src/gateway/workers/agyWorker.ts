import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { formatEffortLabel } from "../../shared/runtimeModels.js";
import type { RuntimeExtraOption, RuntimeModelOption, RuntimeThinkingOption, WorkerEventItem } from "../../shared/types.js";
import type { RuntimeCatalog } from "../runtimeCapabilities.js";

type RpcId = string | number;
type JsonObject = Record<string, unknown>;
type PermissionOutcome = { outcome: "cancelled" } | { outcome: "selected"; optionId: string };
export type AgyPermission = { title: string; tool: JsonObject };
interface AgyInput {
  onPromptSubmitted?: () => void;
  promptForNewSession?: () => string;
  allowNewSession?: boolean;
  keepAliveKey?: string;
  cwd: string;
  prompt: string;
  image?: string;
  sessionId: string | null;
  modelId?: string | null;
  thinkingEffort?: string | null;
  mode?: string | null;
  skipPermissionPrompts?: boolean;
  mcp?: { url: string; token: string };
}
type AgyEvent =
  | { type: "session"; sessionId: string }
  | { type: "assistant.delta" | "reasoning.delta"; delta: string }
  | { type: "worker.event"; item: WorkerEventItem };

export interface AgyWorkerAdapterOptions {
  idleTimeoutMs?: number;
  maxIdleConnections?: number;
}

const DEFAULT_AGY_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_AGY_MAX_IDLE_CONNECTIONS = 8;

type IdleAgyConnection = {
  connection: AgyConnection;
  timer: NodeJS.Timeout;
  lastUsedAt: number;
};

function agyMcpKey(mcp?: AgyInput["mcp"]) {
  return mcp ? `${mcp.url}\0${mcp.token}` : "";
}

export class AgyWorkerAdapter {
  /** Optional protocol extension; undefined uses atomic interrupt/queue continuation. */
  steer?: (workerRunId: string, message: string) => Promise<boolean>;
  private readonly connections = new Map<string, AgyConnection>();
  private readonly idleConnections = new Map<string, IdleAgyConnection>();
  private readonly warming = new Map<string, AgyConnection>();
  private readonly disposedKeys = new Set<string>();
  private readonly idleTimeoutMs: number;
  private readonly maxIdleConnections: number;

  constructor(options: AgyWorkerAdapterOptions = {}) {
    this.idleTimeoutMs = Math.max(0, options.idleTimeoutMs ?? DEFAULT_AGY_IDLE_TIMEOUT_MS);
    this.maxIdleConnections = Math.max(0, options.maxIdleConnections ?? DEFAULT_AGY_MAX_IDLE_CONNECTIONS);
  }

  // Only negotiate ACP. Session, MCP binding, permissions and prompt stay turn-scoped.
  warm(key: string, cwd: string, skip: boolean) {
    if (!this.idleTimeoutMs || this.idleConnections.has(key) || this.warming.has(key) ||
        this.warming.size + this.idleConnections.size >= this.maxIdleConnections) return;
    const connection = new AgyConnection(cwd, undefined, undefined, skip);
    this.warming.set(key, connection);
    const timeout = setTimeout(() => connection.close(new Error('ACP warmup timeout')), 15_000);
    void connection.initialize().then(() => {
      if (this.warming.get(key) === connection && !this.idleConnections.has(key) && !connection.isClosed()) {
        this.parkIdleConnection(key, connection);
      } else connection.close();
    }, () => connection.close()).finally(() => {
      clearTimeout(timeout);
      if (this.warming.get(key) === connection) this.warming.delete(key);
    });
  }

  async getCapabilities(cwd: string) {
    const probeOnce = async () => {
      const connection = new AgyConnection(cwd);
      const timeout = setTimeout(() => connection.close(new Error("AGY model discovery timed out.")), 20_000);
      try {
        const initialized = await connection.initialize();
        const session = await connection.openSession(initialized, null);
        const capabilities = record(record(initialized.agentCapabilities).sessionCapabilities);
        if (capabilities.close != null) await connection.closeSession().catch(() => {});
        return parseAgyCatalog(session);
      } finally {
        clearTimeout(timeout);
        connection.close();
      }
    };
    const first = await probeOnce();
    if (first.models.length > 0) return first;
    return probeOnce();
  }

  async runTurn(
    workerRunId: string,
    input: AgyInput,
    onEvent: (event: AgyEvent) => void,
    onPermission: (permission: AgyPermission) => Promise<"approve" | "deny" | null>
  ) {
    const keepAliveKey = input.keepAliveKey?.trim() || "";
    const allowReuse = Boolean(keepAliveKey) && this.idleTimeoutMs > 0 && this.maxIdleConnections > 0;
    if (keepAliveKey) this.disposedKeys.delete(keepAliveKey);

    const runWithConnection = async (connection: AgyConnection, reused: boolean, catalogRetried = false) => {
      let submitted = false;
      this.connections.set(workerRunId, connection);
      try {
        connection.setHandlers(onEvent, onPermission);
        await connection.prompt({
          ...input,
          onPromptSubmitted: () => {
            submitted = true;
            input.onPromptSubmitted?.();
          }
        });
        if (allowReuse && !connection.isClosed() && !connection.wasCancelled() && !this.disposedKeys.has(keepAliveKey)) {
          connection.detachHandlers();
          this.parkIdleConnection(keepAliveKey, connection);
        } else {
          connection.close();
        }
      } catch (error) {
        connection.close();
        if (reused && !submitted && !connection.wasCancelled()) {
          const fresh = new AgyConnection(input.cwd, onEvent, onPermission, input.skipPermissionPrompts === true, agyMcpKey(input.mcp));
          await runWithConnection(fresh, false, catalogRetried);
          return;
        }
        if (!reused && !catalogRetried && !submitted && !connection.wasCancelled() && error instanceof AgyModelCatalogUnavailableError) {
          const fresh = new AgyConnection(input.cwd, onEvent, onPermission, input.skipPermissionPrompts === true, agyMcpKey(input.mcp));
          await runWithConnection(fresh, false, true);
          return;
        }
        throw error;
      } finally {
        if (this.connections.get(workerRunId) === connection) {
          this.connections.delete(workerRunId);
        }
      }
    };

    let connection: AgyConnection | null = null;
    let reused = false;
    if (allowReuse) {
      // An unfinished handshake must never delay a real request or replace its session.
      this.warming.get(keepAliveKey)?.close();
      this.warming.delete(keepAliveKey);
      const candidate = this.takeIdleConnection(keepAliveKey);
      if (candidate) {
        if (candidate.matchesConfig(input)) {
          connection = candidate;
          reused = true;
        } else {
          candidate.close();
        }
      }
    }
    if (!connection) {
      connection = new AgyConnection(input.cwd, onEvent, onPermission, input.skipPermissionPrompts === true, agyMcpKey(input.mcp));
    }
    await runWithConnection(connection, reused);
  }

  closeSession(keepAliveKey: string) {
    const key = keepAliveKey.trim();
    if (!key) return;
    this.warming.get(key)?.close();
    this.warming.delete(key);
    this.disposedKeys.add(key);
    const idle = this.takeIdleConnection(key);
    idle?.close();
  }

  closeAll() {
    for (const connection of this.warming.values()) connection.close();
    this.warming.clear();
    for (const [key] of this.idleConnections) {
      const idle = this.takeIdleConnection(key);
      idle?.close();
    }
  }

  async steerVoice(turnId: string, text: string) {
    return this.connections.get(turnId)?.steerVoice(text) ?? false;
  }

  cancel(workerRunId: string) {
    this.connections.get(workerRunId)?.cancel();
  }

  private takeIdleConnection(keepAliveKey: string): AgyConnection | null {
    const entry = this.idleConnections.get(keepAliveKey);
    if (!entry) return null;
    clearTimeout(entry.timer);
    this.idleConnections.delete(keepAliveKey);
    if (entry.connection.isClosed()) return null;
    return entry.connection;
  }

  private parkIdleConnection(keepAliveKey: string, connection: AgyConnection) {
    const existing = this.takeIdleConnection(keepAliveKey);
    if (existing && existing !== connection) existing.close();
    const timer = setTimeout(() => {
      const entry = this.idleConnections.get(keepAliveKey);
      if (entry?.connection !== connection) return;
      this.idleConnections.delete(keepAliveKey);
      connection.close();
    }, this.idleTimeoutMs);
    timer.unref?.();
    this.idleConnections.set(keepAliveKey, { connection, timer, lastUsedAt: Date.now() });
    this.evictExcessIdleConnections(keepAliveKey);
  }

  private evictExcessIdleConnections(protectedKey: string) {
    while (this.idleConnections.size > this.maxIdleConnections) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [key, entry] of this.idleConnections) {
        if (key === protectedKey) continue;
        if (entry.lastUsedAt < oldestTime) {
          oldestTime = entry.lastUsedAt;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      const evicted = this.takeIdleConnection(oldestKey);
      evicted?.close();
    }
  }
}

class AgyConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<RpcId, { resolve: (value: JsonObject) => void; reject: (error: Error) => void }>();
  private readonly permissions = new Set<RpcId>();
  private readonly tools = new Map<string, WorkerEventItem>();
  private nextId = 1;
  private stderr = "";
  private initialized: JsonObject | null = null;
  private sessionSnapshot: JsonObject | null = null;
  private appliedSettings: { modelId: string | null; thinkingEffort: string | null; mode: string | null } | null = null;
  private sessionId: string | null = null;
  private prompting = false;
  private readonly steering = new Set<Promise<JsonObject>>();
  private cancelled = false;
  private closed = false;
  private cancelTimer?: NodeJS.Timeout;

  constructor(
    private readonly cwd: string,
    private onEvent: (event: AgyEvent) => void = () => {},
    private onPermission: (permission: AgyPermission) => Promise<"approve" | "deny" | null> = async () => null,
    private readonly skipPermissionPrompts = false,
    private mcpKey = ""
  ) {
    const binary = process.env.INKVOICE_AGY_BIN?.trim() || "agy";
    const args = ["acp", "--stdio"];
    if (skipPermissionPrompts) args.push("--dangerously-skip-permissions");
    this.child = spawn(binary, args, { cwd });
    this.child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4096);
    });
    this.child.stdin.on("error", (error) => this.close(error));
    this.child.once("error", (error: NodeJS.ErrnoException) => this.close(new Error(
      error.code === "ENOENT"
        ? `Could not start AGY (${binary}) in ${cwd}. Check the workspace directory and INKVOICE_AGY_BIN.`
        : error.message
    )));
    this.child.once("close", (code, signal) => this.close(new Error(
      `AGY exited (${signal ?? code}).${this.stderr.trim() ? ` ${this.stderr.trim()}` : ""}`
    )));
    const stdout = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    stdout.on("error", (error) => this.close(error));
    stdout.on("line", (line) => {
      if (!line.trim() || this.closed) return;
      try {
        this.handleMessage(record(JSON.parse(line)));
      } catch (error) {
        this.close(error instanceof Error ? error : new Error("Invalid AGY ACP message."));
      }
    });
  }

  isClosed() {
    return this.closed;
  }

  wasCancelled() {
    return this.cancelled;
  }

  matchesConfig(input: Pick<AgyInput, "cwd" | "skipPermissionPrompts" | "mcp">) {
    return !this.closed &&
      this.cwd === input.cwd &&
      this.skipPermissionPrompts === (input.skipPermissionPrompts === true) &&
      (!this.sessionId || this.mcpKey === agyMcpKey(input.mcp));
  }

  setHandlers(
    onEvent: (event: AgyEvent) => void,
    onPermission: (permission: AgyPermission) => Promise<"approve" | "deny" | null>
  ) {
    this.onEvent = onEvent;
    this.onPermission = onPermission;
  }

  detachHandlers() {
    this.prompting = false;
    this.tools.clear();
    this.onEvent = () => {};
    this.onPermission = async () => null;
  }

  async initialize() {
    const initialized = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "inkvoice", version: "0.3.0" }
    });
    if (initialized.protocolVersion !== 1) throw new Error("AGY returned an unsupported ACP protocol version.");
    this.initialized = initialized;
    return initialized;
  }

  async openSession(initialized: JsonObject, previousSessionId: string | null, mcp?: AgyInput["mcp"]) {
    this.mcpKey = agyMcpKey(mcp);
    const capabilities = record(initialized.agentCapabilities);
    const params = { cwd: this.cwd, mcpServers: mcp ? [agyMcpServer(capabilities, mcp)] : [] };
    if (!previousSessionId) {
      const session = await this.request("session/new", params);
      this.sessionId = text(session.sessionId) ?? null;
      if (!this.sessionId) throw new Error("AGY did not return a session ID.");
      this.sessionSnapshot = session;
      this.appliedSettings = null;
      return session;
    }
    const sessionCapabilities = record(capabilities.sessionCapabilities);
    const savedSession = { ...params, sessionId: previousSessionId };
    const method = sessionCapabilities.resume != null ? "session/resume" : capabilities.loadSession === true ? "session/load" : null;
    if (!method) throw new Error("This AGY installation cannot load conversations via ACP. Update AGY or start a new InkVoice session.");
    const session = await this.request(method, savedSession);
    this.sessionId = previousSessionId;
    this.sessionSnapshot = session;
    this.appliedSettings = null;
    return session;
  }

  closeSession() {
    return this.request("session/close", { sessionId: this.sessionId });
  }

  async prompt(input: AgyInput) {
    this.tools.clear();
    this.cancelled = false;
    this.prompting = false;
    const startupTimeout = setTimeout(() => this.close(new Error("AGY ACP session setup timed out.")), 30_000);
    try {
      const initialized = this.initialized ?? await this.initialize();
      const canReuseSession = Boolean(this.sessionId && (!input.sessionId || input.sessionId === this.sessionId));
      const session = canReuseSession
        ? (this.sessionSnapshot ?? {})
        : await this.openSession(initialized, input.sessionId, input.mcp).catch(error => {
            if (!input.allowNewSession || !input.sessionId || !isMissingSession(error, input.sessionId)) throw error;
            return this.openSession(initialized, null, input.mcp);
          });
      if (!this.sessionId) throw new Error("AGY did not return a session ID.");
      this.onEvent({ type: "session", sessionId: this.sessionId });

      const nextModelId = input.modelId ?? null;
      const nextThinking = input.thinkingEffort ?? null;
      const nextMode = input.mode ?? null;
      const prev = this.appliedSettings;
      if (!prev) {
        await applyAgySettings(session, input, async (configId, value) => {
          const updated = await this.request("session/set_config_option", { sessionId: this.sessionId, configId, value });
          this.sessionSnapshot = updated;
          return updated;
        });
        this.appliedSettings = { modelId: nextModelId, thinkingEffort: nextThinking, mode: nextMode };
      } else {
        const modelChanged = nextModelId !== prev.modelId;
        const thinkingChanged = modelChanged || nextThinking !== prev.thinkingEffort;
        const modeChanged = nextMode !== prev.mode;
        if (modelChanged || thinkingChanged || modeChanged) {
          await applyAgySettings(
            this.sessionSnapshot ?? session,
            {
              modelId: modelChanged ? input.modelId : undefined,
              thinkingEffort: thinkingChanged ? input.thinkingEffort : undefined,
              mode: modeChanged ? input.mode : undefined
            },
            async (configId, value) => {
              const updated = await this.request("session/set_config_option", { sessionId: this.sessionId, configId, value });
              this.sessionSnapshot = updated;
              return updated;
            }
          );
          this.appliedSettings = { modelId: nextModelId, thinkingEffort: nextThinking, mode: nextMode };
        }
      }
    } finally {
      clearTimeout(startupTimeout);
    }

    if (this.cancelled || this.closed) throw new Error("AGY turn cancelled before prompt submission.");
    const prompt = this.sessionId !== input.sessionId ? input.promptForNewSession?.() ?? input.prompt : input.prompt;
    this.prompting = true;
    input.onPromptSubmitted?.();
    try {
      const supportsImage = record(record(this.initialized?.agentCapabilities).promptCapabilities).image === true;
      const result = await this.request("session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text: prompt },
          ...(input.image && supportsImage ? [{ type: 'image', mimeType: 'image/png', data: input.image }] : [])]
      });
      // Do not detach the handlers or reuse this session while a follow-up is still streaming.
      while (this.steering.size && !this.cancelled) await Promise.allSettled([...this.steering]);
      if (result.stopReason === "cancelled") throw new Error("AGY cancelled the turn.");
      if (result.stopReason === "refusal") throw new Error("AGY declined the request.");
    } finally {
      this.prompting = false;
    }
  }

  async steerVoice(text: string) {
    if (!this.prompting || !this.sessionId || this.closed || this.cancelled) return false;
    // ACP treats a second prompt on the live session as steering. Never start or resume here.
    const receipt = this.request("session/prompt", {
      sessionId: this.sessionId, prompt: [{ type: "text", text }]
    });
    this.steering.add(receipt);
    try {
      const result = await receipt;
      if (this.cancelled || result.stopReason === 'cancelled' || result.stopReason === 'refusal') {
        throw new Error('AGY did not accept the voice update.');
      }
      return true;
    } catch (error) {
      if (error instanceof Error && /already in progress|session is busy|concurrent prompts.*not supported/i.test(error.message)) return false;
      throw error;
    } finally {
      this.steering.delete(receipt);
    }
  }

  cancel() {
    if (this.closed || this.cancelled) return;
    this.cancelled = true;
    if (!this.prompting) {
      this.close(new Error("AGY turn cancelled."));
      return;
    }
    this.send({ method: "session/cancel", params: { sessionId: this.sessionId } });
    for (const id of this.permissions) this.respondToPermission(id, { outcome: "cancelled" });
    this.cancelTimer = setTimeout(() => this.close(new Error("AGY turn cancelled.")), 2_000);
  }

  close(error?: Error) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.cancelTimer);
    this.permissions.clear();
    for (const request of this.pending.values()) request.reject(error ?? new Error("AGY connection closed."));
    this.pending.clear();
    this.child.stdin.destroy();
    this.child.kill(error ? "SIGKILL" : "SIGTERM");
  }

  private request(method: string, params: JsonObject) {
    if (this.closed) return Promise.reject(new Error("AGY connection closed."));
    const id = this.nextId++;
    return new Promise<JsonObject>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  private send(message: JsonObject) {
    if (!this.closed) this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private handleMessage(message: JsonObject) {
    const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
    if (typeof message.method === "string") {
      const params = record(message.params);
      const active = this.prompting && !this.cancelled && params.sessionId === this.sessionId;
      if (message.method === "session/update" && active) this.handleUpdate(record(params.update));
      if (id === null) return;
      if (message.method === "session/request_permission") {
        this.permissions.add(id);
        if (active) void this.handlePermission(id, params);
        else this.respondToPermission(id, { outcome: "cancelled" });
      } else {
        this.send({ id, error: { code: -32601, message: "Unsupported ACP client method." } });
      }
      return;
    }
    if (id === null) return;
    const request = this.pending.get(id);
    if (!request) return;
    this.pending.delete(id);
    if (message.error) {
      const error = record(message.error);
      request.reject(new Error(error.code === -32000
        ? "AGY requires authentication. Run agy acp --login as the gateway user."
        : `AGY: ${text(error.message) ?? "ACP request failed."}`));
    } else {
      request.resolve(record(message.result));
    }
  }

  private handleUpdate(update: JsonObject) {
    if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
      const content = record(update.content);
      if (content.type !== "text" || typeof content.text !== "string" || !content.text) return;
      this.onEvent({ type: update.sessionUpdate === "agent_message_chunk" ? "assistant.delta" : "reasoning.delta", delta: content.text });
      return;
    }
    const toolCallId = text(update.toolCallId);
    if (!toolCallId || (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")) return;
    const previous = this.tools.get(toolCallId);
    const item: WorkerEventItem = {
      kind: workerEventKind(update.kind, previous?.kind),
      title: text(update.title) ?? previous?.title ?? "AGY tool",
      status: update.status === "completed" || update.status === "failed" ? update.status : previous?.status ?? "running",
      path: toolPaths(update)[0] ?? previous?.path,
      detail: toolDetail(update) ?? previous?.detail,
      metadata: {
        toolCallId,
        ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : previous?.metadata?.rawInput !== undefined ? { rawInput: previous.metadata.rawInput } : {})
      }
    };
    this.tools.set(toolCallId, item);
    this.onEvent({ type: "worker.event", item });
  }

  private async handlePermission(id: RpcId, params: JsonObject) {
    const tool = record(params.toolCall);
    const options = Array.isArray(params.options) ? params.options.map(record) : [];
    let decision: "approve" | "deny" | null = null;
    try {
      if (options.some((option) => option.kind === "allow_once" && text(option.optionId))) {
        decision = await this.onPermission({ title: text(tool.title) ?? "AGY tool", tool });
      } else {
        decision = "deny";
      }
    } catch (error) {
      this.close(error instanceof Error ? error : new Error("Could not handle AGY tool approval."));
      return;
    }
    const optionKind = decision === "approve" ? "allow_once" : "reject_once";
    const optionId = decision ? text(options.find((option) => option.kind === optionKind && text(option.optionId))?.optionId) : undefined;
    this.respondToPermission(id, optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" });
  }

  private respondToPermission(id: RpcId, outcome: PermissionOutcome) {
    if (this.permissions.delete(id)) this.send({ id, result: { outcome } });
  }
}

function isMissingSession(error: unknown, id: string) {
  return error instanceof Error && [
    "agy: session not found",
    `agy: session not found: ${id.toLowerCase()}`,
    "agy: conversation not found"
  ].includes(error.message.toLowerCase().replace(/\.$/, ""));
}

function agyMcpServer(capabilities: JsonObject, mcp: NonNullable<AgyInput["mcp"]>) {
  if (record(capabilities.mcpCapabilities).http === true) {
    return { type: "http", name: "inkvoice", url: mcp.url, headers: [{ name: "Authorization", value: `Bearer ${mcp.token}` }] };
  }
  const source = import.meta.url.endsWith(".ts");
  const bridge = fileURLToPath(new URL(source ? "./runtimeMcpStdio.ts" : "./runtimeMcpStdio.js", import.meta.url));
  return {
    name: "inkvoice", command: process.execPath,
    args: source ? ["--import", "tsx", bridge] : [bridge],
    env: [{ name: "INKVOICE_RUNTIME_MCP_URL", value: mcp.url }, { name: "INKVOICE_RUNTIME_MCP_TOKEN", value: mcp.token }]
  };
}

function configOption(response: JsonObject, id: string) {
  return Array.isArray(response.configOptions) ? response.configOptions.map(record).find((option) => option.id === id) : undefined;
}

function selectOptions(options: unknown): RuntimeThinkingOption[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((item): RuntimeThinkingOption[] => {
    const option = record(item);
    if (Array.isArray(option.options)) return selectOptions(option.options);
    const value = text(option.value);
    return value ? [{ value, label: text(option.name) ?? formatEffortLabel(value), description: text(option.description) }] : [];
  });
}

export class AgyModelCatalogUnavailableError extends Error {
  constructor(modelId: string) {
    super(`AGY failed to load available models (upstream network/proxy timeout) while selecting "${modelId}". Please check AGY network/proxy connectivity and retry.`);
    this.name = "AgyModelCatalogUnavailableError";
  }
}

function hasAgyModelCatalog(session: JsonObject): boolean {
  const modelOption = configOption(session, "model");
  if (selectOptions(modelOption?.options).length > 0) return true;
  const nativeModels = record(session.models);
  return Array.isArray(nativeModels.availableModels) && nativeModels.availableModels.length > 0;
}

function isUnknownAgyModelError(error: unknown): boolean {
  return error instanceof Error && /unknown model id/i.test(error.message);
}

function normalizeAgyModelSelection(
  session: JsonObject,
  modelId: string | null | undefined,
  thinkingEffort: string | null | undefined
): { modelId: string | null | undefined; thinkingEffort: string | null | undefined } {
  if (!modelId) return { modelId, thinkingEffort };
  const modelChoices = selectOptions(configOption(session, "model")?.options);
  if (!modelChoices.length || modelChoices.some((option) => option.value === modelId)) {
    return { modelId, thinkingEffort };
  }
  const matchedBase = modelChoices
    .filter((option) => modelId.startsWith(`${option.value}-`))
    .sort((a, b) => b.value.length - a.value.length)[0];
  if (!matchedBase) return { modelId, thinkingEffort };
  const suffix = modelId.slice(matchedBase.value.length + 1);
  if (!suffix || suffix.includes("-")) return { modelId, thinkingEffort };
  return {
    modelId: matchedBase.value,
    thinkingEffort: thinkingEffort ?? suffix
  };
}

export async function applyAgySettings(
  session: JsonObject,
  input: Pick<AgyInput, "modelId" | "thinkingEffort" | "mode">,
  set: (id: string, value: string) => Promise<JsonObject>
) {
  const normalized = normalizeAgyModelSelection(session, input.modelId, input.thinkingEffort);
  let model = session;
  if (normalized.modelId) {
    try {
      model = await set("model", normalized.modelId);
    } catch (error) {
      if (isUnknownAgyModelError(error) && !hasAgyModelCatalog(session)) {
        throw new AgyModelCatalogUnavailableError(normalized.modelId);
      }
      throw error;
    }
  }
  const thought = configOption(model, "thought_level");
  if (normalized.thinkingEffort && (!Array.isArray(model.configOptions) || selectOptions(thought?.options).some((option) => option.value === normalized.thinkingEffort))) {
    await set("thought_level", normalized.thinkingEffort);
  }
  if (input.mode) await set("mode", input.mode);
}

const AGY_EFFORTS = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

function effortOrder(value: string) {
  const index = AGY_EFFORTS.indexOf(value);
  return index < 0 ? AGY_EFFORTS.length : index;
}

export function parseAgyCatalog(session: JsonObject): RuntimeCatalog {
  const modelOption = configOption(session, "model");
  const thoughtOption = configOption(session, "thought_level");
  const mode = configOption(session, "mode");
  const nativeModels = record(session.models);
  const combinations = Array.isArray(nativeModels.availableModels) ? nativeModels.availableModels.map(record) : [];
  const choices = selectOptions(modelOption?.options);
  const current = text(modelOption?.currentValue) ?? text(nativeModels.currentModelId);
  const reportedThought = text(thoughtOption?.currentValue);
  const models: RuntimeModelOption[] = (choices.length ? choices : combinations.flatMap((item) => {
    const id = text(item.modelId);
    return id ? [{ value: id, label: text(item.name) ?? id, description: text(item.description) }] : [];
  })).map((base) => {
    const prefix = `${base.value}-`;
    const exact = combinations.some((item) => item.modelId === base.value);
    const variants = exact ? [] : combinations.filter((item) => {
      const id = text(item.modelId);
      return id?.startsWith(prefix) && !choices.some((choice) =>
        choice.value.startsWith(prefix) && (id === choice.value || id.startsWith(`${choice.value}-`)));
    });
    const reported = base.value === current ? selectOptions(thoughtOption?.options) : [];
    const thinkingOptions = reported.length ? reported : variants.flatMap((item) => {
      const value = text(item.modelId)?.slice(prefix.length);
      if (!value || value.includes("-")) return [];
      const label = text(item.name)?.match(/\(([^()]+)\)\s*$/)?.[1] ?? formatEffortLabel(value);
      return [{ value, label, description: text(item.description) }];
    }).sort((a, b) => effortOrder(a.value) - effortOrder(b.value));
    const defaultThinkingValue = [base.value === current ? reportedThought : undefined, "medium"]
      .find((value) => thinkingOptions.some((item) => item.value === value)) ?? thinkingOptions[0]?.value ?? null;
    return {
      id: base.value, label: base.label, description: base.description ?? null,
      supportsThinking: thinkingOptions.length > 0, thinkingOptions, defaultThinkingValue
    };
  });
  const selected = models.find((model) => model.id === current) ?? models[0];
  const options = selectOptions(mode?.options);
  const extraOptions: RuntimeExtraOption[] = mode && options.length
    ? [{ id: "mode", label: text(mode.name) ?? "Mode", currentValue: text(mode.currentValue) ?? null, options }]
    : [];
  return { models, defaultModelId: selected?.id ?? null, defaultThinkingValue: selected?.defaultThinkingValue ?? null, extraOptions };
}

function workerEventKind(kind: unknown, previous?: WorkerEventItem["kind"]): WorkerEventItem["kind"] {
  switch (kind) {
    case "execute":
      return "command";
    case "edit":
    case "delete":
    case "move":
      return "file_change";
    case "read":
    case "search":
    case "fetch":
    case "think":
    case "other":
      return "artifact";
    default:
      return previous ?? "artifact";
  }
}

function toolPaths(tool: JsonObject) {
  const locations = Array.isArray(tool.locations) ? tool.locations : [];
  const content = Array.isArray(tool.content) ? tool.content : [];
  return [...new Set([...locations, ...content].flatMap((item) => {
    const path = text(record(item).path);
    return path ? [path] : [];
  }))];
}

export function agyPermissionDetails(tool: JsonObject) {
  const details = [text(tool.kind), ...toolPaths(tool), tool.rawInput == null ? undefined : printable(tool.rawInput)];
  return details.filter(Boolean).join("\n");
}

function toolDetail(tool: JsonObject) {
  const content = Array.isArray(tool.content) ? tool.content : [];
  const textBlocks = content.flatMap((item) => {
    const block = record(record(item).content);
    return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
  });
  const detail = textBlocks.join("\n") || (tool.rawOutput != null ? printable(tool.rawOutput) : agyPermissionDetails(tool));
  return detail ? detail.slice(0, 8000) : undefined;
}

function printable(value: unknown) {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function record(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}
