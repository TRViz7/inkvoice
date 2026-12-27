import { spawn, type ChildProcessByStdio } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { formatEffortLabel } from "../../shared/runtimeModels.js";
import type { RuntimeModelOption, WorkerEventItem } from "../../shared/types.js";
import type { RuntimeCatalog } from "../runtimeCapabilities.js";

export interface ClaudeWorkerInput {
  prompt: string;
  image?: string;
  promptForNewSession?: () => string;
  allowNewSession?: boolean;
  onPromptSubmitted?: () => void;
  cwd: string;
  sessionId: string | null;
  modelId?: string | null;
  thinkingEffort?: string | null;
  skipPermissionPrompts?: boolean;
  mcp?: { url: string; token: string };
}

export type ClaudeWorkerEvent =
  | { type: "session"; sessionId: string }
  | { type: "assistant.delta" | "reasoning.delta"; delta: string }
  | { type: "tool.start"; index: number; id: string; name: string }
  | { type: "tool.delta"; index: number; id: string; name: string; partialJson: string }
  | { type: "tool.finish"; index: number; id: string; name: string; rawJson: string }
  | { type: "worker.event"; item: WorkerEventItem };

export interface ClaudeWorkerTurnResult {
  sessionId: string | null;
  finalMessage: string | null;
}

type JsonObject = Record<string, unknown>;
type ActiveClaudeRun = {
  child: ChildProcessByStdio<Writable, Readable, Readable> | null;
  cancelled: boolean;
};

const VALID_CLAUDE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

const FULL_EFFORT_OPTIONS = (["low", "medium", "high", "xhigh", "max"] as const).map((value) => ({
  value,
  label: formatEffortLabel(value)
}));

const COMPACT_EFFORT_OPTIONS = (["low", "medium", "high"] as const).map((value) => ({
  value,
  label: formatEffortLabel(value)
}));

function isRecord(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function claudeBinary(): string {
  return process.env.INKVOICE_CLAUDE_BIN?.trim() || "claude";
}

function claudeChildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // Allow InkVoice to invoke Claude Code CLI even if InkVoice itself was started from inside a Claude Code shell.
  delete env.CLAUDECODE;
  return env;
}

function spawnClaude(
  args: string[],
  options: { cwd?: string } = {}
): ChildProcessByStdio<Writable, Readable, Readable> {
  const binary = claudeBinary();
  const useShell = process.platform === "win32" && !binary.toLowerCase().endsWith(".exe");
  return spawn(binary, args, {
    cwd: options.cwd,
    env: claudeChildEnv(),
    stdio: ["pipe", "pipe", "pipe"],
    ...(useShell ? { shell: true } : {})
  });
}

function runClaudeCommand(
  args: string[],
  timeoutMs = 8_000,
  cwd?: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessByStdio<Writable, Readable, Readable>;
    try {
      child = spawnClaude(args, { cwd });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new Error(`Claude Code CLI (${args[0] ?? "probe"}) timed out.`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end();
  });
}

function readClaudeSettings(): { model?: string; effortLevel?: string; env: Record<string, string> } {
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
  const settingsPath = join(configDir, "settings.json");
  if (!existsSync(settingsPath)) return { env: {} };
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
    if (!isRecord(parsed)) return { env: {} };
    const envRaw = isRecord(parsed.env) ? parsed.env : {};
    const env: Record<string, string> = {};
    for (const [key, val] of Object.entries(envRaw)) {
      if (typeof val === "string" && val.trim()) env[key] = val.trim();
    }
    return {
      model: optionalString(parsed.model),
      effortLevel: optionalString(parsed.effortLevel),
      env
    };
  } catch {
    return { env: {} };
  }
}

export function buildClaudeCatalog(settings: { model?: string; effortLevel?: string; env?: Record<string, string> } = {}): RuntimeCatalog {
  const models: RuntimeModelOption[] = [
    {
      id: "sonnet",
      rawModelId: "sonnet",
      label: "Claude Sonnet",
      description: "Latest Claude Sonnet via Claude Code CLI",
      contextWindow: 1_000_000,
      supportsThinking: true,
      thinkingOptions: FULL_EFFORT_OPTIONS,
      defaultThinkingValue: "high"
    },
    {
      id: "opus",
      rawModelId: "opus",
      label: "Claude Opus",
      description: "Latest Claude Opus via Claude Code CLI",
      contextWindow: 1_000_000,
      supportsThinking: true,
      thinkingOptions: FULL_EFFORT_OPTIONS,
      defaultThinkingValue: "high"
    },
    {
      id: "haiku",
      rawModelId: "haiku",
      label: "Claude Haiku",
      description: "Fastest Claude Haiku via Claude Code CLI",
      contextWindow: 200_000,
      supportsThinking: true,
      thinkingOptions: COMPACT_EFFORT_OPTIONS,
      defaultThinkingValue: "medium"
    }
  ];

  const configuredModel =
    optionalString(process.env.ANTHROPIC_MODEL) ??
    optionalString(settings.model) ??
    optionalString(settings.env?.ANTHROPIC_MODEL);

  let defaultModelId = "sonnet";
  if (configuredModel) {
    const lower = configuredModel.toLowerCase();
    const aliasMatch = models.find((item) => item.id === lower);
    if (aliasMatch) {
      defaultModelId = aliasMatch.id;
    } else {
      models.unshift({
        id: configuredModel,
        rawModelId: configuredModel,
        label: configuredModel,
        description: "Configured default in Claude Code settings",
        contextWindow: 200_000,
        supportsThinking: true,
        thinkingOptions: FULL_EFFORT_OPTIONS,
        defaultThinkingValue: "high"
      });
      defaultModelId = configuredModel;
    }
  }

  const configuredEffort = (
    optionalString(process.env.CLAUDE_CODE_EFFORT_LEVEL) ??
    optionalString(settings.effortLevel) ??
    optionalString(settings.env?.CLAUDE_CODE_EFFORT_LEVEL)
  )?.toLowerCase();

  const selectedModel = models.find((item) => item.id === defaultModelId) ?? models[0];
  const defaultThinkingValue =
    configuredEffort && selectedModel.thinkingOptions.some((option) => option.value === configuredEffort)
      ? configuredEffort
      : selectedModel.defaultThinkingValue ?? "high";

  return {
    models,
    defaultModelId,
    defaultThinkingValue,
    extraOptions: []
  };
}

function isMissingClaudeSessionError(message: string): boolean {
  return /no conversation found|session.*not found|could not find session|invalid session/i.test(message);
}

function isRunningAsRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

function buildClaudeTurnArgs(
  input: Pick<ClaudeWorkerInput, "modelId" | "thinkingEffort" | "skipPermissionPrompts" | "sessionId">,
  mcpConfigPath: string | null
): string[] {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages"
  ];
  if (input.sessionId) {
    args.push("--resume", input.sessionId);
  }
  if (input.modelId?.trim()) {
    args.push("--model", input.modelId.trim());
  }
  const effort = input.thinkingEffort?.trim().toLowerCase();
  if (effort && VALID_CLAUDE_EFFORTS.has(effort)) {
    args.push("--effort", effort);
  }
  if (mcpConfigPath) {
    args.push("--mcp-config", mcpConfigPath, "--strict-mcp-config", "--allowedTools", "mcp__inkvoice_runtime__*");
  }
  // Claude Code refuses bypassPermissions under root/sudo on Linux/WSL; fall back safely to acceptEdits.
  const canBypass = input.skipPermissionPrompts !== false && !isRunningAsRoot();
  args.push("--permission-mode", canBypass ? "bypassPermissions" : "acceptEdits");
  return args;
}

function buildClaudeStdinMessage(prompt: string, image?: string): string {
  const content: Array<Record<string, unknown>> = [{ type: "text", text: prompt }];
  if (image?.trim()) {
    content.push({
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: image.trim()
      }
    });
  }
  return `${JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content
    }
  })}\n`;
}

export class ClaudeWorkerAdapter {
  private readonly activeRuns = new Map<string, ActiveClaudeRun>();

  async getCapabilities(cwd?: string): Promise<RuntimeCatalog> {
    let versionResult: { code: number | null; stdout: string; stderr: string };
    try {
      versionResult = await runClaudeCommand(["--version"], 8_000, cwd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        throw new Error("Claude Code CLI (`claude`) not found in PATH.");
      }
      throw error;
    }
    if (versionResult.code !== 0) {
      const detail = (versionResult.stderr || versionResult.stdout).trim();
      throw new Error(detail || "Claude Code CLI (`claude --version`) failed.");
    }

    const settings = readClaudeSettings();
    const hasEnvApiKey = Boolean(
      process.env.ANTHROPIC_API_KEY?.trim() ||
      process.env.ANTHROPIC_AUTH_TOKEN?.trim() ||
      settings.env.ANTHROPIC_API_KEY ||
      settings.env.ANTHROPIC_AUTH_TOKEN
    );

    let loggedIn = hasEnvApiKey;
    if (!loggedIn) {
      try {
        const authResult = await runClaudeCommand(["auth", "status"], 8_000, cwd);
        const raw = authResult.stdout.trim();
        if (raw) {
          const parsed = JSON.parse(raw) as unknown;
          if (isRecord(parsed) && parsed.loggedIn === true) {
            loggedIn = true;
          }
        }
      } catch {
        // Older Claude Code versions may not support `claude auth status`; fall back to assuming CLI manages auth.
        loggedIn = true;
      }
    }

    if (!loggedIn) {
      throw new Error("Claude Code CLI is installed but not signed in. Run `claude auth login` or configure ANTHROPIC_API_KEY.");
    }

    return buildClaudeCatalog(settings);
  }

  async runTurn(
    workerRunId: string,
    input: ClaudeWorkerInput,
    onEvent: (event: ClaudeWorkerEvent) => void
  ): Promise<ClaudeWorkerTurnResult> {
    const run: ActiveClaudeRun = { child: null, cancelled: false };
    this.activeRuns.set(workerRunId, run);
    try {
      try {
        return await this.executeOnce(run, input, input.sessionId, input.prompt, onEvent);
      } catch (error) {
        if (
          !run.cancelled &&
          input.sessionId &&
          input.allowNewSession &&
          error instanceof Error &&
          isMissingClaudeSessionError(error.message)
        ) {
          const freshPrompt = input.promptForNewSession?.() ?? input.prompt;
          return await this.executeOnce(run, input, null, freshPrompt, onEvent);
        }
        throw error;
      }
    } finally {
      this.activeRuns.delete(workerRunId);
    }
  }

  async cancel(workerRunId: string): Promise<boolean> {
    const run = this.activeRuns.get(workerRunId);
    if (!run || run.cancelled) return false;
    run.cancelled = true;
    const child = run.child;
    if (!child) return true;
    try {
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        try {
          if (!child.killed) child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }, 1_500);
      killTimer.unref?.();
      return true;
    } catch {
      return false;
    }
  }

  private async executeOnce(
    run: ActiveClaudeRun,
    input: ClaudeWorkerInput,
    sessionId: string | null,
    promptText: string,
    onEvent: (event: ClaudeWorkerEvent) => void
  ): Promise<ClaudeWorkerTurnResult> {
    if (run.cancelled) {
      return { sessionId, finalMessage: null };
    }

    let tempDir: string | null = null;
    let mcpConfigPath: string | null = null;
    if (input.mcp) {
      tempDir = mkdtempSync(join(tmpdir(), "inkvoice-claude-mcp-"));
      mcpConfigPath = join(tempDir, "mcp.json");
      writeFileSync(
        mcpConfigPath,
        JSON.stringify({
          mcpServers: {
            inkvoice_runtime: {
              type: "http",
              url: input.mcp.url,
              headers: {
                Authorization: `Bearer ${input.mcp.token}`
              }
            }
          }
        }),
        "utf8"
      );
    }

    const args = buildClaudeTurnArgs({ ...input, sessionId }, mcpConfigPath);

    try {
      return await new Promise<ClaudeWorkerTurnResult>((resolve, reject) => {
        let child: ChildProcessByStdio<Writable, Readable, Readable>;
        try {
          child = spawnClaude(args, { cwd: input.cwd });
        } catch (error) {
          reject(error);
          return;
        }
        run.child = child;

        let capturedSessionId = sessionId;
        let streamedText = "";
        let resultText: string | null = null;
        let resultError: string | null = null;
        let stderr = "";
        let settled = false;

        const activeTools = new Map<number, { id: string; name: string; json: string }>();
        const emittedToolIds = new Set<string>();

        const emitSession = (nextId: string | undefined) => {
          if (!nextId || nextId === capturedSessionId) return;
          capturedSessionId = nextId;
          onEvent({ type: "session", sessionId: nextId });
        };

        const finish = (err: Error | null) => {
          if (settled) return;
          settled = true;
          run.child = null;
          if (err) {
            reject(err);
          } else {
            resolve({
              sessionId: capturedSessionId,
              finalMessage: resultText ?? (streamedText || null)
            });
          }
        };

        const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity });
        stdout.on("line", (line) => {
          if (!line.trim()) return;
          let msg: JsonObject;
          try {
            const parsed = JSON.parse(line) as unknown;
            if (!isRecord(parsed)) return;
            msg = parsed;
          } catch {
            return;
          }

          emitSession(optionalString(msg.session_id));

          const type = optionalString(msg.type);
          if (type === "stream_event" && isRecord(msg.event)) {
            const ev = msg.event;
            const evType = optionalString(ev.type);
            const index = typeof ev.index === "number" ? ev.index : 0;

            if (evType === "content_block_start" && isRecord(ev.content_block)) {
              const block = ev.content_block;
              if (block.type === "tool_use") {
                const toolId = optionalString(block.id) ?? `tool-${index}`;
                const toolName = optionalString(block.name) ?? "tool";
                activeTools.set(index, { id: toolId, name: toolName, json: "" });
                emittedToolIds.add(toolId);
                onEvent({ type: "tool.start", index, id: toolId, name: toolName });
                onEvent({
                  type: "worker.event",
                  item: {
                    kind: "artifact",
                    title: toolName,
                    status: "running",
                    metadata: { id: toolId, name: toolName }
                  }
                });
              }
              return;
            }

            if (evType === "content_block_delta" && isRecord(ev.delta)) {
              const delta = ev.delta;
              const deltaType = optionalString(delta.type);
              if (deltaType === "text_delta" && typeof delta.text === "string" && delta.text) {
                streamedText += delta.text;
                onEvent({ type: "assistant.delta", delta: delta.text });
              } else if (deltaType === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
                onEvent({ type: "reasoning.delta", delta: delta.thinking });
              } else if (deltaType === "input_json_delta" && typeof delta.partial_json === "string") {
                const active = activeTools.get(index);
                if (active) {
                  active.json += delta.partial_json;
                  onEvent({
                    type: "tool.delta",
                    index,
                    id: active.id,
                    name: active.name,
                    partialJson: delta.partial_json
                  });
                }
              }
              return;
            }

            if (evType === "content_block_stop") {
              const active = activeTools.get(index);
              if (active) {
                activeTools.delete(index);
                let parsedInput: unknown;
                try {
                  parsedInput = active.json.trim() ? JSON.parse(active.json) : {};
                } catch {
                  parsedInput = undefined;
                }
                onEvent({
                  type: "tool.finish",
                  index,
                  id: active.id,
                  name: active.name,
                  rawJson: active.json
                });
                onEvent({
                  type: "worker.event",
                  item: {
                    kind: "artifact",
                    title: active.name,
                    status: "completed",
                    metadata: { id: active.id, name: active.name, input: parsedInput }
                  }
                });
              }
            }
            return;
          }

          if (type === "assistant" && isRecord(msg.message) && Array.isArray(msg.message.content)) {
            for (const block of msg.message.content) {
              if (!isRecord(block)) continue;
              if (block.type === "tool_use") {
                const toolId = optionalString(block.id) ?? "";
                const toolName = optionalString(block.name) ?? "tool";
                if (toolId && emittedToolIds.has(toolId)) continue;
                if (toolId) emittedToolIds.add(toolId);
                onEvent({
                  type: "worker.event",
                  item: {
                    kind: "artifact",
                    title: toolName,
                    status: "completed",
                    metadata: { id: toolId, name: toolName, input: block.input }
                  }
                });
              }
            }
            return;
          }

          if (type === "result") {
            const text = typeof msg.result === "string" ? msg.result : null;
            if (msg.is_error === true || optionalString(msg.subtype) === "error") {
              resultError = text?.trim() || "Claude Code CLI turn failed.";
            } else if (text !== null) {
              resultText = text;
            }
          }
        });

        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-4096);
        });

        child.stdin.on("error", () => {
          // Handled via close/error events.
        });

        child.once("error", (error) => {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            finish(new Error("Claude Code CLI (`claude`) not found in PATH."));
          } else {
            finish(error);
          }
        });

        child.once("close", (code) => {
          if (run.cancelled) {
            finish(new Error("Claude Code turn was interrupted."));
            return;
          }
          if (resultError) {
            finish(new Error(resultError));
            return;
          }
          if (code !== 0) {
            const detail = stderr.trim() || `Claude Code CLI exited with code ${code}.`;
            finish(new Error(detail));
            return;
          }
          finish(null);
        });

        child.stdin.write(buildClaudeStdinMessage(promptText, input.image), (writeErr) => {
          if (!writeErr) {
            input.onPromptSubmitted?.();
          }
        });
        child.stdin.end();
      });
    } finally {
      if (tempDir) {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }
}
