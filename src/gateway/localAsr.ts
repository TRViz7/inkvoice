import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { LocalAsrDownloadState, LocalAsrStatus, SpeechTranscriptionResult } from "../shared/speechTypes.js";
import { isFfmpegAvailable } from "./edgeTtsWorkerClient.js";

export const LOCAL_ASR_MODEL_NAME = "SenseVoiceSmall INT8 (ONNX)";
export const LOCAL_ASR_MODEL_ID = "sensevoice-int8";

export interface LocalAsrModelFileSpec {
  filename: string;
  size: number;
  sha256: string;
}

export const LOCAL_ASR_MODEL_FILES: readonly LocalAsrModelFileSpec[] = [
  {
    filename: "tokens.txt",
    size: 315_894,
    sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc"
  },
  {
    filename: "model.int8.onnx",
    size: 239_233_841,
    sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51"
  }
] as const;

export const LOCAL_ASR_TOTAL_MODEL_BYTES = LOCAL_ASR_MODEL_FILES.reduce((sum, file) => sum + file.size, 0);

export interface LocalAsrMirror {
  name: string;
  baseUrl: string;
}

export const DEFAULT_LOCAL_ASR_MIRRORS: readonly LocalAsrMirror[] = [
  {
    name: "ModelScope",
    baseUrl: "https://www.modelscope.cn/models/poloniumrock/SenseVoiceSmallOnnx/resolve/master"
  },
  {
    name: "HF Mirror",
    baseUrl: "https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main"
  },
  {
    name: "HuggingFace",
    baseUrl: "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main"
  }
];

const DEFAULT_IDLE_UNLOAD_MS = 10 * 60 * 1000;
const CHUNK_INACTIVITY_TIMEOUT_MS = 45_000;
const MIN_VALID_MODEL_BYTES = 10 * 1024 * 1024;
const MIN_VALID_TOKENS_BYTES = 1_024;

interface SherpaOfflineStream {
  acceptWaveform(obj: { samples: Float32Array; sampleRate: number }): void;
}

interface SherpaOfflineRecognizer {
  createStream(): SherpaOfflineStream;
  decodeAsync(stream: SherpaOfflineStream): Promise<{ text?: string }>;
}

interface SherpaOnnxNodeModule {
  OfflineRecognizer: {
    createAsync(config: Record<string, unknown>): Promise<SherpaOfflineRecognizer>;
  };
}

export interface LocalAsrOptions {
  dataDir?: string;
  modelDir?: string;
  runtimeDir?: string;
  mirrors?: readonly LocalAsrMirror[];
  idleUnloadMs?: number;
  fetchImpl?: typeof fetch;
  installRuntimeImpl?: (runtimeDir: string, signal: AbortSignal) => Promise<void>;
  loadSherpaModuleImpl?: () => SherpaOnnxNodeModule;
  checkRuntimeInstalledImpl?: () => boolean;
}

export interface ParsedWavAudio {
  samples: Float32Array;
  sampleRate: number;
}

export class LocalAsrError extends Error {
  constructor(
    message: string,
    readonly statusCode: number
  ) {
    super(message);
    this.name = "LocalAsrError";
  }
}

export function resolveDefaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.INKVOICE_DATA_DIR?.trim() || join(process.cwd(), ".inkvoice");
}

export function resolveDefaultLocalAsrModelDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.INKVOICE_LOCAL_ASR_MODEL_DIR?.trim();
  if (override) return resolve(override);
  return join(resolveDefaultDataDir(env), "models", LOCAL_ASR_MODEL_ID);
}

export function resolveDefaultLocalAsrRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDefaultDataDir(env), "asr-runtime");
}

function platformBinaryPackageName(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const osPart = platform === "win32" ? "win" : platform;
  return `sherpa-onnx-${osPart}-${arch}`;
}

export function parseWavPcmFloat32(buffer: Buffer): ParsedWavAudio {
  if (buffer.length < 44) {
    throw new LocalAsrError("Invalid WAV audio: file is too short.", 400);
  }
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new LocalAsrError("Invalid WAV audio: missing RIFF/WAVE header.", 400);
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = Math.min(buffer.length, chunkStart + chunkSize);

    if (chunkId === "fmt " && chunkEnd - chunkStart >= 16) {
      audioFormat = buffer.readUInt16LE(chunkStart);
      numChannels = buffer.readUInt16LE(chunkStart + 2);
      sampleRate = buffer.readUInt32LE(chunkStart + 4);
      bitsPerSample = buffer.readUInt16LE(chunkStart + 14);
      if (audioFormat === 0xfffe && chunkEnd - chunkStart >= 40) {
        // WAVE_FORMAT_EXTENSIBLE: first 2 bytes of SubFormat GUID identify PCM (1) or IEEE Float (3).
        audioFormat = buffer.readUInt16LE(chunkStart + 24);
      }
    } else if (chunkId === "data") {
      dataOffset = chunkStart;
      // Streaming WAV writers may leave chunkSize as 0xFFFFFFFF or 0; fall back to remaining bytes.
      const remaining = buffer.length - chunkStart;
      dataSize = chunkSize === 0 || chunkSize === 0xffffffff || chunkSize > remaining ? remaining : chunkSize;
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    if (paddedSize <= 0) break;
    offset = chunkStart + paddedSize;
  }

  if (dataOffset < 0 || !sampleRate || !numChannels || !bitsPerSample) {
    throw new LocalAsrError("Invalid WAV audio: missing format or data chunk.", 400);
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new LocalAsrError(`Unsupported WAV audio format code (${audioFormat}). Expected PCM or IEEE Float.`, 415);
  }

  const bytesPerSample = bitsPerSample / 8;
  if (!Number.isInteger(bytesPerSample) || bytesPerSample <= 0) {
    throw new LocalAsrError(`Unsupported WAV bit depth (${bitsPerSample}).`, 415);
  }

  const frameBytes = bytesPerSample * numChannels;
  const frameCount = Math.floor(dataSize / frameBytes);
  const samples = new Float32Array(frameCount);

  for (let frame = 0; frame < frameCount; frame += 1) {
    let mixed = 0;
    const frameStart = dataOffset + frame * frameBytes;
    for (let ch = 0; ch < numChannels; ch += 1) {
      const samplePos = frameStart + ch * bytesPerSample;
      let val = 0;
      if (audioFormat === 3 && bitsPerSample === 32) {
        val = buffer.readFloatLE(samplePos);
      } else if (audioFormat === 1 && bitsPerSample === 16) {
        val = buffer.readInt16LE(samplePos) / 32768;
      } else if (audioFormat === 1 && bitsPerSample === 8) {
        val = (buffer.readUInt8(samplePos) - 128) / 128;
      } else if (audioFormat === 1 && bitsPerSample === 24) {
        const b0 = buffer.readUInt8(samplePos);
        const b1 = buffer.readUInt8(samplePos + 1);
        const b2 = buffer.readInt8(samplePos + 2);
        val = ((b2 << 16) | (b1 << 8) | b0) / 8388608;
      } else if (audioFormat === 1 && bitsPerSample === 32) {
        val = buffer.readInt32LE(samplePos) / 2147483648;
      } else {
        throw new LocalAsrError(`Unsupported WAV PCM bit depth (${bitsPerSample}).`, 415);
      }
      mixed += val;
    }
    samples[frame] = numChannels > 1 ? mixed / numChannels : mixed;
  }

  return { samples, sampleRate };
}

function isWavBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WAVE"
  );
}

function extensionForContentType(contentType: string): string {
  const lower = contentType.toLowerCase();
  if (lower.includes("ogg")) return ".ogg";
  if (lower.includes("wav")) return ".wav";
  if (lower.includes("mpeg") || lower.includes("mp3")) return ".mp3";
  if (lower.includes("mp4") || lower.includes("m4a")) return ".m4a";
  return ".webm";
}

async function decodeCompressedAudioWithFfmpeg(audio: Buffer, contentType: string): Promise<ParsedWavAudio> {
  if (!isFfmpegAvailable()) {
    throw new LocalAsrError(
      "内置本地语音识别需要 16kHz WAV 音频（网页端会自动转换）；若通过外部客户端上传压缩音频，请先安装 ffmpeg。",
      415
    );
  }
  const tempDir = await mkdtemp(join(tmpdir(), "inkvoice-local-asr-"));
  const inputPath = join(tempDir, `input${extensionForContentType(contentType)}`);
  try {
    await writeFile(inputPath, audio);
    const pcm16 = await new Promise<Buffer>((resolvePcm, rejectPcm) => {
      const proc = spawn(
        "ffmpeg",
        ["-hide_banner", "-loglevel", "error", "-i", inputPath, "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      const chunks: Buffer[] = [];
      let stderr = "";
      proc.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString("utf8")}`.slice(-500);
      });
      proc.once("error", (err) => rejectPcm(new LocalAsrError(`ffmpeg decode failed: ${err.message}`, 500)));
      proc.once("close", (code) => {
        if (code !== 0) {
          rejectPcm(new LocalAsrError(`Audio decoding failed: ${stderr.trim() || `ffmpeg exited with code ${code}`}`, 400));
        } else {
          resolvePcm(Buffer.concat(chunks));
        }
      });
    });
    const sampleCount = Math.floor(pcm16.length / 2);
    const samples = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i += 1) {
      samples[i] = pcm16.readInt16LE(i * 2) / 32768;
    }
    return { samples, sampleRate: 16_000 };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function findModelFilesInDir(dir: string): { modelPath: string; tokensPath: string } | null {
  if (!existsSync(dir)) return null;
  const tokensPath = join(dir, "tokens.txt");
  if (!existsSync(tokensPath)) return null;
  try {
    if (statSync(tokensPath).size < MIN_VALID_TOKENS_BYTES) return null;
  } catch {
    return null;
  }
  for (const candidate of ["model.int8.onnx", "model.onnx"]) {
    const modelPath = join(dir, candidate);
    if (!existsSync(modelPath)) continue;
    try {
      if (statSync(modelPath).size >= MIN_VALID_MODEL_BYTES) {
        return { modelPath, tokensPath };
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export class LocalAsrManager {
  private readonly defaultModelDir: string;
  private readonly runtimeDir: string;
  private readonly mirrors: readonly LocalAsrMirror[];
  private readonly idleUnloadMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly installRuntimeImpl?: (runtimeDir: string, signal: AbortSignal) => Promise<void>;
  private readonly loadSherpaModuleImpl?: () => SherpaOnnxNodeModule;
  private readonly checkRuntimeInstalledImpl?: () => boolean;

  private state: LocalAsrDownloadState = "idle";
  private downloadedBytes = 0;
  private totalBytes = LOCAL_ASR_TOTAL_MODEL_BYTES;
  private currentStep: string | null = null;
  private source: string | null = null;
  private error: string | null = null;

  private installPromise: Promise<LocalAsrStatus> | null = null;
  private installAbort: AbortController | null = null;
  private activeInstallChild: ChildProcess | null = null;

  private recognizer: SherpaOfflineRecognizer | null = null;
  private recognizerModelDir: string | null = null;
  private recognizerLanguage: string | null = null;
  private recognizerLoadPromise: Promise<SherpaOfflineRecognizer> | null = null;
  private inferenceTail: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: LocalAsrOptions = {}) {
    const dataDir = options.dataDir ?? resolveDefaultDataDir();
    this.defaultModelDir = options.modelDir
      ? resolve(options.modelDir)
      : process.env.INKVOICE_LOCAL_ASR_MODEL_DIR?.trim()
        ? resolve(process.env.INKVOICE_LOCAL_ASR_MODEL_DIR.trim())
        : join(dataDir, "models", LOCAL_ASR_MODEL_ID);
    this.runtimeDir = options.runtimeDir ? resolve(options.runtimeDir) : join(dataDir, "asr-runtime");
    const envMirror = process.env.INKVOICE_LOCAL_ASR_MIRROR_URL?.trim();
    this.mirrors =
      options.mirrors ??
      (envMirror
        ? [{ name: "Custom Mirror", baseUrl: envMirror.replace(/\/+$/, "") }, ...DEFAULT_LOCAL_ASR_MIRRORS]
        : DEFAULT_LOCAL_ASR_MIRRORS);
    const envIdle = Number(process.env.INKVOICE_LOCAL_ASR_IDLE_UNLOAD_MS);
    this.idleUnloadMs =
      options.idleUnloadMs ?? (Number.isFinite(envIdle) && envIdle >= 0 ? envIdle : DEFAULT_IDLE_UNLOAD_MS);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.installRuntimeImpl = options.installRuntimeImpl;
    this.loadSherpaModuleImpl = options.loadSherpaModuleImpl;
    this.checkRuntimeInstalledImpl = options.checkRuntimeInstalledImpl;
  }

  resolveModelDir(override?: string | null): string {
    const trimmed = override?.trim();
    return trimmed ? resolve(trimmed) : this.defaultModelDir;
  }

  private resolveSherpaPackageEntry(): string | null {
    const candidates = [import.meta.url, join(this.runtimeDir, "package.json")];
    for (const anchor of candidates) {
      try {
        if (typeof anchor === "string" && !anchor.startsWith("file:") && !existsSync(anchor)) {
          continue;
        }
        const req = createRequire(anchor);
        const pkgJsonPath = req.resolve("sherpa-onnx-node/package.json");
        const nodeModulesDir = resolve(dirname(pkgJsonPath), "..");
        const platformPkg = platformBinaryPackageName();
        const nativeAddonPath = join(nodeModulesDir, platformPkg, "sherpa-onnx.node");
        if (existsSync(nativeAddonPath)) {
          return req.resolve("sherpa-onnx-node");
        }
      } catch {
        // Check next candidate.
      }
    }
    return null;
  }

  isRuntimeInstalled(): boolean {
    if (this.checkRuntimeInstalledImpl) return this.checkRuntimeInstalledImpl();
    return this.resolveSherpaPackageEntry() !== null;
  }

  isModelInstalled(modelDirOverride?: string | null): boolean {
    return findModelFilesInDir(this.resolveModelDir(modelDirOverride)) !== null;
  }

  isReady(modelDirOverride?: string | null): boolean {
    return this.isRuntimeInstalled() && this.isModelInstalled(modelDirOverride);
  }

  status(modelDirOverride?: string | null): LocalAsrStatus {
    const modelDir = this.resolveModelDir(modelDirOverride);
    const runtimeInstalled = this.isRuntimeInstalled();
    const modelInstalled = this.isModelInstalled(modelDir);
    const ready = runtimeInstalled && modelInstalled;
    const isBusy =
      this.state === "installing_runtime" ||
      this.state === "downloading_model" ||
      this.state === "verifying";

    const effectiveState: LocalAsrDownloadState = isBusy
      ? this.state
      : this.state === "error"
        ? "error"
        : ready
          ? "ready"
          : "idle";

    const downloadedBytes = effectiveState === "ready" ? this.totalBytes : this.downloadedBytes;
    const percent =
      effectiveState === "ready"
        ? 100
        : this.totalBytes > 0
          ? Math.min(99, Math.floor((downloadedBytes / this.totalBytes) * 100))
          : 0;

    return {
      state: effectiveState,
      runtimeInstalled,
      modelInstalled,
      ready,
      loaded: this.recognizer !== null,
      modelDir,
      modelName: LOCAL_ASR_MODEL_NAME,
      totalBytes: this.totalBytes,
      downloadedBytes,
      percent,
      currentStep: isBusy ? this.currentStep : null,
      source: this.source,
      error: effectiveState === "error" ? this.error : null
    };
  }

  private loadSherpaModule(): SherpaOnnxNodeModule {
    if (this.loadSherpaModuleImpl) return this.loadSherpaModuleImpl();
    const entry = this.resolveSherpaPackageEntry();
    if (!entry) {
      throw new LocalAsrError(
        "内置本地识别运行时（sherpa-onnx-node）尚未安装。请在设置页点击「下载并启用本地轻量识别」或运行 `inkvoice asr install`。",
        503
      );
    }
    const req = createRequire(import.meta.url);
    return req(entry) as SherpaOnnxNodeModule;
  }

  private async installRuntimePackage(signal: AbortSignal): Promise<void> {
    if (this.installRuntimeImpl) {
      await this.installRuntimeImpl(this.runtimeDir, signal);
      return;
    }
    mkdirSync(this.runtimeDir, { recursive: true });
    const pkgPath = join(this.runtimeDir, "package.json");
    if (!existsSync(pkgPath)) {
      writeFileSync(
        pkgPath,
        `${JSON.stringify({ name: "inkvoice-local-asr-runtime", private: true }, null, 2)}\n`,
        "utf8"
      );
    }

    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const npmArgs = ["install", "--no-audit", "--no-fund", "--loglevel=error", "sherpa-onnx-node"];
    const customRegistry = process.env.INKVOICE_NPM_REGISTRY?.trim();
    if (customRegistry) npmArgs.push(`--registry=${customRegistry}`);

    await new Promise<void>((resolveInstall, rejectInstall) => {
      if (signal.aborted) {
        rejectInstall(new Error("Installation cancelled."));
        return;
      }
      const child = spawn(npmCmd, npmArgs, {
        cwd: this.runtimeDir,
        shell: process.platform === "win32",
        stdio: ["ignore", "pipe", "pipe"]
      });
      this.activeInstallChild = child;
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString("utf8")}`.slice(-1000);
      });
      const onAbort = () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore kill errors.
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.once("error", (err) => {
        this.activeInstallChild = null;
        signal.removeEventListener("abort", onAbort);
        rejectInstall(new Error(`Unable to invoke npm for sherpa-onnx-node: ${err.message}`));
      });
      child.once("close", (code) => {
        this.activeInstallChild = null;
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          rejectInstall(new Error("Installation cancelled."));
        } else if (code !== 0) {
          rejectInstall(
            new Error(`npm install sherpa-onnx-node failed (exit ${code}): ${stderr.trim() || "unknown error"}`)
          );
        } else {
          resolveInstall();
        }
      });
    });

    if (!this.isRuntimeInstalled()) {
      throw new Error(
        `sherpa-onnx-node installed, but native binary package "${platformBinaryPackageName()}" was not found for ${process.platform}/${process.arch}.`
      );
    }
  }

  private async verifyFileSha256(filePath: string, expectedSha256: string): Promise<boolean> {
    if (!existsSync(filePath)) return false;
    const { createReadStream } = await import("node:fs");
    return new Promise<boolean>((resolveHash) => {
      const hash = createHash("sha256");
      const stream = createReadStream(filePath);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.once("error", () => resolveHash(false));
      stream.once("end", () => resolveHash(hash.digest("hex").toLowerCase() === expectedSha256.toLowerCase()));
    });
  }

  private async downloadSingleFileFromMirror(
    spec: LocalAsrModelFileSpec,
    mirror: LocalAsrMirror,
    targetDir: string,
    baseCompletedBytes: number,
    signal: AbortSignal,
    onProgress?: (status: LocalAsrStatus) => void
  ): Promise<void> {
    const url = `${mirror.baseUrl}/${spec.filename}`;
    const destPath = join(targetDir, spec.filename);
    const partPath = `${destPath}.part`;

    const response = await this.fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      signal
    });
    if (!response.ok || !response.body) {
      throw new Error(`${mirror.name} returned HTTP ${response.status} for ${spec.filename}`);
    }

    const hash = createHash("sha256");
    const writer = createWriteStream(partPath);
    const reader = response.body.getReader();
    let fileDownloaded = 0;

    try {
      while (true) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const readResult = await Promise.race([
          reader.read(),
          new Promise<never>((_, rejectTimeout) => {
            timer = setTimeout(() => {
              rejectTimeout(new Error(`${mirror.name} timed out while downloading ${spec.filename}`));
            }, CHUNK_INACTIVITY_TIMEOUT_MS);
          })
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });

        if (readResult.done) break;
        const chunk = readResult.value;
        if (!chunk?.byteLength) continue;
        hash.update(chunk);
        fileDownloaded += chunk.byteLength;
        this.downloadedBytes = baseCompletedBytes + fileDownloaded;
        if (onProgress) onProgress(this.status(targetDir));

        if (!writer.write(chunk)) {
          await new Promise<void>((resolveDrain, rejectDrain) => {
            const onDrain = () => {
              writer.off("error", onError);
              resolveDrain();
            };
            const onError = (err: Error) => {
              writer.off("drain", onDrain);
              rejectDrain(err);
            };
            writer.once("drain", onDrain);
            writer.once("error", onError);
          });
        }
      }

      await new Promise<void>((resolveEnd, rejectEnd) => {
        writer.once("error", rejectEnd);
        writer.end(() => resolveEnd());
      });

      this.state = "verifying";
      this.currentStep = `Verifying ${spec.filename}`;
      if (onProgress) onProgress(this.status(targetDir));

      const actualSha = hash.digest("hex").toLowerCase();
      if (actualSha !== spec.sha256.toLowerCase()) {
        throw new Error(
          `SHA256 mismatch for ${spec.filename} from ${mirror.name} (expected ${spec.sha256.slice(0, 12)}..., got ${actualSha.slice(0, 12)}...)`
        );
      }

      await rename(partPath, destPath);
    } catch (err) {
      writer.destroy();
      try {
        await reader.cancel();
      } catch {
        // Ignore reader cancel errors.
      }
      await rm(partPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  startInstall(options: {
    modelDir?: string | null;
    onProgress?: (status: LocalAsrStatus) => void;
    onComplete?: (status: LocalAsrStatus) => void;
  } = {}): Promise<LocalAsrStatus> {
    if (this.installPromise) return this.installPromise;

    const targetDir = this.resolveModelDir(options.modelDir);
    const abort = new AbortController();
    this.installAbort = abort;
    this.error = null;
    this.source = null;
    this.totalBytes = LOCAL_ASR_TOTAL_MODEL_BYTES;
    this.downloadedBytes = 0;

    const run = async (): Promise<LocalAsrStatus> => {
      try {
        if (!this.isRuntimeInstalled()) {
          this.state = "installing_runtime";
          this.currentStep = "Installing sherpa-onnx-node runtime (~36 MB)";
          options.onProgress?.(this.status(targetDir));
          await this.installRuntimePackage(abort.signal);
        }

        mkdirSync(targetDir, { recursive: true });
        let completedBytes = 0;

        for (const spec of LOCAL_ASR_MODEL_FILES) {
          if (abort.signal.aborted) throw new Error("Installation cancelled.");
          const existingPath = join(targetDir, spec.filename);
          const alreadyValid = await this.verifyFileSha256(existingPath, spec.sha256);
          if (alreadyValid) {
            completedBytes += spec.size;
            this.downloadedBytes = completedBytes;
            options.onProgress?.(this.status(targetDir));
            continue;
          }

          let lastMirrorErr: unknown = null;
          let succeeded = false;
          for (const mirror of this.mirrors) {
            if (abort.signal.aborted) throw new Error("Installation cancelled.");
            this.state = "downloading_model";
            this.source = mirror.name;
            this.currentStep = `Downloading ${spec.filename} (${mirror.name})`;
            this.downloadedBytes = completedBytes;
            options.onProgress?.(this.status(targetDir));
            try {
              await this.downloadSingleFileFromMirror(
                spec,
                mirror,
                targetDir,
                completedBytes,
                abort.signal,
                options.onProgress
              );
              completedBytes += spec.size;
              this.downloadedBytes = completedBytes;
              succeeded = true;
              break;
            } catch (err) {
              lastMirrorErr = err;
              if (abort.signal.aborted) throw err;
            }
          }
          if (!succeeded) {
            throw lastMirrorErr instanceof Error
              ? lastMirrorErr
              : new Error(`Failed to download ${spec.filename} from all mirrors.`);
          }
        }

        this.state = "ready";
        this.currentStep = null;
        this.error = null;
        this.downloadedBytes = this.totalBytes;
        const finalStatus = this.status(targetDir);
        options.onProgress?.(finalStatus);
        options.onComplete?.(finalStatus);
        return finalStatus;
      } catch (err) {
        if (abort.signal.aborted) {
          this.state = "idle";
          this.currentStep = null;
          this.error = null;
          this.downloadedBytes = 0;
        } else {
          this.state = "error";
          this.currentStep = null;
          this.error = err instanceof Error ? err.message : String(err);
        }
        const failedStatus = this.status(targetDir);
        options.onProgress?.(failedStatus);
        return failedStatus;
      } finally {
        this.installAbort = null;
        this.installPromise = null;
      }
    };

    this.installPromise = run();
    return this.installPromise;
  }

  cancelInstall(modelDirOverride?: string | null): LocalAsrStatus {
    if (this.installAbort) {
      this.installAbort.abort();
    }
    if (this.activeInstallChild) {
      try {
        this.activeInstallChild.kill("SIGTERM");
      } catch {
        // Ignore.
      }
      this.activeInstallChild = null;
    }
    this.state = "idle";
    this.currentStep = null;
    this.error = null;
    this.downloadedBytes = 0;
    return this.status(modelDirOverride);
  }

  unload(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.recognizer = null;
    this.recognizerModelDir = null;
    this.recognizerLanguage = null;
    this.recognizerLoadPromise = null;
  }

  uninstall(modelDirOverride?: string | null): LocalAsrStatus {
    this.cancelInstall(modelDirOverride);
    this.unload();
    if (existsSync(this.defaultModelDir)) {
      rmSync(this.defaultModelDir, { recursive: true, force: true });
    }
    if (existsSync(this.runtimeDir)) {
      rmSync(this.runtimeDir, { recursive: true, force: true });
    }
    this.state = "idle";
    this.downloadedBytes = 0;
    this.source = null;
    this.error = null;
    this.currentStep = null;
    return this.status(modelDirOverride);
  }

  private touchIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.idleUnloadMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.unload();
    }, this.idleUnloadMs);
    this.idleTimer.unref?.();
  }

  private async ensureRecognizer(modelDir: string, language: string): Promise<SherpaOfflineRecognizer> {
    if (
      this.recognizer &&
      this.recognizerModelDir === modelDir &&
      this.recognizerLanguage === language
    ) {
      return this.recognizer;
    }
    if (this.recognizerLoadPromise && this.recognizerModelDir === modelDir && this.recognizerLanguage === language) {
      return this.recognizerLoadPromise;
    }

    const files = findModelFilesInDir(modelDir);
    if (!files) {
      throw new LocalAsrError(
        "内置本地语音识别模型尚未下载。请在「设置 -> 语音服务」中点击下载 SenseVoiceSmall INT8 模型（约 240 MB）。",
        503
      );
    }

    const sherpa = this.loadSherpaModule();
    const numThreads = Math.min(4, Math.max(2, Math.floor((cpus().length || 2) / 2)));
    const config = {
      featConfig: {
        sampleRate: 16_000,
        featureDim: 80
      },
      modelConfig: {
        senseVoice: {
          model: files.modelPath,
          language,
          useInverseTextNormalization: 1
        },
        tokens: files.tokensPath,
        numThreads,
        provider: "cpu",
        debug: 0
      }
    };

    this.unload();
    this.recognizerModelDir = modelDir;
    this.recognizerLanguage = language;
    const loadPromise = sherpa.OfflineRecognizer.createAsync(config)
      .then((instance) => {
        this.recognizer = instance;
        this.recognizerLoadPromise = null;
        this.touchIdleTimer();
        return instance;
      })
      .catch((error: unknown) => {
        this.recognizerLoadPromise = null;
        this.recognizerModelDir = null;
        this.recognizerLanguage = null;
        throw new LocalAsrError(
          `Failed to load local SenseVoice model: ${error instanceof Error ? error.message : String(error)}`,
          500
        );
      });
    this.recognizerLoadPromise = loadPromise;
    return loadPromise;
  }

  async transcribe(
    audio: Buffer,
    contentType: string,
    options: { language?: "en"; modelDir?: string | null } = {}
  ): Promise<SpeechTranscriptionResult> {
    if (!audio.length) {
      throw new LocalAsrError("The audio recording is empty.", 400);
    }
    const modelDir = this.resolveModelDir(options.modelDir);
    const language = options.language === "en" ? "en" : "";

    const decoded = isWavBuffer(audio)
      ? parseWavPcmFloat32(audio)
      : await decodeCompressedAudioWithFfmpeg(audio, contentType);

    if (!decoded.samples.length) {
      return { text: "" };
    }

    const run = async (): Promise<SpeechTranscriptionResult> => {
      const recognizer = await this.ensureRecognizer(modelDir, language);
      const stream = recognizer.createStream();
      stream.acceptWaveform({
        samples: decoded.samples,
        sampleRate: decoded.sampleRate
      });
      const result = await recognizer.decodeAsync(stream);
      this.touchIdleTimer();
      const text = typeof result?.text === "string" ? result.text.trim() : "";
      return { text };
    };

    const next = this.inferenceTail.then(run, run);
    this.inferenceTail = next.catch(() => undefined);
    return next;
  }
}

export const sharedLocalAsr = new LocalAsrManager();
