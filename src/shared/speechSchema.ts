import { z } from "zod";

export const speechSynthesisSchema = z.object({
  text: z.string().trim().min(1).max(1200)
});

export const speechTranscriptionSettingsSchema = z.object({
  provider: z.enum(["off", "local", "remote"]).optional(),
  baseUrl: z.string().trim().nullable(),
  apiKey: z.string().trim().nullable().optional(),
  model: z.string().trim().min(1).max(120),
  timeoutMs: z.number().int().min(1_000).max(600_000),
  localModelDir: z.string().trim().max(500).nullable().optional()
});

export const speechOpenAiTtsSettingsSchema = z.object({
  baseUrl: z.string().trim().max(500),
  apiKey: z.string().trim().nullable(),
  model: z.string().trim().min(1).max(120),
  voice: z.string().trim().min(1).max(120),
  speed: z.number().min(0.25).max(4)
});

export const speechCosyVoiceSettingsSchema = z.object({
  baseUrl: z.string().trim().nullable(),
  mode: z.enum(["sft", "zero_shot"]),
  speaker: z.string().trim().min(1).max(120),
  sampleRate: z.number().int().positive().max(192_000),
  promptWavPath: z.string().trim().nullable(),
  promptText: z.string().max(2_000)
});

export const speechMiniMaxSettingsSchema = z.object({
  endpoint: z.string().trim().min(1).max(500),
  apiKey: z.string().trim().nullable(),
  groupId: z.string().trim().nullable(),
  model: z.string().trim().min(1).max(120),
  voiceId: z.string().trim().min(1).max(160),
  speed: z.number().min(0.5).max(2),
  volume: z.number().min(0.01).max(10),
  pitch: z.number().int().min(-12).max(12),
  languageBoost: z.string().trim().min(1).max(80),
  sampleRate: z.number().int().positive().max(192_000)
});

export const speechKittenTtsSettingsSchema = z.object({
  baseUrl: z.string().trim().nullable(),
  speaker: z.string().trim().min(1).max(120),
  sampleRate: z.number().int().positive().max(192_000),
  backend: z.enum(["pytorch", "vllm"])
});

export const speechEdgeTtsSettingsSchema = z.object({
  voice: z.string().trim().min(1).max(160),
  rate: z.string().trim().regex(/^[+-]\d{1,3}%$/, "Rate must look like +0%, +15%, or -10%."),
  pitch: z.string().trim().regex(/^[+-]\d{1,3}Hz$/, "Pitch must look like +0Hz, +2Hz, or -2Hz."),
  volume: z.string().trim().regex(/^[+-]\d{1,3}%$/, "Volume must look like +0%, +10%, or -10%."),
  proxy: z.string().trim().nullable()
});

export const speechAzureSettingsSchema = z.object({
  endpoint: z.string().trim().max(500),
  apiKey: z.string().trim().nullable(),
  voice: z.string().trim().min(1).max(160),
  style: z.string().trim().max(60),
  rate: z.string().trim().regex(/^[+-]\d{1,3}%$/, "Rate must look like +0%, +15%, or -10%."),
  pitch: z.string().trim().regex(/^[+-]\d{1,3}Hz$/, "Pitch must look like +0Hz, +2Hz, or -2Hz."),
  volume: z.string().trim().regex(/^[+-]\d{1,3}%$/, "Volume must look like +0%, +10%, or -10%.")
});

export const speechSherpaOnnxSettingsSchema = z.object({
  baseUrl: z.string().trim().nullable(),
  model: z.enum(["kokoro", "matcha", "vits"]),
  speakerId: z.number().int().min(0).max(512),
  speed: z.number().min(0.5).max(2),
  sampleRate: z.number().int().positive().max(192_000)
});

export const updateSpeechSettingsSchema = z.object({
  autoSpeak: z.boolean(),
  wakeWords: z.array(z.string().trim().min(1).max(64)).min(1).max(12),
  endConversationWords: z.array(z.string().trim().min(1).max(64)).min(1).max(12),
  longFormTriggerWords: z.array(z.string().trim().min(1).max(64)).min(1).max(12),
  longFormFinishWords: z.array(z.string().trim().min(1).max(64)).min(1).max(12),
  transcription: speechTranscriptionSettingsSchema,
  synthesis: z.object({
    provider: z.enum(["off", "edgetts", "openai", "azure", "sherpaonnx", "cosyvoice", "kittentts", "minimax"]),
    timeoutMs: z.number().int().min(1_000).max(600_000),
    maxResponseBytes: z.number().int().positive().max(200 * 1024 * 1024),
    edgetts: speechEdgeTtsSettingsSchema,
    openai: speechOpenAiTtsSettingsSchema.optional(),
    azure: speechAzureSettingsSchema.optional(),
    sherpaonnx: speechSherpaOnnxSettingsSchema.optional(),
    cosyvoice: speechCosyVoiceSettingsSchema,
    kittentts: speechKittenTtsSettingsSchema,
    minimax: speechMiniMaxSettingsSchema
  })
});
