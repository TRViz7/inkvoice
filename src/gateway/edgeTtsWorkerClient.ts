import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { HttpsProxyAgent } from "https-proxy-agent";
import WebSocket, { type RawData } from "ws";
import { resolveGlobalOutboundProxyUrl } from "./envProxy.js";

export interface EdgeTtsWorkerInput {
  text: string;
  voice: string;
  rate: string;
  pitch: string;
  volume: string;
  proxy: string | null;
  timeoutMs: number;
  maxResponseBytes: number;
}

const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const CHROMIUM_FULL_VERSION = "143.0.3650.75";
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;
const WSS_BASE_URL = `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`;
const DEFAULT_VOICE = "zh-CN-XiaoxiaoNeural";
const MULTILINGUAL_FALLBACK_VOICE = "zh-CN-XiaoxiaoNeural";
const DEFAULT_SAMPLE_RATE = 24_000;
const POOL_TARGET_SIZE = 4;
const WS_IDLE_TTL_MS = 35_000;
const WS_MAX_AGE_MS = 180_000;
const WS_HEARTBEAT_MS = 20_000;
const FALLBACK_STICKY_MS = 180_000;
const CONNECT_TIMEOUT_MS = 12_000;
const AUDIO_SEPARATOR = Buffer.from("Path:audio\r\n", "ascii");

const SPEECH_CONFIG_PAYLOAD =
  '{"context":{"synthesis":{"audio":{"metadataoptions":{' +
  '"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},' +
  '"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n';

const EDGE_COPYRIGHT = "Copyright (C) Microsoft Corporation. All rights reserved.";
const SWAP_FIRST_WORD = { swappedWord: 0xef0569fb, swappedSum: 0x76f50f34, swappedProduct: 0xc3efea97 };
const SWAP_SECOND_WORD = { swappedWord: 0xc31713db, swappedSum: 0x1881ce3c, swappedProduct: 0x35bd1ec9 };
const MIX_FIRST_WORD = [0xcf98b111, 0x87085b9f, 0x12ceb96d, 0x257e1d83] as const;
const MIX_SECOND_WORD = [0xa27416f5, 0xd38396ff, 0x7c932b89, 0xbfa49f69] as const;

const WIN_EPOCH_SECONDS = 11_644_473_600n;
const WINDOW_SECONDS = 300n;
const TICKS_PER_SECOND = 10_000_000n;

function swapHalves(value: number): number {
  return ((value << 16) | (value >>> 16)) >>> 0;
}

function swapTerm(
  word: number,
  key: number,
  multipliers: { swappedWord: number; swappedSum: number; swappedProduct: number }
): number {
  const sum = (Math.imul(word, key) + Math.imul(swapHalves(word), multipliers.swappedWord)) >>> 0;
  const product = Math.imul(swapHalves(sum), multipliers.swappedSum) >>> 0;
  return (Math.imul(swapHalves(product), multipliers.swappedProduct) + product) >>> 0;
}

function swapAndMultiply(value: number, multipliers: readonly number[]): number {
  let acc = value >>> 0;
  for (const multiplier of multipliers) {
    acc = Math.imul(swapHalves(acc), multiplier) >>> 0;
  }
  return acc;
}

function cs64(message: Uint8Array, digest: Uint8Array): Buffer {
  const digestView = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const firstKey = (digestView.getUint32(0, true) | 1) >>> 0;
  const secondKey = (digestView.getUint32(4, true) | 1) >>> 0;
  const padded = new Uint8Array(Math.ceil(message.length / 8) * 8);
  padded.set(message);
  const words = new DataView(padded.buffer);

  let swapSum = 0;
  let lastSwap = 0;
  let mix = 0;
  let mixSum = 0;
  for (let offset = 0; offset < padded.length; offset += 8) {
    const firstWord = words.getUint32(offset, true);
    const secondWord = words.getUint32(offset + 4, true);
    const firstSwap = swapTerm(firstWord, firstKey, SWAP_FIRST_WORD);
    lastSwap = swapTerm(secondWord, secondKey, SWAP_SECOND_WORD);
    swapSum = (swapSum + firstSwap + lastSwap) >>> 0;
    mix = swapAndMultiply(Math.imul((mix + firstWord) >>> 0, firstKey), MIX_FIRST_WORD);
    mixSum = (mixSum + mix) >>> 0;
    mix = swapAndMultiply(Math.imul((mix + secondWord) >>> 0, secondKey), MIX_SECOND_WORD);
    mixSum = (mixSum + mix) >>> 0;
  }

  const checksum = Buffer.allocUnsafe(8);
  checksum.writeUInt32LE((lastSwap ^ mix) >>> 0, 0);
  checksum.writeUInt32LE((swapSum ^ mixSum) >>> 0, 4);
  return checksum;
}

export function generateSecMsGecV2(nowMs = Date.now(), clockOffsetMs = 0): string {
  const unixSeconds = BigInt(Math.floor((nowMs + clockOffsetMs) / 1000));
  const winSeconds = unixSeconds + WIN_EPOCH_SECONDS;
  const roundedTicks = (winSeconds - (winSeconds % WINDOW_SECONDS)) * TICKS_PER_SECOND;
  const payload = Buffer.from(`${EDGE_COPYRIGHT}${roundedTicks.toString()}${TRUSTED_CLIENT_TOKEN}`, "utf8");
  const digest = createHash("sha256").update(payload).digest();
  const checksum = cs64(payload, digest);
  return `${checksum.toString("hex").toUpperCase()}-${digest.toString("hex").toUpperCase()}`;
}

const EDGE_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const EDGE_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function edgeDateString(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${EDGE_DAYS[now.getUTCDay()]} ${EDGE_MONTHS[now.getUTCMonth()]} ${pad(now.getUTCDate())} ` +
    `${now.getUTCFullYear()} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())} ` +
    "GMT+0000 (Coordinated Universal Time)"
  );
}

function formatFullEdgeVoice(voice: string): string {
  const trimmed = voice.trim() || DEFAULT_VOICE;
  if (trimmed.startsWith("Microsoft Server Speech Text to Speech Voice")) return trimmed;
  const match = trimmed.match(/^([a-z]{2,3}-[A-Z]{2})-(.+)$/);
  if (match) {
    return `Microsoft Server Speech Text to Speech Voice (${match[1]}, ${match[2]})`;
  }
  return trimmed;
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function sanitizeText(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function containsCjk(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x3000 && code <= 0x303f)) {
      return true;
    }
  }
  return false;
}

function resolveEffectiveVoice(voice: string, text: string): string {
  const trimmed = voice.trim() || DEFAULT_VOICE;
  if (containsCjk(text)) {
    const lower = trimmed.toLowerCase();
    if (!lower.startsWith("zh-") && !lower.includes("multilingual")) {
      return MULTILINGUAL_FALLBACK_VOICE;
    }
  }
  return trimmed;
}

function splitTextForSsml(text: string, maxChars = 800): string[] {
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    const slice = remaining.slice(0, maxChars);
    let cut = Math.max(
      slice.lastIndexOf("。"),
      slice.lastIndexOf("！"),
      slice.lastIndexOf("？"),
      slice.lastIndexOf(". "),
      slice.lastIndexOf("! "),
      slice.lastIndexOf("? "),
      slice.lastIndexOf("，"),
      slice.lastIndexOf(", "),
      slice.lastIndexOf(" ")
    );
    if (cut < Math.floor(maxChars * 0.3)) cut = maxChars;
    else cut += 1;
    const head = remaining.slice(0, cut).trim();
    if (head) parts.push(head);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

function buildEdgeSsml(voice: string, rate: string, pitch: string, volume: string, text: string): string {
  const fullVoice = formatFullEdgeVoice(voice);
  return (
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
    `<voice name='${escapeXml(fullVoice)}'>` +
    `<prosody pitch='${escapeXml(pitch)}' rate='${escapeXml(rate)}' volume='${escapeXml(volume)}'>` +
    `${escapeXml(text)}` +
    `</prosody></voice></speak>`
  );
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(String(data));
}

function detectConfiguredGlobalProxy(): string | null {
  return resolveGlobalOutboundProxyUrl("https://speech.platform.bing.com");
}

let cachedFfmpegAvailable: boolean | null = null;

export function isFfmpegAvailable(): boolean {
  if (cachedFfmpegAvailable !== null) return cachedFfmpegAvailable;
  try {
    const result = spawnSync("ffmpeg", ["-version"], {
      stdio: "ignore",
      timeout: 2_000
    });
    cachedFfmpegAvailable = result.status === 0;
  } catch {
    cachedFfmpegAvailable = false;
  }
  return cachedFfmpegAvailable;
}

interface PooledWs {
  ws: WebSocket;
  proxy: string | null;
  createdAt: number;
  lastUsedAt: number;
  pingTimer?: ReturnType<typeof setInterval>;
}

export class EdgeTtsWorkerClient {
  private pool: PooledWs[] = [];
  private warming = 0;
  private clockOffsetMs = 0;
  private preferDirectUntil = 0;
  private preferProxyUntil = 0;
  private disposed = false;

  supportsPcmStreaming(): boolean {
    return isFfmpegAvailable();
  }

  private proxyAttempts(explicitProxy: string | null): Array<string | null> {
    if (explicitProxy !== null) {
      const cleaned = explicitProxy.trim();
      if (cleaned) {
        if (/^(direct|none|off)$/i.test(cleaned)) return [null];
        return [cleaned, null];
      }
    }
    const envProxy = detectConfiguredGlobalProxy();
    if (!envProxy) return [null];
    const now = Date.now();
    if (now < this.preferDirectUntil) return [null, envProxy];
    if (now < this.preferProxyUntil) return [envProxy, null];
    // When InkVoice global outbound proxy is explicitly opted in (INKVOICE_PROXY_URL or INKVOICE_USE_ENV_PROXY=1),
    // try it first with automatic fallback to direct connection.
    return [envProxy, null];
  }

  private stopHeartbeat(entry: PooledWs) {
    if (entry.pingTimer) {
      clearInterval(entry.pingTimer);
      entry.pingTimer = undefined;
    }
  }

  private startHeartbeat(entry: PooledWs) {
    this.stopHeartbeat(entry);
    entry.pingTimer = setInterval(() => {
      if (entry.ws.readyState !== WebSocket.OPEN) {
        this.stopHeartbeat(entry);
        return;
      }
      try {
        entry.ws.ping();
      } catch {
        this.stopHeartbeat(entry);
        this.safeClose(entry.ws);
      }
    }, WS_HEARTBEAT_MS);
    entry.pingTimer.unref?.();
  }

  private prunePool() {
    const now = Date.now();
    const kept: PooledWs[] = [];
    for (const entry of this.pool) {
      if (
        entry.ws.readyState === WebSocket.OPEN &&
        now - entry.lastUsedAt < WS_IDLE_TTL_MS &&
        now - entry.createdAt < WS_MAX_AGE_MS
      ) {
        kept.push(entry);
      } else {
        this.stopHeartbeat(entry);
        this.safeClose(entry.ws);
      }
    }
    this.pool = kept;
  }

  private evictRouteFromPool(proxy: string | null) {
    const kept: PooledWs[] = [];
    for (const entry of this.pool) {
      if (entry.proxy === proxy) {
        this.stopHeartbeat(entry);
        this.safeClose(entry.ws);
      } else {
        kept.push(entry);
      }
    }
    this.pool = kept;
  }

  private safeClose(ws: WebSocket) {
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    } catch {
      // Ignore socket close failures.
    }
  }

  private popPooled(preferredProxy: string | null): PooledWs | null {
    this.prunePool();
    const idx = this.pool.findIndex((entry) => entry.proxy === preferredProxy && entry.ws.readyState === WebSocket.OPEN);
    if (idx === -1) return null;
    const [entry] = this.pool.splice(idx, 1);
    if (entry) this.stopHeartbeat(entry);
    return entry ?? null;
  }

  private returnPooled(entry: PooledWs) {
    this.prunePool();
    if (this.disposed || entry.ws.readyState !== WebSocket.OPEN) {
      this.stopHeartbeat(entry);
      this.safeClose(entry.ws);
      return;
    }
    if (this.pool.length >= POOL_TARGET_SIZE) {
      this.stopHeartbeat(entry);
      this.safeClose(entry.ws);
      return;
    }
    entry.lastUsedAt = Date.now();
    this.startHeartbeat(entry);
    this.pool.push(entry);
  }

  private async openWs(proxy: string | null): Promise<PooledWs> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const connId = randomUUID().replaceAll("-", "");
      const gec = generateSecMsGecV2(Date.now(), this.clockOffsetMs);
      const url = `${WSS_BASE_URL}&ConnectionId=${connId}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
      const muid = randomBytes(16).toString("hex").toUpperCase();
      const headers: Record<string, string> = {
        Pragma: "no-cache",
        "Cache-Control": "no-cache",
        Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0",
        "Accept-Encoding": "gzip, deflate, br, zstd",
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: `muid=${muid};`
      };

      const agent = proxy ? new HttpsProxyAgent(proxy) : undefined;
      try {
        const ws = await new Promise<WebSocket>((resolve, reject) => {
          let settled = false;
          const socket = new WebSocket(url, {
            headers,
            agent,
            perMessageDeflate: false,
            handshakeTimeout: CONNECT_TIMEOUT_MS
          });

          const finish = (err?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.removeAllListeners("open");
            socket.removeAllListeners("error");
            socket.removeAllListeners("unexpected-response");
            if (err) {
              this.safeClose(socket);
              reject(err);
            } else {
              resolve(socket);
            }
          };

          const timer = setTimeout(() => {
            finish(new Error("Edge TTS WebSocket connection timed out."));
          }, CONNECT_TIMEOUT_MS);

          socket.once("open", () => finish());
          socket.once("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
          socket.once("unexpected-response", (_req, res) => {
            if (res.statusCode === 403 && typeof res.headers.date === "string") {
              const serverMs = Date.parse(res.headers.date);
              if (Number.isFinite(serverMs)) {
                this.clockOffsetMs = serverMs - Date.now();
              }
            }
            const err = new Error(`Unexpected Edge TTS server response: HTTP ${res.statusCode ?? "unknown"}`) as Error & {
              statusCode?: number;
            };
            err.statusCode = res.statusCode;
            finish(err);
          });
        });

        await new Promise<void>((resolve, reject) => {
          const configMsg =
            `X-Timestamp:${edgeDateString()}\r\n` +
            `Content-Type:application/json; charset=utf-8\r\n` +
            `Path:speech.config\r\n\r\n` +
            SPEECH_CONFIG_PAYLOAD;
          ws.send(configMsg, (err) => (err ? reject(err) : resolve()));
        });

        const now = Date.now();
        return { ws, proxy, createdAt: now, lastUsedAt: now };
      } catch (error) {
        lastError = error;
        const statusCode = (error as { statusCode?: number })?.statusCode;
        if (statusCode === 403 && attempt === 0) {
          continue;
        }
        throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Unable to open Edge TTS WebSocket.");
  }

  private schedulePrewarm(explicitProxy: string | null) {
    if (this.disposed) return;
    this.prunePool();
    const attempts = this.proxyAttempts(explicitProxy);
    const primary = attempts[0] ?? null;
    const matching = this.pool.filter((entry) => entry.proxy === primary).length;
    const deficit = POOL_TARGET_SIZE - (matching + this.warming);
    for (let i = 0; i < Math.max(0, deficit); i += 1) {
      this.warming += 1;
      void this.warmOne(attempts);
    }
  }

  private noteRouteFailure(failedProxy: string | null) {
    if (failedProxy === null) {
      this.preferProxyUntil = Date.now() + FALLBACK_STICKY_MS;
      this.preferDirectUntil = 0;
    } else {
      this.preferDirectUntil = Date.now() + FALLBACK_STICKY_MS;
      this.preferProxyUntil = 0;
    }
  }

  private async warmOne(attempts: Array<string | null>) {
    try {
      for (const proxy of attempts) {
        if (this.disposed) return;
        try {
          const entry = await this.openWs(proxy);
          this.returnPooled(entry);
          return;
        } catch {
          this.noteRouteFailure(proxy);
        }
      }
    } finally {
      this.warming = Math.max(0, this.warming - 1);
    }
  }

  private async acquireWs(explicitProxy: string | null, options: { freshOnly?: boolean } = {}): Promise<{ entry: PooledWs; reused: boolean }> {
    const attempts = this.proxyAttempts(explicitProxy);
    if (!options.freshOnly) {
      for (const proxy of attempts) {
        const pooled = this.popPooled(proxy);
        if (pooled) {
          this.schedulePrewarm(explicitProxy);
          return { entry: pooled, reused: true };
        }
      }
    }
    let lastError: unknown = null;
    for (const proxy of attempts) {
      try {
        const opened = await this.openWs(proxy);
        this.schedulePrewarm(explicitProxy);
        return { entry: opened, reused: false };
      } catch (error) {
        lastError = error;
        this.noteRouteFailure(proxy);
      }
    }
    throw new Error(
      `Edge TTS WebSocket connect failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    );
  }

  async prewarm(proxy: string | null) {
    this.disposed = false;
    this.schedulePrewarm(proxy);
  }

  private async runSynthesis(
    input: EdgeTtsWorkerInput,
    onMp3Chunk: (chunk: Buffer) => void,
    signal?: AbortSignal
  ): Promise<number> {
    const text = sanitizeText(input.text);
    if (!text) throw new Error("Synthesis text is empty.");

    const voice = resolveEffectiveVoice(input.voice, text);
    const voiceCandidates = voice === MULTILINGUAL_FALLBACK_VOICE ? [voice] : [voice, MULTILINGUAL_FALLBACK_VOICE];
    const parts = splitTextForSsml(text);

    let lastError: unknown = null;
    for (let voiceIdx = 0; voiceIdx < voiceCandidates.length; voiceIdx += 1) {
      const currentVoice = voiceCandidates[voiceIdx]!;
      let emptyCleanTurn = false;

      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (signal?.aborted) throw new Error("Edge TTS synthesis aborted.");
        let entry: PooledWs | null = null;
        let reused = false;
        let emittedAny = false;
        let totalBytes = 0;

        try {
          const acquired = await this.acquireWs(input.proxy, { freshOnly: attempt > 0 });
          entry = acquired.entry;
          reused = acquired.reused;
          const ws = entry.ws;

          for (const part of parts) {
            const ssml = buildEdgeSsml(currentVoice, input.rate, input.pitch, input.volume, part);
            const requestId = randomUUID().replaceAll("-", "");
            const frame =
              `X-RequestId:${requestId}\r\n` +
              `Content-Type:application/ssml+xml\r\n` +
              `X-Timestamp:${edgeDateString()}Z\r\n` +
              `Path:ssml\r\n\r\n` +
              ssml;

            await new Promise<void>((resolveTurn, rejectTurn) => {
              let settled = false;

              const firstAudioTimeoutMs = Math.min(input.timeoutMs, 3_500);
              const cleanup = () => {
                clearTimeout(turnTimer);
                clearTimeout(firstAudioTimer);
                ws.off("message", onMessage);
                ws.off("close", onClose);
                ws.off("error", onError);
                signal?.removeEventListener("abort", onAbort);
              };

              const finish = (err?: Error) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (err) rejectTurn(err);
                else resolveTurn();
              };

              const onAbort = () => {
                this.safeClose(ws);
                finish(new Error("Edge TTS synthesis aborted."));
              };

              const onClose = (code: number) => {
                finish(new Error(`Edge TTS WebSocket closed mid-turn (${code}).`));
              };

              const onError = (err: Error) => {
                finish(err);
              };

              const onMessage = (data: RawData, isBinary: boolean) => {
                if (!isBinary) {
                  const textMsg = rawDataToBuffer(data).toString("utf8");
                  if (textMsg.includes("Path:turn.end")) {
                    finish();
                  }
                  return;
                }
                const buf = rawDataToBuffer(data);
                const idx = buf.indexOf(AUDIO_SEPARATOR);
                if (idx === -1) return;
                const audioChunk = buf.subarray(idx + AUDIO_SEPARATOR.length);
                if (!audioChunk.length) return;
                totalBytes += audioChunk.length;
                if (totalBytes > input.maxResponseBytes) {
                  this.safeClose(ws);
                  finish(new Error("Edge TTS returned too much audio."));
                  return;
                }
                if (!emittedAny) {
                  clearTimeout(firstAudioTimer);
                  emittedAny = true;
                }
                onMp3Chunk(audioChunk);
              };

              const firstAudioTimer = setTimeout(() => {
                if (emittedAny) return;
                this.safeClose(ws);
                finish(new Error(`Edge TTS first audio chunk timed out after ${firstAudioTimeoutMs}ms.`));
              }, firstAudioTimeoutMs);

              const turnTimer = setTimeout(() => {
                this.safeClose(ws);
                finish(new Error(`Edge TTS synthesis timed out after ${input.timeoutMs}ms.`));
              }, input.timeoutMs);

              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
              ws.on("message", onMessage);
              ws.once("close", onClose);
              ws.once("error", onError);
              ws.send(frame, (err) => {
                if (err) finish(err);
              });
            });
          }

          this.returnPooled(entry);
          entry = null;

          if (totalBytes === 0) {
            emptyCleanTurn = true;
            lastError = new Error(`Edge TTS voice=${currentVoice} returned empty audio.`);
            break;
          }
          return totalBytes;
        } catch (error) {
          lastError = error;
          if (entry) {
            const failedProxy = entry.proxy;
            this.stopHeartbeat(entry);
            this.safeClose(entry.ws);
            entry = null;
            if (!reused) {
              // Fresh socket on this route dropped mid-turn -> evict stale sockets on this route and fail over.
              this.evictRouteFromPool(failedProxy);
              this.noteRouteFailure(failedProxy);
            }
          }
          if (signal?.aborted || emittedAny || attempt === 2) {
            break;
          }
        }
      }

      if (!emptyCleanTurn || voiceIdx === voiceCandidates.length - 1) {
        break;
      }
    }

    throw lastError instanceof Error ? lastError : new Error(`Edge TTS failed: ${String(lastError)}`);
  }

  async synthesizeMp3(input: EdgeTtsWorkerInput, signal?: AbortSignal): Promise<Buffer> {
    const chunks: Buffer[] = [];
    await this.runSynthesis(
      input,
      (chunk) => {
        chunks.push(Buffer.from(chunk));
      },
      signal
    );
    return Buffer.concat(chunks);
  }

  async synthesizePcmStream(
    input: EdgeTtsWorkerInput,
    signal?: AbortSignal
  ): Promise<{ stream: ReadableStream<Uint8Array>; sampleRate: number }> {
    if (!isFfmpegAvailable()) {
      throw new Error("ffmpeg is unavailable for Edge TTS PCM16 streaming.");
    }

    const internalAbort = new AbortController();
    const forwardAbort = () => internalAbort.abort();
    if (signal) {
      if (signal.aborted) internalAbort.abort();
      else signal.addEventListener("abort", forwardAbort, { once: true });
    }

    const ffmpeg = spawn(
      "ffmpeg",
      ["-loglevel", "error", "-f", "mp3", "-i", "pipe:0", "-f", "s16le", "-ar", String(DEFAULT_SAMPLE_RATE), "-ac", "1", "pipe:1"],
      { stdio: ["pipe", "pipe", "pipe"] }
    );

    const killFfmpeg = () => {
      try {
        if (!ffmpeg.killed) ffmpeg.kill("SIGTERM");
      } catch {
        // Ignore.
      }
    };

    return new Promise<{ stream: ReadableStream<Uint8Array>; sampleRate: number }>((resolveFirst, rejectFirst) => {
      let resolved = false;
      let streamClosed = false;
      let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
      const earlyChunks: Uint8Array[] = [];
      let totalPcmBytes = 0;

      const cleanupAbort = () => {
        signal?.removeEventListener("abort", forwardAbort);
      };

      const closeStream = () => {
        if (streamClosed) return;
        streamClosed = true;
        cleanupAbort();
        try {
          controller?.close();
        } catch {
          // Ignore double-close.
        }
      };

      const errorStream = (err: Error) => {
        internalAbort.abort();
        killFfmpeg();
        cleanupAbort();
        if (!resolved) {
          resolved = true;
          rejectFirst(err);
          return;
        }
        if (streamClosed) return;
        streamClosed = true;
        try {
          controller?.error(err);
        } catch {
          // Ignore already-closed stream.
        }
      };

      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          controller = ctrl;
          for (const chunk of earlyChunks.splice(0)) {
            ctrl.enqueue(chunk);
          }
        },
        cancel() {
          streamClosed = true;
          internalAbort.abort();
          killFfmpeg();
          cleanupAbort();
        }
      });

      ffmpeg.stdout.on("data", (chunk: Buffer) => {
        if (streamClosed) return;
        totalPcmBytes += chunk.length;
        if (totalPcmBytes > input.maxResponseBytes) {
          errorStream(new Error("Edge TTS returned too much audio."));
          return;
        }
        const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        if (!resolved) {
          resolved = true;
          earlyChunks.push(bytes);
          resolveFirst({ stream, sampleRate: DEFAULT_SAMPLE_RATE });
          return;
        }
        if (controller) controller.enqueue(bytes);
        else earlyChunks.push(bytes);
      });

      let stderrTail = "";
      ffmpeg.stderr.on("data", (chunk: Buffer) => {
        stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-500);
      });

      ffmpeg.once("error", (err) => {
        errorStream(new Error(`Edge TTS ffmpeg decode failed: ${err.message}`));
      });

      ffmpeg.once("close", (code) => {
        if (streamClosed) return;
        if (code !== 0 && !internalAbort.signal.aborted) {
          errorStream(new Error(`Edge TTS ffmpeg decode exited (${code ?? "unknown"})${stderrTail.trim() ? `: ${stderrTail.trim()}` : "."}`));
          return;
        }
        if (!resolved) {
          resolved = true;
          resolveFirst({ stream, sampleRate: DEFAULT_SAMPLE_RATE });
        }
        closeStream();
      });

      ffmpeg.stdin.on("error", () => {
        // Ignore EPIPE when ffmpeg terminates early on cancel.
      });

      void this.runSynthesis(
        input,
        (mp3Chunk) => {
          if (!streamClosed && ffmpeg.stdin.writable) {
            ffmpeg.stdin.write(mp3Chunk);
          }
        },
        internalAbort.signal
      )
        .then(() => {
          try {
            if (ffmpeg.stdin.writable) ffmpeg.stdin.end();
          } catch {
            // Ignore.
          }
        })
        .catch((err) => {
          errorStream(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }

  dispose() {
    this.disposed = true;
    const sockets = this.pool.splice(0);
    for (const entry of sockets) {
      this.stopHeartbeat(entry);
      this.safeClose(entry.ws);
    }
  }
}

export const sharedEdgeTtsWorker = new EdgeTtsWorkerClient();
