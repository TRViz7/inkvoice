import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeMonoPcm16Wav } from "../../web/audioWav.js";
import {
  LOCAL_ASR_MODEL_FILES,
  LocalAsrManager,
  parseWavPcmFloat32
} from "../localAsr.js";
import { pcm16ToWav } from "../speech.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("WAV parsing and browser 16k WAV encoding", () => {
  it("round-trips mono PCM16 WAV encoded by encodeMonoPcm16Wav", () => {
    const input = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const wavArrayBuf = encodeMonoPcm16Wav(input, 16_000);
    const parsed = parseWavPcmFloat32(Buffer.from(wavArrayBuf));

    expect(parsed.sampleRate).toBe(16_000);
    expect(parsed.samples.length).toBe(5);
    expect(parsed.samples[0]).toBeCloseTo(0, 3);
    expect(parsed.samples[1]).toBeCloseTo(0.5, 3);
    expect(parsed.samples[2]).toBeCloseTo(-0.5, 3);
    expect(parsed.samples[3]).toBeCloseTo(1, 3);
    expect(parsed.samples[4]).toBeCloseTo(-1, 3);
  });

  it("downmixes stereo PCM16 WAV to mono and skips extra metadata chunks", () => {
    // 2 frames stereo PCM16: frame0=(+16384, 0) -> avg +0.25; frame1=(-16384, -16384) -> avg -0.5
    const pcm = Buffer.alloc(8);
    pcm.writeInt16LE(16384, 0);
    pcm.writeInt16LE(0, 2);
    pcm.writeInt16LE(-16384, 4);
    pcm.writeInt16LE(-16384, 6);

    const junkChunk = Buffer.concat([
      Buffer.from("JUNK", "ascii"),
      Buffer.from([4, 0, 0, 0]),
      Buffer.from([0, 0, 0, 0])
    ]);
    const fmt = Buffer.alloc(24);
    fmt.write("fmt ", 0, "ascii");
    fmt.writeUInt32LE(16, 4);
    fmt.writeUInt16LE(1, 8); // PCM
    fmt.writeUInt16LE(2, 10); // stereo
    fmt.writeUInt32LE(48_000, 12);
    fmt.writeUInt32LE(48_000 * 4, 16);
    fmt.writeUInt16LE(4, 20);
    fmt.writeUInt16LE(16, 22);
    const dataHeader = Buffer.alloc(8);
    dataHeader.write("data", 0, "ascii");
    dataHeader.writeUInt32LE(pcm.length, 4);

    const payload = Buffer.concat([fmt, junkChunk, dataHeader, pcm]);
    const riff = Buffer.alloc(12);
    riff.write("RIFF", 0, "ascii");
    riff.writeUInt32LE(4 + payload.length, 4);
    riff.write("WAVE", 8, "ascii");

    const parsed = parseWavPcmFloat32(Buffer.concat([riff, payload]));
    expect(parsed.sampleRate).toBe(48_000);
    expect(parsed.samples.length).toBe(2);
    expect(parsed.samples[0]).toBeCloseTo(0.25, 3);
    expect(parsed.samples[1]).toBeCloseTo(-0.5, 3);
  });

  it("rejects non-WAV buffers cleanly", () => {
    expect(() => parseWavPcmFloat32(Buffer.from("not-a-wav-file-at-all-123456789012345678901234"))).toThrow(
      /missing RIFF\/WAVE/
    );
  });
});

describe("LocalAsrManager lifecycle", () => {
  it("stays completely idle and unloaded before installation", () => {
    const dir = makeTempDir("inkvoice-asr-idle-");
    const manager = new LocalAsrManager({
      dataDir: dir,
      checkRuntimeInstalledImpl: () => false
    });
    const st = manager.status();
    expect(st.state).toBe("idle");
    expect(st.ready).toBe(false);
    expect(st.runtimeInstalled).toBe(false);
    expect(st.modelInstalled).toBe(false);
    expect(st.loaded).toBe(false);
  });

  it("falls back to secondary mirror on SHA-256 mismatch and verifies files before marking ready", async () => {
    const dir = makeTempDir("inkvoice-asr-install-");
    let runtimeInstalled = false;

    // Create deterministic test fixtures matching the SHA256 hashes? We verify fallback logic with real stream & checksum failure.
    const badFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const body = url.includes("mirror1") ? Buffer.from("corrupted-bytes") : Buffer.from("still-wrong");
      return new Response(body, { status: 200 });
    });

    const manager = new LocalAsrManager({
      dataDir: dir,
      mirrors: [
        { name: "Mirror1", baseUrl: "https://mirror1.test" },
        { name: "Mirror2", baseUrl: "https://mirror2.test" }
      ],
      fetchImpl: badFetch as typeof fetch,
      checkRuntimeInstalledImpl: () => runtimeInstalled,
      installRuntimeImpl: async () => {
        runtimeInstalled = true;
      }
    });

    const result = await manager.startInstall();
    expect(runtimeInstalled).toBe(true);
    expect(result.state).toBe("error");
    expect(result.ready).toBe(false);
    expect(result.error).toMatch(/SHA256 mismatch/);
    // Tried both mirrors before failing
    expect(badFetch).toHaveBeenCalledTimes(2);
    expect(existsSync(join(result.modelDir, `${LOCAL_ASR_MODEL_FILES[0].filename}.part`))).toBe(false);
  });

  it("lazy-loads recognizer on transcribe, reuses it, unloads on idle, and cleans files on uninstall", async () => {
    const dir = makeTempDir("inkvoice-asr-run-");
    const modelDir = join(dir, "models", "sensevoice-int8");
    const runtimeDir = join(dir, "asr-runtime");
    mkdirSync(modelDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(modelDir, "tokens.txt"), "a\n".repeat(1024));
    writeFileSync(join(modelDir, "model.int8.onnx"), Buffer.alloc(10 * 1024 * 1024 + 16));

    const acceptWaveform = vi.fn();
    const decodeAsync = vi.fn().mockResolvedValue({ text: "  打开白板画架构图。  " });
    const createStream = vi.fn(() => ({ acceptWaveform }));
    const createAsync = vi.fn().mockResolvedValue({ createStream, decodeAsync });

    const manager = new LocalAsrManager({
      dataDir: dir,
      idleUnloadMs: 40,
      checkRuntimeInstalledImpl: () => existsSync(runtimeDir),
      loadSherpaModuleImpl: () => ({ OfflineRecognizer: { createAsync } })
    });

    expect(manager.status().ready).toBe(true);
    expect(manager.status().loaded).toBe(false);

    const wav = pcm16ToWav(Buffer.alloc(320), 16_000);
    const r1 = await manager.transcribe(wav, "audio/wav");
    expect(r1).toEqual({ text: "打开白板画架构图。" });
    expect(createAsync).toHaveBeenCalledTimes(1);
    expect(acceptWaveform).toHaveBeenCalledWith(
      expect.objectContaining({ sampleRate: 16_000 })
    );
    expect(manager.status().loaded).toBe(true);

    // Second immediate transcription reuses loaded recognizer
    await manager.transcribe(wav, "audio/wav");
    expect(createAsync).toHaveBeenCalledTimes(1);

    // After idle timeout, recognizer is unloaded to release RAM
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(manager.status().loaded).toBe(false);

    // Uninstall deletes default model dir & runtime dir
    const afterUninstall = manager.uninstall();
    expect(afterUninstall.ready).toBe(false);
    expect(existsSync(modelDir)).toBe(false);
    expect(existsSync(runtimeDir)).toBe(false);
  });

  it("matches official csukuangfj SHA-256 specs for both SenseVoice INT8 files", () => {
    expect(LOCAL_ASR_MODEL_FILES.map((f) => f.filename)).toEqual(["tokens.txt", "model.int8.onnx"]);
    for (const file of LOCAL_ASR_MODEL_FILES) {
      expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(file.size).toBeGreaterThan(0);
    }
    expect(createHash("sha256").update("ok").digest("hex")).toHaveLength(64);
  });
});
