import { existsSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { z } from "zod";
import {
  createBoardSchema,
  createConversationSessionSchema,
  globalVoiceSessionSchema,
  modelThinkingEffortSchema,
  resetSessionContextSchema,
  resolveApprovalRequestSchema,
  speechSynthesisSchema,
  submitBoardMessageSchema,
  submitSessionMessageSchema,
  updateBoardSchema,
  updateConversationSessionSchema,
  updateModelConfigSchema,
  updateSessionApprovalModeSchema,
  updateSpeechSettingsSchema
} from "../shared/contracts.js";
import type {
  ConversationRuntimeMode,
  GatewayEvent,
  SpeechSettings,
  TranscriptEvent
} from "../shared/types.js";
import { MAX_INK_PAGE_STEPS } from "../shared/voiceInk.js";
import {
  authCookieHeader,
  basicAuthChallenge,
  clearAuthCookieHeader,
  isAuthCookieAuthorized,
  isBasicAuthAuthorized,
  isSecureRequest,
  LoginRateLimiter,
  resolveBasicAuthConfig
} from "./auth.js";
import { normalizeConfig } from "./config.js";
import { ApprovalConflictError, ConversationRuntime } from "./conversationRuntime.js";
import { emitBackgroundEventChanged } from "./domainEvents.js";
import { sharedEdgeTtsWorker } from "./edgeTtsWorkerClient.js";
import { formatOutboundProxyStartupSummary, getActiveOutboundProxyConfig } from "./envProxy.js";
import { registerInkAssetRoutes } from "./inkAssets.js";
import { receiveInkReview } from "./inkReview.js";
import { serializeRequestForLog } from "./logging.js";
import { createMcpJsonRpcHandler, handleMcpJsonRpcPayload } from "./mcpProtocol.js";
import { WhiteboardMcpBridge } from "./whiteboardMcp.js";
import {
  mergeModelConfigSecrets,
  mergeSpeechSettingsSecrets,
  redactModelConfigSecrets,
  redactSpeechSettingsSecrets,
  validateLocalRequestSecurity,
  validateRemoteBindSecurity
} from "./security.js";
import { LOCAL_ASR_MODEL_ID, sharedLocalAsr } from "./localAsr.js";
import { applySpeechSettings, LocalSpeechService, SpeechServiceError, speechSettingsFromConfig } from "./speech.js";
import { createStore } from "./store.js";
import {
  subscribeAllCanvasCommits,
  subscribeCanvasCommit,
  subscribeCanvasPreview,
  subscribeFolioPreview,
  subscribeTranscript
} from "./transcriptBus.js";
import { applyBoardUserCanvasPatch, readBoardCanvasState } from "./canvasStore.js";
import { publishCanvasCommit } from "./transcriptBus.js";
import type { CanvasUserPatch } from "../shared/canvasV2/types.js";
import { discussWithVoiceModel, runVoiceFrontline, voiceDiscussionModelId, voiceFrontlineSchema } from "./voiceFrontline.js";
import { classifyVoiceTurn, turnCheckSchema } from "./voiceTurn.js";

const PORT = Number(process.env.INKVOICE_PORT ?? 4318);
const HOST = process.env.INKVOICE_HOST ?? "127.0.0.1";
const ALLOW_UNAUTHENTICATED_REMOTE = new Set(["1", "true", "yes", "on"]).has(
  (process.env.INKVOICE_ALLOW_UNAUTHENTICATED_REMOTE ?? "").trim().toLowerCase()
);
const authConfig = resolveBasicAuthConfig();
const remoteBindCheck = validateRemoteBindSecurity({
  boundHost: HOST,
  authEnabled: Boolean(authConfig),
  allowUnauthenticatedRemote: ALLOW_UNAUTHENTICATED_REMOTE
});
if (!remoteBindCheck.allowed) {
  console.error(`[inkvoice] ${remoteBindCheck.reason}`);
  process.exit(1);
}

const store = createStore();
const speech = new LocalSpeechService();
const defaultSpeechSettings = speechSettingsFromConfig(speech.config);
let activeSpeechSettings = store.getSpeechSettings(defaultSpeechSettings);
speech.updateConfig(applySpeechSettings(speech.config, activeSpeechSettings));
const app = Fastify({ logger: { serializers: { req: serializeRequestForLog } } });
const loginRateLimiter = new LoginRateLimiter();

if (remoteBindCheck.reason) {
  app.log.warn({ host: HOST }, remoteBindCheck.reason);
}

app.setErrorHandler((error, request, reply) => {
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: "Invalid request payload.",
      issues: error.issues
    });
  }
  const fastifyErr = error as { code?: string; statusCode?: number; message?: string };
  if (error instanceof SyntaxError || fastifyErr.code === "FST_ERR_CTP_INVALID_JSON_BODY") {
    return reply.status(400).send({ error: "Invalid JSON payload." });
  }
  if (typeof fastifyErr.statusCode === "number" && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
    return reply.status(fastifyErr.statusCode).send({ error: fastifyErr.message || "Bad request." });
  }
  request.log.error({ err: error }, "Unhandled gateway error");
  return reply.status(500).send({ error: "Internal server error." });
});

type GatewaySocket = {
  readyState: number;
  send: (data: string) => void;
  ping: () => void;
  close?: () => void;
  on: (event: string, listener: () => void) => void;
};

const clients = new Set<GatewaySocket>();
const sseStreams = new Set<NodeJS.WritableStream & { end: () => void }>();
let sequence = 0;

function emit(event: GatewayEvent | { type: string; payload: unknown }) {
  sequence += 1;
  const serialized = JSON.stringify({ ...event, seq: sequence });
  for (const client of clients) {
    if (client.readyState === 1) client.send(serialized);
  }
}

function emitWorkspaceUpdated(
  boardId: string | null,
  scope: "workspace" | "board" | "agents" | "skills" | "settings" | "card_activity" | "events" | "schedules" | "memories" | "merge_queue" = "board"
) {
  emit({ type: "workspace.updated", payload: { boardId, scope } });
}

app.addContentTypeParser(
  ["audio/webm", "audio/ogg", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4", "audio/x-m4a"],
  { parseAs: "buffer", bodyLimit: speech.config.maxAudioBytes },
  (_request, body, done) => done(null, body)
);

const runtimeMcpHost = HOST === "0.0.0.0" ? "127.0.0.1" : HOST === "::" ? "[::1]" : HOST.includes(":") ? `[${HOST}]` : HOST;
const localBaseUrl = `http://${runtimeMcpHost}:${PORT}`;
const runtime = new ConversationRuntime(store, emit, undefined, localBaseUrl);
const mcpHandler = createMcpJsonRpcHandler(store, emit, (event) => runtime.appendTranscript(event));
const whiteboardMcp = new WhiteboardMcpBridge({
  store,
  publicBaseUrl: localBaseUrl,
  broadcast: emit,
  hasLiveBrowserClients: () => clients.size > 0
});
subscribeAllCanvasCommits((payload) => {
  emit({ type: "voice.canvas.commit", payload });
});

await app.register(fastifyWebsocket);

app.addHook("onRequest", async (request, reply) => {
  const securityCheck = validateLocalRequestSecurity({
    boundHost: HOST,
    method: request.method,
    path: requestPath(request.url),
    hostHeader: request.headers.host,
    originHeader: request.headers.origin
  });
  if (!securityCheck.allowed) {
    return reply.status(403).send({ error: securityCheck.reason ?? "Forbidden." });
  }
});

if (authConfig) {
  app.addHook("onRequest", async (request, reply) => {
    if (isAuthCookieAuthorized(request.headers.cookie, authConfig)) return;
    if (requestPath(request.url) === "/mcp/runtime" && runtime.runtimeMcpScope(bearerToken(request.headers.authorization))) return;
    if (isPublicUnauthenticatedRequest(request.method, request.url)) return;
    if (isBasicAuthAuthorized(request.headers.authorization, authConfig)) {
      reply.header("Set-Cookie", authCookieHeader(authConfig, { secure: isSecureRequest(request.headers, request.protocol) }));
      return;
    }
    if (isAppNavigationRequest(request.method, request.url)) {
      const next = encodeURIComponent(request.url);
      return reply.redirect(`/login?next=${next}`);
    }
    return reply
      .header("WWW-Authenticate", basicAuthChallenge(authConfig))
      .status(401)
      .send({ error: "Authentication required." });
  });
}

const bundledWebDist = fileURLToPath(new URL("../../web", import.meta.url));
const webDist = existsSync(bundledWebDist) ? bundledWebDist : join(process.cwd(), "dist", "web");
if (existsSync(webDist)) {
  await app.register(fastifyStatic, {
    root: webDist,
    prefix: "/",
    setHeaders(res, filePath) {
      if (filePath.endsWith("index.html")) {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      } else if (filePath.includes("/assets/")) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      }
    }
  });
}

registerInkAssetRoutes(app, { rootDir: process.cwd(), webDist });

app.get("/api/health", async () => ({
  ok: true,
  product: "inkvoice",
  version: "0.3.0",
  time: new Date().toISOString()
}));

app.get("/api/audio/status", async () => speech.capabilities());

app.get("/api/audio/health", async () => speech.probeLocalServices());

app.get("/api/audio/local-asr/status", async () =>
  sharedLocalAsr.status(activeSpeechSettings.transcription.localModelDir)
);

app.post("/api/audio/local-asr/install", async (request, reply) => {
  const body = z
    .object({
      enableAfterInstall: z.boolean().optional()
    })
    .optional()
    .parse(request.body ?? {});
  const enableAfterInstall = body?.enableAfterInstall !== false;
  const modelDir = activeSpeechSettings.transcription.localModelDir;

  const enableLocalAsr = () => {
    const nextSettings: SpeechSettings = {
      ...activeSpeechSettings,
      transcription: {
        ...activeSpeechSettings.transcription,
        provider: "local",
        model: LOCAL_ASR_MODEL_ID
      }
    };
    activeSpeechSettings = store.updateSpeechSettings(nextSettings);
    speech.updateConfig(applySpeechSettings(speech.config, activeSpeechSettings));
    emitWorkspaceUpdated(null, "settings");
  };

  if (sharedLocalAsr.isReady(modelDir)) {
    if (enableAfterInstall && activeSpeechSettings.transcription.provider !== "local") {
      enableLocalAsr();
    }
    return sharedLocalAsr.status(modelDir);
  }

  void sharedLocalAsr.startInstall({
    modelDir,
    onComplete: (finalStatus) => {
      if (finalStatus.ready && enableAfterInstall) {
        enableLocalAsr();
      }
    }
  });
  return reply.status(202).send(sharedLocalAsr.status(modelDir));
});

app.post("/api/audio/local-asr/cancel", async () =>
  sharedLocalAsr.cancelInstall(activeSpeechSettings.transcription.localModelDir)
);

app.delete("/api/audio/local-asr", async () => {
  const status = sharedLocalAsr.uninstall(activeSpeechSettings.transcription.localModelDir);
  if (activeSpeechSettings.transcription.provider === "local") {
    const nextSettings: SpeechSettings = {
      ...activeSpeechSettings,
      transcription: {
        ...activeSpeechSettings.transcription,
        provider: "off"
      }
    };
    activeSpeechSettings = store.updateSpeechSettings(nextSettings);
    speech.updateConfig(applySpeechSettings(speech.config, activeSpeechSettings));
    emitWorkspaceUpdated(null, "settings");
  }
  return status;
});

app.get("/api/audio/settings", async () => redactSpeechSettingsSecrets(activeSpeechSettings));

app.put("/api/audio/settings", async (request) => {
  const input = updateSpeechSettingsSchema.parse(request.body);
  const resolvedAsrProvider =
    input.transcription.provider ??
    (input.transcription.baseUrl?.trim() ? "remote" : "off");
  const normalized: SpeechSettings = mergeSpeechSettingsSecrets(
    {
      ...input,
      transcription: {
        ...input.transcription,
        provider: resolvedAsrProvider,
        apiKey: input.transcription.apiKey !== undefined ? input.transcription.apiKey : activeSpeechSettings.transcription.apiKey ?? null,
        localModelDir:
          input.transcription.localModelDir !== undefined
            ? input.transcription.localModelDir
            : activeSpeechSettings.transcription.localModelDir ?? null
      },
      synthesis: {
        ...input.synthesis,
        openai: input.synthesis.openai ?? activeSpeechSettings.synthesis.openai,
        azure: input.synthesis.azure ?? activeSpeechSettings.synthesis.azure,
        sherpaonnx: input.synthesis.sherpaonnx ?? activeSpeechSettings.synthesis.sherpaonnx
      }
    },
    activeSpeechSettings
  );
  activeSpeechSettings = store.updateSpeechSettings(normalized);
  speech.updateConfig(applySpeechSettings(speech.config, activeSpeechSettings));
  emitWorkspaceUpdated(null, "settings");
  return redactSpeechSettingsSecrets(activeSpeechSettings);
});

app.post('/api/audio/ink-latency', async (request) => {
  const ms = z.number().finite().nonnegative().max(86_400_000);
  const sample = z.object({
    turnId: z.string().min(1).max(128), source: z.enum(['text', 'live', 'ptt']),
    modelResponseMs: ms.optional(), firstDrawActionMs: ms, firstStrokeMs: ms, serverFirstDrawMs: ms.optional()
  }).parse(request.body);
  const turn = store.getTurn(sample.turnId);
  if (turn && store.getSession(turn.sessionId)?.entrypoint === 'voice') {
    console.info('[voice-latency] ink-frame', JSON.stringify({ ...sample, within5s: sample.firstStrokeMs <= 5000 }));
  }
  return { ok: true };
});

app.post("/api/audio/ink-review", async (request) => {
  const { callId, image, issues, thumbnail } = z.object({
    callId: z.string().min(1).max(128),
    image: z.string().max(400000).regex(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+=*$/).optional(),
    issues: z.array(z.string().max(256)).max(8).default([]),
    thumbnail: z.string().max(1560).regex(/^[ .:+#\n]+$/).optional()
  }).parse(request.body);
  receiveInkReview(callId, { image, issues, thumbnail });
  return { ok: true };
});

app.post("/api/audio/turn-check", async (request, reply) => {
  const input = turnCheckSchema.parse(request.body);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 900);
  reply.raw.once("close", () => { if (!reply.raw.writableFinished) abort.abort(); });
  try {
    const decision = await classifyVoiceTurn(store.getInternalModelConfig(), input, abort.signal);
    return { decision };
  } finally { clearTimeout(timer); }
});

app.post("/api/voice/frontline", async (request, reply) => {
  const input = voiceFrontlineSchema.parse(request.body);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 12_000);
  reply.raw.once("close", () => { if (!reply.raw.writableFinished) abort.abort(); });
  try {
    const config = store.getInternalModelConfig();
    const decision = await runVoiceFrontline(config, input, abort.signal);
    if (decision.action === 'discuss_main' && input.activeTurnId) {
      const turn = store.getTurn(input.activeTurnId);
      const session = turn ? store.getSession(turn.sessionId) : null;
      const modelId = session && voiceDiscussionModelId(config, session, input.modelId);
      if (modelId && turn?.status === 'running') {
        const answer = await discussWithVoiceModel(config, input, abort.signal, modelId).catch(() => undefined);
        if (answer) return { action: 'discuss_main', reply: answer };
        if (answer === null) return { action: 'side_chat', reply: input.locale === 'en'
          ? 'That needs tools. Please specify the action you want me to take.' : '这需要调用工具，请直接告诉我要执行什么操作。' };
      }
    }
    return decision;
  } catch (error) {
    if (abort.signal.aborted) return reply.status(499).send({ error: "Cancelled" });
    return reply.status(502).send({ error: error instanceof Error ? error.message : "Voice frontline failed." });
  } finally {
    clearTimeout(timer);
  }
});

app.post("/api/audio/transcriptions", async (request, reply) => {
  if (!Buffer.isBuffer(request.body)) return reply.status(400).send({ error: "An audio recording is required." });
  const contentType = normalizedAudioContentType(request.headers["content-type"]);
  if (!contentType) return reply.status(415).send({ error: "Unsupported audio format." });
  try {
    return await speech.transcribe(request.body, contentType);
  } catch (error) {
    return sendSpeechError(reply, error, "Audio transcription failed.");
  }
});

app.post("/api/audio/speech", async (request, reply) => {
  const input = speechSynthesisSchema.parse(request.body);
  const abort = new AbortController();
  reply.raw.once("close", () => {
    if (!reply.raw.writableFinished) abort.abort();
  });
  const provider = speech.config.synthesis.provider;
  const started = performance.now();
  try {
    const { audio, contentType } = await speech.synthesizeAudio(input.text, abort.signal);
    if (provider === "azure") {
      request.log.info({ provider, chars: input.text.length, bytes: audio.length, elapsedMs: Math.round(performance.now() - started) }, "TTS phrase ready");
    }
    return reply.header("Cache-Control", "no-store").type(contentType).send(audio);
  } catch (error) {
    if (abort.signal.aborted) return reply.status(499).send();
    return sendSpeechError(reply, error, "Speech synthesis failed.");
  }
});

app.post("/api/audio/speech/stream", async (request, reply) => {
  const input = speechSynthesisSchema.parse(request.body);
  const abort = new AbortController();
  const onClose = () => {
    if (!reply.raw.writableFinished) abort.abort();
  };
  reply.raw.once("close", onClose);
  try {
    const response = await speech.synthesizeStream(input.text, abort.signal);
    reply
      .header("Cache-Control", "no-store")
      .header("X-Accel-Buffering", "no")
      .header("X-Audio-Stream", "pcm16")
      .header("X-Sample-Rate", response.headers.get("x-sample-rate") ?? "24000");
    return reply.send(response.body ? Readable.fromWeb(response.body as never) : Buffer.alloc(0));
  } catch (error) {
    if (abort.signal.aborted) return reply.status(499).send({ error: "Speech stream aborted." });
    return sendSpeechError(reply, error, "Speech streaming failed.");
  }
});

app.post("/api/auth/login", async (request, reply) => {
  if (!authConfig) return { ok: true, disabled: true };

  const clientKey = request.ip || "unknown";
  const rateCheck = loginRateLimiter.check(clientKey);
  if (!rateCheck.allowed) {
    return reply
      .header("Retry-After", String(rateCheck.retryAfterSeconds))
      .status(429)
      .send({ error: "Too many login attempts. Please try again later." });
  }

  const credentials = readLoginCredentials(request.body);
  if (!credentials) return reply.status(400).send({ error: "Username and password are required." });

  const encoded = Buffer.from(`${credentials.username}:${credentials.password}`, "utf8").toString("base64");
  if (!isBasicAuthAuthorized(`Basic ${encoded}`, authConfig)) {
    loginRateLimiter.recordFailure(clientKey);
    return reply.status(401).send({ error: "Invalid username or password." });
  }

  loginRateLimiter.reset(clientKey);
  reply.header("Set-Cookie", authCookieHeader(authConfig, { secure: isSecureRequest(request.headers, request.protocol) }));
  return { ok: true };
});

app.post("/api/auth/logout", async (request, reply) => {
  reply.header("Set-Cookie", clearAuthCookieHeader({ secure: isSecureRequest(request.headers, request.protocol) }));
  return { ok: true };
});


app.post("/mcp", { bodyLimit: 28 * 1024 * 1024 }, async (request, reply) => {
  const query = request.query as { boardId?: string } | undefined;
  const defaultBoardId = typeof query?.boardId === "string" && query.boardId.trim() ? query.boardId.trim() : undefined;
  const response = await handleMcpJsonRpcPayload(request.body, (message) =>
    whiteboardMcp.handleJsonRpc(message, defaultBoardId)
  );
  if (!response) return reply.status(202).send();
  return response;
});

app.get("/mcp", async (_request, reply) => reply.status(405).header("Allow", "POST").send());

app.post("/mcp/runtime", { bodyLimit: 28 * 1024 * 1024 }, async (request, reply) => {
  const scope = runtime.runtimeMcpScope(bearerToken(request.headers.authorization));
  if (!scope) return reply.status(401).send({ error: "An active InkVoice runtime session is required." });
  const response = await handleMcpJsonRpcPayload(request.body, (message) => mcpHandler(message, undefined, scope));
  if (!response) return reply.status(202).send();
  return response;
});

app.get("/mcp/runtime", async (_request, reply) => reply.status(405).header("Allow", "POST").send());

app.get("/api/runtimes/:mode/capabilities", async (request, reply) => {
  const { mode } = request.params as { mode?: string };
  const { boardId, refresh } = request.query as { boardId?: string; refresh?: string };
  if (mode !== "inkvoice" && mode !== "agy" && mode !== "codex" && mode !== "claude" && mode !== "pi") {
    return reply.status(400).send({ error: "Unsupported runtime mode." });
  }
  const board = boardId ? store.getBoard(boardId) : null;
  if (boardId && !board) return reply.status(404).send({ error: "Board not found." });
  return runtime.getRuntimeCapabilities(mode, { cwd: board?.workingDirectory.trim(), refresh: refresh === "1" || refresh === "true" });
});

app.get("/api/bootstrap", async (request) => {
  const { boardId } = request.query as { boardId?: string };
  return store.bootstrap(boardId);
});

app.get("/api/approvals", async (request, reply) => {
  const { status, limit, cardId } = request.query as { status?: string; limit?: string; cardId?: string };
  if (status === "pending" || !status) {
    return store.getPendingApprovalRequests(Number(limit ?? 100), cardId);
  }
  return reply.status(400).send({ error: "Unsupported approval status filter." });
});

app.post("/api/sessions", async (request, reply) => {
  const input = createConversationSessionSchema.parse(request.body);
  const session = store.createSession(input);
  if (!session) return reply.status(400).send({ error: "Conversation session was not created." });
  emit({ type: "conversation.session.created", payload: session });
  emitWorkspaceUpdated(input.boardId, "board");
  return session;
});

app.get('/api/voice/desk', async (request,reply)=>{
  const {boardId,known}=globalVoiceSessionSchema.required({boardId:true}).extend({
    known: z.string().regex(/^\d+:\d+$/).optional()
  }).parse(request.query);
  if(!store.getBoard(boardId)) return reply.status(404).send({error:'Board not found.'});
  reply.header('Cache-Control','no-store');
  const desk = store.getInkDesk(boardId);
  return known === `${desk.topic}:${desk.revision}` ? { ...desk, payload: null } : desk;
});

app.put('/api/voice/desk',{bodyLimit: 8*1024*1024},async (request,reply)=>{
  const {boardId,topic,revision,payload}=z.object({boardId:z.string().min(1),topic:z.number().int().nonnegative(),revision:z.number().int().nonnegative(),payload:z.string().max(4000000)}).parse(request.body);
  if(!store.getBoard(boardId)) return reply.status(404).send({error:'Board not found.'});
  const parsedPayload = JSON.parse(payload);
  if (parsedPayload && typeof parsedPayload === "object" && parsedPayload.version === 2) {
    z.object({ version: z.literal(2), activePageId: z.string().nullable(), pageOrder: z.array(z.string()), pages: z.record(z.string(), z.unknown()) }).parse(parsedPayload);
  } else {
    z.object({pages:z.array(z.object({kind:z.literal('whiteboard'),id:z.string(),ink:z.object({steps:z.array(z.unknown()).max(MAX_INK_PAGE_STEPS)})}))}).parse(parsedPayload);
  }
  if(!store.saveInkDesk(boardId,topic,revision,payload)) return reply.status(409).send({error:'Whiteboard changed on another device.'});
  return {revision:revision+1};
});

app.get("/api/whiteboard/v2/desk", async (request, reply) => {
  const { boardId } = z.object({ boardId: z.string().min(1) }).parse(request.query);
  if (!store.getBoard(boardId)) return reply.status(404).send({ error: "Board not found." });
  reply.header("Cache-Control", "no-store");
  const state = readBoardCanvasState(store, boardId);
  return {
    topic: state.topic,
    revision: state.revision,
    desk: state.desk
  };
});

app.post("/api/whiteboard/v2/patch", { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
  const body = z.object({
    boardId: z.string().min(1),
    pageId: z.string().min(1).optional(),
    patch: z.record(z.string(), z.unknown()).optional(),
    setActivePageId: z.string().nullable().optional(),
    deletePageId: z.string().min(1).optional(),
    createPage: z.object({ title: z.string().max(120).optional(), style: z.enum(["ink", "sketch", "wash", "precision"]).optional() }).optional()
  }).parse(request.body);
  if (!store.getBoard(body.boardId)) return reply.status(404).send({ error: "Board not found." });
  const updated = applyBoardUserCanvasPatch(store, body.boardId, {
    pageId: body.pageId,
    patch: body.patch as CanvasUserPatch | undefined,
    setActivePageId: body.setActivePageId,
    deletePageId: body.deletePageId,
    createPage: body.createPage
  });
  publishCanvasCommit({
    boardId: body.boardId,
    deskRevision: updated.deskRevision,
    activePageId: updated.desk.activePageId,
    scene: updated.scene,
    action: !body.patch && body.setActivePageId ? "select_page" : "user_patch"
  });
  return {
    deskRevision: updated.deskRevision,
    desk: updated.desk,
    scene: updated.scene
  };
});

app.post("/api/whiteboard/v2/snapshot", { bodyLimit: 12 * 1024 * 1024 }, async (request) => {
  const body = z.object({
    requestId: z.string().min(1).max(128),
    boardId: z.string().min(1),
    pageId: z.string().min(1).optional(),
    pngDataUrl: z.string().max(10_000_000).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/).optional(),
    svg: z.string().max(4_000_000).optional(),
    selectedIds: z.array(z.string().max(160)).max(256).optional(),
    userMarks: z.array(z.record(z.string(), z.unknown())).max(512).optional()
  }).parse(request.body);
  const delivered = whiteboardMcp.receiveBrowserSnapshot({
    requestId: body.requestId,
    boardId: body.boardId,
    pageId: body.pageId,
    pngDataUrl: body.pngDataUrl,
    svg: body.svg,
    selectedIds: body.selectedIds,
    userMarks: body.userMarks as never
  });
  return { ok: true, delivered };
});

app.get("/api/whiteboard/v2/handoff", async (request) => {
  const query = request.query as { boardId?: string };
  return { handoff: whiteboardMcp.getPendingHandoff(query.boardId) };
});

app.post<{ Params: { requestId: string } }>(
  "/api/whiteboard/v2/handoff/:requestId",
  { bodyLimit: 12 * 1024 * 1024 },
  async (request, reply) => {
    const body = z.object({
      status: z.enum(["submitted", "cancelled"]).default("submitted"),
      note: z.string().max(4000).optional(),
      pngDataUrl: z.string().max(10_000_000).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/).optional(),
      svg: z.string().max(4_000_000).optional(),
      selectedIds: z.array(z.string().max(160)).max(256).optional(),
      userMarks: z.array(z.record(z.string(), z.unknown())).max(512).optional()
    }).parse(request.body ?? {});
    const resolved = whiteboardMcp.resolveHandoff(request.params.requestId, {
      status: body.status,
      note: body.note,
      pngDataUrl: body.pngDataUrl,
      svg: body.svg,
      selectedIds: body.selectedIds,
      userMarks: body.userMarks as never
    });
    if (!resolved) {
      return reply.status(404).send({ error: "Handoff request not found or already resolved." });
    }
    return { ok: true };
  }
);

app.get("/api/voice/whiteboard", async (request, reply) => {
  const { boardId } = globalVoiceSessionSchema.required({ boardId: true }).parse(request.query);
  reply.header("Cache-Control", "no-store");
  return { folio: store.getLatestVoiceWhiteboard(boardId) };
});

app.get("/api/voice/session", async (request, reply) => {
  const input = globalVoiceSessionSchema.parse(request.query ?? {});
  const payload = store.getOrCreateGlobalVoiceSession(input);
  if (!payload) return reply.status(400).send({ error: "Global voice session could not be initialized." });
  if (payload.created) {
    emit({ type: "conversation.session.created", payload: payload.session });
    emitWorkspaceUpdated(payload.session.boardId, "board");
  }
  return payload;
});

app.post("/api/voice/session", async (request, reply) => {
  const input = globalVoiceSessionSchema.parse(request.body ?? {});
  const payload = store.getOrCreateGlobalVoiceSession(input);
  if (!payload) return reply.status(400).send({ error: "Global voice session could not be initialized." });
  runtime.warmVoiceSession(payload.session);
  if (payload.created) {
    emit({ type: "conversation.session.created", payload: payload.session });
    emitWorkspaceUpdated(payload.session.boardId, "board");
  }
  return payload;
});

app.post("/api/voice/session/reset-context", async (request, reply) => {
  const input = resetSessionContextSchema.parse(request.body ?? {});
  const voice = store.getOrCreateGlobalVoiceSession({});
  if (!voice) return reply.status(404).send({ error: "Global voice session not found." });
  try {
    const result = runtime.resetSessionContext(voice.session.id, input);
    if (!result) return reply.status(404).send({ error: "Session not found." });
    return result;
  } catch (error) {
    return reply.status(409).send({ error: error instanceof Error ? error.message : "Context could not be reset." });
  }
});

app.get("/api/boards/:boardId/sessions", async (request, reply) => {
  const { boardId } = request.params as { boardId: string };
  if (!store.getBoard(boardId)) return reply.status(404).send({ error: "Board not found." });
  return store.getSessions(boardId);
});

app.post("/api/boards/:boardId/messages", { bodyLimit: 6 * 1024 * 1024 }, async (request, reply) => {
  const { boardId } = request.params as { boardId: string };
  const input = submitBoardMessageSchema.parse({ ...(request.body as Record<string, unknown> | null), boardId });
  const session = store.createSession({
    boardId,
    agentId: input.agentId,
    title: "New session",
    runtimeMode: input.runtimeMode,
    taskExecutionMode: input.taskExecutionMode,
    entrypoint: input.responseMode === "voice" ? "voice" : undefined
  });
  if (!session) return reply.status(400).send({ error: "Conversation session was not created." });
  emit({ type: "conversation.session.created", payload: session });
  return runtime.submitUserMessage(session.id, input);
});

app.get("/api/sessions/recent", async (request) => {
  const { limit } = request.query as { limit?: string };
  const parsed = limit !== undefined ? Number(limit) : 30;
  return store.getRecentSessions(Number.isFinite(parsed) ? parsed : 30);
});

app.get("/api/sessions/:sessionId", async (request, reply) => {
  const { sessionId } = request.params as { sessionId: string };
  const session = store.getSession(sessionId);
  if (!session) return reply.status(404).send({ error: "Session not found." });
  return {
    session,
    turns: store.getTurnsForSession(session.id),
    events: store.getTranscriptEvents(session.id),
    messages: store.getMessagesForSession(session.id)
  };
});

app.patch("/api/sessions/:sessionId", async (request, reply) => {
  const { sessionId } = request.params as { sessionId: string };
  const { modelSelection, ...patch } = updateConversationSessionSchema.parse(request.body);
  const input: Parameters<typeof store.updateSession>[1] = patch;
  const previous = store.getSession(sessionId);
  if (!previous) return reply.status(404).send({ error: "Session not found." });
  if (modelSelection) {
    // Merge only model fields so a picker change cannot overwrite approval settings or other runtimes.
    const { mode, modelId, thinkingEffort } = modelSelection;
    input.runtimeMode = mode;
    input.runtimePreferences = {
      ...previous.runtimePreferences,
      [mode]: { ...previous.runtimePreferences?.[mode], modelId, thinkingEffort }
    };
    if (mode === "inkvoice") {
      input.preferredModelId = modelId;
      input.thinkingEffort = modelThinkingEffortSchema.nullable().parse(thinkingEffort);
    }
  }
  const updated = store.updateSession(sessionId, input);
  if (!updated) return reply.status(404).send({ error: "Session not found." });
  emit({ type: "conversation.session.updated", payload: updated });
  if (input.runtimePreferences) {
    const mode = input.runtimeMode ?? updated.runtimeMode;
    const nextSkip = input.runtimePreferences[mode]?.skipPermissionPrompts;
    const prevSkip = previous.runtimePreferences?.[mode]?.skipPermissionPrompts;
    if (typeof nextSkip === "boolean" && nextSkip !== prevSkip) {
      const switched = await runtime.setSessionApprovalMode(sessionId, {
        skipPermissionPrompts: nextSkip,
        runtimeMode: mode
      });
      if (switched) return switched.session;
    }
  }
  return updated;
});

app.patch("/api/sessions/:sessionId/approval-mode", async (request, reply) => {
  const { sessionId } = request.params as { sessionId: string };
  const input = updateSessionApprovalModeSchema.parse(request.body);
  const result = await runtime.setSessionApprovalMode(sessionId, input);
  if (!result) return reply.status(404).send({ error: "Session not found." });
  emitWorkspaceUpdated(result.session.boardId, "card_activity");
  return result;
});

app.delete("/api/sessions/:sessionId", async (request, reply) => {
  const { sessionId } = request.params as { sessionId: string };
  try {
    const session = store.deleteSession(sessionId);
    if (!session) return reply.status(404).send({ error: "Session not found." });
    runtime.closeSession(session.id);
    emit({ type: "conversation.session.deleted", payload: session });
    emitWorkspaceUpdated(session.boardId, "board");
    return session;
  } catch (error) {
    return reply.status(409).send({ error: error instanceof Error ? error.message : "Conversation session was not deleted." });
  }
});

app.get("/api/sessions/:sessionId/messages", async (request, reply) => {
  const { sessionId } = request.params as { sessionId: string };
  const { limit, beforeSeq } = request.query as { limit?: string; beforeSeq?: string };
  const payload = store.sessionMessages(sessionId, Number(limit ?? 50) || 50, beforeSeq ? Number(beforeSeq) : null);
  if (!payload) return reply.status(404).send({ error: "Session not found." });
  return payload;
});

app.get("/api/sessions/:sessionId/events", async (request, reply) => {
  const { sessionId } = request.params as { sessionId: string };
  const { afterSeq } = request.query as { afterSeq?: string };
  const session = store.getSession(sessionId);
  if (!session) return reply.status(404).send({ error: "Session not found." });
  return store.getTranscriptEvents(session.id, Number(afterSeq ?? 0) || 0);
});

app.get("/api/sessions/:sessionId/stream", (request, reply) => {
  const { sessionId } = request.params as { sessionId: string };
  const { afterSeq } = request.query as { afterSeq?: string };
  const session = store.getSession(sessionId);
  if (!session) return reply.status(404).send({ error: "Session not found." });
  const after = Number(afterSeq ?? 0) || 0;

  reply.hijack();
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  });
  reply.raw.write("retry: 2000\n\n");
  sseStreams.add(reply.raw);

  const buffered: TranscriptEvent[] = [];
  let live = false;
  const unsubscribe = subscribeTranscript(session.id, (event) => {
    if (event.seq <= after) return;
    if (!live) {
      buffered.push(event);
      return;
    }
    writeSse(reply.raw, event);
  });

  const replayed = store.getTranscriptEvents(session.id, after);
  const seen = new Set<number>();
  for (const event of replayed) {
    seen.add(event.seq);
    writeSse(reply.raw, event);
  }
  buffered
    .sort((left, right) => left.seq - right.seq)
    .forEach((event) => {
      if (seen.has(event.seq)) return;
      seen.add(event.seq);
      writeSse(reply.raw, event);
    });
  live = true;
  const stopPreview = subscribeFolioPreview(session.id, (payload) => {
    if (reply.raw.destroyed || reply.raw.writableNeedDrain) return;
    reply.raw.write(`event: voice.folio.preview\ndata: ${JSON.stringify({ type: "voice.folio.preview", payload })}\n\n`);
  });
  const stopCanvasPreview = subscribeCanvasPreview(session.id, (payload) => {
    if (reply.raw.destroyed || reply.raw.writableNeedDrain) return;
    reply.raw.write(`event: voice.canvas.preview\ndata: ${JSON.stringify({ type: "voice.canvas.preview", payload })}\n\n`);
  });
  const stopCanvasCommit = subscribeCanvasCommit(session.boardId, (payload) => {
    if (reply.raw.destroyed || reply.raw.writableNeedDrain) return;
    reply.raw.write(`event: voice.canvas.commit\ndata: ${JSON.stringify({ type: "voice.canvas.commit", payload })}\n\n`);
  });

  request.raw.on("close", () => {
    sseStreams.delete(reply.raw);
    stopCanvasCommit();
    stopCanvasPreview();
    stopPreview();
    unsubscribe();
  });
  return undefined;
});

app.post("/api/sessions/:sessionId/messages", { bodyLimit: 6 * 1024 * 1024 }, async (request, reply) => {
  const { sessionId } = request.params as { sessionId: string };
  const input = submitSessionMessageSchema.parse(request.body);
  const session = store.getSession(sessionId);
  if (!session) return reply.status(404).send({ error: "Session not found." });
  const result = runtime.submitUserMessage(sessionId, input);
  for (const event of store.resolveAwaitingUserEventsForSession(sessionId)) emitBackgroundEventChanged(emit, event, "updated");
  return result;
});

app.post("/api/sessions/:sessionId/context-reset", async (request, reply) => {
  const { sessionId } = request.params as { sessionId: string };
  const input = resetSessionContextSchema.parse(request.body ?? {});
  try {
    const result = runtime.resetSessionContext(sessionId, input);
    if (!result) return reply.status(404).send({ error: "Session not found." });
    return result;
  } catch (error) {
    return reply.status(409).send({ error: error instanceof Error ? error.message : "Context could not be reset." });
  }
});

app.post("/api/voice/turns/:turnId/steer", async (request) => {
  const { turnId } = request.params as { turnId: string };
  const { sessionId, message } = z.object({
    sessionId: z.string().min(1).max(256), message: z.string().trim().min(1).max(12000)
  }).parse(request.body);
  return { accepted: await runtime.steerVoiceTurn(turnId, sessionId, message) };
});

app.post("/api/turns/:turnId/cancel", async (request, reply) => {
  const { turnId } = request.params as { turnId: string };
  const turn = runtime.cancelTurn(turnId);
  if (!turn) return reply.status(404).send({ error: "Conversation turn not found." });
  return turn;
});


app.post("/api/approvals/:approvalId/resolve", async (request, reply) => {
  const { approvalId } = request.params as { approvalId: string };
  const input = resolveApprovalRequestSchema.parse(request.body);
  const pendingApproval = store.getApprovalRequest(approvalId);
  if (!pendingApproval) return reply.status(404).send({ error: "Approval request not found." });
  if (pendingApproval.status !== "pending") {
    return {
      ...pendingApproval,
      alreadyResolved: true,
      session: store.getSession(pendingApproval.sessionId) ?? undefined
    };
  }
  try {
    return await runtime.resumeAfterApproval(approvalId, input.decision, input.message, {
      enableAutoApprove: input.enableAutoApprove,
      backgroundResume: true
    });
  } catch (error) {
    const latest = store.getApprovalRequest(approvalId);
    if (latest && latest.status !== "pending") {
      return {
        ...latest,
        alreadyResolved: true,
        session: store.getSession(latest.sessionId) ?? undefined
      };
    }
    if (error instanceof ApprovalConflictError) {
      return reply.status(409).send({ error: error.message });
    }
    throw error;
  }
});

app.get("/api/boards", async () => store.getBoards());

app.get("/api/agents", async () => store.getAgents());

app.get("/api/skills", async () => store.getSkills());

app.get("/api/settings/models", async () => redactModelConfigSecrets(store.getEditableModelConfig()));

app.put("/api/settings/models", async (request) => {
  const parsed = updateModelConfigSchema.parse(request.body);
  const existing = store.getEditableModelConfig();
  const normalizedIncoming = normalizeConfig({
    ...existing,
    ...parsed
  });
  const merged = mergeModelConfigSecrets(normalizedIncoming, existing);
  const config = store.updateModelConfig(merged);
  runtime.invalidateRuntimeCapabilities("inkvoice");
  emitWorkspaceUpdated(null, "settings");
  return redactModelConfigSecrets(config);
});

app.post("/api/boards", async (request, reply) => {
  const input = createBoardSchema.parse(request.body);
  const board = store.createBoard(
    input.name,
    input.description ?? "",
    input.createDefaultColumns ?? true,
    input.workingDirectory ?? "",
    input.defaultColumnKeys
  );
  if (!board) return reply.status(500).send({ error: "Board was not created." });
  emitWorkspaceUpdated(board.id, "workspace");
  return board;
});

app.patch("/api/boards/:boardId", async (request, reply) => {
  const { boardId } = request.params as { boardId: string };
  const input = updateBoardSchema.parse(request.body);
  const board = store.updateBoard(boardId, input);
  if (!board) return reply.status(404).send({ error: "Board not found." });
  emitWorkspaceUpdated(board.id, "board");
  return board;
});

app.post("/api/boards/:boardId/sessions", async (request, reply) => {
  const { boardId } = request.params as { boardId: string };
  const body = request.body && typeof request.body === "object" ? (request.body as Record<string, unknown>) : {};
  const input = createConversationSessionSchema.parse({ ...body, boardId });
  const session = store.createSession(input);
  if (!session) return reply.status(400).send({ error: "Conversation session was not created." });
  emit({ type: "conversation.session.created", payload: session });
  emitWorkspaceUpdated(boardId, "board");
  return session;
});

app.get("/events", { websocket: true }, (socket) => {
  const client = socket as GatewaySocket;
  const removeClient = () => clients.delete(client);
  clients.add(client);
  socket.on("close", removeClient);
  socket.on("error", removeClient);
});

if (existsSync(webDist)) {
  app.setNotFoundHandler((request, reply) => {
    const path = requestPath(request.url);
    if (request.url.startsWith("/api") || request.url.startsWith("/events") || path.startsWith("/assets/")) {
      return reply.status(404).send({ error: "Not found." });
    }
    reply.header("Cache-Control", "no-cache, no-store, must-revalidate");
    return reply.sendFile("index.html");
  });
}

app.listen({ port: PORT, host: HOST }).then(() => {
  const interruptedTurnIds = store.getInterruptedConversationTurns().map((turn) => turn.id);
  runtime.recoverInterruptedExternalRuns(interruptedTurnIds);
  store.recoverExpiredApprovalTurns();
  const websocketHeartbeatInterval = setInterval(() => {
    for (const client of clients) {
      try {
        if (client.readyState !== 1) throw new Error(`WebSocket is not open (state ${client.readyState}).`);
        client.ping();
      } catch {
        clients.delete(client);
      }
    }
  }, 30_000);
  websocketHeartbeatInterval.unref?.();
  void speech.prewarm();
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "Shutting down InkVoice server");
    clearInterval(websocketHeartbeatInterval);
    sharedEdgeTtsWorker.dispose();
    sharedLocalAsr.unload();
    for (const client of clients) {
      try {
        client.close?.();
      } catch {
        // Ignore close errors.
      }
    }
    clients.clear();
    for (const stream of sseStreams) {
      try {
        stream.end();
      } catch {
        // Ignore stream close errors.
      }
    }
    sseStreams.clear();
    const forceTimer = setTimeout(() => {
      try {
        store.close();
      } catch {
        // Ignore store close errors on forced exit.
      }
      process.exit(0);
    }, 4_000);
    forceTimer.unref?.();
    void app
      .close()
      .catch((err) => {
        app.log.warn({ err }, "Error while closing HTTP server");
      })
      .finally(() => {
        clearTimeout(forceTimer);
        try {
          store.close();
        } catch {
          // Ignore store close errors.
        }
        process.exit(0);
      });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  app.log.info(
    {
      host: HOST,
      port: PORT,
      dbPath: store.getDbPath(),
      outboundProxy: formatOutboundProxyStartupSummary(getActiveOutboundProxyConfig())
    },
    "InkVoice server listening"
  );
}).catch((error) => {
  app.log.error(error);
  process.exit(1);
});

function writeSse(stream: NodeJS.WritableStream, event: TranscriptEvent) {
  stream.write(`id: ${event.seq}\n`);
  stream.write(`event: transcript.event\n`);
  stream.write(`data: ${JSON.stringify({ type: "transcript.event", payload: event })}\n\n`);
}

function isPublicUnauthenticatedRequest(method: string, url: string) {
  const path = requestPath(url);
  if (method === "GET" && (path === "/api/health" || path === "/login" || path === "/favicon.ico" || path.startsWith("/assets/"))) return true;
  if (method === "POST" && (path === "/api/auth/login" || path === "/api/auth/logout")) return true;
  return false;
}

function isAppNavigationRequest(method: string, url: string) {
  if (method !== "GET") return false;
  const path = requestPath(url);
  if (path.startsWith("/api") || path === "/events" || path === "/mcp" || path.startsWith("/assets/")) return false;
  return true;
}

function bearerToken(header: unknown) {
  if (typeof header !== "string") return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function requestPath(url: string) {
  return url.split("?", 1)[0] || "/";
}

function readLoginCredentials(body: unknown) {
  if (!body || typeof body !== "object") return null;
  const input = body as Record<string, unknown>;
  if (typeof input.username !== "string" || typeof input.password !== "string") return null;
  const username = input.username.trim();
  if (!username || !input.password) return null;
  return { username, password: input.password };
}

function normalizedAudioContentType(value: unknown) {
  if (typeof value !== "string") return null;
  const contentType = value.split(";", 1)[0].trim().toLowerCase();
  return contentType.startsWith("audio/") ? contentType : null;
}

function sendSpeechError(reply: { status: (statusCode: number) => { send: (payload: unknown) => unknown } }, error: unknown, fallback: string) {
  if (error instanceof SpeechServiceError) return reply.status(error.statusCode).send({ error: error.message });
  return reply.status(502).send({ error: error instanceof Error ? error.message : fallback });
}
