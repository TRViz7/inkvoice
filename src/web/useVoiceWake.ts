import { useCallback, useEffect, useRef, useState } from "react";
import { getInkVoiceApi } from "./sdkApi.js";

const WAKE_WORD_STORAGE_KEY = "inkvoice:wake-word";
const WAKE_WORDS_STORAGE_KEY = "inkvoice:wake-word-text";
export const DEFAULT_WAKE_WORD = "你好 InkVoice";
const WAKE_LEVEL_THRESHOLD = 0.03;
const WAKE_START_HOLD_MS = 180;
const WAKE_END_SILENCE_MS = 700;
const WAKE_MAX_UTTERANCE_MS = 6_000;

export function useVoiceWake({
  available,
  suspended,
  disabled,
  onWake,
  microphoneUnavailable,
  microphoneSecureContext,
  microphoneError,
  meter
}: {
  available: boolean;
  suspended: boolean;
  disabled: boolean;
  onWake: () => void | Promise<void>;
  microphoneUnavailable: string;
  microphoneSecureContext: string;
  microphoneError: (error: unknown) => string;
  /** Mutable slot the wake analyser is published to, so voice visuals can read levels while standing by. */
  meter?: { input: AnalyserNode | null };
}) {
  const [enabled, setEnabled] = useState(() => readWakePreference());
  const [listening, setListening] = useState(false);
  const [recognizing, setRecognizing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enabledRef = useRef(enabled);
  const mountedRef = useRef(true);
  const startingRef = useRef(false);
  const activatingRef = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const inputRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const speechDetectedRef = useRef(false);
  const frameRef = useRef<number | null>(null);
  const utteranceTimerRef = useRef<number | null>(null);
  const transcriptionAbortRef = useRef<AbortController | null>(null);
  const onWakeRef = useRef(onWake);
  const meterRef = useRef(meter);
  const microphoneErrorRef = useRef(microphoneError);
  const startListeningRef = useRef<() => Promise<void>>(async () => undefined);

  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  useEffect(() => {
    onWakeRef.current = onWake;
  }, [onWake]);

  useEffect(() => {
    meterRef.current = meter;
  }, [meter]);

  useEffect(() => {
    microphoneErrorRef.current = microphoneError;
  }, [microphoneError]);

  useEffect(() => {
    let cancelled = false;
    void getInkVoiceApi()
      .speechSettings()
      .then((settings) => {
        if (!cancelled) setWakeWordsPreference(settings.wakeWords);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const cancelMonitor = useCallback(() => {
    if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
    if (utteranceTimerRef.current !== null) window.clearTimeout(utteranceTimerRef.current);
    utteranceTimerRef.current = null;
  }, []);

  const releaseResources = useCallback(() => {
    cancelMonitor();
    transcriptionAbortRef.current?.abort();
    transcriptionAbortRef.current = null;
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder?.state === "recording") recorder.stop();
    chunksRef.current = [];
    speechDetectedRef.current = false;
    inputRef.current?.disconnect();
    inputRef.current = null;
    analyserRef.current = null;
    if (meterRef.current) meterRef.current.input = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    void contextRef.current?.close();
    contextRef.current = null;
    startingRef.current = false;
    if (mountedRef.current) {
      setListening(false);
      setRecognizing(false);
    }
  }, [cancelMonitor]);

  const finishUtterance = useCallback(
    async (recorder: MediaRecorder, chunks: Blob[]) => {
      if (!chunks.length || !enabledRef.current || activatingRef.current) return;
      const abort = new AbortController();
      transcriptionAbortRef.current = abort;
      if (mountedRef.current) {
        setListening(false);
        setRecognizing(true);
      }
      try {
        const audio = new Blob(chunks, { type: recorder.mimeType || chunks[0].type || "audio/webm" });
        const result = await getInkVoiceApi().transcribeAudio(audio, abort.signal);
        if (!mountedRef.current || !enabledRef.current) return;
        if (matchesWakeWord(result.text)) {
          activatingRef.current = true;
          releaseResources();
          await onWakeRef.current();
          return;
        }
      } catch {
        // Background wake recognition failures are expected for noise and non-speech.
      } finally {
        if (transcriptionAbortRef.current === abort) transcriptionAbortRef.current = null;
        if (mountedRef.current) setRecognizing(false);
      }
      if (enabledRef.current && !activatingRef.current) void startListeningRef.current();
    },
    [releaseResources]
  );

  const beginRecorder = useCallback(
    (stream: MediaStream, analyser: AnalyserNode) => {
      if (!enabledRef.current || recorderRef.current || activatingRef.current) return;
      const mimeType = preferredRecordingMimeType();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorderRef.current = recorder;
      chunksRef.current = [];
      speechDetectedRef.current = false;
      setListening(true);
      setError(null);

      recorder.ondataavailable = (event) => {
        if (!event.data.size) return;
        chunksRef.current.push(event.data);
        if (!speechDetectedRef.current && chunksRef.current.length > 3) chunksRef.current.splice(1, 1);
      };
      recorder.onerror = () => {
        setError(microphoneUnavailable);
        releaseResources();
      };
      recorder.onstop = () => {
        if (recorderRef.current === recorder) recorderRef.current = null;
        cancelMonitor();
        const chunks = chunksRef.current;
        const detected = speechDetectedRef.current;
        chunksRef.current = [];
        speechDetectedRef.current = false;
        if (detected) void finishUtterance(recorder, chunks);
        else if (enabledRef.current && !activatingRef.current) void startListeningRef.current();
      };
      recorder.start(250);

      const samples = new Float32Array(analyser.fftSize);
      let candidateStartedAt: number | null = null;
      let silenceStartedAt: number | null = null;
      const monitor = (now: number) => {
        if (!enabledRef.current || recorder.state !== "recording") return;
        analyser.getFloatTimeDomainData(samples);
        const level = rootMeanSquare(samples);
        if (level >= WAKE_LEVEL_THRESHOLD) {
          silenceStartedAt = null;
          candidateStartedAt ??= now;
          if (!speechDetectedRef.current && now - candidateStartedAt >= WAKE_START_HOLD_MS) {
            speechDetectedRef.current = true;
            utteranceTimerRef.current = window.setTimeout(() => {
              if (recorder.state === "recording") recorder.stop();
            }, WAKE_MAX_UTTERANCE_MS);
          }
        } else {
          candidateStartedAt = null;
          if (speechDetectedRef.current) {
            silenceStartedAt ??= now;
            if (now - silenceStartedAt >= WAKE_END_SILENCE_MS) recorder.stop();
          }
        }
        if (recorder.state === "recording") frameRef.current = window.requestAnimationFrame(monitor);
      };
      frameRef.current = window.requestAnimationFrame(monitor);
    },
    [cancelMonitor, finishUtterance, microphoneUnavailable, releaseResources]
  );

  const missingInput = useRef(false);
  const startListening = useCallback(async () => {
    if (missingInput.current) return;
    if (!mountedRef.current || !enabledRef.current || suspended || disabled || !available || activatingRef.current || recorderRef.current || startingRef.current) return;
    if (!window.isSecureContext) {
      setError(microphoneSecureContext);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError(microphoneUnavailable);
      return;
    }
    startingRef.current = true;
    try {
      const stream = streamRef.current ?? (await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      }));
      if (!mountedRef.current || !enabledRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      const context = contextRef.current ?? new AudioContext();
      contextRef.current = context;
      if (context.state === "suspended") await context.resume();
      let input = inputRef.current;
      let analyser = analyserRef.current;
      if (!input || !analyser) {
        input = context.createMediaStreamSource(stream);
        analyser = context.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.2;
        input.connect(analyser);
        inputRef.current = input;
        analyserRef.current = analyser;
        if (meterRef.current) meterRef.current.input = analyser;
      }
      beginRecorder(stream, analyser);
    } catch (startError) {
      const name = (startError as { name?: string } | null)?.name;
      missingInput.current = name === "NotFoundError" || name === "DevicesNotFoundError";
      if (mountedRef.current) {
        if (missingInput.current) setError(null);
        else setError(microphoneErrorRef.current(startError));
      }
      releaseResources();
    } finally {
      startingRef.current = false;
    }
  }, [available, beginRecorder, disabled, microphoneSecureContext, microphoneUnavailable, releaseResources, suspended]);

  useEffect(() => {
    startListeningRef.current = startListening;
  }, [startListening]);

  useEffect(() => {
    const retry = () => {
      if (!missingInput.current) return;
      missingInput.current = false;
      void startListeningRef.current();
    };
    navigator.mediaDevices?.addEventListener?.("devicechange", retry);
    return () => navigator.mediaDevices?.removeEventListener?.("devicechange", retry);
  }, []);

  const toggle = useCallback(() => {
    const next = !enabledRef.current;
    enabledRef.current = next;
    setEnabled(next);
    setError(null);
    window.localStorage.setItem(WAKE_WORD_STORAGE_KEY, next ? "1" : "0");
    if (next) {
      missingInput.current = false;
      activatingRef.current = false;
      void startListeningRef.current();
    } else {
      releaseResources();
    }
  }, [releaseResources]);

  useEffect(() => {
    if (!enabled || suspended || disabled || !available) {
      if (suspended || disabled || !available) releaseResources();
      return;
    }
    activatingRef.current = false;
    void startListening();
  }, [available, disabled, enabled, releaseResources, startListening, suspended]);

  useEffect(() => {
    return () => {
      mountedRef.current = false;
      releaseResources();
    };
  }, [releaseResources]);

  return { enabled, listening, recognizing, error, toggle };
}

export function matchesWakeWord(value: string, configuredWakeWords: string | string[] = readWakeWordsPreference()) {
  const normalized = value.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
  const wakeWords = (Array.isArray(configuredWakeWords) ? configuredWakeWords : [configuredWakeWords])
    .map(normalizeWakeWord)
    .filter(Boolean);
  const aliases = wakeWords.length ? wakeWords : [normalizeWakeWord(DEFAULT_WAKE_WORD)];
  if (aliases.includes(normalizeWakeWord(DEFAULT_WAKE_WORD))) {
    aliases.push("helloinkvoice", "heyinkvoice", "inkvoice", "你好墨声", "你好因克", "你好英克");
  }
  return [...new Set(aliases)].some((wakeWord) =>
    normalized.includes(wakeWord)
  );
}

export function readWakeWordsPreference() {
  try {
    const stored = window.localStorage.getItem(WAKE_WORDS_STORAGE_KEY)?.trim();
    if (!stored) return [DEFAULT_WAKE_WORD];
    try {
      const parsed = JSON.parse(stored) as unknown;
      if (Array.isArray(parsed)) {
        const values = parsed.filter((value): value is string => typeof value === "string" && Boolean(value.trim())).map((value) => value.trim());
        if (values.length) return values;
      }
    } catch {
      return [stored];
    }
    return [DEFAULT_WAKE_WORD];
  } catch {
    return [DEFAULT_WAKE_WORD];
  }
}

export function setWakeWordsPreference(values: string[]) {
  const next = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  if (!next.length) next.push(DEFAULT_WAKE_WORD);
  window.localStorage.setItem(WAKE_WORDS_STORAGE_KEY, JSON.stringify(next));
  return next;
}

export function readWakeEnabledPreference() {
  return readWakePreference();
}

export function setWakeEnabledPreference(enabled: boolean) {
  window.localStorage.setItem(WAKE_WORD_STORAGE_KEY, enabled ? "1" : "0");
}

function preferredRecordingMimeType() {
  for (const mimeType of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"]) {
    if (MediaRecorder.isTypeSupported(mimeType)) return mimeType;
  }
  return "";
}

function readWakePreference() {
  try {
    return window.localStorage.getItem(WAKE_WORD_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function normalizeWakeWord(value: string) {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

function rootMeanSquare(samples: Float32Array<ArrayBuffer>) {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}
