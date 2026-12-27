export type SpeechAsrProvider = "off" | "local" | "remote";

export type LocalAsrDownloadState =
  | "idle"
  | "installing_runtime"
  | "downloading_model"
  | "verifying"
  | "ready"
  | "error";

export interface LocalAsrStatus {
  state: LocalAsrDownloadState;
  runtimeInstalled: boolean;
  modelInstalled: boolean;
  ready: boolean;
  loaded: boolean;
  modelDir: string;
  modelName: string;
  totalBytes: number;
  downloadedBytes: number;
  percent: number;
  currentStep: string | null;
  source: string | null;
  error: string | null;
}

export interface SpeechCapabilities {
  transcription: {
    enabled: boolean;
    provider?: SpeechAsrProvider;
    model: string | null;
    prefersWav?: boolean;
  };
  synthesis: {
    enabled: boolean;
    mode: "sft" | "zero_shot" | "kittentts" | "minimax" | "edgetts" | "openai" | "sherpaonnx" | "azure" | null;
    streaming?: boolean;
  };
}

export interface SpeechLocalServiceHealth {
  configured: boolean;
  running: boolean;
  baseUrl: string | null;
  detail: string | null;
  isLocal?: boolean;
}

export interface SpeechServicesHealth {
  transcription: SpeechLocalServiceHealth;
  sherpaonnx: SpeechLocalServiceHealth;
  cosyvoice: SpeechLocalServiceHealth;
  kittentts: SpeechLocalServiceHealth;
}

export type SpeechTtsProvider =
  | "off"
  | "edgetts"
  | "openai"
  | "azure"
  | "sherpaonnx"
  | "cosyvoice"
  | "kittentts"
  | "minimax";
export type SpeechCosyVoiceMode = "sft" | "zero_shot";
export type SpeechSherpaModel = "kokoro" | "matcha" | "vits";

export interface SpeechTranscriptionSettings {
  provider?: SpeechAsrProvider;
  baseUrl: string | null;
  apiKey?: string | null;
  model: string;
  timeoutMs: number;
  localModelDir?: string | null;
}

export interface SpeechOpenAiTtsSettings {
  baseUrl: string;
  apiKey: string | null;
  model: string;
  voice: string;
  speed: number;
}

export interface SpeechCosyVoiceSettings {
  baseUrl: string | null;
  mode: SpeechCosyVoiceMode;
  speaker: string;
  sampleRate: number;
  promptWavPath: string | null;
  promptText: string;
}

export interface SpeechMiniMaxSettings {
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
}

export interface SpeechKittenTtsSettings {
  baseUrl: string | null;
  speaker: string;
  sampleRate: number;
  backend: "pytorch" | "vllm";
}

export interface SpeechEdgeTtsSettings {
  voice: string;
  rate: string;
  pitch: string;
  volume: string;
  proxy: string | null;
}

export interface SpeechAzureSettings {
  endpoint: string;
  apiKey: string | null;
  voice: string;
  style: string;
  rate: string;
  pitch: string;
  volume: string;
}

export interface SpeechSherpaOnnxSettings {
  baseUrl: string | null;
  model: SpeechSherpaModel;
  speakerId: number;
  speed: number;
  sampleRate: number;
}

export interface SpeechSynthesisSettings {
  provider: SpeechTtsProvider;
  timeoutMs: number;
  maxResponseBytes: number;
  edgetts: SpeechEdgeTtsSettings;
  openai?: SpeechOpenAiTtsSettings;
  azure: SpeechAzureSettings;
  sherpaonnx: SpeechSherpaOnnxSettings;
  cosyvoice: SpeechCosyVoiceSettings;
  kittentts: SpeechKittenTtsSettings;
  minimax: SpeechMiniMaxSettings;
}

export interface SpeechSettings {
  autoSpeak: boolean;
  wakeWords: string[];
  endConversationWords: string[];
  longFormTriggerWords: string[];
  longFormFinishWords: string[];
  transcription: SpeechTranscriptionSettings;
  synthesis: SpeechSynthesisSettings;
}

export interface SpeechTranscriptionResult {
  text: string;
}
