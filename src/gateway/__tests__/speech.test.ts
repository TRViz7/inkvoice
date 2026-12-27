import { describe, expect, it, vi } from "vitest";
import { generateSecMsGecV2, isFfmpegAvailable } from "../edgeTtsWorkerClient.js";
import { resolveEnvProxyConfig } from "../envProxy.js";
import { LocalAsrManager } from "../localAsr.js";
import {
  applySpeechSettings,
  buildAzureSsml,
  createMiniMaxSsePcmStream,
  decodeMiniMaxAudio,
  LocalSpeechService,
  pcm16ToWav,
  resolveAzureTtsEndpoint,
  resolveLocalSpeechConfig,
  resolveOpenAiSpeechEndpoint,
  resolveTranscriptionEndpoint,
  speechSettingsFromConfig
} from "../speech.js";

describe("local speech configuration", () => {
  it("defaults to speech completely off (whiteboard-only MCP mode) when no speech env vars are configured", async () => {
    const config = resolveLocalSpeechConfig({});

    expect(config.transcription.provider).toBe("off");
    expect(config.transcription.baseUrl).toBeNull();
    expect(config.transcription.apiKey).toBeNull();
    expect(config.synthesis.provider).toBe("off");
    expect(config.synthesis.cosyvoice.baseUrl).toBeNull();
    expect(config.transcription.model).toBe("sensevoice");
    expect(config.synthesis.cosyvoice.mode).toBe("sft");
    expect(config.synthesis.openai).toEqual({
      baseUrl: "https://api.openai.com/v1",
      apiKey: null,
      model: "gpt-4o-mini-tts",
      voice: "alloy",
      speed: 1
    });

    const settings = speechSettingsFromConfig(config);
    expect(settings.autoSpeak).toBe(false);

    const fakeWorker = {
      prewarm: vi.fn(),
      dispose: vi.fn(),
      supportsPcmStreaming: vi.fn(() => false)
    };
    const service = new LocalSpeechService(config, { edgeTtsWorker: fakeWorker as never });
    expect(service.capabilities()).toEqual({
      transcription: { enabled: false, provider: "off", model: null, prefersWav: false },
      synthesis: { enabled: false, mode: null, streaming: false }
    });
    await service.prewarm();
    expect(fakeWorker.prewarm).not.toHaveBeenCalled();
    await expect(service.transcribe(Buffer.from([1, 2, 3]), "audio/wav")).rejects.toThrow(/disabled/i);
    await expect(service.synthesizeAudio("hello")).rejects.toThrow(/disabled/i);
  });

  it("supports built-in lightweight local ASR provider and unloads model when disabled", async () => {
    const decodeAsync = vi.fn().mockResolvedValue({ text: "  你好，白板测试。 " });
    const acceptWaveform = vi.fn();
    const createStream = vi.fn(() => ({ acceptWaveform }));
    const createAsync = vi.fn().mockResolvedValue({ createStream, decodeAsync });

    const localAsr = new LocalAsrManager({
      dataDir: "/tmp/inkvoice-nonexistent-asr-test",
      checkRuntimeInstalledImpl: () => true,
      loadSherpaModuleImpl: () => ({ OfflineRecognizer: { createAsync } })
    });
    const isModelSpy = vi.spyOn(localAsr, "isModelInstalled").mockReturnValue(true);
    const unloadSpy = vi.spyOn(localAsr, "unload");

    const config = resolveLocalSpeechConfig({
      INKVOICE_ASR_PROVIDER: "local"
    });
    expect(config.transcription.provider).toBe("local");
    expect(config.transcription.model).toBe("sensevoice-int8");

    const service = new LocalSpeechService(config, { localAsr });
    expect(service.capabilities().transcription).toEqual({
      enabled: true,
      provider: "local",
      model: "sensevoice-int8",
      prefersWav: true
    });

    const health = await service.probeLocalServices();
    expect(health.transcription).toEqual({
      configured: true,
      running: true,
      baseUrl: null,
      detail: "builtin-local",
      isLocal: true
    });

    // Switching back to off triggers lazy unload to free RAM.
    service.updateConfig(
      applySpeechSettings(config, {
        ...speechSettingsFromConfig(config),
        transcription: { ...speechSettingsFromConfig(config).transcription, provider: "off" }
      })
    );
    expect(unloadSpy).toHaveBeenCalled();
    isModelSpy.mockRestore();
  });

  it("normalizes configured service settings and falls back to cosyvoice when CosyVoice URL is provided", () => {
    const config = resolveLocalSpeechConfig({
      INKVOICE_FUNASR_BASE_URL: "http://127.0.0.1:8000/",
      INKVOICE_FUNASR_MODEL: "paraformer",
      INKVOICE_COSYVOICE_BASE_URL: "http://127.0.0.1:50000/",
      INKVOICE_COSYVOICE_MODE: "zero_shot",
      INKVOICE_COSYVOICE_SAMPLE_RATE: "24000"
    });

    expect(config.transcription.baseUrl).toBe("http://127.0.0.1:8000");
    expect(config.transcription.model).toBe("paraformer");
    expect(config.synthesis.provider).toBe("cosyvoice");
    expect(config.synthesis.cosyvoice.baseUrl).toBe("http://127.0.0.1:50000");
    expect(config.synthesis.cosyvoice.mode).toBe("zero_shot");
    expect(config.synthesis.cosyvoice.sampleRate).toBe(24_000);
  });

  it("configures MiniMax without exposing it as a local service", () => {
    const config = resolveLocalSpeechConfig({
      INKVOICE_TTS_PROVIDER: "minimax",
      INKVOICE_MINIMAX_ENDPOINT: "https://api.minimax.io/v1/t2a_v2/",
      INKVOICE_MINIMAX_API_KEY: "secret",
      INKVOICE_MINIMAX_GROUP_ID: "group-1",
      INKVOICE_MINIMAX_SPEED: "1.2"
    });

    expect(config.synthesis.provider).toBe("minimax");
    expect(config.synthesis.minimax.endpoint).toBe("https://api.minimax.io/v1/t2a_v2");
    expect(config.synthesis.minimax.groupId).toBe("group-1");
    expect(config.synthesis.minimax.speed).toBe(1.2);
  });

  it("provides defaults for live conversation controls", () => {
    const settings = speechSettingsFromConfig(resolveLocalSpeechConfig({}));

    expect(settings.wakeWords).toEqual(["你好 InkVoice"]);
    expect(settings.endConversationWords).toEqual(["结束对话"]);
    expect(settings.longFormTriggerWords).toEqual(["让我想一下"]);
    expect(settings.longFormFinishWords).toEqual(["我说完了"]);
    expect(settings.synthesis.edgetts).toEqual({
      voice: "zh-CN-XiaoxiaoNeural",
      rate: "+0%",
      pitch: "+0Hz",
      volume: "+0%",
      proxy: null
    });
  });

  it("configures and synthesizes via Edge TTS with MP3 content type", async () => {
    const config = resolveLocalSpeechConfig({
      INKVOICE_TTS_PROVIDER: "edgetts",
      INKVOICE_EDGETTS_VOICE: "zh-CN-YunxiNeural",
      INKVOICE_EDGETTS_RATE: "+10%",
      INKVOICE_EDGETTS_PITCH: "-2Hz",
      INKVOICE_EDGETTS_VOLUME: "+5%",
      INKVOICE_EDGETTS_PROXY: "http://127.0.0.1:7890/"
    });

    expect(config.synthesis.provider).toBe("edgetts");
    expect(config.synthesis.edgetts.voice).toBe("zh-CN-YunxiNeural");
    expect(config.synthesis.edgetts.rate).toBe("+10%");
    expect(config.synthesis.edgetts.pitch).toBe("-2Hz");
    expect(config.synthesis.edgetts.volume).toBe("+5%");
    expect(config.synthesis.edgetts.proxy).toBe("http://127.0.0.1:7890");

    const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]);
    const runner = vi.fn().mockResolvedValue(fakeMp3);
    const service = new LocalSpeechService(config, { edgeTtsRunner: runner });

    expect(service.capabilities().synthesis).toEqual({
      enabled: true,
      mode: "edgetts",
      streaming: isFfmpegAvailable()
    });

    const result = await service.synthesizeAudio("你好，测试语音");
    expect(result.contentType).toBe("audio/mpeg");
    expect(result.audio).toEqual(fakeMp3);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "你好，测试语音",
        voice: "zh-CN-YunxiNeural",
        rate: "+10%",
        pitch: "-2Hz",
        volume: "+5%",
        proxy: "http://127.0.0.1:7890"
      })
    );

    // Repeated synthesis hits in-memory LRU cache without invoking runner again.
    const cached = await service.synthesizeAudio("你好，测试语音");
    expect(cached.audio).toEqual(fakeMp3);
    expect(runner).toHaveBeenCalledTimes(1);

    const updated = applySpeechSettings(config, {
      ...speechSettingsFromConfig(config),
      synthesis: {
        ...speechSettingsFromConfig(config).synthesis,
        edgetts: {
          voice: "en-US-JennyNeural",
          rate: "-5%",
          pitch: "+1Hz",
          volume: "+0%",
          proxy: null
        }
      }
    });
    expect(updated.synthesis.edgetts.voice).toBe("en-US-JennyNeural");
    expect(updated.synthesis.edgetts.proxy).toBeNull();
  });

  it("configures Sherpa-ONNX local GPU TTS with streaming capabilities", () => {
    const config = resolveLocalSpeechConfig({
      INKVOICE_TTS_PROVIDER: "sherpaonnx",
      INKVOICE_SHERPAONNX_BASE_URL: "http://127.0.0.1:50002/",
      INKVOICE_SHERPAONNX_MODEL: "vits",
      INKVOICE_SHERPAONNX_SPEAKER_ID: "0",
      INKVOICE_SHERPAONNX_SPEED: "1.1"
    });
    expect(config.synthesis.provider).toBe("sherpaonnx");
    expect(config.synthesis.sherpaonnx.baseUrl).toBe("http://127.0.0.1:50002");
    expect(config.synthesis.sherpaonnx.model).toBe("vits");
    expect(config.synthesis.sherpaonnx.speed).toBe(1.1);
    expect(config.synthesis.sherpaonnx.sampleRate).toBe(22_050);

    const service = new LocalSpeechService(config);
    expect(service.capabilities().synthesis).toEqual({
      enabled: true,
      mode: "sherpaonnx",
      streaming: true
    });
  });

  it("reports offline local TTS services cleanly via health probe and 503 error", async () => {
    const config = resolveLocalSpeechConfig({
      INKVOICE_TTS_PROVIDER: "sherpaonnx",
      INKVOICE_SHERPAONNX_BASE_URL: "http://127.0.0.1:59999"
    });
    const service = new LocalSpeechService(config);
    const health = await service.probeLocalServices();
    expect(health.sherpaonnx.configured).toBe(true);
    expect(health.sherpaonnx.running).toBe(false);
    expect(health.cosyvoice.configured).toBe(false);

    await expect(service.synthesizeAudio("你好")).rejects.toThrow(/服务未启动/);
  });

  it("normalizes Azure Speech endpoints, builds chat-style SSML, and exposes streaming capabilities", () => {
    expect(resolveAzureTtsEndpoint("eastasia")).toBe("https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1");
    expect(resolveAzureTtsEndpoint("https://eastasia.api.cognitive.microsoft.com/")).toBe(
      "https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1"
    );
    expect(resolveAzureTtsEndpoint("https://my-speech.cognitiveservices.azure.com/")).toBe(
      "https://my-speech.cognitiveservices.azure.com/tts/cognitiveservices/v1"
    );
    expect(resolveAzureTtsEndpoint("https://japaneast.tts.speech.microsoft.com/cognitiveservices/v1")).toBe(
      "https://japaneast.tts.speech.microsoft.com/cognitiveservices/v1"
    );

    const ssml = buildAzureSsml({
      text: "A & B <test>",
      voice: "zh-CN-XiaoxiaoNeural",
      style: "chat",
      rate: "+5%",
      pitch: "+0Hz",
      volume: "+0%"
    });
    expect(ssml).toContain('xml:lang="zh-CN"');
    expect(ssml).toContain('<mstts:express-as style="chat">');
    expect(ssml).toContain("A &amp; B &lt;test&gt;");

    const config = resolveLocalSpeechConfig({
      INKVOICE_TTS_PROVIDER: "azure",
      INKVOICE_AZURE_SPEECH_ENDPOINT: "https://eastasia.api.cognitive.microsoft.com/",
      INKVOICE_AZURE_SPEECH_KEY: "test-azure-key",
      INKVOICE_AZURE_SPEECH_VOICE: "zh-CN-XiaoxiaoNeural",
      INKVOICE_AZURE_SPEECH_STYLE: "chat"
    });
    const service = new LocalSpeechService(config);
    expect(service.capabilities().synthesis).toEqual({
      enabled: true,
      mode: "azure",
      streaming: true
    });
  });

  it("resolves cloud and local ASR/TTS endpoints without duplicating /v1 segments", () => {
    expect(resolveTranscriptionEndpoint("https://api.groq.com/openai/v1")).toBe(
      "https://api.groq.com/openai/v1/audio/transcriptions"
    );
    expect(resolveTranscriptionEndpoint("https://api.siliconflow.cn/v1/")).toBe(
      "https://api.siliconflow.cn/v1/audio/transcriptions"
    );
    expect(resolveTranscriptionEndpoint("http://127.0.0.1:8000")).toBe(
      "http://127.0.0.1:8000/v1/audio/transcriptions"
    );
    expect(resolveTranscriptionEndpoint("https://custom.example.com/audio/transcriptions")).toBe(
      "https://custom.example.com/audio/transcriptions"
    );

    expect(resolveOpenAiSpeechEndpoint("https://api.openai.com/v1")).toBe(
      "https://api.openai.com/v1/audio/speech"
    );
    expect(resolveOpenAiSpeechEndpoint("https://proxy.example.com")).toBe(
      "https://proxy.example.com/v1/audio/speech"
    );
    expect(resolveOpenAiSpeechEndpoint("https://proxy.example.com/v1/audio/speech")).toBe(
      "https://proxy.example.com/v1/audio/speech"
    );
  });

  it("supports cloud ASR with Bearer auth and skips /health probes for remote URLs", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ text: "你好世界" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    try {
      const config = resolveLocalSpeechConfig({
        INKVOICE_ASR_BASE_URL: "https://api.groq.com/openai/v1",
        INKVOICE_ASR_API_KEY: "gsk_test_key",
        INKVOICE_ASR_MODEL: "whisper-large-v3-turbo"
      });
      const service = new LocalSpeechService(config);

      const health = await service.probeLocalServices();
      expect(health.transcription).toEqual({
        configured: true,
        running: true,
        baseUrl: "https://api.groq.com/openai/v1",
        detail: "cloud",
        isLocal: false
      });
      expect(fetchSpy).not.toHaveBeenCalled();

      const result = await service.transcribe(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), "audio/webm");
      expect(result.text).toBe("你好世界");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
      expect((init.headers as Record<string, string>)?.Authorization).toBe("Bearer gsk_test_key");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("synthesizes audio via OpenAI-compatible TTS endpoint", async () => {
    const fakeMp3 = Buffer.from([0xff, 0xf3, 0x64, 0xc4, 0x00, 0x00]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(fakeMp3, {
        status: 200,
        headers: { "content-type": "audio/mpeg" }
      })
    );
    try {
      const config = resolveLocalSpeechConfig({
        INKVOICE_TTS_PROVIDER: "openai",
        INKVOICE_OPENAI_TTS_BASE_URL: "https://api.openai.com/v1",
        INKVOICE_OPENAI_TTS_API_KEY: "sk-openai-tts",
        INKVOICE_OPENAI_TTS_MODEL: "gpt-4o-mini-tts",
        INKVOICE_OPENAI_TTS_VOICE: "nova",
        INKVOICE_OPENAI_TTS_SPEED: "1.1"
      });
      const service = new LocalSpeechService(config);
      expect(service.capabilities().synthesis).toEqual({
        enabled: true,
        mode: "openai",
        streaming: false
      });

      const audio = await service.synthesizeAudio("Hello InkVoice");
      expect(audio.contentType).toBe("audio/mpeg");
      expect(audio.audio).toEqual(fakeMp3);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://api.openai.com/v1/audio/speech");
      expect((init.headers as Record<string, string>)?.Authorization).toBe("Bearer sk-openai-tts");
      expect(JSON.parse(String(init.body))).toEqual({
        model: "gpt-4o-mini-tts",
        input: "Hello InkVoice",
        voice: "nova",
        response_format: "mp3",
        speed: 1.1
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("generates a valid Sec-MS-GEC v2 token quantized to 5-minute windows", () => {
    const t0 = Date.UTC(2026, 0, 1, 12, 1, 0);
    const t1 = Date.UTC(2026, 0, 1, 12, 4, 59);
    const t2 = Date.UTC(2026, 0, 1, 12, 5, 1);
    const tok0 = generateSecMsGecV2(t0);
    const tok1 = generateSecMsGecV2(t1);
    const tok2 = generateSecMsGecV2(t2);
    expect(tok0).toMatch(/^[0-9A-F]{16}-[0-9A-F]{64}$/);
    expect(tok0).toBe(tok1);
    expect(tok0).not.toBe(tok2);
  });

  it("extracts nested upstream error messages on 403 and merges loopback hosts into NO_PROXY", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "Forbidden" } }), {
        status: 403,
        headers: { "content-type": "application/json" }
      })
    );
    try {
      const config = resolveLocalSpeechConfig({
        INKVOICE_ASR_BASE_URL: "https://api.groq.com/openai/v1",
        INKVOICE_ASR_API_KEY: "gsk_test_key",
        INKVOICE_ASR_MODEL: "whisper-large-v3-turbo"
      });
      const service = new LocalSpeechService(config);
      await expect(service.transcribe(Buffer.from([1, 2, 3]), "audio/webm")).rejects.toThrow(
        /403.*Forbidden.*地区\/代理/
      );
    } finally {
      fetchSpy.mockRestore();
    }

    const defaultProxyCfg = resolveEnvProxyConfig({
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "internal.corp"
    });
    expect(defaultProxyCfg.enabled).toBe(false);
    expect(defaultProxyCfg.ignoredShellEnvProxy).toBe(true);

    const optInProxyCfg = resolveEnvProxyConfig({
      INKVOICE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "internal.corp"
    });
    expect(optInProxyCfg.enabled).toBe(true);
    expect(optInProxyCfg.httpsProxy).toBe("http://127.0.0.1:7890/");
    expect(optInProxyCfg.noProxy.split(",")).toEqual(
      expect.arrayContaining(["internal.corp", "localhost", "127.0.0.1", "::1"])
    );
  });
});

describe("PCM WAV packaging", () => {
  it("writes a valid mono PCM16 header and drops incomplete samples", () => {
    const wav = pcm16ToWav(Buffer.from([1, 2, 3, 4, 5]), 22_050);

    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt16LE(20)).toBe(1);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(22_050);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(4);
    expect([...wav.subarray(44)]).toEqual([1, 2, 3, 4]);
  });
});

describe("MiniMax audio decoding", () => {
  it("decodes a successful hex-encoded WAV response", () => {
    const wav = pcm16ToWav(Buffer.from([1, 2, 3, 4]), 32_000);
    const decoded = decodeMiniMaxAudio(
      {
        data: { audio: wav.toString("hex"), status: 2 },
        base_resp: { status_code: 0, status_msg: "success" }
      },
      1024
    );

    expect(decoded).toEqual(wav);
  });

  it("surfaces MiniMax application errors returned with HTTP 200", () => {
    expect(() =>
      decodeMiniMaxAudio(
        {
          data: null,
          base_resp: { status_code: 1004, status_msg: "authentication failed" }
        },
        1024
      )
    ).toThrow("MiniMax request failed (1004): authentication failed");
  });

  it("streams MiniMax SSE PCM chunks and skips duplicated final status=2 payload", async () => {
    const chunk1 = Buffer.from([1, 2, 3, 4]);
    const chunk2 = Buffer.from([5, 6, 7, 8]);
    const fullDup = Buffer.concat([chunk1, chunk2]);
    const sseText = [
      `data: ${JSON.stringify({ data: { audio: chunk1.toString("hex"), status: 1 }, base_resp: { status_code: 0 } })}`,
      `data: ${JSON.stringify({ data: { audio: chunk2.toString("hex"), status: 1 }, base_resp: { status_code: 0 } })}`,
      `data: ${JSON.stringify({ data: { audio: fullDup.toString("hex"), status: 2 }, base_resp: { status_code: 0 } })}`,
      ""
    ].join("\n\n");

    const encoder = new TextEncoder();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sseText));
        controller.close();
      }
    });

    const pcmStream = createMiniMaxSsePcmStream(source, 1024);
    const reader = pcmStream.getReader();
    const out: Buffer[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) out.push(Buffer.from(value));
    }
    expect(Buffer.concat(out)).toEqual(fullDup);
  });
});
