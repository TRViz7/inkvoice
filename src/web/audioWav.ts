const TARGET_SAMPLE_RATE = 16_000;

export function encodeMonoPcm16Wav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const byteLength = samples.length * 2;
  const buffer = new ArrayBuffer(44 + byteLength);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + byteLength, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // AudioFormat = PCM
  view.setUint16(22, 1, true); // NumChannels = 1 (mono)
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // ByteRate
  view.setUint16(32, 2, true); // BlockAlign
  view.setUint16(34, 16, true); // BitsPerSample
  writeAscii(view, 36, "data");
  view.setUint32(40, byteLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(offset, clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767), true);
    offset += 2;
  }
  return buffer;
}

function writeAscii(view: DataView, offset: number, text: string) {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

export async function encodeAudioBlobToWav16k(blob: Blob): Promise<Blob> {
  if (blob.type.toLowerCase().includes("wav")) return blob;
  if (typeof AudioContext === "undefined") return blob;

  let decodeContext: AudioContext | null = null;
  try {
    const rawBuffer = await blob.arrayBuffer();
    if (!rawBuffer.byteLength) return blob;

    decodeContext = new AudioContext();
    const decoded = await decodeContext.decodeAudioData(rawBuffer.slice(0));
    if (!decoded.length) return blob;

    if (decoded.sampleRate === TARGET_SAMPLE_RATE && decoded.numberOfChannels === 1) {
      const wav = encodeMonoPcm16Wav(decoded.getChannelData(0), TARGET_SAMPLE_RATE);
      return new Blob([wav], { type: "audio/wav" });
    }

    if (typeof OfflineAudioContext !== "undefined") {
      const targetFrames = Math.max(1, Math.ceil(decoded.duration * TARGET_SAMPLE_RATE));
      const offline = new OfflineAudioContext(1, targetFrames, TARGET_SAMPLE_RATE);
      const source = offline.createBufferSource();
      source.buffer = decoded;
      source.connect(offline.destination);
      source.start(0);
      const rendered = await offline.startRendering();
      const wav = encodeMonoPcm16Wav(rendered.getChannelData(0), TARGET_SAMPLE_RATE);
      return new Blob([wav], { type: "audio/wav" });
    }

    // Fallback: mix down to mono at native sample rate (sherpa-onnx resamples natively).
    const channels = decoded.numberOfChannels;
    const mixed = new Float32Array(decoded.length);
    for (let ch = 0; ch < channels; ch += 1) {
      const data = decoded.getChannelData(ch);
      for (let i = 0; i < decoded.length; i += 1) {
        mixed[i] += (data[i] ?? 0) / channels;
      }
    }
    const wav = encodeMonoPcm16Wav(mixed, decoded.sampleRate);
    return new Blob([wav], { type: "audio/wav" });
  } catch {
    return blob;
  } finally {
    void decodeContext?.close().catch(() => undefined);
  }
}
