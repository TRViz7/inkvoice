import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type {
  SpeechAsrProvider,
  SpeechAzureSettings,
  SpeechCapabilities,
  SpeechCosyVoiceMode,
  SpeechEdgeTtsSettings,
  SpeechLocalServiceHealth,
  SpeechOpenAiTtsSettings,
  SpeechServicesHealth,
  SpeechSettings,
  SpeechSherpaModel,
  SpeechSherpaOnnxSettings,
  SpeechTranscriptionResult,
  SpeechTtsProvider
} from "../shared/types.js";
import { sharedEdgeTtsWorker, type EdgeTtsWorkerClient } from "./edgeTtsWorkerClient.js";
import { formatOutboundConnectionError, resolveProviderOutboundProxyRoute } from "./envProxy.js";
import { LOCAL_ASR_MODEL_ID, LocalAsrError, type LocalAsrManager, sharedLocalAsr } from "./localAsr.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_SYNTHESIS_BYTES = 30 * 1024 * 1024;
const MAX_AUDIO_CACHE_ENTRIES = 64;
const MAX_AUDIO_CACHE_ITEM_BYTES = 1024 * 1024;
const MAX_AUDIO_CACHE_TOTAL_BYTES = 16 * 1024 * 1024;

type CosyVoiceMode = SpeechCosyVoiceMode;
type TtsProvider = SpeechTtsProvider;

export const DEFAULT_WAKE_WORD = "你好 InkVoice";
export const DEFAULT_END_CONVERSATION_WORD = "结束对话";
export const DEFAULT_LONG_FORM_TRIGGER_WORD = "让我想一下";
export const DEFAULT_LONG_FORM_FINISH_WORD = "我说完了";

export interface LocalSpeechConfig {
  maxAudioBytes: number;
  transcription: {
    provider: SpeechAsrProvider;
    baseUrl: string | null;
    apiKey: string | null;
    model: string;
    timeoutMs: number;
    localModelDir: string | null;
  };
  synthesis: {
    provider: TtsProvider;
    timeoutMs: number;
    maxResponseBytes: number;
    edgetts: SpeechEdgeTtsSettings;
    openai: SpeechOpenAiTtsSettings;
    azure: SpeechAzureSettings;
    sherpaonnx: SpeechSherpaOnnxSettings;
    cosyvoice: {
      baseUrl: string | null;
      mode: CosyVoiceMode;
      speaker: string;
      sampleRate: number;
      promptWavPath: string | null;
      promptText: string;
    };
    kittentts: {
      baseUrl: string | null;
      speaker: string;
      sampleRate: number;
      backend: "pytorch" | "vllm";
    };
    minimax: {
      endpoint: string;
      apiKey: string | null;
      groupId: string | null;
      model: string;
      voiceId: string;
      speed: number;
      volume: number;
      pitch: number;
      languageBoost: string;
      sampleRate: number;
    };
  };
}

export class SpeechServiceError extends Error {
  constructor(
    message: string,
    readonly statusCode: number
  ) {
    super(message);
    this.name = "SpeechServiceError";
  }
}

export type EdgeTtsRunner = (input: {
  text: string;
  voice: string;
  rate: string;
  pitch: string;
  volume: string;
  proxy: string | null;
  timeoutMs: number;
  maxResponseBytes: number;
}) => Promise<Buffer>;

interface CachedAudioEntry {
  audio: Buffer;
  contentType: "audio/mpeg" | "audio/wav";
}

interface CachedPcmEntry {
  pcm: Buffer;
  sampleRate: number;
}

class LruByteCache<T> {
  private readonly entries = new Map<string, { value: T; bytes: number }>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxItemBytes: number,
    private readonly maxTotalBytes: number
  ) {}

  get(key: string): T | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, bytes: number) {
    if (bytes <= 0 || bytes > this.maxItemBytes) return;
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
    this.entries.set(key, { value, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.entries.get(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
      this.entries.delete(oldestKey);
    }
  }

  clear() {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

export class LocalSpeechService {
  private currentConfig: LocalSpeechConfig;
  private readonly customEdgeTtsRunner: EdgeTtsRunner | null;
  private readonly edgeTtsWorker: EdgeTtsWorkerClient;
  private readonly localAsr: LocalAsrManager;
  private readonly audioCache = new LruByteCache<CachedAudioEntry>(
    MAX_AUDIO_CACHE_ENTRIES,
    MAX_AUDIO_CACHE_ITEM_BYTES,
    MAX_AUDIO_CACHE_TOTAL_BYTES
  );
  private readonly pcmCache = new LruByteCache<CachedPcmEntry>(
    MAX_AUDIO_CACHE_ENTRIES,
    MAX_AUDIO_CACHE_ITEM_BYTES,
    MAX_AUDIO_CACHE_TOTAL_BYTES
  );

  constructor(
    config: LocalSpeechConfig = resolveLocalSpeechConfig(),
    options: { edgeTtsRunner?: EdgeTtsRunner; edgeTtsWorker?: EdgeTtsWorkerClient; localAsr?: LocalAsrManager } = {}
  ) {
    this.currentConfig = config;
    this.customEdgeTtsRunner = options.edgeTtsRunner ?? null;
    this.edgeTtsWorker = options.edgeTtsWorker ?? sharedEdgeTtsWorker;
    this.localAsr = options.localAsr ?? sharedLocalAsr;
  }

  get config() {
    return this.currentConfig;
  }

  updateConfig(config: LocalSpeechConfig) {
    this.currentConfig = config;
    this.audioCache.clear();
    this.pcmCache.clear();
    if (config.transcription.provider !== "local") {
      this.localAsr.unload();
    }
    if (config.synthesis.provider === "edgetts" && !this.customEdgeTtsRunner) {
      void this.prewarm();
    } else if (config.synthesis.provider === "off" && !this.customEdgeTtsRunner) {
      this.edgeTtsWorker.dispose();
    }
  }

  async prewarm() {
    const synthesis = this.config.synthesis;
    if (synthesis.provider === "edgetts" && !this.customEdgeTtsRunner) {
      await this.edgeTtsWorker.prewarm(synthesis.edgetts.proxy);
    }
  }

  capabilities(): SpeechCapabilities {
    const synthesisMode = this.synthesisMode();
    const t = this.config.transcription;
    const transcriptionEnabled =
      t.provider === "local"
        ? this.localAsr.isReady(t.localModelDir)
        : t.provider === "remote"
          ? Boolean(t.baseUrl)
          : false;
    const transcriptionModel =
      t.provider === "local"
        ? LOCAL_ASR_MODEL_ID
        : t.provider === "remote" && t.baseUrl
          ? t.model
          : null;
    return {
      transcription: {
        enabled: transcriptionEnabled,
        provider: t.provider,
        model: transcriptionModel,
        prefersWav: t.provider === "local"
      },
      synthesis: {
        enabled: synthesisMode !== null,
        mode: synthesisMode,
        streaming: this.supportsStreaming(synthesisMode)
      }
    };
  }

  async probeLocalServices(overrides?: {
    transcriptionBaseUrl?: string | null;
    sherpaonnxBaseUrl?: string | null;
    cosyvoiceBaseUrl?: string | null;
    kittenttsBaseUrl?: string | null;
  }): Promise<SpeechServicesHealth> {
    const t = this.config.transcription;
    const probeTranscription = async (): Promise<SpeechLocalServiceHealth> => {
      if (overrides?.transcriptionBaseUrl !== undefined) {
        return probeHttpHealth(overrides.transcriptionBaseUrl);
      }
      if (t.provider === "off") {
        return { configured: false, running: false, baseUrl: null, detail: "off", isLocal: false };
      }
      if (t.provider === "local") {
        const localStatus = this.localAsr.status(t.localModelDir);
        return {
          configured: true,
          running: localStatus.ready,
          baseUrl: null,
          detail: localStatus.ready ? "builtin-local" : localStatus.state,
          isLocal: true
        };
      }
      return probeHttpHealth(t.baseUrl);
    };
    const sUrl = overrides?.sherpaonnxBaseUrl !== undefined ? overrides.sherpaonnxBaseUrl : this.config.synthesis.sherpaonnx.baseUrl;
    const cUrl = overrides?.cosyvoiceBaseUrl !== undefined ? overrides.cosyvoiceBaseUrl : this.config.synthesis.cosyvoice.baseUrl;
    const kUrl = overrides?.kittenttsBaseUrl !== undefined ? overrides.kittenttsBaseUrl : this.config.synthesis.kittentts.baseUrl;
    const [transcription, sherpaonnx, cosyvoice, kittentts] = await Promise.all([
      probeTranscription(),
      probeHttpHealth(sUrl),
      probeHttpHealth(cUrl),
      probeHttpHealth(kUrl)
    ]);
    return { transcription, sherpaonnx, cosyvoice, kittentts };
  }

  private supportsStreaming(mode: SpeechCapabilities["synthesis"]["mode"]): boolean {
    if (mode === "edgetts") return this.edgeTtsWorker.supportsPcmStreaming();
    return mode === "azure" || mode === "sherpaonnx" || mode === "minimax" || mode === "sft" || mode === "kittentts";
  }

  private synthesisCacheKey(text: string): string {
    const s = this.config.synthesis;
    const normalizedText = text.replace(/\s+/g, " ").trim();
    if (s.provider === "edgetts") {
      return `edgetts|${s.edgetts.voice}|${s.edgetts.rate}|${s.edgetts.pitch}|${s.edgetts.volume}|${normalizedText}`;
    }
    if (s.provider === "openai") {
      return `openai|${s.openai.baseUrl}|${s.openai.model}|${s.openai.voice}|${s.openai.speed}|${normalizedText}`;
    }
    if (s.provider === "azure") {
      return `azure|${s.azure.endpoint}|${s.azure.voice}|${s.azure.style}|${s.azure.rate}|${s.azure.pitch}|${s.azure.volume}|${normalizedText}`;
    }
    if (s.provider === "sherpaonnx") {
      return `sherpaonnx|${s.sherpaonnx.baseUrl}|${s.sherpaonnx.model}|${s.sherpaonnx.speakerId}|${s.sherpaonnx.speed}|${normalizedText}`;
    }
    if (s.provider === "minimax") {
      return `minimax|${s.minimax.model}|${s.minimax.voiceId}|${s.minimax.speed}|${s.minimax.volume}|${s.minimax.pitch}|${s.minimax.sampleRate}|${normalizedText}`;
    }
    if (s.provider === "kittentts") {
      return `kittentts|${s.kittentts.baseUrl}|${s.kittentts.speaker}|${s.kittentts.backend}|${normalizedText}`;
    }
    return `cosyvoice|${s.cosyvoice.baseUrl}|${s.cosyvoice.mode}|${s.cosyvoice.speaker}|${s.cosyvoice.sampleRate}|${normalizedText}`;
  }

  async transcribe(audio: Buffer, contentType: string, language?: "en"): Promise<SpeechTranscriptionResult> {
    const { provider, baseUrl, apiKey, model, timeoutMs, localModelDir } = this.config.transcription;
    if (provider === "off") {
      throw new SpeechServiceError("Speech recognition is disabled. Enable ASR in Settings first.", 503);
    }
    if (!audio.length) throw new SpeechServiceError("The audio recording is empty.", 400);
    if (audio.length > this.config.maxAudioBytes) throw new SpeechServiceError("The audio recording is too large.", 413);

    if (provider === "local") {
      try {
        return await this.localAsr.transcribe(audio, contentType, {
          language,
          modelDir: localModelDir
        });
      } catch (error) {
        if (error instanceof LocalAsrError) {
          throw new SpeechServiceError(error.message, error.statusCode);
        }
        throw error;
      }
    }

    if (!baseUrl) throw new SpeechServiceError("Speech transcription is not configured.", 503);

    const endpoint = resolveTranscriptionEndpoint(baseUrl);
    const local = isLocalServiceUrl(endpoint);
    const serviceLabel = local ? "FunASR" : "Speech transcription";
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(audio)], { type: contentType }), `recording.${audioExtension(contentType)}`);
    form.set("model", model);
    if (language) form.set("language", language);
    form.set("response_format", "json");

    const headers: Record<string, string> = {};
    if (apiKey?.trim()) {
      headers.Authorization = `Bearer ${apiKey.trim()}`;
    }

    const response = await fetchWithTimeout(
      endpoint,
      { method: "POST", headers, body: form },
      timeoutMs,
      serviceLabel
    );
    const payload = await response.json().catch(() => null);
    if (response.status === 422 && /^no speech was detected[.!]?$/i.test(upstreamMessage(payload))) {
      return { text: "" };
    }
    if (response.status === 401) {
      const detail = upstreamMessage(payload);
      throw new SpeechServiceError(
        `${serviceLabel} API Key 无效 (401)${detail ? `：${detail}` : ""}，请检查语音识别设置。`,
        502
      );
    }
    if (response.status === 403) {
      const detail = upstreamMessage(payload);
      throw new SpeechServiceError(
        `${serviceLabel} 请求被拒绝 (403)${detail ? `：${detail}` : ""}，可能是地区/代理访问受限或 API Key 无权限。`,
        502
      );
    }
    if (response.status === 429) {
      throw new SpeechServiceError(`${serviceLabel} 触发频率限制 (429)，请稍后再试。`, 429);
    }
    if (!response.ok) throw upstreamError(serviceLabel, response.status, payload);
    if (!payload || typeof payload !== "object" || !("text" in payload) || typeof payload.text !== "string") {
      throw new SpeechServiceError(`Invalid ${serviceLabel} response.`, 502);
    }
    return { text: payload.text.trim() };
  }

  async synthesize(text: string): Promise<Buffer> {
    const { audio } = await this.synthesizeAudio(text);
    return audio;
  }

  async synthesizeAudio(text: string, signal?: AbortSignal): Promise<{ audio: Buffer; contentType: "audio/mpeg" | "audio/wav" }> {
    const config = this.config.synthesis;
    if (config.provider === "off") {
      throw new SpeechServiceError("Speech synthesis is disabled. Enable TTS in Settings first.", 503);
    }
    const cacheKey = this.synthesisCacheKey(text);
    const cached = this.audioCache.get(cacheKey);
    if (cached) return cached;

    let result: CachedAudioEntry;
    if (config.provider === "edgetts") {
      result = { audio: await this.synthesizeEdgeTts(text, signal), contentType: "audio/mpeg" };
    } else if (config.provider === "openai") {
      result = { audio: await this.synthesizeOpenAi(text, signal), contentType: "audio/mpeg" };
    } else if (config.provider === "azure") {
      result = { audio: await this.synthesizeAzure(text, signal), contentType: "audio/mpeg" };
    } else if (config.provider === "sherpaonnx") {
      result = { audio: await this.synthesizeSherpaOnnx(text), contentType: "audio/wav" };
    } else if (config.provider === "minimax") {
      result = { audio: await this.synthesizeMiniMax(text), contentType: "audio/wav" };
    } else if (config.provider === "kittentts") {
      result = { audio: await this.synthesizeKittenTts(text), contentType: "audio/wav" };
    } else {
      result = { audio: await this.synthesizeCosyVoice(text), contentType: "audio/wav" };
    }
    this.audioCache.set(cacheKey, result, result.audio.length);
    return result;
  }

  async synthesizeStream(text: string, signal?: AbortSignal): Promise<Response> {
    const config = this.config.synthesis;
    if (config.provider === "off") {
      throw new SpeechServiceError("Speech synthesis is disabled. Enable TTS in Settings first.", 503);
    }
    const cacheKey = this.synthesisCacheKey(text);
    const cachedPcm = this.pcmCache.get(cacheKey);
    if (cachedPcm) {
      return new Response(new Uint8Array(cachedPcm.pcm), {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "x-sample-rate": String(cachedPcm.sampleRate),
          "x-audio-cache": "hit"
        }
      });
    }

    if (config.provider === "edgetts") {
      return this.synthesizeEdgeTtsStream(text, cacheKey, signal);
    }
    if (config.provider === "azure") {
      return this.synthesizeAzureStream(text, cacheKey, signal);
    }
    if (config.provider === "sherpaonnx") {
      return this.synthesizeSherpaOnnxStream(text, cacheKey, signal);
    }
    if (config.provider === "minimax") {
      return this.synthesizeMiniMaxStream(text, cacheKey, signal);
    }
    if (config.provider === "kittentts") {
      return this.synthesizeKittenTtsStream(text);
    }
    if (config.provider !== "cosyvoice" || config.cosyvoice.mode !== "sft" || !config.cosyvoice.baseUrl) {
      throw new SpeechServiceError("Streaming synthesis is not available for the active TTS configuration.", 503);
    }
    const form = new URLSearchParams();
    form.set("tts_text", text);
    form.set("spk_id", config.cosyvoice.speaker);
    const response = await fetchWithTimeout(
      joinUrl(config.cosyvoice.baseUrl, "/inference_sft_stream"),
      { method: "POST", body: form },
      config.timeoutMs,
      "CosyVoice streaming synthesis"
    );
    if (!response.ok) throw upstreamError("CosyVoice", response.status, await response.text().catch(() => ""));
    return response;
  }

  private synthesisMode(): "sft" | "zero_shot" | "kittentts" | "minimax" | "edgetts" | "openai" | "sherpaonnx" | "azure" | null {
    const config = this.config.synthesis;
    if (config.provider === "off") return null;
    if (config.provider === "edgetts") return config.edgetts.voice.trim() ? "edgetts" : null;
    if (config.provider === "openai") {
      return config.openai.baseUrl.trim() && config.openai.apiKey && config.openai.model.trim() && config.openai.voice.trim()
        ? "openai"
        : null;
    }
    if (config.provider === "azure") {
      return config.azure.apiKey && config.azure.endpoint.trim() && config.azure.voice.trim() ? "azure" : null;
    }
    if (config.provider === "sherpaonnx") return config.sherpaonnx.baseUrl ? "sherpaonnx" : null;
    if (config.provider === "minimax") return config.minimax.apiKey ? "minimax" : null;
    if (config.provider === "kittentts") return config.kittentts.baseUrl ? "kittentts" : null;
    return config.cosyvoice.baseUrl ? config.cosyvoice.mode : null;
  }

  private wrapStreamWithPcmCache(
    source: ReadableStream<Uint8Array>,
    sampleRate: number,
    cacheKey: string
  ): ReadableStream<Uint8Array> {
    const collected: Buffer[] = [];
    let totalBytes = 0;
    let cacheable = true;
    const cache = this.pcmCache;
    const reader = source.getReader();

    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            if (cacheable && totalBytes > 0) {
              cache.set(cacheKey, { pcm: Buffer.concat(collected), sampleRate }, totalBytes);
            }
            controller.close();
            return;
          }
          if (value?.byteLength) {
            if (cacheable) {
              totalBytes += value.byteLength;
              if (totalBytes <= MAX_AUDIO_CACHE_ITEM_BYTES) {
                collected.push(Buffer.from(value));
              } else {
                cacheable = false;
                collected.length = 0;
              }
            }
            controller.enqueue(value);
          }
        } catch (error) {
          controller.error(error);
        }
      },
      cancel(reason) {
        cacheable = false;
        collected.length = 0;
        return reader.cancel(reason);
      }
    });
  }

  private async synthesizeEdgeTts(text: string, signal?: AbortSignal) {
    const synthesis = this.config.synthesis;
    const config = synthesis.edgetts;
    if (!config.voice.trim()) throw new SpeechServiceError("Edge TTS requires a voice name.", 503);
    const runnerInput = {
      text,
      voice: config.voice.trim(),
      rate: config.rate,
      pitch: config.pitch,
      volume: config.volume,
      proxy: config.proxy,
      timeoutMs: synthesis.timeoutMs,
      maxResponseBytes: synthesis.maxResponseBytes
    };
    let mp3: Buffer;
    try {
      mp3 = this.customEdgeTtsRunner
        ? await this.customEdgeTtsRunner(runnerInput)
        : await this.edgeTtsWorker.synthesizeMp3(runnerInput, signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Edge TTS synthesis failed.";
      throw new SpeechServiceError(message, 502);
    }
    if (!mp3.length) throw new SpeechServiceError("Edge TTS returned empty audio.", 502);
    if (mp3.length > synthesis.maxResponseBytes) throw new SpeechServiceError("Edge TTS returned too much audio.", 502);
    return mp3;
  }

  private async synthesizeEdgeTtsStream(text: string, cacheKey: string, signal?: AbortSignal): Promise<Response> {
    const synthesis = this.config.synthesis;
    const config = synthesis.edgetts;
    if (!config.voice.trim()) throw new SpeechServiceError("Edge TTS requires a voice name.", 503);
    try {
      const { stream, sampleRate } = await this.edgeTtsWorker.synthesizePcmStream(
        {
          text,
          voice: config.voice.trim(),
          rate: config.rate,
          pitch: config.pitch,
          volume: config.volume,
          proxy: config.proxy,
          timeoutMs: synthesis.timeoutMs,
          maxResponseBytes: synthesis.maxResponseBytes
        },
        signal
      );
      return new Response(this.wrapStreamWithPcmCache(stream, sampleRate, cacheKey), {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "x-sample-rate": String(sampleRate)
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Edge TTS streaming synthesis failed.";
      throw new SpeechServiceError(message, 502);
    }
  }

  private async synthesizeOpenAi(text: string, signal?: AbortSignal): Promise<Buffer> {
    const synthesis = this.config.synthesis;
    const config = synthesis.openai;
    if (!config.apiKey) throw new SpeechServiceError("OpenAI-compatible TTS requires an API key.", 503);
    const endpoint = resolveOpenAiSpeechEndpoint(config.baseUrl);
    const response = await fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        signal,
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: config.model,
          input: text,
          voice: config.voice,
          speed: config.speed,
          response_format: "mp3"
        })
      },
      synthesis.timeoutMs,
      "OpenAI-compatible TTS"
    );
    if (response.status === 401 || response.status === 403) {
      throw new SpeechServiceError(`OpenAI TTS API Key 无效或无权限 (${response.status})。`, 502);
    }
    if (response.status === 429) {
      throw new SpeechServiceError("OpenAI TTS 触发频率限制 (429)，请稍后再试。", 429);
    }
    if (!response.ok) {
      const detail = await response.json().catch(() => response.text().catch(() => ""));
      throw upstreamError("OpenAI TTS", response.status, detail);
    }
    const mp3 = Buffer.from(await response.arrayBuffer());
    if (!mp3.length) throw new SpeechServiceError("OpenAI TTS returned empty audio.", 502);
    if (mp3.length > synthesis.maxResponseBytes) throw new SpeechServiceError("OpenAI TTS returned too much audio.", 502);
    return mp3;
  }

  private async requestAzureSpeech(
    text: string,
    outputFormat: "audio-24khz-96kbitrate-mono-mp3" | "raw-24khz-16bit-mono-pcm",
    signal?: AbortSignal
  ): Promise<Response> {
    const synthesis = this.config.synthesis;
    const config = synthesis.azure;
    if (!config.apiKey) throw new SpeechServiceError("Azure Speech 需要填写 API Key。", 503);
    const url = resolveAzureTtsEndpoint(config.endpoint);

    const postSsml = async (useStyle: boolean) => {
      const ssml = buildAzureSsml({
        text,
        voice: config.voice,
        style: useStyle ? config.style : "",
        rate: config.rate,
        pitch: config.pitch,
        volume: config.volume
      });
      return fetchWithTimeout(
        url,
        {
          method: "POST",
          signal,
          headers: {
            "Ocp-Apim-Subscription-Key": config.apiKey!,
            "Content-Type": "application/ssml+xml",
            "X-Microsoft-OutputFormat": outputFormat,
            "User-Agent": "InkVoice"
          },
          body: ssml
        },
        synthesis.timeoutMs,
        "Azure Speech synthesis"
      );
    };

    let response = await postSsml(Boolean(config.style.trim()));
    // If a specific voice (e.g. Multilingual/DragonHD) rejects <mstts:express-as>, transparently retry with plain SSML.
    if (response.status === 400 && config.style.trim()) {
      await response.text().catch(() => "");
      response = await postSsml(false);
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      if (response.status === 401 || response.status === 403) {
        throw new SpeechServiceError("Azure Speech 密钥无效或无权限 (401/403)，请检查 API Key 与端点区域是否匹配。", 502);
      }
      if (response.status === 429) {
        throw new SpeechServiceError("Azure Speech 触发频率限制 (429，F0 免费层限制 20 次/分钟)，请稍后再试。", 429);
      }
      throw upstreamError("Azure Speech", response.status, detail);
    }
    return response;
  }

  private async synthesizeAzure(text: string, signal?: AbortSignal): Promise<Buffer> {
    const synthesis = this.config.synthesis;
    const response = await this.requestAzureSpeech(text, "audio-24khz-96kbitrate-mono-mp3", signal);
    const mp3 = Buffer.from(await response.arrayBuffer());
    if (!mp3.length) throw new SpeechServiceError("Azure Speech returned empty audio.", 502);
    if (mp3.length > synthesis.maxResponseBytes) throw new SpeechServiceError("Azure Speech returned too much audio.", 502);
    return mp3;
  }

  private async synthesizeAzureStream(text: string, cacheKey: string, signal?: AbortSignal): Promise<Response> {
    const response = await this.requestAzureSpeech(text, "raw-24khz-16bit-mono-pcm", signal);
    const body = response.body
      ? this.wrapStreamWithPcmCache(response.body as ReadableStream<Uint8Array>, 24_000, cacheKey)
      : new Uint8Array(0);
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "x-sample-rate": "24000"
      }
    });
  }

  private async synthesizeSherpaOnnx(text: string) {
    const synthesis = this.config.synthesis;
    const config = synthesis.sherpaonnx;
    if (!config.baseUrl) throw new SpeechServiceError("Sherpa-ONNX GPU TTS is not configured.", 503);
    const form = new URLSearchParams();
    form.set("tts_text", text);
    form.set("model", config.model);
    form.set("sid", String(config.speakerId));
    form.set("speed", String(config.speed));
    const response = await fetchWithTimeout(
      joinUrl(config.baseUrl, "/inference_sft"),
      { method: "POST", body: form },
      synthesis.timeoutMs,
      "Sherpa-ONNX synthesis"
    );
    if (!response.ok) {
      const payload = await response.text().catch(() => "");
      throw upstreamError("Sherpa-ONNX", response.status, payload);
    }
    const pcm = Buffer.from(await response.arrayBuffer());
    if (!pcm.length) throw new SpeechServiceError("Sherpa-ONNX returned empty audio.", 502);
    if (pcm.length > synthesis.maxResponseBytes) throw new SpeechServiceError("Sherpa-ONNX returned too much audio.", 502);
    const reportedRate = positiveInteger(response.headers.get("x-sample-rate") ?? undefined, config.sampleRate);
    return pcm16ToWav(pcm, reportedRate);
  }

  private async synthesizeSherpaOnnxStream(text: string, cacheKey: string, signal?: AbortSignal): Promise<Response> {
    const synthesis = this.config.synthesis;
    const config = synthesis.sherpaonnx;
    if (!config.baseUrl) throw new SpeechServiceError("Sherpa-ONNX GPU TTS is not configured.", 503);
    const form = new URLSearchParams();
    form.set("tts_text", text);
    form.set("model", config.model);
    form.set("sid", String(config.speakerId));
    form.set("speed", String(config.speed));
    const response = await fetchWithTimeout(
      joinUrl(config.baseUrl, "/inference_sft_stream"),
      { method: "POST", body: form, signal },
      synthesis.timeoutMs,
      "Sherpa-ONNX streaming synthesis"
    );
    if (!response.ok) {
      const payload = await response.text().catch(() => "");
      throw upstreamError("Sherpa-ONNX", response.status, payload);
    }
    const reportedRate = positiveInteger(response.headers.get("x-sample-rate") ?? undefined, config.sampleRate);
    const body = response.body
      ? this.wrapStreamWithPcmCache(response.body as ReadableStream<Uint8Array>, reportedRate, cacheKey)
      : new Uint8Array(0);
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "x-sample-rate": String(reportedRate)
      }
    });
  }

  private async synthesizeKittenTtsStream(text: string): Promise<Response> {
    const synthesis = this.config.synthesis;
    const config = synthesis.kittentts;
    if (!config.baseUrl) throw new SpeechServiceError("KittenTTS synthesis is not configured.", 503);
    const form = new URLSearchParams();
    form.set("tts_text", text);
    form.set("spk_id", config.speaker);
    form.set("backend", config.backend);
    const response = await fetchWithTimeout(
      joinUrl(config.baseUrl, "/inference_sft_stream"),
      { method: "POST", body: form },
      synthesis.timeoutMs,
      "KittenTTS streaming synthesis"
    );
    if (!response.ok) throw upstreamError("KittenTTS", response.status, await response.text().catch(() => ""));
    return response;
  }

  private async synthesizeMiniMaxStream(text: string, cacheKey: string, signal?: AbortSignal): Promise<Response> {
    const synthesis = this.config.synthesis;
    const config = synthesis.minimax;
    if (!config.apiKey) throw new SpeechServiceError("MiniMax TTS requires INKVOICE_MINIMAX_API_KEY.", 503);

    const response = await fetchWithTimeout(
      minimaxEndpoint(config.endpoint, config.groupId),
      {
        method: "POST",
        signal,
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: config.model,
          text,
          stream: true,
          output_format: "hex",
          language_boost: config.languageBoost,
          voice_setting: {
            voice_id: config.voiceId,
            speed: config.speed,
            vol: config.volume,
            pitch: config.pitch
          },
          audio_setting: {
            sample_rate: config.sampleRate,
            format: "pcm",
            channel: 1
          }
        })
      },
      synthesis.timeoutMs,
      "MiniMax streaming synthesis"
    );

    if (!response.ok) {
      const payload = await response.json().catch(() => response.text().catch(() => ""));
      throw upstreamError("MiniMax", response.status, payload);
    }
    if (!response.body) {
      throw new SpeechServiceError("MiniMax streaming response had no body.", 502);
    }

    const pcmStream = createMiniMaxSsePcmStream(response.body as ReadableStream<Uint8Array>, synthesis.maxResponseBytes);
    return new Response(this.wrapStreamWithPcmCache(pcmStream, config.sampleRate, cacheKey), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "x-sample-rate": String(config.sampleRate)
      }
    });
  }

  private async synthesizeKittenTts(text: string) {
    const synthesis = this.config.synthesis;
    const config = synthesis.kittentts;
    if (!config.baseUrl) throw new SpeechServiceError("KittenTTS synthesis is not configured.", 503);
    const form = new URLSearchParams();
    form.set("tts_text", text);
    form.set("spk_id", config.speaker);
    form.set("backend", config.backend);
    const response = await fetchWithTimeout(
      joinUrl(config.baseUrl, "/inference_sft"),
      { method: "POST", body: form },
      synthesis.timeoutMs,
      "KittenTTS synthesis"
    );
    if (!response.ok) {
      const payload = await response.text().catch(() => "");
      throw upstreamError("KittenTTS", response.status, payload);
    }
    const pcm = Buffer.from(await response.arrayBuffer());
    if (!pcm.length) throw new SpeechServiceError("KittenTTS returned empty audio.", 502);
    if (pcm.length > synthesis.maxResponseBytes) throw new SpeechServiceError("KittenTTS returned too much audio.", 502);
    return pcm16ToWav(pcm, config.sampleRate);
  }

  private async synthesizeCosyVoice(text: string) {
    const synthesis = this.config.synthesis;
    const config = synthesis.cosyvoice;
    if (!config.baseUrl) throw new SpeechServiceError("CosyVoice synthesis is not configured.", 503);

    const body = config.mode === "zero_shot" ? await this.zeroShotForm(text) : this.sftForm(text);
    const endpoint = config.mode === "zero_shot" ? "/inference_zero_shot" : "/inference_sft";
    const response = await fetchWithTimeout(
      joinUrl(config.baseUrl, endpoint),
      { method: "POST", body },
      synthesis.timeoutMs,
      "CosyVoice synthesis"
    );
    if (!response.ok) {
      const payload = await response.text().catch(() => "");
      throw upstreamError("CosyVoice", response.status, payload);
    }

    const pcm = Buffer.from(await response.arrayBuffer());
    if (!pcm.length) throw new SpeechServiceError("CosyVoice returned empty audio.", 502);
    if (pcm.length > synthesis.maxResponseBytes) throw new SpeechServiceError("CosyVoice returned too much audio.", 502);
    return pcm16ToWav(pcm, config.sampleRate);
  }

  private async synthesizeMiniMax(text: string) {
    const synthesis = this.config.synthesis;
    const config = synthesis.minimax;
    if (!config.apiKey) throw new SpeechServiceError("MiniMax TTS requires INKVOICE_MINIMAX_API_KEY.", 503);

    const response = await fetchWithTimeout(
      minimaxEndpoint(config.endpoint, config.groupId),
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: config.model,
          text,
          stream: false,
          output_format: "hex",
          language_boost: config.languageBoost,
          voice_setting: {
            voice_id: config.voiceId,
            speed: config.speed,
            vol: config.volume,
            pitch: config.pitch
          },
          audio_setting: {
            sample_rate: config.sampleRate,
            format: "wav",
            channel: 1
          }
        })
      },
      synthesis.timeoutMs,
      "MiniMax synthesis"
    );
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw upstreamError("MiniMax", response.status, payload);
    return decodeMiniMaxAudio(payload, synthesis.maxResponseBytes);
  }

  private sftForm(text: string) {
    const form = new URLSearchParams();
    form.set("tts_text", text);
    form.set("spk_id", this.config.synthesis.cosyvoice.speaker);
    return form;
  }

  private async zeroShotForm(text: string) {
    const config = this.config.synthesis.cosyvoice;
    if (!config.promptWavPath) throw new SpeechServiceError("CosyVoice zero-shot mode requires INKVOICE_COSYVOICE_PROMPT_WAV.", 503);
    const prompt = await readFile(config.promptWavPath).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "Prompt audio could not be read.";
      throw new SpeechServiceError(`CosyVoice prompt audio could not be read: ${message}`, 503);
    });
    const form = new FormData();
    form.set("tts_text", text);
    form.set("prompt_text", config.promptText);
    form.set("prompt_wav", new Blob([new Uint8Array(prompt)], { type: "audio/wav" }), basename(config.promptWavPath));
    return form;
  }
}

export function resolveLocalSpeechConfig(env: NodeJS.ProcessEnv = process.env): LocalSpeechConfig {
  const readEnv = (key: string) => env[key];
  const providerValue = readEnv("INKVOICE_TTS_PROVIDER")?.trim().toLowerCase();
  const provider: TtsProvider =
    providerValue === "off" || providerValue === "disabled" || providerValue === "none"
      ? "off"
      : providerValue === "edgetts" || providerValue === "edge-tts" || providerValue === "edge_tts"
        ? "edgetts"
        : providerValue === "openai" || providerValue === "openai-tts" || providerValue === "openai_tts"
          ? "openai"
          : providerValue === "azure" || providerValue === "azure-speech" || providerValue === "azurespeech"
            ? "azure"
            : providerValue === "sherpaonnx" || providerValue === "sherpa-onnx" || providerValue === "sherpa"
              ? "sherpaonnx"
              : providerValue === "minimax"
                ? "minimax"
                : providerValue === "kittentts"
                  ? "kittentts"
                  : providerValue === "cosyvoice"
                    ? "cosyvoice"
                    : optionalUrl(readEnv("INKVOICE_COSYVOICE_BASE_URL"))
                      ? "cosyvoice"
                      : optionalUrl(readEnv("INKVOICE_SHERPAONNX_BASE_URL"))
                        ? "sherpaonnx"
                        : optionalUrl(readEnv("INKVOICE_KITTENTTS_BASE_URL"))
                          ? "kittentts"
                          : optionalString(readEnv("INKVOICE_OPENAI_TTS_API_KEY"))
                            ? "openai"
                            : optionalString(readEnv("INKVOICE_AZURE_SPEECH_KEY"))
                              ? "azure"
                              : optionalString(readEnv("INKVOICE_MINIMAX_API_KEY"))
                                ? "minimax"
                                : "off";
  const sherpaModelRaw = readEnv("INKVOICE_SHERPAONNX_MODEL")?.trim().toLowerCase();
  const sherpaModel: SpeechSherpaModel =
    sherpaModelRaw === "matcha" || sherpaModelRaw === "vits" ? sherpaModelRaw : "kokoro";
  const asrBaseUrl = optionalUrl(readEnv("INKVOICE_ASR_BASE_URL") ?? readEnv("INKVOICE_FUNASR_BASE_URL"));
  const asrProviderRaw = readEnv("INKVOICE_ASR_PROVIDER")?.trim().toLowerCase();
  const asrProvider: SpeechAsrProvider =
    asrProviderRaw === "off" || asrProviderRaw === "disabled" || asrProviderRaw === "none"
      ? "off"
      : asrProviderRaw === "local" || asrProviderRaw === "builtin" || asrProviderRaw === "sherpa" || asrProviderRaw === "sherpa-local"
        ? "local"
        : asrProviderRaw === "remote" || asrProviderRaw === "http" || asrProviderRaw === "cloud" || asrProviderRaw === "funasr"
          ? "remote"
          : asrBaseUrl
            ? "remote"
            : "off";
  const defaultAsrModel =
    asrProvider === "local"
      ? LOCAL_ASR_MODEL_ID
      : asrBaseUrl?.includes("groq.com")
        ? "whisper-large-v3-turbo"
        : asrBaseUrl?.includes("siliconflow")
          ? "FunAudioLLM/SenseVoiceSmall"
          : asrBaseUrl?.includes("openai.com")
            ? "gpt-4o-mini-transcribe"
            : "sensevoice";
  return {
    maxAudioBytes: positiveInteger(readEnv("INKVOICE_SPEECH_MAX_AUDIO_BYTES"), DEFAULT_MAX_AUDIO_BYTES),
    transcription: {
      provider: asrProvider,
      baseUrl: asrBaseUrl,
      apiKey: optionalString(readEnv("INKVOICE_ASR_API_KEY") ?? readEnv("INKVOICE_FUNASR_API_KEY")),
      model: (readEnv("INKVOICE_ASR_MODEL") ?? readEnv("INKVOICE_FUNASR_MODEL"))?.trim() || defaultAsrModel,
      timeoutMs: positiveInteger(
        readEnv("INKVOICE_ASR_TIMEOUT_MS") ?? readEnv("INKVOICE_FUNASR_TIMEOUT_MS"),
        DEFAULT_REQUEST_TIMEOUT_MS
      ),
      localModelDir: optionalString(readEnv("INKVOICE_LOCAL_ASR_MODEL_DIR"))
    },
    synthesis: {
      provider,
      timeoutMs: positiveInteger(
        readEnv("INKVOICE_TTS_TIMEOUT_MS") ?? readEnv("INKVOICE_COSYVOICE_TIMEOUT_MS"),
        DEFAULT_REQUEST_TIMEOUT_MS
      ),
      maxResponseBytes: positiveInteger(
        readEnv("INKVOICE_TTS_MAX_RESPONSE_BYTES") ?? readEnv("INKVOICE_COSYVOICE_MAX_RESPONSE_BYTES"),
        DEFAULT_MAX_SYNTHESIS_BYTES
      ),
      edgetts: {
        voice: readEnv("INKVOICE_EDGETTS_VOICE")?.trim() || "zh-CN-XiaoxiaoNeural",
        rate: normalizedPercentOffset(readEnv("INKVOICE_EDGETTS_RATE"), "+0%"),
        pitch: normalizedHzOffset(readEnv("INKVOICE_EDGETTS_PITCH"), "+0Hz"),
        volume: normalizedPercentOffset(readEnv("INKVOICE_EDGETTS_VOLUME"), "+0%"),
        proxy: optionalUrl(readEnv("INKVOICE_EDGETTS_PROXY"))
      },
      openai: {
        baseUrl: optionalUrl(readEnv("INKVOICE_OPENAI_TTS_BASE_URL")) || "https://api.openai.com/v1",
        apiKey: optionalString(readEnv("INKVOICE_OPENAI_TTS_API_KEY")),
        model: readEnv("INKVOICE_OPENAI_TTS_MODEL")?.trim() || "gpt-4o-mini-tts",
        voice: readEnv("INKVOICE_OPENAI_TTS_VOICE")?.trim() || "alloy",
        speed: boundedNumber(readEnv("INKVOICE_OPENAI_TTS_SPEED"), 1, 0.25, 4)
      },
      azure: {
        endpoint:
          optionalString(readEnv("INKVOICE_AZURE_SPEECH_ENDPOINT")) ||
          (optionalString(readEnv("INKVOICE_AZURE_SPEECH_REGION"))
            ? `https://${optionalString(readEnv("INKVOICE_AZURE_SPEECH_REGION"))!.toLowerCase()}.api.cognitive.microsoft.com`
            : ""),
        apiKey: optionalString(readEnv("INKVOICE_AZURE_SPEECH_KEY")),
        voice: readEnv("INKVOICE_AZURE_SPEECH_VOICE")?.trim() || "zh-CN-XiaoxiaoNeural",
        style: readEnv("INKVOICE_AZURE_SPEECH_STYLE") !== undefined
          ? readEnv("INKVOICE_AZURE_SPEECH_STYLE")!.trim()
          : "chat",
        rate: normalizedPercentOffset(readEnv("INKVOICE_AZURE_SPEECH_RATE"), "+0%"),
        pitch: normalizedHzOffset(readEnv("INKVOICE_AZURE_SPEECH_PITCH"), "+0Hz"),
        volume: normalizedPercentOffset(readEnv("INKVOICE_AZURE_SPEECH_VOLUME"), "+0%")
      },
      sherpaonnx: {
        baseUrl: optionalUrl(readEnv("INKVOICE_SHERPAONNX_BASE_URL")),
        model: sherpaModel,
        speakerId: boundedInteger(readEnv("INKVOICE_SHERPAONNX_SPEAKER_ID"), sherpaModel === "kokoro" ? 50 : 0, 0, 512),
        speed: boundedNumber(readEnv("INKVOICE_SHERPAONNX_SPEED"), 1, 0.5, 2),
        sampleRate: positiveInteger(readEnv("INKVOICE_SHERPAONNX_SAMPLE_RATE"), sherpaModel === "matcha" ? 16_000 : sherpaModel === "vits" ? 22_050 : 24_000)
      },
      cosyvoice: {
        baseUrl: optionalUrl(readEnv("INKVOICE_COSYVOICE_BASE_URL")),
        mode: readEnv("INKVOICE_COSYVOICE_MODE")?.trim().toLowerCase() === "zero_shot" ? "zero_shot" : "sft",
        speaker: readEnv("INKVOICE_COSYVOICE_SPEAKER")?.trim() || "中文女",
        sampleRate: positiveInteger(readEnv("INKVOICE_COSYVOICE_SAMPLE_RATE"), 22_050),
        promptWavPath: optionalString(readEnv("INKVOICE_COSYVOICE_PROMPT_WAV")),
        promptText: readEnv("INKVOICE_COSYVOICE_PROMPT_TEXT")?.trim() || ""
      },
      kittentts: {
        baseUrl: optionalUrl(readEnv("INKVOICE_KITTENTTS_BASE_URL")),
        speaker: readEnv("INKVOICE_KITTENTTS_SPEAKER")?.trim() || "Bella",
        sampleRate: positiveInteger(readEnv("INKVOICE_KITTENTTS_SAMPLE_RATE"), 24_000),
        backend: readEnv("INKVOICE_KITTENTTS_BACKEND")?.trim().toLowerCase() === "vllm" ? "vllm" : "pytorch"
      },
      minimax: {
        endpoint: optionalUrl(readEnv("INKVOICE_MINIMAX_ENDPOINT")) || "https://api.minimaxi.com/v1/t2a_v2",
        apiKey: optionalString(readEnv("INKVOICE_MINIMAX_API_KEY")),
        groupId: optionalString(readEnv("INKVOICE_MINIMAX_GROUP_ID")),
        model: readEnv("INKVOICE_MINIMAX_MODEL")?.trim() || "speech-2.8-turbo",
        voiceId: readEnv("INKVOICE_MINIMAX_VOICE_ID")?.trim() || "Chinese (Mandarin)_Lyrical_Voice",
        speed: boundedNumber(readEnv("INKVOICE_MINIMAX_SPEED"), 1, 0.5, 2),
        volume: boundedNumber(readEnv("INKVOICE_MINIMAX_VOLUME"), 1, 0.01, 10),
        pitch: boundedInteger(readEnv("INKVOICE_MINIMAX_PITCH"), 0, -12, 12),
        languageBoost: readEnv("INKVOICE_MINIMAX_LANGUAGE_BOOST")?.trim() || "Chinese",
        sampleRate: minimaxSampleRate(readEnv("INKVOICE_MINIMAX_SAMPLE_RATE"))
      }
    }
  };
}

export function speechSettingsFromConfig(
  config: LocalSpeechConfig,
  wakeWords = [DEFAULT_WAKE_WORD],
  endConversationWords = [DEFAULT_END_CONVERSATION_WORD],
  longFormTriggerWords = [DEFAULT_LONG_FORM_TRIGGER_WORD],
  longFormFinishWords = [DEFAULT_LONG_FORM_FINISH_WORD]
): SpeechSettings {
  return {
    autoSpeak: config.synthesis.provider !== "off",
    wakeWords,
    endConversationWords,
    longFormTriggerWords,
    longFormFinishWords,
    transcription: { ...config.transcription },
    synthesis: {
      provider: config.synthesis.provider,
      timeoutMs: config.synthesis.timeoutMs,
      maxResponseBytes: config.synthesis.maxResponseBytes,
      edgetts: {
        voice: config.synthesis.edgetts.voice,
        rate: config.synthesis.edgetts.rate,
        pitch: config.synthesis.edgetts.pitch,
        volume: config.synthesis.edgetts.volume,
        proxy: config.synthesis.edgetts.proxy
      },
      openai: { ...config.synthesis.openai },
      azure: { ...config.synthesis.azure },
      sherpaonnx: { ...config.synthesis.sherpaonnx },
      cosyvoice: { ...config.synthesis.cosyvoice },
      kittentts: { ...config.synthesis.kittentts },
      minimax: { ...config.synthesis.minimax }
    }
  };
}

export function applySpeechSettings(config: LocalSpeechConfig, settings: SpeechSettings): LocalSpeechConfig {
  const nullable = (value: string | null | undefined) => {
    const normalized = value?.trim() ?? "";
    return normalized || null;
  };
  const nextBaseUrl = nullable(settings.transcription.baseUrl);
  const nextAsrProvider: SpeechAsrProvider =
    settings.transcription.provider === "off" ||
    settings.transcription.provider === "local" ||
    settings.transcription.provider === "remote"
      ? settings.transcription.provider
      : nextBaseUrl
        ? "remote"
        : "off";

  return {
    ...config,
    transcription: {
      ...config.transcription,
      provider: nextAsrProvider,
      baseUrl: nextBaseUrl,
      apiKey: settings.transcription.apiKey !== undefined ? nullable(settings.transcription.apiKey) : config.transcription.apiKey,
      model: settings.transcription.model.trim() || (nextAsrProvider === "local" ? LOCAL_ASR_MODEL_ID : "sensevoice"),
      timeoutMs: settings.transcription.timeoutMs,
      localModelDir:
        settings.transcription.localModelDir !== undefined
          ? nullable(settings.transcription.localModelDir)
          : config.transcription.localModelDir
    },
    synthesis: {
      ...config.synthesis,
      provider: settings.synthesis.provider,
      timeoutMs: settings.synthesis.timeoutMs,
      maxResponseBytes: settings.synthesis.maxResponseBytes,
      edgetts: {
        ...config.synthesis.edgetts,
        voice: settings.synthesis.edgetts.voice.trim() || "zh-CN-XiaoxiaoNeural",
        rate: normalizedPercentOffset(settings.synthesis.edgetts.rate, "+0%"),
        pitch: normalizedHzOffset(settings.synthesis.edgetts.pitch, "+0Hz"),
        volume: normalizedPercentOffset(settings.synthesis.edgetts.volume, "+0%"),
        proxy: nullable(settings.synthesis.edgetts.proxy)
      },
      openai: settings.synthesis.openai
        ? {
            ...config.synthesis.openai,
            baseUrl: settings.synthesis.openai.baseUrl.trim() || "https://api.openai.com/v1",
            apiKey: nullable(settings.synthesis.openai.apiKey),
            model: settings.synthesis.openai.model.trim() || "gpt-4o-mini-tts",
            voice: settings.synthesis.openai.voice.trim() || "alloy",
            speed: Math.max(0.25, Math.min(4, Number(settings.synthesis.openai.speed) || 1))
          }
        : config.synthesis.openai,
      azure: settings.synthesis.azure
        ? {
            ...config.synthesis.azure,
            endpoint: settings.synthesis.azure.endpoint.trim(),
            apiKey: nullable(settings.synthesis.azure.apiKey),
            voice: settings.synthesis.azure.voice.trim() || "zh-CN-XiaoxiaoNeural",
            style: settings.synthesis.azure.style.trim(),
            rate: normalizedPercentOffset(settings.synthesis.azure.rate, "+0%"),
            pitch: normalizedHzOffset(settings.synthesis.azure.pitch, "+0Hz"),
            volume: normalizedPercentOffset(settings.synthesis.azure.volume, "+0%")
          }
        : config.synthesis.azure,
      sherpaonnx: settings.synthesis.sherpaonnx
        ? {
            ...config.synthesis.sherpaonnx,
            baseUrl: nullable(settings.synthesis.sherpaonnx.baseUrl),
            model:
              settings.synthesis.sherpaonnx.model === "matcha" || settings.synthesis.sherpaonnx.model === "vits"
                ? settings.synthesis.sherpaonnx.model
                : "kokoro",
            speakerId: Math.max(0, Math.min(512, Math.trunc(settings.synthesis.sherpaonnx.speakerId))),
            speed: Math.max(0.5, Math.min(2, Number(settings.synthesis.sherpaonnx.speed) || 1)),
            sampleRate: settings.synthesis.sherpaonnx.sampleRate
          }
        : config.synthesis.sherpaonnx,
      cosyvoice: {
        ...config.synthesis.cosyvoice,
        baseUrl: nullable(settings.synthesis.cosyvoice.baseUrl),
        mode: settings.synthesis.cosyvoice.mode,
        speaker: settings.synthesis.cosyvoice.speaker.trim(),
        sampleRate: settings.synthesis.cosyvoice.sampleRate,
        promptWavPath: nullable(settings.synthesis.cosyvoice.promptWavPath),
        promptText: settings.synthesis.cosyvoice.promptText
      },
      kittentts: {
        ...config.synthesis.kittentts,
        baseUrl: nullable(settings.synthesis.kittentts.baseUrl),
        speaker: settings.synthesis.kittentts.speaker.trim(),
        sampleRate: settings.synthesis.kittentts.sampleRate,
        backend: settings.synthesis.kittentts.backend
      },
      minimax: {
        ...config.synthesis.minimax,
        endpoint: settings.synthesis.minimax.endpoint.trim(),
        apiKey: nullable(settings.synthesis.minimax.apiKey),
        groupId: nullable(settings.synthesis.minimax.groupId),
        model: settings.synthesis.minimax.model.trim(),
        voiceId: settings.synthesis.minimax.voiceId.trim(),
        speed: settings.synthesis.minimax.speed,
        volume: settings.synthesis.minimax.volume,
        pitch: settings.synthesis.minimax.pitch,
        languageBoost: settings.synthesis.minimax.languageBoost.trim(),
        sampleRate: settings.synthesis.minimax.sampleRate
      }
    }
  };
}

export function resolveAzureTtsEndpoint(rawEndpoint: string): string {
  const cleaned = rawEndpoint.trim().replace(/\/+$/, "");
  if (!cleaned) {
    throw new SpeechServiceError("Azure Speech 需要填写端点地址或区域（例如 eastasia 或 https://eastasia.api.cognitive.microsoft.com）。", 503);
  }
  if (/^[a-z0-9-]+$/i.test(cleaned)) {
    return `https://${cleaned.toLowerCase()}.tts.speech.microsoft.com/cognitiveservices/v1`;
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new SpeechServiceError(`Azure Speech 端点格式无效：${cleaned}`, 400);
  }
  if (/\/cognitiveservices\/v1$/i.test(parsed.pathname)) {
    return parsed.toString();
  }
  const cognitiveMatch = parsed.hostname.match(/^([a-z0-9-]+)\.api\.cognitive\.microsoft\.com$/i);
  if (cognitiveMatch) {
    return `https://${cognitiveMatch[1].toLowerCase()}.tts.speech.microsoft.com/cognitiveservices/v1`;
  }
  const ttsMatch = parsed.hostname.match(/^([a-z0-9-]+)\.tts\.speech\.microsoft\.com$/i);
  if (ttsMatch) {
    return `https://${ttsMatch[1].toLowerCase()}.tts.speech.microsoft.com/cognitiveservices/v1`;
  }
  if (/\.cognitiveservices\.azure\.com$/i.test(parsed.hostname)) {
    return `${parsed.origin}/tts/cognitiveservices/v1`;
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    return `${parsed.origin}/cognitiveservices/v1`;
  }
  return parsed.toString();
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&apos;");
}

export function buildAzureSsml(input: {
  text: string;
  voice: string;
  style?: string;
  rate?: string;
  pitch?: string;
  volume?: string;
}): string {
  const voice = input.voice.trim() || "zh-CN-XiaoxiaoNeural";
  const langMatch = voice.match(/^([a-z]{2,3}-[A-Z]{2})/);
  const lang = langMatch?.[1] ?? "zh-CN";
  const rate = normalizedPercentOffset(input.rate, "+0%");
  const pitch = normalizedHzOffset(input.pitch, "+0Hz");
  const volume = normalizedPercentOffset(input.volume, "+0%");
  const style = input.style?.trim() ?? "";
  const escapedText = escapeXml(input.text.replace(/\s+/g, " ").trim());
  const prosody = `<prosody rate="${rate}" pitch="${pitch}" volume="${volume}">${escapedText}</prosody>`;
  const body = style ? `<mstts:express-as style="${escapeXml(style)}">${prosody}</mstts:express-as>` : prosody;
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${lang}"><voice name="${escapeXml(voice)}">${body}</voice></speak>`;
}

export function decodeMiniMaxAudio(payload: unknown, maxResponseBytes: number): Buffer {
  if (!payload || typeof payload !== "object") throw new SpeechServiceError("MiniMax returned an invalid response.", 502);
  const response = payload as Record<string, unknown>;
  const baseResponse = response.base_resp;
  if (baseResponse && typeof baseResponse === "object") {
    const statusCode = Number((baseResponse as Record<string, unknown>).status_code);
    if (Number.isFinite(statusCode) && statusCode !== 0) {
      const statusMessage = String((baseResponse as Record<string, unknown>).status_msg || "Unknown MiniMax error");
      throw new SpeechServiceError(`MiniMax request failed (${statusCode}): ${statusMessage}`, 502);
    }
  }
  const data = response.data;
  const audio = data && typeof data === "object" ? (data as Record<string, unknown>).audio : null;
  if (typeof audio !== "string" || !audio || audio.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(audio)) {
    throw new SpeechServiceError("MiniMax returned invalid audio data.", 502);
  }
  if (audio.length / 2 > maxResponseBytes) throw new SpeechServiceError("MiniMax returned too much audio.", 502);
  const wav = Buffer.from(audio, "hex");
  if (wav.length < 12 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    throw new SpeechServiceError("MiniMax returned audio in an unexpected format.", 502);
  }
  return wav;
}

export function pcm16ToWav(pcm: Buffer, sampleRate: number, channels = 1): Buffer {
  if (sampleRate <= 0 || channels <= 0) throw new Error("Invalid WAV format settings.");
  const alignedLength = pcm.length - (pcm.length % 2);
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + alignedLength, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(alignedLength, 40);
  return Buffer.concat([header, pcm.subarray(0, alignedLength)]);
}

export function createMiniMaxSsePcmStream(
  source: ReadableStream<Uint8Array>,
  maxResponseBytes: number
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  let remainder = "";
  let totalBytes = 0;
  let emittedStreamChunk = false;

  const processLine = (rawLine: string, controller: ReadableStreamDefaultController<Uint8Array>) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payloadStr = line.slice(5).trim();
    if (!payloadStr) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payloadStr) as Record<string, unknown>;
    } catch {
      return;
    }
    const baseResp = parsed.base_resp;
    if (baseResp && typeof baseResp === "object") {
      const code = Number((baseResp as Record<string, unknown>).status_code);
      if (Number.isFinite(code) && code !== 0) {
        const msg = String((baseResp as Record<string, unknown>).status_msg || "Unknown MiniMax error");
        throw new SpeechServiceError(`MiniMax request failed (${code}): ${msg}`, 502);
      }
    }
    const data = parsed.data;
    if (!data || typeof data !== "object") return;
    const dataObj = data as Record<string, unknown>;
    const status = Number(dataObj.status);
    const hex = typeof dataObj.audio === "string" ? dataObj.audio : "";
    if (!hex || hex.length % 2 !== 0) return;
    // MiniMax SSE sends incremental chunks with status=1 and then repeats the full
    // concatenated audio inside the final status=2 event. Skip status=2 once we
    // have already emitted incremental chunks to avoid playing the sentence twice.
    if (status === 2 && emittedStreamChunk) return;
    const bytes = Buffer.from(hex, "hex");
    if (!bytes.length) return;
    totalBytes += bytes.length;
    if (totalBytes > maxResponseBytes) {
      throw new SpeechServiceError("MiniMax returned too much audio.", 502);
    }
    if (status === 1) emittedStreamChunk = true;
    controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            if (remainder.trim()) processLine(remainder, controller);
            controller.close();
            return;
          }
          remainder += decoder.decode(value, { stream: true });
          let emitted = false;
          while (true) {
            const nl = remainder.indexOf("\n");
            if (nl === -1) break;
            const line = remainder.slice(0, nl);
            remainder = remainder.slice(nl + 1);
            const beforeBytes = totalBytes;
            processLine(line, controller);
            if (totalBytes > beforeBytes) emitted = true;
          }
          if (emitted) return;
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
}

export function resolveTranscriptionEndpoint(rawBaseUrl: string): string {
  const cleaned = rawBaseUrl.trim().replace(/\/+$/, "");
  if (!cleaned) {
    throw new SpeechServiceError("Speech transcription base URL is required.", 503);
  }
  if (/\/audio\/transcriptions$/i.test(cleaned)) return cleaned;
  if (/\/v1$/i.test(cleaned)) return `${cleaned}/audio/transcriptions`;
  return `${cleaned}/v1/audio/transcriptions`;
}

export function resolveOpenAiSpeechEndpoint(rawBaseUrl: string): string {
  const cleaned = rawBaseUrl.trim().replace(/\/+$/, "");
  if (!cleaned) {
    throw new SpeechServiceError("OpenAI-compatible TTS base URL is required.", 503);
  }
  if (/\/audio\/speech$/i.test(cleaned)) return cleaned;
  if (/\/v1$/i.test(cleaned)) return `${cleaned}/audio/speech`;
  return `${cleaned}/v1/audio/speech`;
}

async function probeHttpHealth(baseUrl: string | null): Promise<SpeechLocalServiceHealth> {
  const normalized = baseUrl?.trim().replace(/\/$/, "") || null;
  if (!normalized) {
    return { configured: false, running: false, baseUrl: null, detail: null, isLocal: false };
  }
  if (!isLocalServiceUrl(normalized)) {
    return { configured: true, running: true, baseUrl: normalized, detail: "cloud", isLocal: false };
  }
  try {
    const response = await fetch(`${normalized}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(900)
    });
    if (response.ok) {
      return { configured: true, running: true, baseUrl: normalized, detail: null, isLocal: true };
    }
    return {
      configured: true,
      running: false,
      baseUrl: normalized,
      detail: `HTTP ${response.status}`,
      isLocal: true
    };
  } catch (error) {
    return {
      configured: true,
      running: false,
      baseUrl: normalized,
      detail: formatConnectionErrorDetail(error),
      isLocal: true
    };
  }
}

function formatConnectionErrorDetail(error: unknown): string {
  const err = error as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = err?.cause?.code;
  if (code === "ECONNREFUSED") return "ECONNREFUSED";
  if (code === "ENOTFOUND") return "ENOTFOUND";
  if (code === "ETIMEDOUT" || err?.name === "TimeoutError") return "TIMEOUT";
  return err?.message || "Connection failed";
}

function isLocalServiceUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "0.0.0.0";
  } catch {
    return false;
  }
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, label: string) {
  const startedAt = Date.now();
  try {
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
    if (init.signal) signals.push(init.signal);
    const signal = signals.length > 1 && typeof AbortSignal.any === "function" ? AbortSignal.any(signals) : signals[0];
    return await fetch(url, { ...init, signal });
  } catch (error) {
    const detail = formatConnectionErrorDetail(error);
    if (isLocalServiceUrl(url) && (detail === "ECONNREFUSED" || detail === "TIMEOUT" || /fetch failed/i.test(detail))) {
      let origin = url;
      try {
        origin = new URL(url).origin;
      } catch {
        // Keep full URL.
      }
      throw new SpeechServiceError(
        `${label} 服务未启动（无法连接 ${origin}），请先启动该本地服务或切换至 Edge TTS / MiniMax。`,
        503
      );
    }
    const route = resolveProviderOutboundProxyRoute(null, url);
    const diagnostic = formatOutboundConnectionError({
      error,
      targetLabel: label,
      baseUrl: url,
      route,
      totalElapsedMs: Date.now() - startedAt
    });
    throw new SpeechServiceError(diagnostic, 502);
  }
}

function upstreamError(service: string, status: number, payload: unknown) {
  const detail = upstreamMessage(payload);
  return new SpeechServiceError(`${service} request failed (${status})${detail ? `: ${detail}` : "."}`, 502);
}

function upstreamMessage(payload: unknown): string {
  if (typeof payload === "string") return payload.trim().slice(0, 500);
  if (!payload || typeof payload !== "object") return "";
  const value = payload as Record<string, unknown>;
  for (const key of ["error", "message", "detail"]) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 500);
    if (candidate && typeof candidate === "object") {
      const nested = candidate as Record<string, unknown>;
      for (const nestedKey of ["message", "detail", "code"]) {
        const nestedVal = nested[nestedKey];
        if (typeof nestedVal === "string" && nestedVal.trim()) return nestedVal.trim().slice(0, 500);
      }
    }
  }
  const baseResponse = value.base_resp;
  if (baseResponse && typeof baseResponse === "object") {
    const statusMessage = (baseResponse as Record<string, unknown>).status_msg;
    if (typeof statusMessage === "string" && statusMessage.trim()) return statusMessage.trim().slice(0, 500);
  }
  return "";
}

function joinUrl(baseUrl: string, path: string) {
  return `${baseUrl.replace(/\/$/, "")}${path}`;
}

function optionalUrl(value: string | undefined) {
  const normalized = optionalString(value);
  if (!normalized) return null;
  try {
    return new URL(normalized).toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

function optionalString(value: string | undefined) {
  const normalized = value?.trim();
  return normalized || null;
}

function positiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function boundedNumber(value: string | undefined, fallback: number, minimum: number, maximum: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

function boundedInteger(value: string | undefined, fallback: number, minimum: number, maximum: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

function minimaxSampleRate(value: string | undefined) {
  const sampleRate = Number(value);
  return [8_000, 16_000, 22_050, 24_000, 32_000, 44_100].includes(sampleRate) ? sampleRate : 32_000;
}

function minimaxEndpoint(endpoint: string, groupId: string | null) {
  const url = new URL(endpoint);
  if (groupId && !url.searchParams.has("GroupId")) url.searchParams.set("GroupId", groupId);
  return url.toString();
}

function normalizedPercentOffset(value: string | undefined, fallback: string) {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  return /^[+-]\d{1,3}%$/.test(trimmed) ? trimmed : fallback;
}

function normalizedHzOffset(value: string | undefined, fallback: string) {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  return /^[+-]\d{1,3}Hz$/.test(trimmed) ? trimmed : fallback;
}

function audioExtension(contentType: string) {
  if (contentType.includes("ogg")) return "ogg";
  if (contentType.includes("wav")) return "wav";
  if (contentType.includes("mpeg")) return "mp3";
  if (contentType.includes("mp4")) return "m4a";
  return "webm";
}
