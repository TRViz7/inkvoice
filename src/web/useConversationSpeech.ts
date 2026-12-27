import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { ConversationMessage, SpeechCapabilities, SpeechSynthesisSettings } from "../shared/types.js";
import type { InkPlaybackProgress } from "./voiceSkins/types.js";
import { getInkVoiceApi, type InkVoiceSpeechApi } from "./sdkApi.js";
import { createSpeechTabArbiter, type SpeechTabArbiter } from "./speechTabArbiter.js";
import { speakableTextFromMessage, takeCompletedSpeechText, wantsFullSpeech } from "./speechText.js";
import { useVoiceWake } from "./useVoiceWake.js";
import { shouldSuppressDuplicateAskUserSpeech, type VoiceProactiveNotification } from "./voiceNotifications.js";
import { VoiceTurn, draftDecision, draftDiscard, draftFinish, joinVoiceSegments, type DraftMode, type TurnPolicy } from "./voiceTurn.js";
import {
  classifyInterruption,
  evaluateAcousticFrame,
  PlaybackSpeechGate,
  type InterruptionMode
} from "./voiceInterruption.js";
import {
  CandidateSubmissionGuard,
  correctVoiceTranscript,
  createVoiceCandidate,
  isEmptyOrSilentRecognition,
  readPttSubmitMode,
  storePttSubmitMode,
  type PttSubmitMode,
  type VoiceCandidate
} from "./voiceCandidate.js";

const AUTO_SPEAK_STORAGE_KEY = "inkvoice:auto-speak";
const MAX_RECORDING_DURATION_MS = 120_000;
const VOICE_START_HOLD_MS = 100;
const VOICE_END_SILENCE_MS = 550;
const VOICE_LEVEL_THRESHOLD = 0.025;
const DEFAULT_END_CONVERSATION_WORD = "结束对话";
const DEFAULT_LONG_FORM_TRIGGER_WORD = "让我想一下";
const DEFAULT_LONG_FORM_FINISH_WORD = "我说完了";
const THINKING_PHRASES = ["让我想想", "我想想", "我再想一下", "我想一下", "我考虑一下", "先听我说", "我还没说完", "先别回答", "等我说完", "let me think", "hear me out", "i'm not done"];

export function thinkingTrigger(text: string, configured: string[]) {
  const phrases = THINKING_PHRASES.filter(phrase => {
    const range = normalizedPhraseRange(text, phrase);
    return range && !/(?:帮|替|请|给|让|为)\s*$/.test(text.slice(0, range.start));
  });
  return stripVoicePhrases(text, [...configured, ...phrases]);
}
const WAKE_ACKNOWLEDGEMENT = "我在，请说。";
const WAKE_AUDIO_CACHE = "inkvoice-wake-audio-v1";

const PREFETCH_CONCURRENCY = 3;
const SILENCE_THRESHOLD = 0.003;
const LEAD_SILENCE_KEEP_SEC = 0.012;
const TAIL_SILENCE_KEEP_SEC = 0.024;
const FADE_IN_SEC = 0.005;
const FADE_OUT_SEC = 0.007;

export const SPEECH_STREAM_CONFIG = {
  /** Initial jitter buffer before starting playback on an empty/low timeline (160ms). */
  initialBufferSec: 0.16,
  /** Fixed coalescing granularity for AudioBufferSourceNode chunks (80ms). */
  chunkDurationSec: 0.08,
  /** Recovery jitter buffer accumulated after a playback underrun before resuming (160ms). */
  recoveryBufferSec: 0.16,
  /** Minimum hardware lookahead when starting from an idle/underrun timeline (15ms). */
  scheduleLeadSec: 0.015,
  /** Safety window before a scheduled end time where we treat playback as entering underrun (12ms). */
  underrunGuardSec: 0.012,
  /** Leading digital silence kept right before first active sample (8ms). */
  leadingSilenceKeepSec: 0.008,
  /** Smooth onset fade-in on stream start (5ms). */
  fadeInSec: 0.005,
  /** Smooth onset fade-in when resuming after an underrun (6ms). */
  recoveryFadeInSec: 0.006,
  /** Tail fade-out / preventive underrun fade-out duration (6ms). */
  fadeOutSec: 0.006,
  /** Stream next unprefetched segment when remaining timeline headroom is below this threshold (600ms). */
  streamFallbackAheadSec: 0.6
} as const;

export type SpeechStreamScheduleOptions = {
  initialBufferSec?: number;
  chunkDurationSec?: number;
  recoveryBufferSec?: number;
  scheduleLeadSec?: number;
  underrunGuardSec?: number;
  leadingSilenceKeepSec?: number;
  fadeInSec?: number;
  recoveryFadeInSec?: number;
  fadeOutSec?: number;
};

type QueuedSpeech = {
  text: string;
  cacheKey?: string;
};

function applyCosineFadeIn(samples: Float32Array, fadeSamples: number) {
  const count = Math.min(fadeSamples, samples.length);
  if (count <= 0) return;
  if (count === 1) {
    samples[0] = 0;
    return;
  }
  for (let i = 0; i < count; i += 1) {
    samples[i] *= 0.5 * (1 - Math.cos((Math.PI * i) / count));
  }
}

function applyCosineFadeOut(samples: Float32Array, fadeSamples: number) {
  const count = Math.min(fadeSamples, samples.length);
  if (count <= 0) return;
  if (count === 1) {
    samples[samples.length - 1] = 0;
    return;
  }
  const lastIndex = samples.length - 1;
  for (let i = 0; i < count; i += 1) {
    samples[lastIndex - i] *= 0.5 * (1 - Math.cos((Math.PI * i) / count));
  }
}

class PcmSampleQueue {
  private chunks: Float32Array[] = [];
  private headOffset = 0;
  private totalSamples = 0;

  get length() {
    return this.totalSamples;
  }

  push(chunk: Float32Array) {
    if (!chunk.length) return;
    this.chunks.push(chunk);
    this.totalSamples += chunk.length;
  }

  shift(count: number): Float32Array {
    const take = Math.min(Math.max(0, count), this.totalSamples);
    const out = new Float32Array(take);
    let written = 0;
    while (written < take && this.chunks.length > 0) {
      const head = this.chunks[0];
      const available = head.length - this.headOffset;
      const copyCount = Math.min(available, take - written);
      out.set(head.subarray(this.headOffset, this.headOffset + copyCount), written);
      written += copyCount;
      this.headOffset += copyCount;
      if (this.headOffset >= head.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    this.totalSamples -= written;
    return out;
  }

  clear() {
    this.chunks = [];
    this.headOffset = 0;
    this.totalSamples = 0;
  }
}

export function cleanupScheduledAudioResources(
  activeSources: Set<AudioBufferSourceNode>,
  activeGains: Set<GainNode>,
  captionTimers: Set<number>,
  clearTimer: (timer: number) => void = (timer) => window.clearTimeout(timer)
) {
  for (const timer of captionTimers) {
    clearTimer(timer);
  }
  captionTimers.clear();
  for (const source of activeSources) {
    try {
      source.onended = null;
      source.stop();
    } catch {
      // The source may already have completed naturally.
    }
    try {
      source.disconnect();
    } catch {
      // Ignore disconnect errors on already-detached nodes.
    }
  }
  activeSources.clear();
  for (const gain of activeGains) {
    try {
      gain.gain?.cancelScheduledValues?.(0);
    } catch {
      // Ignore WebAudio automation cleanup errors.
    }
    try {
      gain.disconnect();
    } catch {
      // Ignore disconnect errors on already-detached nodes.
    }
  }
  activeGains.clear();
}

function trimAndSmoothAudioBuffer(context: AudioContext, buffer: AudioBuffer): AudioBuffer {
  const channels = buffer.numberOfChannels;
  const length = buffer.length;
  const sampleRate = buffer.sampleRate;
  if (channels <= 0 || length <= 0 || sampleRate <= 0) return buffer;

  const primary = buffer.getChannelData(0);
  let firstActive = -1;
  for (let i = 0; i < length; i += 1) {
    if (Math.abs(primary[i]) > SILENCE_THRESHOLD) {
      firstActive = i;
      break;
    }
  }
  if (firstActive === -1) return buffer;

  let lastActive = firstActive;
  for (let i = length - 1; i >= firstActive; i -= 1) {
    if (Math.abs(primary[i]) > SILENCE_THRESHOLD) {
      lastActive = i;
      break;
    }
  }

  const leadPad = Math.round(sampleRate * LEAD_SILENCE_KEEP_SEC);
  const tailPad = Math.round(sampleRate * TAIL_SILENCE_KEEP_SEC);
  const start = Math.max(0, firstActive - leadPad);
  const end = Math.min(length, lastActive + 1 + tailPad);
  const outLength = end - start;
  if (outLength <= 0) return buffer;

  const trimmed = context.createBuffer(channels, outLength, sampleRate);
  const fadeInSamples = Math.min(Math.round(sampleRate * FADE_IN_SEC), Math.floor(outLength / 4));
  const fadeOutSamples = Math.min(Math.round(sampleRate * FADE_OUT_SEC), Math.floor(outLength / 4));

  for (let ch = 0; ch < channels; ch += 1) {
    const src = buffer.getChannelData(ch);
    const dst = trimmed.getChannelData(ch);
    dst.set(src.subarray(start, end));
    for (let i = 0; i < fadeInSamples; i += 1) {
      dst[i] *= i / fadeInSamples;
    }
    for (let i = 0; i < fadeOutSamples; i += 1) {
      dst[outLength - 1 - i] *= i / fadeOutSamples;
    }
  }
  return trimmed;
}

export function scheduleAudioBufferOnTimeline(
  context: AudioContext,
  buffer: AudioBuffer,
  destination: AudioNode | null,
  activeSources: Set<AudioBufferSourceNode>,
  timelineRef: { current: number },
  scheduleLeadSec: number = SPEECH_STREAM_CONFIG.scheduleLeadSec,
  onEnded?: () => void
): { startTime: number; endTime: number; source: AudioBufferSourceNode } {
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(destination ?? context.destination);
  const startTime = Math.max(timelineRef.current, context.currentTime + scheduleLeadSec);
  const endTime = startTime + buffer.duration;
  activeSources.add(source);
  source.onended = () => {
    activeSources.delete(source);
    try {
      source.disconnect();
    } catch {
      // Ignore disconnect errors on already-detached nodes.
    }
    onEnded?.();
  };
  source.start(startTime);
  timelineRef.current = endTime;
  return { startTime, endTime, source };
}

export async function scheduleSpeechStreamOnTimeline(
  apiClient: {
    synthesizeSpeechStream: (
      text: string,
      signal?: AbortSignal
    ) => Promise<{ body: ReadableStream<Uint8Array>; sampleRate: number }>;
  },
  text: string,
  context: AudioContext,
  analyser: AnalyserNode | null,
  signal: AbortSignal,
  activeSources: Set<AudioBufferSourceNode>,
  timelineRef: { current: number },
  onFirstScheduled?: (startTime: number) => void,
  activeGains?: Set<GainNode>,
  options?: SpeechStreamScheduleOptions
): Promise<boolean> {
  const initialBufferSec = options?.initialBufferSec ?? SPEECH_STREAM_CONFIG.initialBufferSec;
  const chunkDurationSec = options?.chunkDurationSec ?? SPEECH_STREAM_CONFIG.chunkDurationSec;
  const recoveryBufferSec = options?.recoveryBufferSec ?? SPEECH_STREAM_CONFIG.recoveryBufferSec;
  const scheduleLeadSec = options?.scheduleLeadSec ?? SPEECH_STREAM_CONFIG.scheduleLeadSec;
  const underrunGuardSec = options?.underrunGuardSec ?? SPEECH_STREAM_CONFIG.underrunGuardSec;
  const leadingSilenceKeepSec = options?.leadingSilenceKeepSec ?? SPEECH_STREAM_CONFIG.leadingSilenceKeepSec;
  const fadeInSec = options?.fadeInSec ?? SPEECH_STREAM_CONFIG.fadeInSec;
  const recoveryFadeInSec = options?.recoveryFadeInSec ?? SPEECH_STREAM_CONFIG.recoveryFadeInSec;
  const fadeOutSec = options?.fadeOutSec ?? SPEECH_STREAM_CONFIG.fadeOutSec;

  const stream = await apiClient.synthesizeSpeechStream(text, signal);
  if (signal.aborted) {
    void stream.body.cancel().catch(() => undefined);
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  const reader = stream.body.getReader();
  const sampleRate = stream.sampleRate > 0 ? stream.sampleRate : 24_000;
  const chunkSamples = Math.max(1, Math.round(sampleRate * chunkDurationSec));
  const recoverySamples = Math.max(chunkSamples, Math.round(sampleRate * recoveryBufferSec));
  const fadeInSamples = Math.max(0, Math.round(sampleRate * fadeInSec));
  const recoveryFadeInSamples = Math.max(0, Math.round(sampleRate * recoveryFadeInSec));
  const fadeOutSamples = Math.max(0, Math.round(sampleRate * fadeOutSec));

  const pendingQueue = new PcmSampleQueue();
  let carryByte: number | null = null;
  let scheduledAny = false;
  let leadingTrimDone = false;
  let recovering = false;
  let streamCompleted = false;
  let streamSourcesInFlight = 0;
  let armedFadeOutStart: number | null = null;
  let streamGain: GainNode | null = null;

  const detachStreamGainIfDone = () => {
    if (!streamGain || !streamCompleted || streamSourcesInFlight > 0) return;
    const gain = streamGain;
    streamGain = null;
    activeGains?.delete(gain);
    try {
      gain.disconnect();
    } catch {
      // Ignore disconnect errors on already-detached nodes.
    }
  };

  const ensureStreamGain = (): GainNode | null => {
    if (streamGain) return streamGain;
    if (typeof context.createGain !== "function") return null;
    const gain = context.createGain();
    if (gain.gain && typeof gain.gain.setValueAtTime === "function") {
      gain.gain.setValueAtTime(1, context.currentTime);
    } else if (gain.gain) {
      gain.gain.value = 1;
    }
    gain.connect(analyser ?? context.destination);
    streamGain = gain;
    activeGains?.add(gain);
    return gain;
  };

  const isTimelineUnderrun = () => {
    if (!scheduledAny) return false;
    if (timelineRef.current <= context.currentTime + underrunGuardSec) return true;
    if (armedFadeOutStart !== null && context.currentTime >= armedFadeOutStart - Math.min(0.004, underrunGuardSec * 0.5)) {
      return true;
    }
    return false;
  };

  const flushPending = (isFinal: boolean) => {
    if (signal.aborted || pendingQueue.length <= 0) return;

    const underrunNow = recovering || isTimelineUnderrun();
    if (underrunNow && !isFinal) {
      recovering = true;
      if (pendingQueue.length < recoverySamples) return;
    }

    if (!scheduledAny && !isFinal) {
      const fullChunkCount = Math.floor(pendingQueue.length / chunkSamples);
      if (fullChunkCount <= 0) return;
      const bufferedAheadSec = Math.max(0, timelineRef.current - context.currentTime);
      const flushableDurationSec = (fullChunkCount * chunkSamples) / sampleRate;
      if (bufferedAheadSec + flushableDurationSec < initialBufferSec) return;
    }

    const chunksToSchedule: Float32Array[] = [];
    while (pendingQueue.length >= chunkSamples) {
      chunksToSchedule.push(pendingQueue.shift(chunkSamples));
    }
    if (isFinal && pendingQueue.length > 0) {
      chunksToSchedule.push(pendingQueue.shift(pendingQueue.length));
    }
    if (!chunksToSchedule.length) return;

    const gain = ensureStreamGain();
    const targetNode: AudioNode | null = gain ?? analyser;
    const isRecoveryResume = scheduledAny && underrunNow;

    if (gain && armedFadeOutStart !== null && !isRecoveryResume) {
      gain.gain?.cancelScheduledValues?.(armedFadeOutStart);
      gain.gain?.setValueAtTime?.(1, armedFadeOutStart);
      armedFadeOutStart = null;
    }

    let lastEndTime = timelineRef.current;
    let firstStartTimeInBatch: number | null = null;

    for (let index = 0; index < chunksToSchedule.length; index += 1) {
      const samples = chunksToSchedule[index];
      const isStreamHead = !scheduledAny && index === 0;
      const isRecoveryHead = isRecoveryResume && index === 0;
      const isStreamTail = isFinal && index === chunksToSchedule.length - 1;

      if (isStreamHead) {
        const cap = isStreamTail ? Math.floor(samples.length / 3) : Math.floor(samples.length / 2);
        applyCosineFadeIn(samples, Math.min(fadeInSamples, Math.max(1, cap)));
      } else if (isRecoveryHead) {
        const cap = isStreamTail ? Math.floor(samples.length / 3) : Math.floor(samples.length / 2);
        applyCosineFadeIn(samples, Math.min(recoveryFadeInSamples, Math.max(1, cap)));
      }

      if (isStreamTail) {
        const cap = isStreamHead || isRecoveryHead ? Math.floor(samples.length / 3) : Math.floor(samples.length / 2);
        applyCosineFadeOut(samples, Math.min(fadeOutSamples, Math.max(1, cap)));
      }

      const buffer = context.createBuffer(1, samples.length, sampleRate);
      buffer.getChannelData(0).set(samples);

      if (isRecoveryHead && gain) {
        const resumeAt = Math.max(timelineRef.current, context.currentTime + scheduleLeadSec);
        gain.gain?.setValueAtTime?.(1, resumeAt);
        armedFadeOutStart = null;
      }

      streamSourcesInFlight += 1;
      const { startTime, endTime } = scheduleAudioBufferOnTimeline(
        context,
        buffer,
        targetNode,
        activeSources,
        timelineRef,
        scheduleLeadSec,
        () => {
          streamSourcesInFlight = Math.max(0, streamSourcesInFlight - 1);
          detachStreamGainIfDone();
        }
      );
      if (firstStartTimeInBatch === null) firstStartTimeInBatch = startTime;
      lastEndTime = endTime;
    }

    if (!isFinal && gain && fadeOutSec > 0) {
      const safeFadeStart = Math.max(firstStartTimeInBatch ?? context.currentTime, lastEndTime - fadeOutSec);
      if (lastEndTime > safeFadeStart) {
        gain.gain?.setValueAtTime?.(1, safeFadeStart);
        gain.gain?.linearRampToValueAtTime?.(0, lastEndTime);
        armedFadeOutStart = safeFadeStart;
      }
    } else if (isFinal) {
      armedFadeOutStart = null;
    }

    recovering = false;
    if (!scheduledAny && firstStartTimeInBatch !== null) {
      scheduledAny = true;
      onFirstScheduled?.(firstStartTimeInBatch);
    }
  };

  const onAbort = () => {
    pendingQueue.clear();
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      const result = await reader.read();
      if (signal.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      if (result.done) break;
      let raw = result.value;
      if (!raw?.byteLength) continue;

      // Preserve 2-byte PCM16 sample alignment across arbitrary network chunk boundaries.
      if (carryByte !== null) {
        const merged = new Uint8Array(raw.byteLength + 1);
        merged[0] = carryByte;
        merged.set(raw, 1);
        raw = merged;
        carryByte = null;
      }
      if (raw.byteLength % 2 === 1) {
        carryByte = raw[raw.byteLength - 1];
        raw = raw.subarray(0, raw.byteLength - 1);
      }
      const sampleCount = raw.byteLength >> 1;
      if (sampleCount <= 0) continue;

      const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      let floats = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i += 1) {
        floats[i] = view.getInt16(i * 2, true) / 32768;
      }

      // Trim pure leading digital silence so the initial jitter buffer counts only real speech audio.
      if (!leadingTrimDone) {
        let firstActive = -1;
        for (let i = 0; i < floats.length; i += 1) {
          if (Math.abs(floats[i]) > SILENCE_THRESHOLD) {
            firstActive = i;
            break;
          }
        }
        if (firstActive === -1) {
          continue;
        }
        leadingTrimDone = true;
        const keepLead = Math.round(sampleRate * leadingSilenceKeepSec);
        const startOffset = Math.max(0, firstActive - keepLead);
        if (startOffset > 0) {
          floats = floats.subarray(startOffset);
        }
      }

      if (!floats.length) continue;
      pendingQueue.push(floats);

      if (scheduledAny && isTimelineUnderrun()) {
        recovering = true;
      }

      flushPending(false);
    }

    if (signal.aborted) throw new DOMException("The operation was aborted.", "AbortError");
    flushPending(true);
  } finally {
    signal.removeEventListener("abort", onAbort);
    pendingQueue.clear();
    streamCompleted = true;
    detachStreamGainIfDone();
    try {
      reader.releaseLock();
    } catch {
      // Reader lock may already be released on cancel.
    }
  }
  return scheduledAny;
}

export type VoiceConversationPhase = "idle" | "listening" | "hearing" | "transcribing" | "waiting" | "speaking";

/**
 * Live analyser taps shared with the voice visuals. The object identity is stable for the lifetime of
 * the hook so consumers can read it inside an animation frame without re-rendering.
 */
export type VoiceAudioMeters = {
  input: AnalyserNode | null;
  output: AnalyserNode | null;
};

/**
 * Hardware-clock-backed TTS narration state read by InkBoard inside requestAnimationFrame
 * so pen cues sync sample-accurately with real speech and automatically freeze when paused.
 */
export type SpeechClockSnapshot = {
  active: boolean;
  held: boolean;
  pastText: string;
  activeClause: string;
  clauseStartTime: number;
  clauseDurationSec: number;
  readonly clauseProgress: number;
};

export type VoiceSpeechLatencyEvent = {
  type: "capture" | "stt_done" | "submit";
  source: "live" | "ptt";
  at: number;
  speechEndAt?: number;
};

type SpeechFallbacks = {
  microphoneUnavailable: string;
  microphoneSecureContext: string;
  microphonePermissionDenied: string;
  microphoneNotFound: string;
  microphoneBusy: string;
  transcriptionFailed: string;
  synthesisFailed: string;
};

export function useConversationSpeech({
  sessionId,
  messages,
  draft,
  onDraftChange,
  onVoiceSubmit,
  onVoiceBusySubmit,
  turnPolicy,
  pushToTalkOnly = false,
  endSilenceMs = VOICE_END_SILENCE_MS,
  speechApi,
  transcribeAudio = (audio, signal) => (speechApi ?? getInkVoiceApi()).transcribeAudio(audio, signal),
  onVoiceInterrupt,
  interruptionMode,
  activeTurnId,
  pendingApproval,
  onInterruptionReview,
  assistantResponding,
  conversationDisabled,
  autoStartConversationKey,
  proactiveNotifications,
  onProactiveActivate,
  onProactiveCommand,
  proactiveCommandFallback,
  vocabulary,
  onLatencyEvent,
  inkProgressRef,
  fallbacks
}: {
  sessionId: string | null;
  messages: ConversationMessage[];
  draft: string;
  onDraftChange: (value: string) => void;
  onVoiceSubmit: (message: string) => void | Promise<void | "local">;
  onVoiceBusySubmit?: (message: string) => void | Promise<"frontline" | "interrupted" | "local">;
  turnPolicy?: TurnPolicy;
  pushToTalkOnly?: boolean;
  endSilenceMs?: number;
  speechApi?: InkVoiceSpeechApi;
  transcribeAudio?: InkVoiceSpeechApi["transcribeAudio"];
  onVoiceInterrupt?: () => void | Promise<void>;
  interruptionMode?: InterruptionMode;
  activeTurnId?: string | null;
  pendingApproval?: VoiceProactiveNotification;
  onInterruptionReview?: (state: "begin" | "keep" | "discard") => void;
  assistantResponding: boolean;
  conversationDisabled: boolean;
  autoStartConversationKey?: string | null;
  proactiveNotifications?: VoiceProactiveNotification[];
  onProactiveActivate?: (notification: VoiceProactiveNotification) => boolean | Promise<boolean>;
  onProactiveCommand?: (notification: VoiceProactiveNotification, text: string) => boolean | Promise<boolean>;
  proactiveCommandFallback?: string;
  vocabulary?: readonly string[];
  onLatencyEvent?: (event: VoiceSpeechLatencyEvent) => void;
  inkProgressRef?: RefObject<InkPlaybackProgress | null>;
  fallbacks: SpeechFallbacks;
}) {
  const [capabilities, setCapabilities] = useState<SpeechCapabilities>({
    transcription: { enabled: false, model: null },
    synthesis: { enabled: false, mode: null }
  });
  const [capabilitiesLoaded, setCapabilitiesLoaded] = useState(false);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [micMuted, setMicMuted] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [playbackHold, setPlaybackHoldState] = useState<"checking" | "paused" | null>(null);
  const playbackHoldRef = useRef(playbackHold);
  const checkStartedRef = useRef<number | null>(null);
  const resumeQueueRef = useRef<(() => void) | null>(null);
  const mutedTurnRef = useRef<string | null>(null);
  // Single Voice Owner state: main conversation flow never speaks on its own.
  // Audio playback is exclusively owned by Voice Mode (Live Voice or PTT-initiated turns).
  // Side-chat preempts main-turn streaming TTS without cancelling the backend turn, then
  // serializes any unspoken completed main-turn result onto the tail of the same TTS queue.
  const voiceOwnedTurnIdsRef = useRef(new Set<string>());
  const voiceTurnPendingRef = useRef(false);
  const voiceTurnBaselineIdsRef = useRef<Set<string> | null>(null);
  const deferredMainTurnIdRef = useRef<string | null>(null);
  const frontlineBusyRef = useRef(false);
  const pendingMainAnnouncementRef = useRef<{
    turnId: string;
    messageId: string;
    segments: string[];
    consumedLength: number;
  } | null>(null);
  const currentSpeechRef = useRef("");
  const spokenWindowEntriesRef = useRef<Array<{ text: string; at: number }>>([]);
  const lastTtsEndAtRef = useRef(0);
  const vocabularyRef = useRef<readonly string[] | undefined>(vocabulary);
  vocabularyRef.current = vocabulary;
  const latencyEventRef = useRef(onLatencyEvent);
  latencyEventRef.current = onLatencyEvent;

  const [candidate, setCandidateState] = useState<VoiceCandidate | null>(null);
  const candidateRef = useRef<VoiceCandidate | null>(null);
  const candidateFadeTimerRef = useRef<number | null>(null);
  const candidateGuardRef = useRef(new CandidateSubmissionGuard());
  const [pttSubmitMode, setPttSubmitModeState] = useState<PttSubmitMode>(() => readPttSubmitMode());
  const pttSubmitModeRef = useRef<PttSubmitMode>(pttSubmitMode);
  pttSubmitModeRef.current = pttSubmitMode;
  const pttStartedAtRef = useRef<number>(0);
  const pttHeldPlaybackRef = useRef(false);

  const clearCandidateFadeTimer = useCallback(() => {
    if (candidateFadeTimerRef.current !== null) {
      window.clearTimeout(candidateFadeTimerRef.current);
      candidateFadeTimerRef.current = null;
    }
  }, []);

  const updateCandidate = useCallback(
    (next: VoiceCandidate | null | ((prev: VoiceCandidate | null) => VoiceCandidate | null)) => {
      const resolved = typeof next === "function" ? next(candidateRef.current) : next;
      candidateRef.current = resolved;
      if (mountedRef.current) setCandidateState(resolved);
      return resolved;
    },
    []
  );

  const scheduleCandidateAutoDismiss = useCallback(
    (candidateId: string, delayMs: number) => {
      clearCandidateFadeTimer();
      candidateFadeTimerRef.current = window.setTimeout(() => {
        candidateFadeTimerRef.current = null;
        if (candidateRef.current?.id === candidateId) {
          updateCandidate(null);
        }
      }, delayMs);
    },
    [clearCandidateFadeTimer, updateCandidate]
  );

  const setPttSubmitMode = useCallback((mode: PttSubmitMode) => {
    pttSubmitModeRef.current = mode;
    setPttSubmitModeState(mode);
    storePttSubmitMode(mode);
  }, []);

  const recordSpokenSegment = useCallback((text: string) => {
    const clean = text.trim();
    if (!clean) return;
    const now = Date.now();
    const entries = spokenWindowEntriesRef.current;
    entries.push({ text: clean, at: now });
    const cutoff = now - 12_000;
    while (entries.length > 16 || (entries.length > 0 && entries[0].at < cutoff)) {
      entries.shift();
    }
  }, []);

  const getSpokenWindow = useCallback(() => {
    const now = Date.now();
    const cutoff = now - 10_000;
    const parts: string[] = [];
    for (const entry of spokenWindowEntriesRef.current) {
      if (entry.at >= cutoff) parts.push(entry.text);
    }
    if (currentSpeechRef.current) parts.push(currentSpeechRef.current);
    for (const queued of speechQueueRef.current.slice(0, 2)) {
      if (queued.text) parts.push(queued.text);
    }
    return parts.join(" ").slice(-450);
  }, []);

  const speechClockStateRef = useRef({
    active: false,
    held: false,
    pastText: "",
    activeClause: "",
    clauseStartTime: 0,
    clauseDurationSec: 1
  });
  const speechClockRef = useRef<SpeechClockSnapshot>({
    get active() {
      return speechClockStateRef.current.active;
    },
    get held() {
      return speechClockStateRef.current.held;
    },
    get pastText() {
      return speechClockStateRef.current.pastText;
    },
    get activeClause() {
      return speechClockStateRef.current.activeClause;
    },
    get clauseStartTime() {
      return speechClockStateRef.current.clauseStartTime;
    },
    get clauseDurationSec() {
      return speechClockStateRef.current.clauseDurationSec;
    },
    get clauseProgress() {
      const s = speechClockStateRef.current;
      const ctx = audioContextRef.current;
      if (!s.activeClause) return 1;
      if (!ctx || s.clauseDurationSec <= 0) return 0;
      return Math.max(0, Math.min(1, (ctx.currentTime - s.clauseStartTime) / s.clauseDurationSec));
    }
  });
  const pendingApprovalRef = useRef(pendingApproval);
  pendingApprovalRef.current = pendingApproval;
  const reviewRef = useRef(onInterruptionReview);
  reviewRef.current = onInterruptionReview;
  const responseRef = useRef({ interruptionMode, activeTurnId, assistantResponding, messages, onVoiceInterrupt });
  const busySubmitRef = useRef(onVoiceBusySubmit);
  busySubmitRef.current = onVoiceBusySubmit;
  const captureRef = useRef({ endSilenceMs, transcribeAudio, turnPolicy });
  captureRef.current = { endSilenceMs, transcribeAudio, turnPolicy };
  const inkGestureActiveRef = useRef(false);
  responseRef.current = { interruptionMode, activeTurnId, assistantResponding, messages, onVoiceInterrupt };
  const [activeSpeechText, setActiveSpeechText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autoSpeak, setAutoSpeak] = useState(() => readAutoSpeakPreference());
  const autoSpeakRef = useRef(autoSpeak);
  autoSpeakRef.current = autoSpeak;
  const [voiceConversation, setVoiceConversation] = useState(false);
  const [voicePhase, setVoicePhase] = useState<VoiceConversationPhase>("idle");
  const [voiceDraft, setVoiceDraft] = useState<{ mode: DraftMode; text: string } | null>(null);
  const voiceDraftRef = useRef(voiceDraft);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordingChunksRef = useRef<Blob[]>([]);
  const discardRecordingRef = useRef(false);
  const recordingTimerRef = useRef<number | null>(null);
  const transcriptionAbortRef = useRef<AbortController | null>(null);
  const draftRef = useRef(draft);
  const audioContextRef = useRef<AudioContext | null>(null);
  const inputContextRef = useRef<AudioContext | null>(null);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const activeGainsRef = useRef<Set<GainNode>>(new Set());
  const captionTimersRef = useRef<Set<number>>(new Set());
  const outputAnalyserRef = useRef<AnalyserNode | null>(null);
  const wakeAnalyserRef = useRef<{ input: AnalyserNode | null }>({ input: null });
  const metersRef = useRef<VoiceAudioMeters>({
    get input() {
      return voiceAnalyserRef.current ?? wakeAnalyserRef.current.input;
    },
    get output() {
      return outputAnalyserRef.current;
    }
  });
  const playbackAbortRef = useRef<AbortController | null>(null);
  const playbackGenerationRef = useRef(0);
  const speechQueueRef = useRef<QueuedSpeech[]>([]);
  const speechQueueRunningRef = useRef(false);
  const speechPrefetchRef = useRef<(() => void) | null>(null);
  const speechQueueWakeRef = useRef<(() => void) | null>(null);
  const deferredInkWrapRef = useRef<{ timer: number; turnId?: string; messageId: string } | null>(null);
  const clearDeferredInkWrap = useCallback(() => {
    const pending = deferredInkWrapRef.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    deferredInkWrapRef.current = null;
  }, []);
  const messageSpeechProgressRef = useRef(new Map<string, number>());
  const spokenTurnIdsRef = useRef(new Set<string>());
  const arbiterRef = useRef<SpeechTabArbiter | null>(null);
  const stopSpeakingRef = useRef<() => void>(() => undefined);
  const observedSessionRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const voiceConversationRef = useRef(false);
  const voiceAnalyserRef = useRef<AnalyserNode | null>(null);
  const voiceInputRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const voiceFrameRef = useRef<number | null>(null);
  const pendingTurn = useRef<VoiceTurn | null>(null);
  const lastSound = useRef(0);
  const voiceDetectedRef = useRef(false);
  const voiceResponseBaselineRef = useRef<Set<string> | null>(null);
  const voiceResponseCompleteRef = useRef(false);
  const voiceResumeTimerRef = useRef<number | null>(null);
  const voiceSessionCreationPendingRef = useRef(false);
  const voiceBargeInRef = useRef(false);
  const voiceInterruptPromiseRef = useRef<Promise<void> | null>(null);
  const interruptionRef = useRef<{
    mode: InterruptionMode;
    turnId: string | null;
    spoken: string;
    spokenWindow: string;
    interrupt: typeof onVoiceInterrupt;
  } | null>(null);
  const endConversationWordsRef = useRef([DEFAULT_END_CONVERSATION_WORD]);
  const longFormTriggerWordsRef = useRef([DEFAULT_LONG_FORM_TRIGGER_WORD]);
  const longFormFinishWordsRef = useRef([DEFAULT_LONG_FORM_FINISH_WORD]);
  const submitRecordingRef = useRef(false);
  const manualOnly = useRef(pushToTalkOnly);
  manualOnly.current = pushToTalkOnly;
  const manualRequest = useRef(0);
  const manualRecorder = useRef<MediaRecorder | null>(null);
  const announcedNotificationIdsRef = useRef(new Set<string>());
  const currentNotificationIdsRef = useRef(new Set<string>());
  const proactiveQueueRef = useRef<VoiceProactiveNotification[]>([]);
  const proactiveActiveRef = useRef<VoiceProactiveNotification | null>(null);
  const proactiveDrainRunningRef = useRef(false);
  const autoStartedConversationKeysRef = useRef(new Set<string>());
  const [proactiveQueueVersion, setProactiveQueueVersion] = useState(0);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void (speechApi ?? getInkVoiceApi()).speechCapabilities().then(value => {
        if (revision === request) setCapabilities(value);
      }).catch(() => undefined).finally(() => {
        if (revision === request) setCapabilitiesLoaded(true);
      });
    };
    refresh();
    window.addEventListener("inkvoice-settings-updated", refresh);
    return () => {
      revision++;
      window.removeEventListener("inkvoice-settings-updated", refresh);
    };
  }, []);

  useEffect(() => {
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void (speechApi ?? getInkVoiceApi()).speechSettings()
        .then((settings) => {
          if (revision !== request) return;
          endConversationWordsRef.current = settings.endConversationWords;
          longFormTriggerWordsRef.current = settings.longFormTriggerWords;
          longFormFinishWordsRef.current = settings.longFormFinishWords;
          setAutoSpeak(settings.autoSpeak);
          autoSpeakRef.current = settings.autoSpeak;
          writeAutoSpeakPreference(settings.autoSpeak);
          if (!settings.autoSpeak) {
            clearDeferredInkWrap();
            stopSpeakingRef.current();
          }
        })
        .catch(() => undefined);
    };
    refresh();
    window.addEventListener("inkvoice-settings-updated", refresh);
    return () => {
      revision++;
      window.removeEventListener("inkvoice-settings-updated", refresh);
    };
  }, [clearDeferredInkWrap]);

  // The output clock can freeze at a sample boundary while the microphone keeps listening.
  const setPlaybackHold = useCallback((hold: typeof playbackHold) => {
    if (playbackHoldRef.current === hold) return;
    if (checkStartedRef.current !== null) {
      console.debug("[voice] interruption check", { durationMs: Math.round(performance.now() - checkStartedRef.current) });
    }
    checkStartedRef.current = hold === "checking" ? performance.now() : null;
    playbackHoldRef.current = hold;
    speechClockStateRef.current.held = Boolean(hold);
    if (mountedRef.current) setPlaybackHoldState(hold);
    const context = audioContextRef.current;
    if (context && context.state !== "closed") {
      void (hold ? context.suspend() : context.resume()).catch((reason) => {
        if (mountedRef.current && context === audioContextRef.current) setError(String(reason));
      });
    }
    if (!hold) resumeQueueRef.current?.();
  }, []);

  const stopSpeaking = useCallback(() => {
    clearDeferredInkWrap();
    playbackGenerationRef.current += 1;
    speechQueueRef.current = [];
    speechQueueRunningRef.current = false;
    speechPrefetchRef.current = null;
    const wake = speechQueueWakeRef.current;
    speechQueueWakeRef.current = null;
    wake?.();
    playbackAbortRef.current?.abort();
    playbackAbortRef.current = null;
    cleanupScheduledAudioResources(activeSourcesRef.current, activeGainsRef.current, captionTimersRef.current);
    if (currentSpeechRef.current) lastTtsEndAtRef.current = Date.now();
    currentSpeechRef.current = "";
    speechClockStateRef.current.active = false;
    speechClockStateRef.current.held = false;
    speechClockStateRef.current.activeClause = "";
    setPlaybackHold(null);
    if (mountedRef.current) {
      setSpeaking(false);
      setActiveSpeechText(null);
    }
    if (!voiceConversationRef.current) {
      arbiterRef.current?.release();
    }
  }, [setPlaybackHold]);
  stopSpeakingRef.current = stopSpeaking;

  useEffect(() => {
    const arbiter = createSpeechTabArbiter({
      onPreempted: () => {
        stopSpeakingRef.current();
      }
    });
    arbiterRef.current = arbiter;
    return () => {
      arbiter.destroy();
      clearDeferredInkWrap();
      if (arbiterRef.current === arbiter) arbiterRef.current = null;
    };
  }, [clearDeferredInkWrap]);

  const preparePlayback = useCallback(async () => {
    if (!capabilities.synthesis.enabled) return;
    const context = audioContextRef.current ?? new AudioContext();
    audioContextRef.current = context;
    if (!outputAnalyserRef.current) {
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.2;
      analyser.connect(context.destination);
      outputAnalyserRef.current = analyser;
    }
    if (playbackHoldRef.current) await context.suspend();
    else if (context.state === "suspended") await context.resume();
  }, [capabilities.synthesis.enabled]);

  const drainSpeechQueue = useCallback(async () => {
    if (speechQueueRunningRef.current || !speechQueueRef.current.length) return;
    speechQueueRunningRef.current = true;
    const generation = playbackGenerationRef.current;
    const abort = new AbortController();
    playbackAbortRef.current = abort;
    setSpeaking(true);
    if (voiceConversationRef.current && !playbackHoldRef.current) setVoicePhase("speaking");
    setError(null);
    try {
      await preparePlayback();
      const context = audioContextRef.current;
      if (!context || generation !== playbackGenerationRef.current) return;

      // Azure's long PCM responses can stall mid-word. Decode short compressed phrases in full
      // and overlap two requests so playback of a phrase never depends on packet arrival.
      const azure = capabilities.synthesis.mode === "azure";
      const streamingEnabled = !azure && (capabilities.synthesis.streaming ??
        ["sft", "edgetts", "sherpaonnx", "kittentts", "minimax"].includes(capabilities.synthesis.mode ?? ""));
      const prefetchLimit = azure ? 2 : PREFETCH_CONCURRENCY;
      const timelineRef = { current: context.currentTime };
      let scheduledSegment = false;
      const prefetchedBuffers = new Map<QueuedSpeech, Promise<AudioBuffer>>();

      const scheduleCaptionAt = (text: string, startTime: number, timing: {duration?: number}) => {
        if (abort.signal.aborted || generation !== playbackGenerationRef.current) return;
        // Wall-clock timers continue during suspend. Recheck the actual audio position.
        const delayMs = (startTime - context.currentTime) * 1000;
        if (delayMs <= 12 && !playbackHoldRef.current) {
          const prevClause = speechClockStateRef.current.activeClause;
          if (prevClause && prevClause !== text) {
            speechClockStateRef.current.pastText = `${speechClockStateRef.current.pastText} ${prevClause}`.slice(-1000);
          }
          const estDuration = timing.duration && timing.duration > 0.1
            ? timing.duration
            : Math.max(0.45, Array.from(text).length / (/[\p{Script=Han}]/u.test(text) ? 5.6 : 14.5));
          speechClockStateRef.current.active = true;
          speechClockStateRef.current.activeClause = text;
          speechClockStateRef.current.clauseStartTime = startTime;
          speechClockStateRef.current.clauseDurationSec = estDuration;
          currentSpeechRef.current = text;
          recordSpokenSegment(text);
          if (mountedRef.current) setActiveSpeechText(text);
          return;
        }
        const timer = window.setTimeout(() => {
          captionTimersRef.current.delete(timer);
          scheduleCaptionAt(text, startTime, timing);
        }, Math.max(playbackHoldRef.current ? 100 : 1, delayMs));
        captionTimersRef.current.add(timer);
      };

      const fetchAndDecode = async (segment: QueuedSpeech): Promise<AudioBuffer> => {
        const blob = segment.cacheKey
          ? await cachedSpeechBlob(segment.text, segment.cacheKey, abort.signal)
          : await (speechApi ?? getInkVoiceApi()).synthesizeSpeech(segment.text, abort.signal);
        if (abort.signal.aborted) throw new DOMException("The operation was aborted.", "AbortError");
        const decoded = await context.decodeAudioData(await blob.arrayBuffer());
        return trimAndSmoothAudioBuffer(context, decoded);
      };

      let decodingAzure = false;
      let allowPrefetch = true;
      const startPrefetch = () => {
        if (!allowPrefetch || playbackHoldRef.current || abort.signal.aborted) return;
        const upcoming = speechQueueRef.current;
        const limit = decodingAzure ? 1 : prefetchLimit;
        for (let i = 0; i < upcoming.length && i < limit; i += 1) {
          const item = upcoming[i];
          if (!item || prefetchedBuffers.has(item)) continue;
          const promise = fetchAndDecode(item);
          // Observe cancellations so interrupted prefetch promises never trigger unhandled rejections.
          void promise.catch(() => undefined);
          prefetchedBuffers.set(item, promise);
        }
      };
      speechPrefetchRef.current = startPrefetch;

      const waitForQueueOrAudioFinish = (remainingMs: number) =>
        new Promise<void>((resolve) => {
          if (speechQueueRef.current.length > 0 || remainingMs <= 0 || abort.signal.aborted) {
            resolve();
            return;
          }
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            window.clearTimeout(timer);
            speechQueueWakeRef.current = null;
            abort.signal.removeEventListener("abort", finish);
            resolve();
          };
          const timer = window.setTimeout(finish, remainingMs);
          speechQueueWakeRef.current = finish;
          abort.signal.addEventListener("abort", finish, { once: true });
        });

      while (generation === playbackGenerationRef.current) {
        if (playbackHoldRef.current) {
          await new Promise<void>((resolve) => {
            resumeQueueRef.current = () => {
              resumeQueueRef.current = null;
              resolve();
            };
          });
          continue;
        }
        if (!speechQueueRef.current.length) {
          const remainingMs = Math.max(0, (timelineRef.current - context.currentTime) * 1000);
          if (remainingMs <= 10) break;
          await waitForQueueOrAudioFinish(remainingMs);
          continue;
        }

        // Limit scheduling on the audio clock while the next phrases load.
        while (timelineRef.current - context.currentTime > 4.0 && !playbackHoldRef.current && generation === playbackGenerationRef.current && !abort.signal.aborted) {
          await new Promise<void>((resolve) => {
            const finish = () => {
              window.clearTimeout(timer);
              abort.signal.removeEventListener("abort", finish);
              resolve();
            };
            const timer = window.setTimeout(finish, 200);
            abort.signal.addEventListener("abort", finish, { once: true });
          });
          startPrefetch();
        }
        if (generation !== playbackGenerationRef.current || abort.signal.aborted) return;

        if (playbackHoldRef.current) continue;
        const segment = speechQueueRef.current.shift();
        if (!segment) continue;

        const preparedPromise = prefetchedBuffers.get(segment);
        prefetchedBuffers.delete(segment);

        const bufferedAheadSec = timelineRef.current - context.currentTime;
        const shouldStreamNow = Boolean(
          streamingEnabled &&
            !segment.cacheKey &&
            !preparedPromise &&
            bufferedAheadSec < SPEECH_STREAM_CONFIG.streamFallbackAheadSec
        );
        const deferPrefetchForFirstPacket = shouldStreamNow && bufferedAheadSec < 0.05;

        // Kick off parallel prefetch + pre-decode for upcoming segments so they are ready on the
        // WebAudio hardware clock before the current segment ends, unless we are cold-starting a
        // stream (in which case we start prefetch as soon as the first buffered chunk is scheduled
        // so the first packet does not compete for bandwidth/concurrency).
        allowPrefetch = !deferPrefetchForFirstPacket;
        if (!azure) startPrefetch();

        if (shouldStreamNow) {
          let started = false;
          let streamStart = 0;
          const timing: {duration?: number} = {};
          try {
            const streamed = await scheduleSpeechStreamOnTimeline(
              speechApi ?? getInkVoiceApi(),
              segment.text,
              context,
              outputAnalyserRef.current,
              abort.signal,
              activeSourcesRef.current,
              timelineRef,
              (startTime) => {
                started = true;
                streamStart = startTime;
                scheduleCaptionAt(segment.text, startTime, timing);
                allowPrefetch = true;
                startPrefetch();
              },
              activeGainsRef.current
            );
            allowPrefetch = true;
            if (streamed) {
              // The final PCM packet gives us the real end, even if the caption is still queued.
              timing.duration = timelineRef.current - streamStart;
              const clock = speechClockStateRef.current;
              if (clock.active && clock.clauseStartTime === streamStart && generation === playbackGenerationRef.current) {
                clock.clauseDurationSec = timing.duration;
              }
              startPrefetch();
              continue;
            }
          } catch (streamError) {
            allowPrefetch = true;
            if (abort.signal.aborted || generation !== playbackGenerationRef.current) return;
            // Fallback cleanly to buffered synthesis if streaming fails on a provider.
            if (started || capabilities.synthesis.mode === "sft") throw streamError;
          }
          startPrefetch();
        }

        const decoding = preparedPromise ?? fetchAndDecode(segment);
        if (azure) {
          decodingAzure = true;
          startPrefetch();
        }
        const buffer = await decoding;
        decodingAzure = false;
        if (generation !== playbackGenerationRef.current || abort.signal.aborted) return;

        const previousEnd = timelineRef.current;
        const { startTime } = scheduleAudioBufferOnTimeline(
          context,
          buffer,
          outputAnalyserRef.current,
          activeSourcesRef.current,
          timelineRef
        );
        if (azure && scheduledSegment && startTime - previousEnd > 0.05) {
          console.debug("[voice] Azure segment gap", { gapMs: Math.round((startTime - previousEnd) * 1000) });
        }
        scheduledSegment = true;
        scheduleCaptionAt(segment.text, startTime, {duration: buffer.duration});
        startPrefetch();
      }
    } catch (playbackError) {
      if (!abort.signal.aborted && mountedRef.current) {
        abort.abort();
        speechQueueRef.current = [];
        setError(playbackError instanceof Error ? playbackError.message : fallbacks.synthesisFailed);
      }
    } finally {
      if (generation === playbackGenerationRef.current) {
        speechPrefetchRef.current = null;
        speechQueueWakeRef.current = null;
        speechQueueRunningRef.current = false;
        playbackAbortRef.current = null;
        for (const timer of captionTimersRef.current) {
          window.clearTimeout(timer);
        }
        captionTimersRef.current.clear();
        if (currentSpeechRef.current) {
          speechClockStateRef.current.pastText = `${speechClockStateRef.current.pastText} ${currentSpeechRef.current}`.slice(-1000);
          lastTtsEndAtRef.current = Date.now();
        }
        currentSpeechRef.current = "";
        speechClockStateRef.current.active = false;
        speechClockStateRef.current.activeClause = "";
        if (mountedRef.current) {
          setSpeaking(false);
          setActiveSpeechText(null);
        }
        if (!voiceConversationRef.current) {
          arbiterRef.current?.release();
        }
      }
    }
  }, [capabilities.synthesis.mode, capabilities.synthesis.streaming, fallbacks.synthesisFailed, preparePlayback, recordSpokenSegment]);

  const enqueueSpeech = useCallback(
    (segments: string[], cacheKey?: string) => {
      if (!segments.length || !autoSpeakRef.current) return;
      const canClaim = arbiterRef.current
        ? arbiterRef.current.tryClaim(voiceConversationRef.current)
        : (!document.hidden || voiceConversationRef.current);
      if (!canClaim) return;
      speechQueueRef.current.push(...segments.map((text) => ({ text, cacheKey })));
      for (const seg of segments) recordSpokenSegment(seg);
      speechPrefetchRef.current?.();
      speechQueueWakeRef.current?.();
      return drainSpeechQueue();
    },
    [drainSpeechQueue, recordSpokenSegment]
  );

  const claimVoiceTurn = useCallback((turnId?: string | null) => {
    if (turnId) {
      voiceOwnedTurnIdsRef.current.add(turnId);
      if (voiceOwnedTurnIdsRef.current.size > 32) {
        const first = voiceOwnedTurnIdsRef.current.values().next().value;
        if (first) voiceOwnedTurnIdsRef.current.delete(first);
      }
      voiceTurnPendingRef.current = false;
      voiceTurnBaselineIdsRef.current = null;
      return;
    }
    voiceTurnPendingRef.current = true;
    voiceTurnBaselineIdsRef.current = new Set(
      responseRef.current.messages.filter((message) => message.role === "assistant").map((message) => message.id)
    );
  }, []);

  const clearVoiceOwnership = useCallback(() => {
    voiceTurnPendingRef.current = false;
    voiceTurnBaselineIdsRef.current = null;
    deferredMainTurnIdRef.current = null;
    frontlineBusyRef.current = false;
    pendingMainAnnouncementRef.current = null;
  }, []);

  const enterSideChatTakeover = useCallback(
    (activeMainTurnId: string | null): boolean => {
      let interruptedPlayback = false;
      if (speechQueueRunningRef.current || playbackHoldRef.current) {
        interruptedPlayback = true;
        stopSpeaking();
      }
      frontlineBusyRef.current = true;
      if (
        activeMainTurnId &&
        (voiceConversationRef.current || voiceOwnedTurnIdsRef.current.has(activeMainTurnId))
      ) {
        deferredMainTurnIdRef.current = activeMainTurnId;
      }
      return interruptedPlayback;
    },
    [stopSpeaking]
  );

  const flushPendingMainAnnouncement = useCallback(() => {
    if (voiceDraftRef.current) return;
    const pending = pendingMainAnnouncementRef.current;
    if (!pending) return;
    pendingMainAnnouncementRef.current = null;
    if (mutedTurnRef.current === pending.turnId) return;
    const voiceStillActive = voiceConversationRef.current || voiceOwnedTurnIdsRef.current.has(pending.turnId);
    if (!voiceStillActive || !capabilities.synthesis.enabled) return;
    if (!autoSpeakRef.current) return;
    messageSpeechProgressRef.current.set(pending.messageId, pending.consumedLength);
    if (pending.segments.length > 0) {
      // Append cleanly behind any currently playing side-chat speech on the same single TTS queue.
      void enqueueSpeech(pending.segments);
      if (arbiterRef.current?.isHoldingLease() ?? true) {
        spokenTurnIdsRef.current.add(pending.turnId);
      }
    }
  }, [capabilities.synthesis.enabled, enqueueSpeech]);

  const speakText = useCallback(
    (text: string) => {
      if (voiceDraftRef.current || voiceDetectedRef.current || pendingTurn.current) return;
      const clean = text.trim();
      if (!clean || !capabilities.synthesis.enabled || !autoSpeakRef.current) {
        frontlineBusyRef.current = false;
        flushPendingMainAnnouncement();
        return;
      }
      stopSpeaking();
      const { segments } = takeCompletedSpeechText(
        clean,
        0,
        true,
        160,
        capabilities.synthesis.mode === "azure"
      );
      frontlineBusyRef.current = false;
      if (segments.length > 0) {
        void enqueueSpeech(segments);
      }
      flushPendingMainAnnouncement();
    },
    [capabilities.synthesis.enabled, capabilities.synthesis.mode, enqueueSpeech, flushPendingMainAnnouncement, stopSpeaking]
  );

  const queueNarration = useCallback(
    (text: string) => {
      if (voiceDraftRef.current || voiceDetectedRef.current || pendingTurn.current) return;
      const clean = text.trim();
      if (!clean || !capabilities.synthesis.enabled || !autoSpeakRef.current) return;
      const { segments } = takeCompletedSpeechText(
        clean,
        0,
        true,
        160,
        capabilities.synthesis.mode === "azure"
      );
      if (segments.length > 0) {
        void enqueueSpeech(segments);
      }
    },
    [capabilities.synthesis.enabled, capabilities.synthesis.mode, enqueueSpeech]
  );

  useEffect(() => {
    if (activeTurnId && voiceTurnPendingRef.current) {
      voiceOwnedTurnIdsRef.current.add(activeTurnId);
      voiceTurnPendingRef.current = false;
      voiceTurnBaselineIdsRef.current = null;
    }
  }, [activeTurnId]);

  const pauseIdleVoiceRecorder = useCallback(() => {
    const recorder = recorderRef.current;
    if (recorder?.state === "recording" && !voiceDetectedRef.current) {
      discardRecordingRef.current = true;
      recordingChunksRef.current = [];
      recorder.stop();
    }
  }, []);

  useEffect(() => {
    const incoming = proactiveNotifications ?? [];
    currentNotificationIdsRef.current = new Set(incoming.map((notification) => notification.id));
    if (proactiveActiveRef.current && !currentNotificationIdsRef.current.has(proactiveActiveRef.current.id)) {
      proactiveActiveRef.current = null;
      setProactiveQueueVersion((version) => version + 1);
    }
    const additions = incoming.filter((notification) => {
      const deliverable = notification.delivery === "model_turn" ? notification.kind === "worker_watch" : notification.text.trim().length > 0;
      if (!notification.id || !deliverable) return false;
      if (announcedNotificationIdsRef.current.has(notification.id)) return false;
      announcedNotificationIdsRef.current.add(notification.id);
      return true;
    });
    if (!additions.length) return;
    // Idle background tabs must stay silent and never backlog proactive announcements.
    if (document.hidden && !voiceConversationRef.current) return;
    proactiveQueueRef.current.push(...additions);
    setProactiveQueueVersion((version) => version + 1);
  }, [proactiveNotifications]);

  const cancelVoiceMonitor = useCallback(() => {
    if (voiceFrameRef.current !== null) window.cancelAnimationFrame(voiceFrameRef.current);
    voiceFrameRef.current = null;
  }, []);

  const clearRecordingTimer = useCallback(() => {
    if (recordingTimerRef.current !== null) window.clearTimeout(recordingTimerRef.current);
    recordingTimerRef.current = null;
  }, []);

  const clearVoiceDraft = useCallback(() => {
    voiceDraftRef.current = null;
    if (mountedRef.current) setVoiceDraft(null);
  }, []);

  const releaseMicrophone = useCallback(() => {
    cancelVoiceMonitor();
    voiceInputRef.current?.disconnect();
    voiceInputRef.current = null;
    voiceAnalyserRef.current = null;
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
    void inputContextRef.current?.close();
    inputContextRef.current = null;
  }, [cancelVoiceMonitor]);

  const stopVoiceConversation = useCallback(() => {
    reviewRef.current?.(mountedRef.current ? "keep" : "discard");
    if (voiceConversationRef.current && responseRef.current.activeTurnId) {
      mutedTurnRef.current = responseRef.current.activeTurnId;
      voiceOwnedTurnIdsRef.current.delete(responseRef.current.activeTurnId);
    }
    clearVoiceOwnership();
    voiceConversationRef.current = false;
    arbiterRef.current?.setVoiceConversation(false);
    arbiterRef.current?.release();
    if (mountedRef.current) {
      setVoiceConversation(false);
      setVoicePhase("idle");
      setRecording(false);
      setTranscribing(false);
    }
    voiceResponseBaselineRef.current = null;
    voiceResponseCompleteRef.current = false;
    voiceSessionCreationPendingRef.current = false;
    voiceBargeInRef.current = false;
    voiceInterruptPromiseRef.current = null;
    interruptionRef.current = null;
    proactiveActiveRef.current = null;
    clearVoiceDraft();
    clearCandidateFadeTimer();
    updateCandidate(null);
    if (voiceResumeTimerRef.current !== null) window.clearTimeout(voiceResumeTimerRef.current);
    voiceResumeTimerRef.current = null;
    pendingTurn.current?.cancel();
    pendingTurn.current = null;
    transcriptionAbortRef.current?.abort();
    transcriptionAbortRef.current = null;
    clearRecordingTimer();
    cancelVoiceMonitor();
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder?.state === "recording") {
      discardRecordingRef.current = true;
      recordingChunksRef.current = [];
      recorder.stop();
    }
    releaseMicrophone();
    stopSpeaking();
  }, [cancelVoiceMonitor, clearVoiceDraft, clearRecordingTimer, clearVoiceOwnership, releaseMicrophone, stopSpeaking]);

  const processVoiceRecordingRef = useRef<(recorder: MediaRecorder) => Promise<void>>(async () => undefined);

  const responseInProgress = useCallback(() => {
    if (!responseRef.current.interruptionMode) return Boolean(voiceResponseBaselineRef.current);
    return Boolean(responseRef.current.assistantResponding || speechQueueRunningRef.current ||
      voiceResponseBaselineRef.current || playbackHoldRef.current);
  }, []);

  const beginInterruption = useCallback(() => {
    const { interruptionMode, activeTurnId, onVoiceInterrupt, messages } = responseRef.current;
    const mode = pendingApprovalRef.current ? "smart" : interruptionMode ?? "free";
    interruptionRef.current = {
      mode,
      turnId: activeTurnId ?? messages.at(-1)?.turnId ?? null,
      spoken: currentSpeechRef.current,
      spokenWindow: getSpokenWindow(),
      interrupt: onVoiceInterrupt
    };
  }, [getSpokenWindow]);

  const startVoiceListening = useCallback(
    (stream = mediaStreamRef.current, bargeIn = responseInProgress()) => {
      if (!voiceConversationRef.current || !stream || recorderRef.current || conversationDisabled) return;
      const context = inputContextRef.current ?? new AudioContext();
      inputContextRef.current = context;
      if (context.state === "suspended") void context.resume();

      let input = voiceInputRef.current;
      let analyser = voiceAnalyserRef.current;
      if (!input || !analyser) {
        input = context.createMediaStreamSource(stream);
        analyser = context.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.2;
        input.connect(analyser);
        voiceInputRef.current = input;
        voiceAnalyserRef.current = analyser;
      }

      const mimeType = preferredRecordingMimeType();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorderRef.current = recorder;
      recordingChunksRef.current = [];
      discardRecordingRef.current = false;
      voiceDetectedRef.current = false;
      setRecording(false);
      setVoicePhase(!bargeIn || playbackHoldRef.current ? "listening" : speechQueueRunningRef.current ? "speaking" : "waiting");

      recorder.ondataavailable = (event) => {
        if (recorderRef.current !== recorder || !event.data.size) return;
        recordingChunksRef.current.push(event.data);
        if ((bargeIn || responseInProgress()) && !voiceDetectedRef.current && recordingChunksRef.current.length > 3) recordingChunksRef.current.splice(1, 1);
      };
      recorder.onerror = () => {
        setError(fallbacks.microphoneUnavailable);
        stopVoiceConversation();
      };
      recorder.onstop = () => {
        if (recorderRef.current !== recorder) return;
        recorderRef.current = null;
        void processVoiceRecordingRef.current(recorder);
      };
      recorder.start(250);

      const samples = new Float32Array(analyser.fftSize);
      const freqBins = new Uint8Array(analyser.frequencyBinCount || 512);
      let outputSamples: Float32Array<ArrayBuffer> | null = null;
      let candidateStartedAt: number | null = null;
      let lastCandidateAt = 0;
      let silenceStartedAt: number | null = null;
      let gestureHoldStartAt: number | null = null;
      const playbackGate = new PlaybackSpeechGate();
      const monitor = (now: number) => {
        if (!voiceConversationRef.current || recorder.state !== "recording") return;
        analyser.getFloatTimeDomainData(samples);
        if (typeof analyser.getByteFrequencyData === "function") {
          analyser.getByteFrequencyData(freqBins);
        }
        const level = rootMeanSquare(samples);
        let outputRms = 0;
        const outAnalyser = outputAnalyserRef.current;
        if (outAnalyser && !playbackHoldRef.current) {
          if (!outputSamples || outputSamples.length !== outAnalyser.fftSize) {
            outputSamples = new Float32Array(outAnalyser.fftSize);
          }
          outAnalyser.getFloatTimeDomainData(outputSamples);
          outputRms = rootMeanSquare(outputSamples);
        }

        const responding = !pendingTurn.current && (responseRef.current.interruptionMode ? responseInProgress() : bargeIn) && !voiceDraftRef.current;
        const awaitingApproval = pendingApprovalRef.current && !speechQueueRunningRef.current;
        if (responding && !awaitingApproval && responseRef.current.interruptionMode === "manual" && !voiceDetectedRef.current) {
          candidateStartedAt = null;
          voiceFrameRef.current = window.requestAnimationFrame(monitor);
          return;
        }
        const checkingSpeech = speechQueueRunningRef.current && !playbackHoldRef.current && responseRef.current.interruptionMode !== 'manual';
        const acousticInput = {
          inputRms: level,
          outputRms,
          baseThreshold: VOICE_LEVEL_THRESHOLD,
          responding,
          voiceAlreadyDetected: voiceDetectedRef.current,
          playbackHeld: Boolean(playbackHoldRef.current),
          freqBins,
          sampleRate: context.sampleRate || 48_000
        };
        const frame = evaluateAcousticFrame(acousticInput);
        // Keep the stricter echo and speech-band checks after onset for provisional pauses only.
        if (checkingSpeech) {
          const voiced = evaluateAcousticFrame({ ...acousticInput, responding: true, voiceAlreadyDetected: false }).speechDetected;
          if (playbackGate.update(now, voiced, responseRef.current.interruptionMode ?? 'smart') && voiceDetectedRef.current) {
            if (!interruptionRef.current) beginInterruption();
            setPlaybackHold('checking');
          }
        }
        const smart = responding && responseRef.current.interruptionMode === "smart";
        const startHoldMs = responding ? (smart ? 140 : 200) : VOICE_START_HOLD_MS;
        if (smart && voiceDetectedRef.current && !interruptionRef.current) {
          // A reply may start after the microphone has already detected speech.
          beginInterruption();
          setVoicePhase("hearing");
        }
        pendingTurn.current?.hearing(frame.speechDetected);
        if (frame.speechDetected) {
          lastSound.current = now;
          silenceStartedAt = null;
          gestureHoldStartAt = null;
          // Allow a brief dip between syllables, but never count a stalled animation frame as speech.
          if (candidateStartedAt === null || now - lastCandidateAt > 65) candidateStartedAt = now;
          lastCandidateAt = now;
          if (!voiceDetectedRef.current && now - candidateStartedAt >= startHoldMs) {
            voiceDetectedRef.current = true;
            pendingTurn.current?.continued();
            if (responding) beginInterruption();
            clearCandidateFadeTimer();
            const existing = candidateRef.current;
            if (!pendingTurn.current || !existing || existing.source !== "live" || existing.submittedOnce) {
              updateCandidate(createVoiceCandidate("live"));
            } else {
              updateCandidate({ ...existing, status: "recording" });
            }
            setRecording(true);
            setVoicePhase("hearing");
          }
        } else {
          if (!smart || now - lastCandidateAt > 45) candidateStartedAt = null;
          if (voiceDetectedRef.current) {
            silenceStartedAt ??= now;
            if (inkGestureActiveRef.current) {
              gestureHoldStartAt ??= now;
              if (now - gestureHoldStartAt < 2500) {
                voiceFrameRef.current = window.requestAnimationFrame(monitor);
                return;
              }
            }
            if (now - silenceStartedAt >= captureRef.current.endSilenceMs) recorder.stop();
          }
        }
        if (recorder.state === "recording") voiceFrameRef.current = window.requestAnimationFrame(monitor);
      };
      voiceFrameRef.current = window.requestAnimationFrame(monitor);
      recordingTimerRef.current = window.setTimeout(() => {
        if (recorder.state === "recording") recorder.stop();
      }, MAX_RECORDING_DURATION_MS);
    },
    [beginInterruption, clearCandidateFadeTimer, conversationDisabled, fallbacks.microphoneUnavailable, responseInProgress, setPlaybackHold, stopVoiceConversation, updateCandidate]
  );

  const submitVoiceText = useCallback(
    async (
      text: string,
      options?: { candidateId?: string; source?: "live" | "ptt"; speechEndAt?: number; busyFrontline?: boolean }
    ) => {
      const clean = text.trim();
      if (!clean) return false;
      const cid = options?.candidateId;
      if (cid && !candidateGuardRef.current.claim(cid)) {
        return false;
      }
      const source = options?.source ?? "live";
      const useBusyFrontline = Boolean(options?.busyFrontline && busySubmitRef.current);
      if (useBusyFrontline) {
        if (voiceConversationRef.current) setVoicePhase("waiting");
        voiceBargeInRef.current = false;
        if (cid && candidateRef.current?.id === cid) {
          updateCandidate({
            ...candidateRef.current,
            editedText: clean,
            status: "submitting",
            submittedOnce: true
          });
        }
        let succeeded = false;
        try {
          const outcome = await busySubmitRef.current!(clean);
          succeeded = true;
          if (outcome === "interrupted") {
            frontlineBusyRef.current = false;
            deferredMainTurnIdRef.current = null;
            pendingMainAnnouncementRef.current = null;
            mutedTurnRef.current = null;
            voiceResponseBaselineRef.current = new Set(
              responseRef.current.messages.filter((message) => message.role === "assistant").map((message) => message.id)
            );
            voiceResponseCompleteRef.current = false;
          } else {
            frontlineBusyRef.current = false;
            flushPendingMainAnnouncement();
            if (voiceConversationRef.current) {
              setVoicePhase(speechQueueRunningRef.current ? "speaking" : "listening");
            }
          }
          if (cid && candidateRef.current?.id === cid) {
            updateCandidate(null);
          }
          if (voiceConversationRef.current) startVoiceListening();
          return true;
        } finally {
          if (!succeeded) {
            frontlineBusyRef.current = false;
            flushPendingMainAnnouncement();
          }
          if (cid) candidateGuardRef.current.release(cid, succeeded);
        }
      }
      speechClockStateRef.current.pastText = "";
      claimVoiceTurn();
      draftRef.current = clean;
      onDraftChange(clean);
      voiceResponseBaselineRef.current = new Set(responseRef.current.messages.filter((message) => message.role === "assistant").map((message) => message.id));
      voiceResponseCompleteRef.current = false;
      voiceSessionCreationPendingRef.current = !sessionId;
      if (voiceConversationRef.current) setVoicePhase("waiting");
      voiceBargeInRef.current = false;
      latencyEventRef.current?.({
        type: "submit",
        source,
        at: performance.now(),
        speechEndAt: options?.speechEndAt
      });
      if (cid && candidateRef.current?.id === cid) {
        updateCandidate({
          ...candidateRef.current,
          editedText: clean,
          status: "submitting",
          submittedOnce: true
        });
      }
      let succeeded = false;
      try {
        const result = await onVoiceSubmit(clean);
        succeeded = true;
        if (result === "local") {
          voiceTurnPendingRef.current = false;
          voiceTurnBaselineIdsRef.current = null;
          voiceResponseBaselineRef.current = null;
          voiceSessionCreationPendingRef.current = false;
          if (voiceConversationRef.current) setVoicePhase("listening");
        }
        if (cid && candidateRef.current?.id === cid) {
          updateCandidate({
            ...candidateRef.current,
            editedText: clean,
            status: "submitted",
            submittedOnce: true
          });
          scheduleCandidateAutoDismiss(cid, 1600);
        }
        if (voiceConversationRef.current) startVoiceListening();
        return true;
      } finally {
        if (!succeeded) {
          voiceTurnPendingRef.current = false;
          voiceTurnBaselineIdsRef.current = null;
        }
        if (cid) candidateGuardRef.current.release(cid, succeeded);
        if (mountedRef.current) {
          draftRef.current = "";
          onDraftChange("");
        }
      }
    },
    [claimVoiceTurn, flushPendingMainAnnouncement, onDraftChange, onVoiceSubmit, scheduleCandidateAutoDismiss, sessionId, startVoiceListening, updateCandidate]
  );

  const processVoiceRecording = useCallback(
    async (recorder: MediaRecorder) => {
      const interruption = interruptionRef.current;
      const recover = () => {
        reviewRef.current?.("keep");
        if (playbackHoldRef.current === "checking") setPlaybackHold(null);
        if (interruption && !playbackHoldRef.current) {
          setVoicePhase(speechQueueRunningRef.current ? "speaking" : responseRef.current.assistantResponding ? "waiting" : "listening");
        }
        voiceBargeInRef.current = false;
        voiceInterruptPromiseRef.current = null;
        startVoiceListening();
      };
      clearRecordingTimer();
      cancelVoiceMonitor();
      const chunks = recordingChunksRef.current;
      const detected = voiceDetectedRef.current;
      recordingChunksRef.current = [];
      voiceDetectedRef.current = false;
      setRecording(false);
      if (discardRecordingRef.current || !voiceConversationRef.current) {
        discardRecordingRef.current = false;
        return;
      }
      pendingTurn.current?.hearing(false);
      if (!detected || (!chunks.length && !pendingTurn.current)) {
        if (pendingTurn.current) { startVoiceListening(mediaStreamRef.current, false); return; }
        interruptionRef.current = null;
        if (candidateRef.current?.status === "recording") updateCandidate(null);
        recover();
        return;
      }

      const speechEndAt = performance.now();
      const activeCandidate =
        candidateRef.current && candidateRef.current.source === "live" && !candidateRef.current.submittedOnce
          ? { ...candidateRef.current, status: "transcribing" as const, speechEndAt }
          : { ...createVoiceCandidate("live"), status: "transcribing" as const, speechEndAt };
      clearCandidateFadeTimer();
      updateCandidate(activeCandidate);
      latencyEventRef.current?.({ type: "capture", source: "live", at: speechEndAt, speechEndAt });

      const audio = new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type || "audio/webm" });
      const policy = captureRef.current.turnPolicy;
      const turn = policy ? (pendingTurn.current ??= new VoiceTurn()) : null;
      if (turn && inkGestureActiveRef.current) turn.gesture(true);
      const abort = turn?.lifetime ?? new AbortController();
      if (turn) startVoiceListening(mediaStreamRef.current, false);
      else interruptionRef.current = null;
      let superseded = false;
      transcriptionAbortRef.current = abort;
      setTranscribing(true);
      setVoicePhase("transcribing");
      setError(null);
      // A stalled recognition request must not leave an otherwise healthy reply frozen.
      const timeout = !turn && interruption?.mode === "smart" ? window.setTimeout(() => {
        if (transcriptionAbortRef.current === abort) abort.abort("timeout");
      }, 12_000) : undefined;

      const evaluateCandidateText = (raw: string, sttDoneAt: number) => {
        const sttMs = Math.max(0, Math.round(sttDoneAt - speechEndAt));
        const { correctedText, corrections } = correctVoiceTranscript(raw, vocabularyRef.current);
        const proactiveCommand = pendingApprovalRef.current ?? proactiveActiveRef.current;
        const spokenWindow = interruption?.spokenWindow || getSpokenWindow();
        const expectsReply = Boolean(proactiveCommand || /[?？][”’"']?\s*$/.test(interruption?.spoken ?? currentSpeechRef.current));
        const assistantActive = Boolean(
          interruption ||
          speechQueueRunningRef.current ||
          responseRef.current.assistantResponding ||
          Date.now() - lastTtsEndAtRef.current < 1500
        );
        const classification = classifyInterruption({
          text: correctedText,
          spokenWindow,
          expectsReply,
          paused: playbackHoldRef.current === "paused",
          assistantActive
        });
        return { correctedText, corrections, classification, sttMs, proactiveCommand };
      };

      try {
        let sttDoneAt = performance.now();
        const rawText = turn && policy ? await turn.segment(
          audio,
          lastSound.current,
          policy,
          responseRef.current.messages,
          captureRef.current.transcribeAudio,
          phrase => {
            const { correctedText } = correctVoiceTranscript(phrase, vocabularyRef.current);
            if (
              isEmptyOrSilentRecognition(correctedText) ||
              matchesVoicePhrase(correctedText, endConversationWordsRef.current) ||
              thinkingTrigger(correctedText, longFormTriggerWordsRef.current).matched ||
              (voiceDraftRef.current && (draftFinish.test(correctedText) || draftDiscard.test(correctedText) || stripVoicePhrases(correctedText, longFormFinishWordsRef.current).matched)) ||
              pendingApprovalRef.current ||
              proactiveActiveRef.current
            ) return true;
            if (interruption) {
              const expectsReply = /[?？][”’"']?\s*$/.test(interruption.spoken);
              const cls = classifyInterruption({
                text: correctedText,
                spokenWindow: interruption.spokenWindow || getSpokenWindow(),
                expectsReply,
                paused: playbackHoldRef.current === "paused",
                assistantActive: true
              });
              if (cls.action !== "submit") return true;
            }
            return false;
          },
          (partialRaw, doneAt) => {
            sttDoneAt = doneAt;
            latencyEventRef.current?.({ type: "stt_done", source: "live", at: doneAt, speechEndAt });
            if (!mountedRef.current || !voiceConversationRef.current) return;
            if (isEmptyOrSilentRecognition(partialRaw)) return;
            const { correctedText, corrections, classification, sttMs } = evaluateCandidateText(partialRaw, doneAt);
            if (candidateRef.current?.id === activeCandidate.id) {
              updateCandidate({
                ...candidateRef.current,
                status: classification.action === "submit" ? "transcribing" : classification.action === "ignore" ? "ignored" : "control",
                rawText: partialRaw,
                correctedText,
                editedText: correctedText,
                corrections,
                verdict: classification.verdict,
                verdictReason: classification.reason,
                sttMs
              });
            }
          }, voiceDraftRef.current ?? undefined
        ) : (await captureRef.current.transcribeAudio(audio, abort.signal)).text.trim();
        window.clearTimeout(timeout);
        if (rawText === undefined) { superseded = true; return; }
        if (!turn) {
          sttDoneAt = performance.now();
          latencyEventRef.current?.({ type: "stt_done", source: "live", at: sttDoneAt, speechEndAt });
        }
        if (!mountedRef.current || !voiceConversationRef.current) return;
        abort.signal.throwIfAborted();
        if (turn) {
          pendingTurn.current = null;
          interruptionRef.current = null;
          setVoicePhase("listening");
        }

        // Empty or silent recognition silently clears candidate — never show a noisy "no speech" alert.
        if (isEmptyOrSilentRecognition(rawText)) {
          clearCandidateFadeTimer();
          if (candidateRef.current?.id === activeCandidate.id) updateCandidate(null);
          recover();
          return;
        }

        const { correctedText, corrections, classification, sttMs, proactiveCommand } = evaluateCandidateText(rawText, sttDoneAt);
        let text = correctedText;

        const latest = responseRef.current;
        const active = latest.activeTurnId ?? latest.messages.at(-1)?.turnId;
        if (!text || (interruption && latest.interruptionMode && active && active !== interruption.turnId)) {
          if (candidateRef.current?.id === activeCandidate.id) updateCandidate(null);
          recover();
          return;
        }
        if (matchesVoicePhrase(text, endConversationWordsRef.current)) {
          draftRef.current = "";
          onDraftChange("");
          updateCandidate(null);
          stopVoiceConversation();
          return;
        }

        // Version 2.0: Ignore noise/cough/keyboard/echo/backchannel cleanly without interrupting playback!
        if (classification.action === "ignore") {
          if (candidateRef.current?.id === activeCandidate.id) {
            updateCandidate({
              ...candidateRef.current,
              status: "ignored",
              rawText,
              correctedText: text,
              editedText: text,
              corrections,
              verdict: classification.verdict,
              verdictReason: classification.reason,
              interruptedPlayback: false,
              sttMs
            });
            scheduleCandidateAutoDismiss(activeCandidate.id, 3200);
          }
          draftRef.current = "";
          onDraftChange("");
          recover();
          return;
        }

        // Playback voice control commands ("暂停", "继续", "不用读了")
        if (classification.action !== "submit") {
          if (classification.action === "pause") setPlaybackHold("paused");
          if (classification.action === "resume") setPlaybackHold(null);
          if (classification.action === "mute") {
            const targetTurnId = interruption?.turnId ?? active ?? null;
            mutedTurnRef.current = targetTurnId;
            if (targetTurnId) {
              voiceOwnedTurnIdsRef.current.delete(targetTurnId);
              if (deferredMainTurnIdRef.current === targetTurnId) deferredMainTurnIdRef.current = null;
              if (pendingMainAnnouncementRef.current?.turnId === targetTurnId) pendingMainAnnouncementRef.current = null;
            }
            stopSpeaking();
          }
          if (candidateRef.current?.id === activeCandidate.id) {
            updateCandidate({
              ...candidateRef.current,
              status: "control",
              rawText,
              correctedText: text,
              editedText: text,
              corrections,
              verdict: "control",
              verdictReason: classification.reason,
              interruptedPlayback: false,
              sttMs
            });
            scheduleCandidateAutoDismiss(activeCandidate.id, 2400);
          }
          draftRef.current = "";
          onDraftChange("");
          recover();
          return;
        }

        // A pause ends an audio segment, not necessarily the user's thought. Collect before busy routing.
        if (!proactiveCommand?.expectsCommand) {
          const prior = voiceDraftRef.current;
          const trigger = thinkingTrigger(text, longFormTriggerWordsRef.current);
          const finish = prior || trigger.matched
            ? stripVoicePhrases(trigger.text, [...longFormFinishWordsRef.current, "说完了", "我讲完了", "讲完了"])
            : null;
          const discard = prior && draftDiscard.test(text);
          const done = finish?.matched || (prior && draftFinish.test(text));
          const hold = done || discard ? undefined : trigger.matched ? draftDecision(trigger.text, 'explicit')
            : turn?.hold ?? (!turn && prior ? draftDecision(text, prior.mode) : undefined);
          if (prior || hold || trigger.matched) {
            const part = prior && draftFinish.test(text) ? '' : finish?.matched ? finish.text : trigger.matched ? trigger.text : text;
            const combined = joinVoiceSegments(prior?.text ?? '', part);
            if (hold) {
              if (!prior) stopSpeaking();
              voiceDraftRef.current = { mode: hold, text: combined };
              setVoiceDraft(voiceDraftRef.current);
            } else {
              clearVoiceDraft();
              if (discard || !combined) flushPendingMainAnnouncement();
            }
            if (hold || discard || !combined) {
              updateCandidate(null);
              recover();
              return;
            }
            text = combined;
          } else {
            const cleanedTrailing = stripTrailingFinishPhrases(text, longFormFinishWordsRef.current);
            if (cleanedTrailing) text = cleanedTrailing;
          }
        }

        // Decoupled Voice Frontline: when main flow is busy, DO NOT cancel the running turn or whiteboard pen.
        // Only yield the speaker and hand the utterance to the lightweight frontline router.
        const routeViaFrontline = Boolean(
          responseRef.current.assistantResponding &&
          busySubmitRef.current &&
          !proactiveCommand?.expectsCommand
        );

        let interruptedPlayback = false;
        if (routeViaFrontline) {
          interruptionRef.current = null;
          reviewRef.current?.("keep");
          const shadowedTurnId = responseRef.current.activeTurnId ?? interruption?.turnId ?? active ?? null;
          interruptedPlayback = enterSideChatTakeover(shadowedTurnId);
          voiceInterruptPromiseRef.current = null;
          voiceBargeInRef.current = false;
          if (candidateRef.current?.id === activeCandidate.id) {
            updateCandidate({
              ...candidateRef.current,
              status: "submitting",
              rawText,
              correctedText: text,
              editedText: text,
              corrections,
              verdict: "valid",
              verdictReason: classification.reason,
              interruptedPlayback,
              sttMs
            });
          }
          await submitVoiceText(text, {
            candidateId: activeCandidate.id,
            source: "live",
            speechEndAt,
            busyFrontline: true
          });
          return;
        }

        // Main flow is idle (or handling proactive command / legacy mode without frontline)
        if (interruption || speechQueueRunningRef.current || responseRef.current.assistantResponding) {
          interruptedPlayback = true;
          reviewRef.current?.("begin");
          stopSpeaking();
          if (!proactiveCommand?.expectsCommand) {
            await (interruption?.interrupt ?? responseRef.current.onVoiceInterrupt)?.();
          }
          if (abort.signal.aborted || !voiceConversationRef.current) return;
          reviewRef.current?.(proactiveCommand?.expectsCommand ? "keep" : "discard");
          voiceInterruptPromiseRef.current = null;
          voiceBargeInRef.current = false;
          if (!proactiveCommand?.expectsCommand) {
            mutedTurnRef.current = interruption?.turnId ?? active ?? null;
          }
          voiceResponseBaselineRef.current = null;
          voiceResponseCompleteRef.current = false;
        }

        if (candidateRef.current?.id === activeCandidate.id) {
          updateCandidate({
            ...candidateRef.current,
            status: "submitting",
            rawText,
            correctedText: text,
            editedText: text,
            corrections,
            verdict: "valid",
            verdictReason: classification.reason,
            interruptedPlayback,
            sttMs
          });
        }

        draftRef.current = text;
        onDraftChange(text);

        if (proactiveCommand?.expectsCommand && onProactiveCommand) {
          const handled = await onProactiveCommand(proactiveCommand, text);
          draftRef.current = "";
          onDraftChange("");
          if (handled) {
            proactiveActiveRef.current = null;
            setProactiveQueueVersion((version) => version + 1);
            if (candidateRef.current?.id === activeCandidate.id) {
              updateCandidate({ ...candidateRef.current, status: "submitted", submittedOnce: true });
              scheduleCandidateAutoDismiss(activeCandidate.id, 1500);
            }
            return;
          }
          if (proactiveCommandFallback) {
            void enqueueSpeech([proactiveCommandFallback]);
            return;
          }
        }

        await submitVoiceText(text, { candidateId: activeCandidate.id, source: "live", speechEndAt });
      } catch (transcriptionError) {
        if (turn && pendingTurn.current === turn) {
          pendingTurn.current = null;
          interruptionRef.current = null;
          setVoicePhase("listening");
        }
        if (mountedRef.current && (!abort.signal.aborted || abort.signal.reason === "timeout")) {
          const silent = isEmptyOrSilentRecognition(null, transcriptionError);
          if (silent) {
            setError(null);
            clearCandidateFadeTimer();
            if (candidateRef.current?.id === activeCandidate.id) updateCandidate(null);
          } else {
            setError(!abort.signal.aborted && transcriptionError instanceof Error ? transcriptionError.message : fallbacks.transcriptionFailed);
            if (candidateRef.current?.id === activeCandidate.id) updateCandidate(null);
          }
          if (!playbackHoldRef.current) voiceResponseBaselineRef.current = null;
          voiceSessionCreationPendingRef.current = false;
          recover();
        }
      } finally {
        window.clearTimeout(timeout);
        if (!superseded && transcriptionAbortRef.current === abort) {
          transcriptionAbortRef.current = null;
          if (mountedRef.current) setTranscribing(false);
        }
      }
    },
    [
      cancelVoiceMonitor,
      clearCandidateFadeTimer,
      clearVoiceDraft,
      clearRecordingTimer,
      enqueueSpeech,
      enterSideChatTakeover,
      fallbacks.transcriptionFailed,
      flushPendingMainAnnouncement,
      getSpokenWindow,
      onProactiveCommand,
      onDraftChange,
      proactiveCommandFallback,
      scheduleCandidateAutoDismiss,
      setPlaybackHold,
      startVoiceListening,
      stopSpeaking,
      stopVoiceConversation,
      submitVoiceText,
      updateCandidate
    ]
  );

  useEffect(() => {
    processVoiceRecordingRef.current = processVoiceRecording;
  }, [processVoiceRecording]);

  const startVoiceConversation = useCallback(async (options: { acknowledgeWake?: boolean; startListening?: boolean; stopCurrentSpeech?: boolean } = {}) => {
    if (manualOnly.current || manualRecorder.current) return false;
    if (voiceConversationRef.current) return true;
    const acknowledgeWake = options.acknowledgeWake ?? false;
    const startListeningAfterOpen = options.startListening ?? true;
    const stopCurrentSpeech = options.stopCurrentSpeech ?? true;
    setError(null);
    if (!window.isSecureContext) {
      setError(fallbacks.microphoneSecureContext);
      return false;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError(fallbacks.microphoneUnavailable);
      return false;
    }
    try {
      const [settings, latestCapabilities] = await Promise.all([
        (speechApi ?? getInkVoiceApi()).speechSettings().catch(() => null),
        (speechApi ?? getInkVoiceApi()).speechCapabilities().catch(() => null)
      ]);
      if (latestCapabilities && mountedRef.current) {
        setCapabilities(latestCapabilities);
      }
      if (settings) {
        endConversationWordsRef.current = settings.endConversationWords;
        longFormTriggerWordsRef.current = settings.longFormTriggerWords;
        longFormFinishWordsRef.current = settings.longFormFinishWords;
      }
      if (manualOnly.current || !mountedRef.current) return false;
      if (stopCurrentSpeech) stopSpeaking();
      await preparePlayback();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
      if (!mountedRef.current || manualOnly.current || manualRecorder.current) {
        stream.getTracks().forEach((track) => track.stop());
        return false;
      }
      mediaStreamRef.current = stream;
      setMicMuted(false);
      voiceConversationRef.current = true;
      arbiterRef.current?.setVoiceConversation(true);
      setAutoSpeak(true);
      window.localStorage.setItem(AUTO_SPEAK_STORAGE_KEY, "1");
      if (acknowledgeWake) {
        await enqueueSpeech([WAKE_ACKNOWLEDGEMENT], wakeAudioCacheKey(settings?.synthesis));
      }
      if (!mountedRef.current || !voiceConversationRef.current) return false;
      setVoiceConversation(true);
      if (startListeningAfterOpen) startVoiceListening(stream);
      return true;
    } catch (microphoneError) {
      setError(microphoneErrorMessage(microphoneError, fallbacks));
      stopVoiceConversation();
      return false;
    }
  }, [enqueueSpeech, fallbacks, preparePlayback, startVoiceListening, stopSpeaking, stopVoiceConversation]);

  const toggleVoiceConversation = useCallback(async (acknowledgeWake = false) => {
    if (voiceConversationRef.current) {
      stopVoiceConversation();
      return;
    }
    await startVoiceConversation({ acknowledgeWake, startListening: true, stopCurrentSpeech: true });
  }, [startVoiceConversation, stopVoiceConversation]);

  useEffect(() => {
    if (!autoStartConversationKey || (document.hidden && !voiceConversationRef.current)) return;
    if (autoStartedConversationKeysRef.current.has(autoStartConversationKey)) return;
    if (
      !capabilitiesLoaded ||
      !capabilities.synthesis.enabled ||
      conversationDisabled
    ) {
      return;
    }

    autoStartedConversationKeysRef.current.add(autoStartConversationKey);
    voiceResponseBaselineRef.current = new Set(
      messages
        .filter((message) => message.role === "assistant" && message.turnId !== autoStartConversationKey)
        .map((message) => message.id)
    );
    voiceResponseCompleteRef.current = false;
    // A foreground announcement owns its audio, not the microphone.
    voiceOwnedTurnIdsRef.current.add(autoStartConversationKey);
  }, [
    autoStartConversationKey,
    capabilities.synthesis.enabled,
    capabilitiesLoaded,
    conversationDisabled,
    messages
  ]);

  const drainProactiveNotifications = useCallback(() => {
    const canSpeakHere = arbiterRef.current
      ? arbiterRef.current.canSpeak(voiceConversationRef.current)
      : (!document.hidden || voiceConversationRef.current);
    if (
      proactiveDrainRunningRef.current ||
      voiceDraft ||
      proactiveActiveRef.current ||
      !capabilitiesLoaded ||
      !capabilities.synthesis.enabled ||
      (document.hidden && !voiceConversationRef.current) ||
      !canSpeakHere ||
      assistantResponding ||
      conversationDisabled ||
      recording ||
      playbackHold ||
      transcribing ||
      speaking ||
      speechQueueRunningRef.current ||
      speechQueueRef.current.length > 0
    ) {
      return;
    }

    let next = proactiveQueueRef.current.shift() ?? null;
    while (next && !currentNotificationIdsRef.current.has(next.id)) {
      next = proactiveQueueRef.current.shift() ?? null;
    }
    if (!next) return;

    proactiveDrainRunningRef.current = true;
    void (async () => {
      const suppressAskUserSpeech = shouldSuppressDuplicateAskUserSpeech(next, {
        sessionId: observedSessionRef.current,
        spokenTurnIds: spokenTurnIdsRef.current
      });
      if (suppressAskUserSpeech) {
        await onProactiveActivate?.(next);
        proactiveActiveRef.current = null;
        return;
      }
      const claimed = arbiterRef.current
        ? arbiterRef.current.tryClaim(voiceConversationRef.current)
        : (!document.hidden || voiceConversationRef.current);
      if (!claimed) {
        proactiveActiveRef.current = null;
        return;
      }
      if (voiceConversationRef.current) {
        pauseIdleVoiceRecorder();
        if (next.expectsCommand) proactiveActiveRef.current = next;
      }
      const activated = await onProactiveActivate?.(next);
      if (activated) return;
      if (!next.text.trim()) {
        proactiveActiveRef.current = null;
        return;
      }
      await enqueueSpeech([next.text]);
      if (!next.expectsCommand) proactiveActiveRef.current = null;
    })()
      .catch(() => undefined)
      .finally(() => {
        proactiveDrainRunningRef.current = false;
        setProactiveQueueVersion((version) => version + 1);
      });
  }, [
    assistantResponding,
    voiceDraft,
    capabilities.synthesis.enabled,
    capabilitiesLoaded,
    conversationDisabled,
    enqueueSpeech,
    onProactiveActivate,
    pauseIdleVoiceRecorder,
    playbackHold,
    recording,
    speaking,
    transcribing
  ]);

  useEffect(() => {
    drainProactiveNotifications();
  }, [drainProactiveNotifications, proactiveQueueVersion, speaking, assistantResponding, transcribing]);

  const wake = useVoiceWake({
    available: capabilities.transcription.enabled && capabilities.synthesis.enabled,
    suspended: pushToTalkOnly || voiceConversation || recording || transcribing || speaking,
    disabled: conversationDisabled,
    onWake: () => toggleVoiceConversation(true),
    microphoneUnavailable: fallbacks.microphoneUnavailable,
    microphoneSecureContext: fallbacks.microphoneSecureContext,
    microphoneError: (wakeError) => microphoneErrorMessage(wakeError, fallbacks),
    meter: wakeAnalyserRef.current
  });

  useEffect(() => {
    if (observedSessionRef.current !== sessionId) {
      const continuesCreatedSession = Boolean(
        (voiceConversationRef.current || voiceTurnPendingRef.current) &&
          voiceSessionCreationPendingRef.current &&
          observedSessionRef.current === null &&
          sessionId
      );
      observedSessionRef.current = sessionId;
      voiceSessionCreationPendingRef.current = false;
      if (!continuesCreatedSession) {
        spokenTurnIdsRef.current.clear();
        voiceOwnedTurnIdsRef.current.clear();
        clearVoiceOwnership();
        messageSpeechProgressRef.current = new Map(
          messages
            .filter((message) => message.role === "assistant")
            .map((message) => [message.id, speakableTextFromMessage(message).length])
        );
        transcriptionAbortRef.current?.abort();
        transcriptionAbortRef.current = null;
        const recorder = recorderRef.current;
        if (recorder?.state === "recording") {
          discardRecordingRef.current = true;
          recordingChunksRef.current = [];
          recorder.stop();
        }
        stopVoiceConversation();
        return;
      }
    }

    if (!capabilitiesLoaded || voiceDraft) return;
    if (capabilities.synthesis.enabled) {
      const isMessageVoiceOwned = (message: ConversationMessage): boolean => {
        if (voiceConversationRef.current) return true;
        if (message.turnId && voiceOwnedTurnIdsRef.current.has(message.turnId)) return true;
        if (
          voiceTurnPendingRef.current &&
          (!voiceTurnBaselineIdsRef.current || !voiceTurnBaselineIdsRef.current.has(message.id))
        ) {
          if (message.turnId) voiceOwnedTurnIdsRef.current.add(message.turnId);
          voiceTurnPendingRef.current = false;
          voiceTurnBaselineIdsRef.current = null;
          return true;
        }
        return false;
      };

      const activeMessageIds = new Set<string>();
      let readInFull = false;
      for (const message of messages) {
        if (message.role === 'user' && captureRef.current.turnPolicy) {
          readInFull = wantsFullSpeech(message.parts.map(part => part.type === 'text' ? part.text : '').join(' '));
        }
        if (message.role !== "assistant") continue;
        activeMessageIds.add(message.id);
        const text = speakableTextFromMessage(message, Boolean(captureRef.current.turnPolicy && !readInFull));
        // An initial history snapshot can have consumed the longer written version already.
        if ((messageSpeechProgressRef.current.get(message.id) ?? 0) > text.length) continue;
        const voiceOwned = isMessageVoiceOwned(message);
        const voiceChannelPermitted = autoSpeakRef.current && (voiceConversationRef.current || voiceOwned);
        // Cross-tab Plan A arbitration: only a tab permitted by the speaker lease (active live call
        // or uncontested visible tab) may speak; other tabs advance read offsets without backlog.
        const canSpeakHere = arbiterRef.current
          ? arbiterRef.current.canSpeak(voiceConversationRef.current)
          : (!document.hidden || voiceConversationRef.current);
        const passiveTab = !canSpeakHere;
        if (
          !voiceOwned ||
          !voiceChannelPermitted ||
          passiveTab ||
          message.status === "failed" ||
          voiceBargeInRef.current ||
          mutedTurnRef.current === message.turnId
        ) {
          messageSpeechProgressRef.current.set(message.id, text.length);
          if (
            message.turnId &&
            deferredMainTurnIdRef.current === message.turnId &&
            (message.status === "failed" || mutedTurnRef.current === message.turnId)
          ) {
            deferredMainTurnIdRef.current = null;
          }
          continue;
        }

        // If Voice Frontline side-chat is shadowing this main turn, pause streaming TTS without
        // advancing the consumed offset; once the main turn finishes, serialize any unspoken
        // remainder cleanly behind side-chat on the same single TTS queue.
        if (message.turnId && deferredMainTurnIdRef.current === message.turnId) {
          if (message.status !== "complete") {
            continue;
          }
          deferredMainTurnIdRef.current = null;
          const progress = takeCompletedSpeechText(
            text,
            messageSpeechProgressRef.current.get(message.id) ?? 0,
            true,
            160,
            capabilities.synthesis.mode === "azure"
          );
          if (progress.segments.length > 0) {
            if (frontlineBusyRef.current) {
              pendingMainAnnouncementRef.current = {
                turnId: message.turnId,
                messageId: message.id,
                segments: progress.segments,
                consumedLength: progress.consumedLength
              };
            } else {
              messageSpeechProgressRef.current.set(message.id, progress.consumedLength);
              void enqueueSpeech(progress.segments);
              if (arbiterRef.current?.isHoldingLease() ?? true) {
                spokenTurnIdsRef.current.add(message.turnId);
              }
            }
          } else {
            messageSpeechProgressRef.current.set(message.id, text.length);
          }
          continue;
        }

        const progress = takeCompletedSpeechText(
          text,
          messageSpeechProgressRef.current.get(message.id) ?? 0,
          message.status === "complete",
          160,
          capabilities.synthesis.mode === "azure"
        );
        messageSpeechProgressRef.current.set(message.id, progress.consumedLength);
        if (progress.segments.length > 0) {
          const inkProg = inkProgressRef?.current;
          const shouldWaitForInkWrap = Boolean(
            message.status === "complete" &&
            inkProg?.active &&
            !inkProg.hasMore &&
            inkProg.fraction < 0.65 &&
            inkProg.remainingMs > 3500
          );
          if (shouldWaitForInkWrap) {
            clearDeferredInkWrap();
            const startedAt = Date.now();
            const segmentsToSpeak = progress.segments;
            const turnIdForWrap = message.turnId;
            const messageIdForWrap = message.id;
            const pollWrap = () => {
              if (
                deferredInkWrapRef.current?.messageId !== messageIdForWrap ||
                voiceBargeInRef.current ||
                (turnIdForWrap && mutedTurnRef.current === turnIdForWrap)
              ) {
                clearDeferredInkWrap();
                return;
              }
              const cur = inkProgressRef?.current;
              const elapsed = Date.now() - startedAt;
              if (!cur || !cur.active || cur.fraction >= 0.65 || cur.remainingMs <= 3500 || elapsed >= 4500) {
                clearDeferredInkWrap();
                void enqueueSpeech(segmentsToSpeak);
                if (turnIdForWrap && (arbiterRef.current?.isHoldingLease() ?? true)) {
                  spokenTurnIdsRef.current.add(turnIdForWrap);
                }
                return;
              }
              deferredInkWrapRef.current = {
                timer: window.setTimeout(pollWrap, 160),
                turnId: turnIdForWrap,
                messageId: messageIdForWrap
              };
            };
            deferredInkWrapRef.current = {
              timer: window.setTimeout(pollWrap, 160),
              turnId: turnIdForWrap,
              messageId: messageIdForWrap
            };
          } else {
            void enqueueSpeech(progress.segments);
            if (message.turnId && (arbiterRef.current?.isHoldingLease() ?? true)) {
              spokenTurnIdsRef.current.add(message.turnId);
            }
          }
        }
      }
      for (const messageId of messageSpeechProgressRef.current.keys()) {
        if (!activeMessageIds.has(messageId)) messageSpeechProgressRef.current.delete(messageId);
      }
    } else {
      messageSpeechProgressRef.current = new Map(
        messages
          .filter((message) => message.role === "assistant")
          .map((message) => [message.id, speakableTextFromMessage(message).length])
      );
    }
  }, [autoSpeak, capabilities.synthesis.enabled, capabilities.synthesis.mode, capabilitiesLoaded, clearVoiceOwnership, enqueueSpeech, messages, sessionId, stopVoiceConversation, voiceConversation, voiceDraft]);

  useEffect(() => {
    const baseline = voiceResponseBaselineRef.current;
    if (!voiceConversation || !baseline) return;
    const response = messages.find((message) => message.role === "assistant" && !baseline.has(message.id));
    if (response && response.status !== "streaming") voiceResponseCompleteRef.current = true;
  }, [messages, voiceConversation]);

  useEffect(() => {
    if (!voiceConversation || assistantResponding || speaking || conversationDisabled || playbackHold || recording || transcribing) return;
    if (!voiceResponseCompleteRef.current && (!interruptionMode || (voicePhase !== "waiting" && voicePhase !== "speaking"))) return;
    if (speechQueueRunningRef.current || speechQueueRef.current.length) return;
    const passiveRecorder = recorderRef.current;
    if (passiveRecorder?.state === "recording" && !voiceDetectedRef.current) {
      discardRecordingRef.current = true;
      passiveRecorder.stop();
    }
    voiceResponseBaselineRef.current = null;
    voiceResponseCompleteRef.current = false;
    if (voiceResumeTimerRef.current !== null) window.clearTimeout(voiceResumeTimerRef.current);
    voiceResumeTimerRef.current = window.setTimeout(() => {
      voiceResumeTimerRef.current = null;
      startVoiceListening();
    }, 250);
  }, [assistantResponding, conversationDisabled, interruptionMode, playbackHold, recording, speaking, startVoiceListening, transcribing, voiceConversation, voicePhase]);

  useEffect(() => {
    if (
      !voiceConversation ||
      conversationDisabled ||
      transcribing ||
      (speaking && !interruptionMode) ||
      recorderRef.current ||
      (voiceResponseBaselineRef.current && !interruptionMode) ||
      voiceResumeTimerRef.current !== null
    ) return;
    startVoiceListening();
  }, [conversationDisabled, interruptionMode, speaking, startVoiceListening, transcribing, voiceConversation]);

  const togglePlaybackPause = useCallback(() => {
    if (playbackHoldRef.current === "checking") return;
    const pause = !playbackHoldRef.current;
    setPlaybackHold(pause ? "paused" : null);
    if (voiceConversationRef.current) {
      setVoicePhase(pause ? "listening" : speechQueueRunningRef.current ? "speaking" : responseRef.current.assistantResponding ? "waiting" : "listening");
    }
  }, [setPlaybackHold]);

  const discardResponse = useCallback(() => {
    pendingTurn.current?.cancel();
    pendingTurn.current = null;
    reviewRef.current?.("discard");
    if (interruptionRef.current || transcriptionAbortRef.current) {
      interruptionRef.current = null;
      const recorder = recorderRef.current;
      if (recorder) {
        recorderRef.current = null;
        if (recorder.state === "recording") recorder.stop();
        cancelVoiceMonitor();
        clearRecordingTimer();
        voiceDetectedRef.current = false;
        setRecording(false);
      }
      transcriptionAbortRef.current?.abort();
      transcriptionAbortRef.current = null;
      setTranscribing(false);
      voiceBargeInRef.current = false;
      voiceInterruptPromiseRef.current = null;
    }
    const discardedTurnId = responseRef.current.activeTurnId ?? responseRef.current.messages.at(-1)?.turnId ?? null;
    mutedTurnRef.current = discardedTurnId;
    if (discardedTurnId) voiceOwnedTurnIdsRef.current.delete(discardedTurnId);
    clearVoiceOwnership();
    voiceResponseBaselineRef.current = null;
    voiceResponseCompleteRef.current = false;
    stopSpeaking();
    if (voiceConversationRef.current && !voiceDetectedRef.current && !transcriptionAbortRef.current) {
      setVoicePhase("listening");
      startVoiceListening(mediaStreamRef.current, false);
    }
  }, [cancelVoiceMonitor, clearRecordingTimer, clearVoiceOwnership, startVoiceListening, stopSpeaking]);

  const resumePttHeldPlayback = useCallback(() => {
    if (pttHeldPlaybackRef.current) {
      pttHeldPlaybackRef.current = false;
      if (playbackHoldRef.current === "paused") setPlaybackHold(null);
    }
  }, [setPlaybackHold]);

  const finishRecording = useCallback(
    async (recorder: MediaRecorder) => {
      const stream = mediaStreamRef.current;
      mediaStreamRef.current = null;
      clearRecordingTimer();
      voiceInputRef.current?.disconnect();
      voiceInputRef.current = null;
      voiceAnalyserRef.current = null;
      stream?.getTracks().forEach((track) => track.stop());
      const chunks = recordingChunksRef.current;
      recordingChunksRef.current = [];
      const submitFlow = submitRecordingRef.current;
      submitRecordingRef.current = false;
      const durationMs = pttStartedAtRef.current ? performance.now() - pttStartedAtRef.current : 0;
      pttStartedAtRef.current = 0;

      if (discardRecordingRef.current) {
        discardRecordingRef.current = false;
        setRecording(false);
        if (submitFlow) {
          clearCandidateFadeTimer();
          updateCandidate(null);
          resumePttHeldPlayback();
        }
        return;
      }
      if (!mountedRef.current) {
        setRecording(false);
        return;
      }

      // Empty or ultra-short accidental tap: silently dismiss without error or "no speech" alert.
      if (!chunks.length || (submitFlow && durationMs > 0 && durationMs < 150)) {
        setRecording(false);
        if (submitFlow) {
          clearCandidateFadeTimer();
          updateCandidate(null);
          resumePttHeldPlayback();
        }
        return;
      }

      const speechEndAt = performance.now();
      let activeCandidate = candidateRef.current;
      if (submitFlow) {
        activeCandidate =
          activeCandidate && activeCandidate.source === "ptt" && !activeCandidate.submittedOnce
            ? { ...activeCandidate, status: "transcribing", speechEndAt }
            : { ...createVoiceCandidate("ptt"), status: "transcribing", speechEndAt };
        clearCandidateFadeTimer();
        updateCandidate(activeCandidate);
        latencyEventRef.current?.({ type: "capture", source: "ptt", at: speechEndAt, speechEndAt });
      }

      const audio = new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type || "audio/webm" });
      const abort = new AbortController();
      transcriptionAbortRef.current = abort;
      // Transition atomically from recording -> transcribing so the UI never flickers through an idle gap.
      setTranscribing(true);
      setRecording(false);
      setError(null);
      try {
        const result = await captureRef.current.transcribeAudio(audio, abort.signal);
        const sttDoneAt = performance.now();
        if (!mountedRef.current || abort.signal.aborted) return;
        const rawText = result.text.trim();

        if (submitFlow && activeCandidate) {
          latencyEventRef.current?.({ type: "stt_done", source: "ptt", at: sttDoneAt, speechEndAt });
          const sttMs = Math.max(0, Math.round(sttDoneAt - speechEndAt));
          if (isEmptyOrSilentRecognition(rawText)) {
            clearCandidateFadeTimer();
            updateCandidate(null);
            resumePttHeldPlayback();
            return;
          }

          const { correctedText, corrections } = correctVoiceTranscript(rawText, vocabularyRef.current);
          const assistantActive = Boolean(
            pttHeldPlaybackRef.current ||
            speechQueueRunningRef.current ||
            responseRef.current.assistantResponding
          );
          const classification = classifyInterruption({
            text: correctedText,
            spokenWindow: getSpokenWindow(),
            expectsReply: true,
            paused: true,
            assistantActive
          });

          if (classification.action === "ignore") {
            updateCandidate({
              ...activeCandidate,
              status: "ignored",
              rawText,
              correctedText,
              editedText: correctedText,
              corrections,
              verdict: classification.verdict,
              verdictReason: classification.reason,
              sttMs
            });
            scheduleCandidateAutoDismiss(activeCandidate.id, 3200);
            resumePttHeldPlayback();
            return;
          }

          if (pttSubmitModeRef.current === "confirm") {
            updateCandidate({
              ...activeCandidate,
              status: "reviewing",
              rawText,
              correctedText,
              editedText: correctedText,
              corrections,
              verdict: "valid",
              verdictReason: "松开待确认，可编辑后发送",
              sttMs
            });
            return;
          }

          // PTT auto-submit mode: route via non-interrupting frontline when main flow is busy, otherwise submit directly.
          const routeViaFrontline = Boolean(responseRef.current.assistantResponding && busySubmitRef.current);
          const interruptedPlayback = Boolean(
            pttHeldPlaybackRef.current ||
            speechQueueRunningRef.current ||
            responseRef.current.assistantResponding
          );
          pttHeldPlaybackRef.current = false;
          if (routeViaFrontline) {
            enterSideChatTakeover(responseRef.current.activeTurnId ?? null);
          } else if (interruptedPlayback) {
            stopSpeaking();
            await responseRef.current.onVoiceInterrupt?.();
          }
          if (!mountedRef.current || abort.signal.aborted) return;

          updateCandidate({
            ...activeCandidate,
            status: "submitting",
            rawText,
            correctedText,
            editedText: correctedText,
            corrections,
            verdict: "valid",
            verdictReason: classification.reason,
            interruptedPlayback,
            sttMs
          });
          await submitVoiceText(correctedText, {
            candidateId: activeCandidate.id,
            source: "ptt",
            speechEndAt,
            busyFrontline: routeViaFrontline
          });
          return;
        }

        // Non-submit dictation flow (e.g. standard conversation composer dictation button)
        if (!rawText) return;
        const { correctedText } = correctVoiceTranscript(rawText, vocabularyRef.current);
        const existing = draftRef.current.trim();
        const next = existing ? `${existing}\n${correctedText}` : correctedText;
        draftRef.current = next;
        onDraftChange(next);
      } catch (transcriptionError) {
        if (!abort.signal.aborted && mountedRef.current) {
          const silent = isEmptyOrSilentRecognition(null, transcriptionError);
          if (silent) {
            setError(null);
            if (submitFlow && activeCandidate) {
              clearCandidateFadeTimer();
              updateCandidate(null);
              resumePttHeldPlayback();
            }
          } else {
            setError(transcriptionError instanceof Error ? transcriptionError.message : fallbacks.transcriptionFailed);
            if (submitFlow && activeCandidate) {
              updateCandidate(null);
              resumePttHeldPlayback();
            }
          }
        }
      } finally {
        if (transcriptionAbortRef.current === abort) transcriptionAbortRef.current = null;
        if (mountedRef.current) setTranscribing(false);
      }
    },
    [
      clearCandidateFadeTimer,
      enterSideChatTakeover,
      clearRecordingTimer,
      fallbacks.transcriptionFailed,
      getSpokenWindow,
      onDraftChange,
      resumePttHeldPlayback,
      scheduleCandidateAutoDismiss,
      stopSpeaking,
      submitVoiceText,
      updateCandidate
    ]
  );

  const finishPushToTalk = useCallback((discard = false) => {
    manualRequest.current++;
    const recorder = manualRecorder.current;
    if (!recorder || recorder !== recorderRef.current) return;
    if (discard) discardRecordingRef.current = true;
    if (recorder.state === "recording") recorder.stop();
  }, []);

  const toggleRecording = useCallback(async (submitOnStop = false, hold = false) => {
    setError(null);
    const activeRecorder = recorderRef.current;
    if (hold && (activeRecorder || !manualOnly.current || voiceConversationRef.current)) return;
    if (activeRecorder?.state === "recording") {
      activeRecorder.stop();
      return;
    }
    if (!window.isSecureContext) {
      setError(fallbacks.microphoneSecureContext);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError(fallbacks.microphoneUnavailable);
      return;
    }

    const request = ++manualRequest.current;
    // Version 2.0/3.0: On PTT press, softly pause playback instead of destroying the answer prematurely.
    if (submitOnStop) {
      if (speechQueueRunningRef.current && !playbackHoldRef.current) {
        pttHeldPlaybackRef.current = true;
        setPlaybackHold("paused");
      }
    } else {
      stopSpeaking();
    }
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
      if (!mountedRef.current || request !== manualRequest.current || voiceConversationRef.current || (hold && !manualOnly.current)) {
        stream.getTracks().forEach((track) => track.stop());
        if (submitOnStop) resumePttHeldPlayback();
        return;
      }
      if (submitOnStop && typeof AudioContext !== "undefined") {
        try {
          const ctx = inputContextRef.current ?? new AudioContext();
          inputContextRef.current = ctx;
          if (ctx.state === "suspended") void ctx.resume();
          const input = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 1024;
          analyser.smoothingTimeConstant = 0.2;
          input.connect(analyser);
          voiceInputRef.current = input;
          voiceAnalyserRef.current = analyser;
        } catch {
          // AudioContext meter is purely visual; recording continues without it.
        }
      }
      const mimeType = preferredRecordingMimeType();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      if (hold) manualRecorder.current = recorder;
      recorderRef.current = recorder;
      mediaStreamRef.current = stream;
      recordingChunksRef.current = [];
      discardRecordingRef.current = false;
      submitRecordingRef.current = submitOnStop;
      pttStartedAtRef.current = performance.now();
      if (submitOnStop) {
        clearCandidateFadeTimer();
        updateCandidate(createVoiceCandidate("ptt"));
      }
      recorder.ondataavailable = (event) => {
        if (event.data.size) recordingChunksRef.current.push(event.data);
      };
      recorder.onerror = () => setError(fallbacks.microphoneUnavailable);
      recorder.onstop = () => {
        if (manualRecorder.current === recorder) manualRecorder.current = null;
        if (recorderRef.current !== recorder) return;
        recorderRef.current = null;
        void finishRecording(recorder);
      };
      recorder.start(250);
      recordingTimerRef.current = window.setTimeout(() => {
        if (recorder.state === "recording") recorder.stop();
      }, MAX_RECORDING_DURATION_MS);
      setRecording(true);
    } catch (microphoneError) {
      stream?.getTracks().forEach(track => track.stop());
      if (request !== manualRequest.current || !mountedRef.current) return;
      if (stream && mediaStreamRef.current === stream) {
        mediaStreamRef.current = null;
        recorderRef.current = manualRecorder.current = null;
      }
      if (submitOnStop) {
        updateCandidate(null);
        resumePttHeldPlayback();
      }
      setError(microphoneErrorMessage(microphoneError, fallbacks));
    }
  }, [clearCandidateFadeTimer, fallbacks, finishRecording, resumePttHeldPlayback, setPlaybackHold, stopSpeaking, updateCandidate]);

  const editCandidate = useCallback((text: string) => {
    clearCandidateFadeTimer();
    if (pendingTurn.current) {
      pendingTurn.current.cancel();
      pendingTurn.current = null;
    }
    const current = candidateRef.current;
    if (!current || current.submittedOnce) return;
    updateCandidate({
      ...current,
      status: "reviewing",
      editedText: text,
      verdict: text.trim() ? "valid" : "empty",
      verdictReason: text.trim() ? "已编辑，待发送" : "请输入有效内容"
    });
  }, [clearCandidateFadeTimer, updateCandidate]);

  const submitCandidate = useCallback(async (overrideText?: string) => {
    clearCandidateFadeTimer();
    if (pendingTurn.current) {
      pendingTurn.current.cancel();
      pendingTurn.current = null;
    }
    const current = candidateRef.current;
    if (!current || current.submittedOnce) return;
    const text = (overrideText ?? current.editedText ?? current.correctedText ?? current.rawText).trim();
    if (!text) return;
    const routeViaFrontline = Boolean(responseRef.current.assistantResponding && busySubmitRef.current);
    const shouldInterrupt = Boolean(
      pttHeldPlaybackRef.current ||
      speechQueueRunningRef.current ||
      responseRef.current.assistantResponding
    );
    pttHeldPlaybackRef.current = false;
    if (routeViaFrontline) {
      enterSideChatTakeover(responseRef.current.activeTurnId ?? null);
    } else if (shouldInterrupt) {
      stopSpeaking();
      await responseRef.current.onVoiceInterrupt?.();
    }
    await submitVoiceText(text, {
      candidateId: current.id,
      source: current.source,
      speechEndAt: current.speechEndAt,
      busyFrontline: routeViaFrontline
    });
  }, [clearCandidateFadeTimer, enterSideChatTakeover, stopSpeaking, submitVoiceText]);

  const discardCandidate = useCallback(() => {
    clearCandidateFadeTimer();
    if (pendingTurn.current) {
      pendingTurn.current.cancel();
      pendingTurn.current = null;
    }
    updateCandidate(null);
    draftRef.current = "";
    onDraftChange("");
    resumePttHeldPlayback();
    if (playbackHoldRef.current === 'checking') setPlaybackHold(null);
    if (voiceConversationRef.current) {
      setVoicePhase(speechQueueRunningRef.current ? "speaking" : responseRef.current.assistantResponding ? "waiting" : "listening");
      startVoiceListening();
    }
  }, [clearCandidateFadeTimer, onDraftChange, resumePttHeldPlayback, setPlaybackHold, startVoiceListening, updateCandidate]);

  const submitVoiceDraft = useCallback(async () => {
    const current = voiceDraftRef.current;
    if (!current?.text || voiceDetectedRef.current || pendingTurn.current || transcriptionAbortRef.current) return;
    const busy = Boolean(responseRef.current.assistantResponding && busySubmitRef.current);
    if (busy) enterSideChatTakeover(responseRef.current.activeTurnId ?? null);
    clearVoiceDraft();
    try {
      await submitVoiceText(current.text, { source: 'live', busyFrontline: busy });
    } catch (error) {
      if (!voiceDraftRef.current && voiceConversationRef.current) {
        voiceDraftRef.current = { ...current, mode: 'explicit' };
        setVoiceDraft(voiceDraftRef.current);
      }
      setError(error instanceof Error ? error.message : fallbacks.transcriptionFailed);
    }
  }, [clearVoiceDraft, enterSideChatTakeover, fallbacks.transcriptionFailed, submitVoiceText]);

  const pace = turnPolicy?.pace;
  const submitDraftRef = useRef(submitVoiceDraft);
  submitDraftRef.current = submitVoiceDraft;
  useEffect(() => {
    if (!voiceConversation || !voiceDraft?.text || voiceDraft.mode === 'explicit' || recording || transcribing || micMuted) return;
    let timer: number;
    const commit = () => {
      if (voiceDraftRef.current !== voiceDraft || !voiceConversationRef.current) return;
      if (voiceDetectedRef.current || pendingTurn.current || transcriptionAbortRef.current || inkGestureActiveRef.current || performance.now() - lastSound.current < 400) {
        timer = window.setTimeout(commit, 450);
        return;
      }
      void submitDraftRef.current();
    };
    timer = window.setTimeout(commit, pace === 'thoughtful' ? 12000 : 7000);
    return () => window.clearTimeout(timer);
  }, [voiceDraft, voiceConversation, pace, recording, transcribing, micMuted]);

  const toggleAutoSpeak = useCallback(() => {
    setAutoSpeak((current) => {
      const next = !current;
      autoSpeakRef.current = next;
      writeAutoSpeakPreference(next);
      void persistAutoSpeakPreference(next).finally(() => {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new Event("inkvoice-settings-updated"));
        }
      });
      if (!next) {
        clearDeferredInkWrap();
        stopSpeaking();
      } else {
        void preparePlayback();
      }
      return next;
    });
  }, [clearDeferredInkWrap, preparePlayback, stopSpeaking]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearCandidateFadeTimer();
      stopVoiceConversation();
      transcriptionAbortRef.current?.abort();
      clearRecordingTimer();
      const recorder = recorderRef.current;
      recorderRef.current = null;
      if (recorder?.state === "recording") {
        discardRecordingRef.current = true;
        recordingChunksRef.current = [];
        recorder.stop();
      }
      releaseMicrophone();
      stopSpeaking();
      outputAnalyserRef.current?.disconnect();
      outputAnalyserRef.current = null;
      void audioContextRef.current?.close();
      audioContextRef.current = null;
    };
  }, [clearCandidateFadeTimer, clearRecordingTimer, releaseMicrophone, stopSpeaking, stopVoiceConversation]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  useEffect(() => {
    if (error !== fallbacks.microphoneNotFound) return;
    const clearMissingMicError = () => {
      setError((current) => (current === fallbacks.microphoneNotFound ? null : current));
    };
    const timer = window.setTimeout(clearMissingMicError, 5_000);
    navigator.mediaDevices?.addEventListener?.("devicechange", clearMissingMicError);
    return () => {
      window.clearTimeout(timer);
      navigator.mediaDevices?.removeEventListener?.("devicechange", clearMissingMicError);
    };
  }, [error, fallbacks.microphoneNotFound]);

  return {
    capabilities,
    recording,
    transcribing,
    speaking: speaking && !playbackHold,
    playbackHold,
    togglePlaybackPause,
    discardResponse,
    activeSpeechText,
    onInkGesture: (active: boolean) => {
      inkGestureActiveRef.current = active;
      pendingTurn.current?.gesture(active);
    },
    autoSpeak,
    voiceConversation,
    micMuted: voiceConversation && micMuted,
    toggleMicMute: () => {
      if (!voiceConversationRef.current) return;
      mediaStreamRef.current?.getAudioTracks().forEach((track) => { track.enabled = micMuted; });
      setMicMuted(!micMuted);
    },
    voicePhase,
    voiceDraft,
    clearVoiceDraft,
    submitVoiceDraft,
    meters: metersRef.current,
    wake,
    error: error ?? wake.error,
    clearError,
    toggleRecording,
    finishPushToTalk,
    toggleAutoSpeak,
    toggleVoiceConversation,
    stopSpeaking,
    speakText,
    queueNarration,
    claimVoiceTurn,
    clearVoiceOwnership,
    preparePlayback,
    candidate,
    pttSubmitMode,
    setPttSubmitMode,
    editCandidate,
    submitCandidate,
    discardCandidate,
    speechClockRef
  };
}

export function matchesVoicePhrase(value: string, phrases: string[]) {
  const normalized = normalizeVoicePhrase(value);
  return phrases.map(normalizeVoicePhrase).filter(Boolean).includes(normalized);
}

export function stripVoicePhrases(value: string, phrases: string[]) {
  let text = value;
  let matched = false;
  for (const phrase of phrases) {
    let guard = 0;
    while (guard++ < 8) {
      const range = normalizedPhraseRange(text, phrase);
      if (!range) break;
      text = `${text.slice(0, range.start)}${text.slice(range.end)}`;
      matched = true;
    }
  }
  return { matched, text: trimVoiceCommandPunctuation(text) };
}

export function stripTrailingFinishPhrases(value: string, configuredPhrases: string[]): string {
  const candidates = Array.from(
    new Set(
      [...configuredPhrases, DEFAULT_LONG_FORM_FINISH_WORD, "说完了", "我讲完了", "讲完了"]
        .map((p) => p.trim())
        .filter(Boolean)
    )
  ).sort((a, b) => b.length - a.length);
  let text = value.trim();
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 6) {
    changed = false;
    const trimmedPunct = text.replace(/[\s，。！？,.!?、；;]+$/u, "");
    for (const phrase of candidates) {
      const normalized = phrase.toLocaleLowerCase();
      if (trimmedPunct.toLocaleLowerCase().endsWith(normalized)) {
        const rest = trimVoiceCommandPunctuation(trimmedPunct.slice(0, trimmedPunct.length - phrase.length));
        if (rest) {
          text = rest;
          changed = true;
          break;
        }
      }
    }
  }
  return text;
}

function normalizedPhraseRange(value: string, phrase: string) {
  const target = normalizeVoicePhrase(phrase);
  if (!target) return null;
  let normalized = "";
  const ranges: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index);
    if (codePoint === undefined) break;
    const character = String.fromCodePoint(codePoint);
    const end = index + character.length;
    if (!/[\s\p{P}\p{S}]/u.test(character)) {
      const lowered = character.toLocaleLowerCase();
      normalized += lowered;
      for (let inner = 0; inner < lowered.length; inner += 1) ranges.push({ start: index, end });
    }
    index = end;
  }
  const startIndex = normalized.indexOf(target);
  if (startIndex < 0) return null;
  const start = ranges[startIndex];
  const end = ranges[startIndex + target.length - 1];
  return start && end ? { start: start.start, end: end.end } : null;
}

function trimVoiceCommandPunctuation(value: string) {
  return value.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, "").trim();
}

function normalizeVoicePhrase(value: string) {
  return value.toLocaleLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

function preferredRecordingMimeType() {
  for (const mimeType of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"]) {
    if (MediaRecorder.isTypeSupported(mimeType)) return mimeType;
  }
  return "";
}

function readAutoSpeakPreference() {
  try {
    return window.localStorage.getItem(AUTO_SPEAK_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

function writeAutoSpeakPreference(enabled: boolean) {
  try {
    window.localStorage.setItem(AUTO_SPEAK_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // The gateway remains the authoritative preference store when browser storage is unavailable.
  }
}

async function persistAutoSpeakPreference(autoSpeak: boolean) {
  try {
    const settings = await getInkVoiceApi().speechSettings();
    await getInkVoiceApi().updateSpeechSettings({ ...settings, autoSpeak });
  } catch {
    // Keep the local interaction responsive; settings can still be saved explicitly from Settings.
  }
}

function microphoneErrorMessage(error: unknown, fallbacks: SpeechFallbacks) {
  if (!(error instanceof DOMException)) return error instanceof Error ? error.message : fallbacks.microphoneUnavailable;
  if (error.name === "NotAllowedError" || error.name === "SecurityError") return fallbacks.microphonePermissionDenied;
  if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") return fallbacks.microphoneNotFound;
  if (error.name === "NotReadableError" || error.name === "TrackStartError") return fallbacks.microphoneBusy;
  return error.message || fallbacks.microphoneUnavailable;
}

function rootMeanSquare(samples: Float32Array<ArrayBuffer>) {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

async function cachedSpeechBlob(text: string, cacheKey: string, signal: AbortSignal) {
  let cache: Cache | null = null;
  const request = new Request(new URL(`/__inkvoice_cache__/${WAKE_AUDIO_CACHE}/${cacheKey}`, window.location.origin));
  try {
    cache = await window.caches?.open(WAKE_AUDIO_CACHE);
    const cached = await cache?.match(request);
    if (cached) {
      if (signal.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      return cached.blob();
    }
  } catch (cacheError) {
    if (signal.aborted) throw cacheError;
    cache = null;
  }

  const blob = await getInkVoiceApi().synthesizeSpeech(text, signal);
  if (cache) {
    const response = new Response(blob, {
      headers: { "Content-Type": blob.type || "audio/wav" }
    });
    await cache.put(request, response).catch(() => undefined);
  }
  return blob;
}

function wakeAudioCacheKey(settings?: SpeechSynthesisSettings) {
  const profile = settings?.provider === "edgetts"
    ? {
        provider: settings.provider,
        voice: settings.edgetts.voice,
        rate: settings.edgetts.rate,
        pitch: settings.edgetts.pitch,
        volume: settings.edgetts.volume,
        proxy: settings.edgetts.proxy
      }
    : settings?.provider === "azure"
    ? {
        provider: settings.provider,
        endpoint: settings.azure.endpoint,
        voice: settings.azure.voice,
        style: settings.azure.style,
        rate: settings.azure.rate,
        pitch: settings.azure.pitch,
        volume: settings.azure.volume
      }
    : settings?.provider === "sherpaonnx"
    ? {
        provider: settings.provider,
        baseUrl: settings.sherpaonnx.baseUrl,
        model: settings.sherpaonnx.model,
        speakerId: settings.sherpaonnx.speakerId,
        speed: settings.sherpaonnx.speed,
        sampleRate: settings.sherpaonnx.sampleRate
      }
    : settings?.provider === "minimax"
    ? {
        provider: settings.provider,
        endpoint: settings.minimax.endpoint,
        groupId: settings.minimax.groupId,
        model: settings.minimax.model,
        voiceId: settings.minimax.voiceId,
        speed: settings.minimax.speed,
        volume: settings.minimax.volume,
        pitch: settings.minimax.pitch,
        languageBoost: settings.minimax.languageBoost,
        sampleRate: settings.minimax.sampleRate
      }
    : settings?.provider === "kittentts"
    ? {
        provider: settings.provider,
        baseUrl: settings.kittentts.baseUrl,
        speaker: settings.kittentts.speaker,
        sampleRate: settings.kittentts.sampleRate,
        backend: settings.kittentts.backend
      }
    : {
        provider: settings?.provider ?? "unknown",
        baseUrl: settings?.cosyvoice.baseUrl ?? null,
        mode: settings?.cosyvoice.mode ?? null,
        speaker: settings?.cosyvoice.speaker ?? null,
        sampleRate: settings?.cosyvoice.sampleRate ?? null,
        promptWavPath: settings?.cosyvoice.promptWavPath ?? null,
        promptText: settings?.cosyvoice.promptText ?? null
      };
  const value = JSON.stringify([WAKE_ACKNOWLEDGEMENT, profile]);
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `${(hash >>> 0).toString(36)}-${value.length.toString(36)}`;
}
