import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { formatEffortLabel } from "../../shared/runtimeModels.js";
import type { RuntimeModelOption, WorkerEventItem } from "../../shared/types.js";
import type { RuntimeCatalog } from "../runtimeCapabilities.js";

export type WorkerEvent =
  | { type: "thread.started"; item: WorkerEventItem }
  | { type: "turn.started"; item: WorkerEventItem }
  | { type: "item.started"; item: WorkerEventItem }
  | { type: "item.completed"; item: WorkerEventItem }
  | { type: "turn.completed"; item: WorkerEventItem }
  | { type: "turn.failed"; item: WorkerEventItem; error: string };

export type CodexPermission = {
  title: string;
  body: string;
  details: Record<string, unknown>;
};

export interface CodexWorkerInput {
  image?: string;
  onPromptSubmitted?: () => void;
  promptForNewSession?: () => string;
  allowNewSession?: boolean;
  prompt: string;
  cwd?: string;
  threadId?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  skipPermissionPrompts?: boolean;
  onPermission?: (permission: CodexPermission) => Promise<"approve" | "deny" | null>;
  mcp?: { url: string; token: string };
  skills?: CodexWorkerSkillReference[];
}

export interface CodexWorkerReplyInput extends Omit<CodexWorkerInput, "prompt" | "threadId"> {
  message: string;
  threadId: string;
}

export interface CodexWorkerSkillReference {
  name: string;
  path: string;
}

export interface CodexWorkerTurnResult {
  threadId: string;
  turnId: string | null;
  finalMessage: string | null;
}

export type CodexWorkerEventSink = (event: WorkerEvent) => void;

type JsonRpcId = number | string;
type JsonObject = Record<string, unknown>;
type JsonRpcMessage = JsonObject & { id?: JsonRpcId; method?: string; params?: unknown; result?: unknown; error?: { message?: string; code?: number } };

type ThreadListener = (message: JsonRpcMessage) => void;
type ActiveWorkerRun = { cancelled: boolean; interrupt?: () => Promise<unknown>; interruptRequest?: Promise<unknown>; steer?: (text: string) => Promise<boolean> };

function buildCodexTurnInput(prompt: string, skills: CodexWorkerSkillReference[]) {
  return [
    { type: "text", text: prompt, text_elements: [] },
    ...skills.map((skill) => ({
      type: "skill",
      name: skill.name,
      path: skill.path
    }))
  ];
}

export class CodexWorkerAdapter {
  /** Optional protocol extension; undefined uses atomic interrupt/queue continuation. */
  steer?: (workerRunId: string, message: string) => Promise<boolean>;
  private readonly client = new CodexAppServerClient();
  private readonly activeRuns = new Map<string, ActiveWorkerRun>();

  async getCapabilities() {
    const client = await this.client.connect();
    return client.getCapabilities();
  }

  async start(workerRunId: string, input: CodexWorkerInput, onEvent: CodexWorkerEventSink): Promise<CodexWorkerTurnResult> {
    return this.send(workerRunId, input, onEvent);
  }

  async reply(workerRunId: string, input: CodexWorkerReplyInput, onEvent: CodexWorkerEventSink): Promise<CodexWorkerTurnResult> {
    return this.send(workerRunId, { ...input, prompt: input.message }, onEvent, true);
  }

  private async send(workerRunId: string, input: CodexWorkerInput, onEvent: CodexWorkerEventSink, isReply = false) {
    const run: ActiveWorkerRun = { cancelled: false };
    this.activeRuns.set(workerRunId, run);
    try {
      const client = await this.client.connect();
      const savedThreadId = input.threadId;
      let skippedResume = false;
      let threadId: string;
      if (savedThreadId && client.isThreadReady(savedThreadId, input.cwd, input)) {
        threadId = savedThreadId;
        skippedResume = true;
      } else if (savedThreadId) {
        threadId = await client.resumeThread(savedThreadId, input.cwd, input)
          .catch(error => {
            if (!input.allowNewSession || !isMissingThread(error, savedThreadId)) throw error;
            return client.startThread(input.cwd, input);
          });
      } else {
        threadId = await client.startThread(input.cwd, input);
      }
      onEvent({
        type: "thread.started",
        item: { kind: "status", title: "Codex thread ready", status: "running", detail: threadId, metadata: { threadId } }
      });
      if (run.cancelled) return { threadId, turnId: null, finalMessage: null };
      try {
        return await this.runTurn(run, client, threadId, input, onEvent, isReply);
      } catch (error) {
        if (!skippedResume || run.cancelled || !isMissingThread(error, threadId)) throw error;
        client.forgetThread(threadId);
        const reloadedThreadId = await client.resumeThread(threadId, input.cwd, input)
          .catch(resumeError => {
            if (!input.allowNewSession || !isMissingThread(resumeError, threadId)) throw resumeError;
            return client.startThread(input.cwd, input);
          });
        if (run.cancelled) return { threadId: reloadedThreadId, turnId: null, finalMessage: null };
        return await this.runTurn(run, client, reloadedThreadId, input, onEvent, isReply);
      }
    } finally {
      if (run.interruptRequest) await run.interruptRequest.catch(() => {});
      this.activeRuns.delete(workerRunId);
    }
  }

  async steerVoice(turnId: string, text: string) {
    const run = this.activeRuns.get(turnId);
    if (!run?.steer || run.cancelled) return false;
    return run.steer(text);
  }

  async cancel(workerRunId: string) {
    const run = this.activeRuns.get(workerRunId);
    if (!run || run.cancelled) return false;
    run.cancelled = true;
    if (!run.interrupt) return false;
    try {
      await run.interrupt();
      return true;
    } catch {
      return false;
    }
  }

  private async runTurn(
    run: ActiveWorkerRun,
    client: CodexAppServerClient,
    threadId: string,
    input: CodexWorkerInput,
    onEvent: CodexWorkerEventSink,
    isReply: boolean
  ): Promise<CodexWorkerTurnResult> {
    let activeTurnId: string | null = null;
    let finalMessage: string | null = null;
    let messageDeltaBuffer = "";
    let messageDeltaParams: JsonObject = {};
    let messageDeltaTimer: NodeJS.Timeout | null = null;
    let emittedFirstDelta = false;
    let settled = false;
    let unsubscribe = () => {};
    const unregisterPermission = input.onPermission ? client.registerPermissionHandler(threadId, input.onPermission) : () => {};

    const flushMessageDeltaBuffer = () => {
      if (messageDeltaTimer) {
        clearTimeout(messageDeltaTimer);
        messageDeltaTimer = null;
      }
      if (!messageDeltaBuffer) return;
      const chunk = messageDeltaBuffer;
      const metadata = messageDeltaParams;
      messageDeltaBuffer = "";
      messageDeltaParams = {};
      onEvent({
        type: "item.completed",
        item: { kind: "message", title: "Worker message", status: "completed", detail: chunk, metadata }
      });
    };

    const setTurnId = (turnId: string | null) => {
      if (!turnId || activeTurnId) return;
      activeTurnId = turnId;
      run.steer = async text => !settled && client.steerTurn(threadId, turnId, text);
      run.interrupt = () => run.interruptRequest ??= client.interruptTurn(threadId, turnId);
      if (run.cancelled) void run.interrupt().catch(() => {});
    };

    const completion = new Promise<CodexWorkerTurnResult>((resolve, reject) => {
      unsubscribe = client.subscribeThread(threadId, (message) => {
        const method = typeof message.method === "string" ? message.method : "";
        const params = isRecord(message.params) ? message.params : {};
        const turnId = turnIdFromParams(params);
        if (turnId && activeTurnId && turnId !== activeTurnId) return;

        try {
          if (method === "turn/started") {
            setTurnId(turnId);
            onEvent({
              type: "turn.started",
              item: { kind: "status", title: "Codex turn started", status: "running", metadata: { threadId, turnId: activeTurnId } }
            });
            return;
          }

          if (method === "item/agentMessage/delta") {
            const delta = typeof params.delta === "string" ? params.delta : "";
            if (delta) {
              finalMessage = appendText(finalMessage, delta);
              messageDeltaBuffer += delta;
              messageDeltaParams = params;
              if (!emittedFirstDelta || messageDeltaBuffer.includes("\n") || messageDeltaBuffer.length >= 80) {
                emittedFirstDelta = true;
                flushMessageDeltaBuffer();
              } else if (!messageDeltaTimer) {
                messageDeltaTimer = setTimeout(() => {
                  messageDeltaTimer = null;
                  if (!settled) flushMessageDeltaBuffer();
                }, 32);
                messageDeltaTimer.unref?.();
              }
            }
            return;
          }

          if (
            (method === "item/started" || method === "item/completed") &&
            isRecord(params.item) &&
            params.item.type === "agentMessage" &&
            finalMessage
          ) {
            return;
          }

          if (messageDeltaBuffer) flushMessageDeltaBuffer();

          const event = normalizeAppServerNotification(message);
          if (event) {
            onEvent(event);
            if (event.item.kind === "message" && event.item.title === "Worker message" && event.item.detail) {
              finalMessage = appendText(finalMessage, event.item.detail);
            }
          }

          if (method === "turn/completed") {
            flushMessageDeltaBuffer();
            const status = turnStatusFromParams(params);
            const error = turnErrorFromParams(params);
            const completedTurnId = turnId ?? activeTurnId;
            settled = true;
            unsubscribe();
            if (status === "failed" || error) {
              const messageText = error ?? "Codex turn failed.";
              onEvent({
                type: "turn.failed",
                item: { kind: "status", title: "Codex turn failed", status: "failed", detail: messageText, metadata: { threadId, turnId: completedTurnId } },
                error: messageText
              });
              reject(new Error(messageText));
              return;
            }
            if (status === "interrupted") {
              const messageText = "Codex turn was interrupted.";
              onEvent({
                type: "turn.failed",
                item: { kind: "status", title: "Codex turn interrupted", status: "failed", detail: messageText, metadata: { threadId, turnId: completedTurnId } },
                error: messageText
              });
              reject(new Error(messageText));
              return;
            }
            onEvent({
              type: "turn.completed",
              item: { kind: "status", title: "Codex turn completed", status: "completed", metadata: { threadId, turnId: completedTurnId } }
            });
            resolve({ threadId, turnId: completedTurnId, finalMessage });
          }

          if (method === "error") {
            const messageText = turnErrorFromParams(params) ?? "Codex app-server reported an error.";
            const willRetry = params.willRetry === true || /^reconnecting\b/i.test(messageText.trim());
            if (willRetry) {
              onEvent({
                type: "item.completed",
                item: {
                  kind: "status",
                  title: "Codex reconnecting",
                  status: "running",
                  detail: messageText,
                  metadata: { threadId, turnId: turnId ?? activeTurnId, willRetry: true }
                }
              });
              return;
            }
            flushMessageDeltaBuffer();
            settled = true;
            unsubscribe();
            reject(new Error(messageText));
          }
        } catch (error) {
          flushMessageDeltaBuffer();
          settled = true;
          unsubscribe();
          reject(error);
        }
      });
    });

    try {
      const prompt = threadId !== input.threadId ? input.promptForNewSession?.() ?? input.prompt : input.prompt;
      input.onPromptSubmitted?.();
      const started = client.startTurn(threadId, prompt, input.cwd, input.skills, {
        image: input.image,
        model: input.model,
        effort: input.reasoningEffort,
        skipPermissionPrompts: input.skipPermissionPrompts
      }).then((response) => {
        if (settled) return;
        setTurnId(turnIdFromParams(response));
        if (!isReply) onEvent({
          type: "item.completed",
          item: { kind: "message", title: "Worker prompt", status: "completed", detail: "Worker prompt sent.", metadata: { threadId, turnId: activeTurnId } }
        });
      });
      const [result] = await Promise.all([completion, started]);
      return result;
    } finally {
      if (messageDeltaTimer) {
        clearTimeout(messageDeltaTimer);
        messageDeltaTimer = null;
      }
      settled = true;
      unsubscribe();
      unregisterPermission();
    }
  }
}

class CodexAppServerClient {
  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private nextId = 1;
  private connected: Promise<this> | null = null;
  private readonly pending = new Map<JsonRpcId, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly threadListeners = new Map<string, Set<ThreadListener>>();
  private readonly permissionHandlers = new Map<string, NonNullable<CodexWorkerInput["onPermission"]>>();
  private readonly startedThreads = new Set<string>();
  private readonly loadedThreadFingerprints = new Map<string, string>();
  private hasExternalInkvoiceMcp = false;

  isThreadReady(threadId: string, cwd?: string, options?: Pick<CodexWorkerInput, "model" | "mcp" | "skipPermissionPrompts">) {
    return Boolean(
      this.child &&
      this.loadedThreadFingerprints.get(threadId) === codexThreadFingerprint(cwd, options, this.hasExternalInkvoiceMcp)
    );
  }

  forgetThread(threadId: string) {
    this.loadedThreadFingerprints.delete(threadId);
    this.startedThreads.delete(threadId);
  }

  async connect() {
    if (this.connected) return this.connected;
    this.connected = this.start();
    return this.connected;
  }

  async getCapabilities() {
    const config = this.request("config/read", {}, 20_000);
    const list = async () => {
      const models: unknown[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const response = await this.request("model/list", cursor ? { cursor } : {}, 20_000);
        const page = isRecord(response) ? response : {};
        if (Array.isArray(page.data)) models.push(...page.data);
        cursor = optionalString(page.nextCursor);
        if (cursor && seen.has(cursor)) throw new Error("Codex returned a repeated model catalog cursor.");
        if (cursor) seen.add(cursor);
      } while (cursor);
      return models;
    };
    const [models, settings] = await Promise.all([list(), config]);
    const rawConfig = isRecord(settings) && isRecord(settings.config) ? settings.config : {};
    this.hasExternalInkvoiceMcp = Boolean(isRecord(rawConfig.mcp_servers) && isRecord(rawConfig.mcp_servers.inkvoice));
    return parseCodexCatalog(models, settings);
  }

  async startThread(cwd?: string, options?: Pick<CodexWorkerInput, "model" | "mcp" | "skipPermissionPrompts">) {
    const disableExternalInkvoice = this.hasExternalInkvoiceMcp;
    const result = await this.request("thread/start", {
      cwd: cwd || null,
      sandbox: "danger-full-access",
      approvalPolicy: options?.skipPermissionPrompts === false ? "on-request" : "never",
      serviceName: "inkvoice",
      threadSource: "inkvoice",
      ...codexThreadOverrides(options, disableExternalInkvoice)
    });
    const threadId = threadIdFromResult(result);
    if (!threadId) throw new Error("Codex app-server did not return a thread id.");
    this.startedThreads.add(threadId);
    this.loadedThreadFingerprints.set(threadId, codexThreadFingerprint(cwd, options, disableExternalInkvoice));
    return threadId;
  }

  async resumeThread(threadId: string, cwd?: string, options?: Pick<CodexWorkerInput, "model" | "mcp" | "skipPermissionPrompts">) {
    const disableExternalInkvoice = this.hasExternalInkvoiceMcp;
    const fingerprint = codexThreadFingerprint(cwd, options, disableExternalInkvoice);
    try {
      const result = await this.request("thread/resume", {
        threadId,
        cwd: cwd || null,
        sandbox: "danger-full-access",
        approvalPolicy: options?.skipPermissionPrompts === false ? "on-request" : "never",
        ...codexThreadOverrides(options, disableExternalInkvoice)
      });
      const resolvedId = threadIdFromResult(result) ?? threadId;
      this.loadedThreadFingerprints.set(resolvedId, fingerprint);
      return resolvedId;
    } catch (error) {
      // A thread started on this connection can still be loaded before its first turn is saved.
      if (this.startedThreads.has(threadId) && isMissingThread(error, threadId)) {
        this.loadedThreadFingerprints.set(threadId, fingerprint);
        return threadId;
      }
      throw error;
    }
  }

  async startTurn(
    threadId: string,
    prompt: string,
    cwd?: string,
    skills: CodexWorkerSkillReference[] = [],
    options?: { model?: string | null; effort?: string | null; skipPermissionPrompts?: boolean; image?: string }
  ) {
    return this.request("turn/start", {
      threadId,
      cwd: cwd || null,
      approvalPolicy: options?.skipPermissionPrompts === false ? "on-request" : "never",
      sandboxPolicy: { type: "dangerFullAccess" },
      input: [...buildCodexTurnInput(prompt, skills),
        ...(options?.image ? [{type: 'image', url: `data:image/png;base64,${options.image}`}] : [])],
      ...(options?.model ? { model: options.model } : {}),
      ...(options?.effort ? { effort: options.effort } : {})
    });
  }

  registerPermissionHandler(threadId: string, handler: NonNullable<CodexWorkerInput["onPermission"]>) {
    this.permissionHandlers.set(threadId, handler);
    return () => {
      if (this.permissionHandlers.get(threadId) === handler) this.permissionHandlers.delete(threadId);
    };
  }

  async steerTurn(threadId: string, expectedTurnId: string, text: string) {
    const result = await this.request("turn/steer", {
      threadId, expectedTurnId, input: buildCodexTurnInput(text, [])
    }, 5000).catch(error => {
      if (error instanceof Error && /no active turn|turn.*mismatch|not.*running|method not found/i.test(error.message)) return null;
      throw error;
    });
    return isRecord(result) && result.turnId === expectedTurnId;
  }

  async interruptTurn(threadId: string, turnId: string) {
    return this.request("turn/interrupt", { threadId, turnId }, 5000);
  }

  subscribeThread(threadId: string, listener: ThreadListener) {
    const listeners = this.threadListeners.get(threadId) ?? new Set<ThreadListener>();
    listeners.add(listener);
    this.threadListeners.set(threadId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.threadListeners.delete(threadId);
    };
  }

  private async start() {
    const child = spawn(process.env.INKVOICE_CODEX_BIN?.trim() || "codex", ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.child = child;

    child.once("error", (error) => this.failAll(error));
    child.once("close", (code) => {
      const error = new Error(`Codex app-server exited with code ${code}.`);
      this.child = null;
      this.connected = null;
      this.startedThreads.clear();
      this.loadedThreadFingerprints.clear();
      this.hasExternalInkvoiceMcp = false;
      this.failAll(error);
    });

    const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdout.on("line", (line) => this.handleLine(line));

    const stderr = createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderr.on("line", (line) => {
      if (line.trim()) console.error(`[codex app-server] ${line}`);
    });

    try {
      await this.request("initialize", {
        clientInfo: { name: "inkvoice", title: "InkVoice", version: "0.3.0" },
        capabilities: { experimentalApi: true, requestAttestation: false }
      }, 20_000);
    } catch (error) {
      child.kill();
      throw error;
    }
    this.notify("initialized", {});
    return this;
  }

  private request(method: string, params: unknown, timeout?: number): Promise<unknown> {
    const child = this.child;
    if (!child) throw new Error("Codex app-server is not running.");
    const id = this.nextId++;
    const payload = { id, method, params };
    let timer: NodeJS.Timeout | undefined;
    const response = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      if (timeout) timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex ${method} timed out.`));
      }, timeout);
      child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (!error) return;
        this.pending.delete(id);
        reject(error);
      });
    });
    return response.finally(() => clearTimeout(timer));
  }

  private notify(method: string, params: unknown) {
    const child = this.child;
    if (!child) throw new Error("Codex app-server is not running.");
    child.stdin.write(`${JSON.stringify({ method, params })}\n`);
  }

  private respond(id: JsonRpcId, result: unknown) {
    const child = this.child;
    if (!child) return;
    child.stdin.write(`${JSON.stringify({ id, result })}\n`);
  }

  private handleLine(line: string) {
    if (!line.trim()) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }

    if (Object.prototype.hasOwnProperty.call(message, "id") && !message.method) {
      const pending = this.pending.get(message.id as JsonRpcId);
      if (!pending) return;
      this.pending.delete(message.id as JsonRpcId);
      if (message.error) pending.reject(new Error(message.error.message ?? `Codex app-server error ${message.error.code ?? ""}`.trim()));
      else pending.resolve(message.result);
      return;
    }

    if (Object.prototype.hasOwnProperty.call(message, "id") && message.method) {
      this.handleServerRequest(message);
      return;
    }

    const threadId = threadIdFromNotification(message);
    if (!threadId) return;
    const listeners = this.threadListeners.get(threadId);
    if (!listeners) return;
    for (const listener of listeners) listener(message);
  }

  private handleServerRequest(message: JsonRpcMessage) {
    const method = typeof message.method === "string" ? message.method : "";
    const id = message.id;
    if (id == null) return;
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      const params = isRecord(message.params) ? message.params : {};
      const threadId = threadIdFromNotification(message);
      const handler = threadId ? this.permissionHandlers.get(threadId) : undefined;
      if (!handler) {
        this.respond(id, { decision: "decline" });
        return;
      }
      const isCommand = method === "item/commandExecution/requestApproval";
      const command = optionalString(params.command) ?? optionalString(isRecord(params.item) ? params.item.command : undefined);
      const reason = optionalString(params.reason);
      const title = isCommand ? "Command execution" : "File change";
      const body = [command, reason].filter(Boolean).join("\n") || JSON.stringify(params);
      void handler({ title, body, details: params })
        .then((decision) => this.respond(id, { decision: decision === "approve" ? "accept" : "decline" }))
        .catch(() => this.respond(id, { decision: "decline" }));
      return;
    }
    if (method === "item/tool/requestUserInput") {
      this.respond(id, { answers: {} });
      return;
    }
    if (method === "mcpServer/elicitation/request") {
      this.respond(id, { action: "decline", content: null, _meta: null });
      return;
    }
    this.respond(id, null);
  }

  private failAll(error: Error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const [threadId, listeners] of this.threadListeners.entries()) {
      const message: JsonRpcMessage = { method: "error", params: { threadId, error: { message: error.message }, willRetry: false } };
      for (const listener of listeners) listener(message);
    }
    this.threadListeners.clear();
  }
}

function isMissingThread(error: unknown, threadId: string) {
  return error instanceof Error &&
    (error.message === `no rollout found for thread id ${threadId}` || error.message === `thread not found: ${threadId}`);
}

function optionalString(value: unknown) {
  return typeof value === "string" && value ? value : undefined;
}

function codexThreadFingerprint(
  cwd?: string,
  options?: Pick<CodexWorkerInput, "model" | "mcp" | "skipPermissionPrompts">,
  disableExternalInkvoice = false
) {
  return JSON.stringify({
    cwd: cwd || null,
    model: options?.model ?? null,
    approvalPolicy: options?.skipPermissionPrompts === false ? "on-request" : "never",
    mcp: options?.mcp ? [options.mcp.url, options.mcp.token, disableExternalInkvoice] : null
  });
}

function codexThreadOverrides(
  options?: Pick<CodexWorkerInput, "model" | "mcp">,
  disableExternalInkvoice = false
) {
  const mcp = options?.mcp;
  return {
    ...(options?.model ? { model: options.model } : {}),
    ...(mcp ? {
      config: {
        // Use a dedicated runtime key so we never merge HTTP `url` onto a user's
        // stdio `[mcp_servers.inkvoice]` entry in ~/.codex/config.toml.
        "mcp_servers.inkvoice_runtime": {
          url: mcp.url,
          http_headers: { Authorization: `Bearer ${mcp.token}` },
          required: true,
          tool_timeout_sec: 86_460
        },
        ...(disableExternalInkvoice ? { "mcp_servers.inkvoice.enabled": false } : {})
      }
    } : {})
  };
}

export function parseCodexCatalog(raw: unknown[], settings: unknown): RuntimeCatalog {
  const rows = raw.filter(isRecord);
  const visible = rows.filter((row) => row.hidden !== true);
  const mapped = (visible.length ? visible : rows).flatMap((row) => {
    const id = optionalString(row.id) ?? optionalString(row.model);
    if (!id) return [];
    const efforts = Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts.filter(isRecord) : [];
    const thinkingOptions = efforts.flatMap((effort) => {
      const value = optionalString(effort.reasoningEffort);
      return value ? [{ value, label: formatEffortLabel(value), description: optionalString(effort.description) }] : [];
    });
    const model: RuntimeModelOption = {
      id, rawModelId: optionalString(row.model) ?? id, label: optionalString(row.displayName) ?? id,
      description: optionalString(row.description) ?? null, supportsThinking: thinkingOptions.length > 0, thinkingOptions,
      defaultThinkingValue: optionalString(row.defaultReasoningEffort) ?? thinkingOptions[0]?.value ?? null
    };
    return [{ model, isDefault: row.isDefault === true }];
  });
  const config = isRecord(settings) && isRecord(settings.config) ? settings.config : {};
  const selected = mapped.find(({ model }) => model.id === config.model || model.rawModelId === config.model)
    ?? mapped.find((item) => item.isDefault) ?? mapped[0];
  const effort = optionalString(config.model_reasoning_effort);
  return {
    models: mapped.map(({ model }) => model),
    defaultModelId: selected?.model.id ?? null,
    defaultThinkingValue: effort && selected?.model.thinkingOptions.some((option) => option.value === effort)
      ? effort : selected?.model.defaultThinkingValue ?? null,
    extraOptions: []
  };
}

function normalizeAppServerNotification(message: JsonRpcMessage): WorkerEvent | null {
  const method = typeof message.method === "string" ? message.method : "";
  const params = isRecord(message.params) ? message.params : {};
  if (method === "item/started" || method === "item/completed") {
    const item = isRecord(params.item) ? params.item : null;
    if (!item) return null;
    if (isCodexUserMessageItem(item)) return null;
    return {
      type: method === "item/started" ? "item.started" : "item.completed",
      item: normalizeThreadItem(item, method === "item/started" ? "running" : "completed")
    };
  }
  if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (!delta) return null;
    return { type: "item.completed", item: { kind: "reasoning", title: "Reasoning", status: "completed", detail: delta, metadata: params } };
  }
  if (method === "item/commandExecution/outputDelta") {
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (!delta) return null;
    return { type: "item.completed", item: { kind: "command", title: "output", status: "running", detail: delta, metadata: params } };
  }
  if (method === "item/fileChange/patchUpdated") {
    return { type: "item.completed", item: normalizeFileChange(params, "running") };
  }
  if (method === "turn/plan/updated") {
    return { type: "item.completed", item: { kind: "reasoning", title: "Plan", status: "running", detail: planText(params), metadata: params } };
  }
  if (method === "warning" || method === "configWarning" || method === "guardianWarning") {
    return { type: "item.completed", item: { kind: "status", title: method, status: "completed", detail: textFromPayload(params), metadata: params } };
  }
  return null;
}

export function normalizeCodexJsonEvent(raw: unknown): WorkerEvent {
  const payload = isRecord(raw) ? raw : {};
  const type = stringField(payload, ["type"]) ?? "";

  if (type === "turn.started") {
    return { type: "turn.started", item: { kind: "status", title: "Turn started", status: "running", metadata: payload } };
  }
  if (type === "turn.completed") {
    return { type: "turn.completed", item: { kind: "status", title: "Turn completed", status: "completed", metadata: payload } };
  }
  if (type === "turn.failed" || type === "turn.error" || type === "error") {
    const error = textFromPayload(payload) ?? "Codex turn failed.";
    if (payload.willRetry === true || /^reconnecting\b/i.test(error.trim())) {
      return { type: "item.completed", item: { kind: "status", title: "Codex reconnecting", status: "running", detail: error, metadata: payload } };
    }
    return { type: "turn.failed", item: { kind: "status", title: "Turn failed", status: "failed", detail: error, metadata: payload }, error };
  }

  if (type === "item.started" || type === "item.completed") {
    const nested = isRecord(payload.item);
    const item = normalizeLegacyThreadItem(nested ? payload.item as JsonObject : payload);
    return {
      type: type === "item.started" ? "item.started" : "item.completed",
      item: normalizeThreadItem(item, type === "item.started" ? "running" : "completed")
    };
  }

  return { type: "item.completed", item: normalizeThreadItem(normalizeLegacyThreadItem(payload), "completed") };
}

function normalizeThreadItem(item: JsonObject, status: WorkerEventItem["status"]): WorkerEventItem {
  const type = typeof item.type === "string" ? item.type : "item";
  if (type === "agentMessage") {
    return { kind: "message", title: "Worker message", status, detail: stringField(item, ["text"]) ?? undefined, metadata: item };
  }
  if (type === "reasoning") {
    const summary = Array.isArray(item.summary) ? item.summary.filter((value): value is string => typeof value === "string").join("\n") : "";
    const content = Array.isArray(item.content) ? item.content.filter((value): value is string => typeof value === "string").join("\n") : "";
    return { kind: "reasoning", title: "Reasoning", status, detail: summary || content || undefined, metadata: item };
  }
  if (type === "plan") {
    return { kind: "reasoning", title: "Plan", status, detail: stringField(item, ["text"]) ?? undefined, metadata: item };
  }
  if (type === "commandExecution") {
    const failed = item.status === "failed" || (typeof item.exitCode === "number" && item.exitCode !== 0);
    return {
      kind: "command",
      title: stringField(item, ["command"]) ?? "command",
      status: failed ? "failed" : normalizeItemStatus(item.status, status),
      detail: stringField(item, ["aggregatedOutput"]) ?? undefined,
      metadata: item
    };
  }
  if (type === "fileChange") return normalizeFileChange(item, normalizeItemStatus(item.status, status));
  if (type === "mcpToolCall" || type === "dynamicToolCall") {
    const title = [stringField(item, ["server", "namespace"]), stringField(item, ["tool"])].filter(Boolean).join("/") || type;
    return { kind: "artifact", title, status: normalizeItemStatus(item.status, status), detail: textFromPayload(item), metadata: item };
  }
  if (type === "webSearch") {
    return { kind: "artifact", title: "Web search", status, detail: textFromPayload(item), metadata: item };
  }
  return { kind: "status", title: type, status, detail: textFromPayload(item), metadata: item };
}

function isCodexUserMessageItem(item: JsonObject) {
  const type = stringField(item, ["type", "item_type", "kind"]);
  return type === "userMessage" || type === "user_message";
}

function normalizeLegacyThreadItem(item: JsonObject): JsonObject {
  const outerType = stringField(item, ["type"]);
  const rawType = stringField(item, ["item_type", "kind"]) ?? (outerType?.startsWith("item.") || outerType?.startsWith("turn.") ? null : outerType) ?? "item";
  const type =
    rawType === "agent_message" || rawType === "assistant_message"
      ? "agentMessage"
      : rawType === "command_execution"
        ? "commandExecution"
        : rawType === "file_change"
          ? "fileChange"
          : rawType;
  return {
    ...item,
    type,
    ...(typeof item.aggregated_output === "string" && typeof item.aggregatedOutput !== "string" ? { aggregatedOutput: item.aggregated_output } : {}),
    ...(typeof item.exit_code === "number" && typeof item.exitCode !== "number" ? { exitCode: item.exit_code } : {}),
    ...(item.status === "in_progress" ? { status: "inProgress" } : {})
  };
}

function normalizeFileChange(payload: JsonObject, status: WorkerEventItem["status"]): WorkerEventItem {
  const changes = Array.isArray(payload.changes) ? payload.changes.filter(isRecord) : [];
  const paths = changes.map((change) => stringField(change, ["path"])).filter((value): value is string => Boolean(value));
  const detail = changes
    .map((change) => {
      const path = stringField(change, ["path"]) ?? "file";
      const diff = stringField(change, ["diff"]) ?? "";
      return diff ? `${path}\n${diff}` : path;
    })
    .join("\n\n");
  return {
    kind: "file_change",
    title: paths.join(", ") || "File change",
    status: normalizeItemStatus(payload.status, status),
    detail: detail || undefined,
    path: paths[0],
    metadata: payload
  };
}

function normalizeItemStatus(value: unknown, fallback: WorkerEventItem["status"]): WorkerEventItem["status"] {
  if (value === "inProgress") return "running";
  if (value === "completed") return "completed";
  if (value === "failed" || value === "declined") return "failed";
  return fallback;
}

function threadIdFromResult(value: unknown) {
  if (!isRecord(value)) return null;
  const direct = stringField(value, ["threadId"]);
  if (direct) return direct;
  const thread = value.thread;
  return isRecord(thread) ? stringField(thread, ["id"]) : null;
}

function turnIdFromParams(value: unknown) {
  if (!isRecord(value)) return null;
  const direct = stringField(value, ["turnId"]);
  if (direct) return direct;
  const turn = value.turn;
  return isRecord(turn) ? stringField(turn, ["id"]) : null;
}

function turnStatusFromParams(value: unknown) {
  if (!isRecord(value) || !isRecord(value.turn)) return null;
  const status = value.turn.status;
  return typeof status === "string" ? status : null;
}

function turnErrorFromParams(value: unknown) {
  if (!isRecord(value)) return null;
  const direct = value.error;
  if (typeof direct === "string") return direct;
  if (isRecord(direct)) return stringField(direct, ["message", "reason", "detail"]) ?? JSON.stringify(direct);
  const turn = value.turn;
  if (isRecord(turn) && isRecord(turn.error)) return stringField(turn.error, ["message", "reason", "detail"]) ?? JSON.stringify(turn.error);
  return null;
}

function threadIdFromNotification(message: JsonRpcMessage) {
  const params = isRecord(message.params) ? message.params : null;
  return params ? stringField(params, ["threadId"]) : null;
}

function planText(payload: JsonObject) {
  const explanation = stringField(payload, ["explanation"]);
  const steps = Array.isArray(payload.plan)
    ? payload.plan
        .filter(isRecord)
        .map((step) => stringField(step, ["step", "text", "title"]))
        .filter(Boolean)
        .join("\n")
    : "";
  return [explanation, steps].filter(Boolean).join("\n") || undefined;
}

function textFromPayload(payload: JsonObject) {
  const direct = stringField(payload, ["text", "message", "summary", "detail", "output", "reason"]);
  if (direct) return direct;
  try {
    return JSON.stringify(payload);
  } catch {
    return undefined;
  }
}

function stringField(payload: JsonObject, keys: string[]) {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function appendText(current: string | null, delta: string) {
  return `${current ?? ""}${delta}`;
}

function isRecord(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
