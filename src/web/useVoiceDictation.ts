import { useCallback, useEffect, useRef, useState } from "react";
import type { SpeechCapabilities } from "../shared/types.js";
import { getInkVoiceApi, type InkVoiceSpeechApi } from "./sdkApi.js";

const MAX_RECORDING_DURATION_MS = 120_000;

export interface VoiceDictationFallbacks {
  microphoneUnavailable: string;
  microphoneSecureContext: string;
  microphonePermissionDenied: string;
  microphoneNotFound: string;
  microphoneBusy: string;
  transcriptionFailed: string;
}

const DEFAULT_CAPABILITIES: SpeechCapabilities = {
  transcription: { enabled: false, model: null },
  synthesis: { enabled: false, mode: null, streaming: false }
};

function preferredRecordingMimeType() {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return "";
  return ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find((type) =>
    MediaRecorder.isTypeSupported(type)
  ) ?? "";
}

function dictationMicrophoneErrorMessage(error: unknown, fallbacks: VoiceDictationFallbacks) {
  if (!(error instanceof DOMException)) return error instanceof Error ? error.message : fallbacks.microphoneUnavailable;
  if (error.name === "NotAllowedError" || error.name === "SecurityError") return fallbacks.microphonePermissionDenied;
  if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") return fallbacks.microphoneNotFound;
  if (error.name === "NotReadableError" || error.name === "TrackStartError") return fallbacks.microphoneBusy;
  return error.message || fallbacks.microphoneUnavailable;
}

/**
 * Lightweight dictation-only hook for the workspace conversation panel:
 * records microphone audio, transcribes it to text, and writes into the composer draft.
 * Never creates a playback AudioContext, never calls `/api/audio/speech`, and never touches
 * `localStorage("inkvoice:auto-speak")`.
 */
export function useVoiceDictation({
  sessionId,
  draft,
  onDraftChange,
  fallbacks,
  speechApi,
  transcribeAudio = (audio, signal) => (speechApi ?? getInkVoiceApi()).transcribeAudio(audio, signal)
}: {
  sessionId: string | null;
  draft: string;
  onDraftChange: (value: string) => void;
  fallbacks: VoiceDictationFallbacks;
  speechApi?: InkVoiceSpeechApi;
  transcribeAudio?: InkVoiceSpeechApi["transcribeAudio"];
}) {
  const [capabilities, setCapabilities] = useState<SpeechCapabilities>(DEFAULT_CAPABILITIES);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const draftRef = useRef(draft);
  const transcribeAudioRef = useRef(transcribeAudio);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordingChunksRef = useRef<Blob[]>([]);
  const discardRecordingRef = useRef(false);
  const recordingTimerRef = useRef<number | null>(null);
  const transcriptionAbortRef = useRef<AbortController | null>(null);
  const observedSessionRef = useRef<string | null>(sessionId);

  draftRef.current = draft;
  transcribeAudioRef.current = transcribeAudio;

  const clearRecordingTimer = useCallback(() => {
    if (recordingTimerRef.current !== null) {
      window.clearTimeout(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
  }, []);

  const releaseMicrophone = useCallback(() => {
    const stream = mediaStreamRef.current;
    mediaStreamRef.current = null;
    stream?.getTracks().forEach((track) => track.stop());
  }, []);

  useEffect(() => {
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void (speechApi ?? getInkVoiceApi()).speechCapabilities()
        .then((value) => {
          if (revision === request && mountedRef.current) setCapabilities(value);
        })
        .catch(() => undefined);
    };
    refresh();
    window.addEventListener("inkvoice-settings-updated", refresh);
    return () => {
      revision += 1;
      window.removeEventListener("inkvoice-settings-updated", refresh);
    };
  }, []);

  // Cancel any in-flight dictation cleanly when switching sessions
  useEffect(() => {
    if (observedSessionRef.current === sessionId) return;
    observedSessionRef.current = sessionId;
    transcriptionAbortRef.current?.abort();
    transcriptionAbortRef.current = null;
    clearRecordingTimer();
    const recorder = recorderRef.current;
    if (recorder?.state === "recording") {
      discardRecordingRef.current = true;
      recordingChunksRef.current = [];
      recorder.stop();
    } else {
      releaseMicrophone();
    }
  }, [clearRecordingTimer, releaseMicrophone, sessionId]);

  const finishRecording = useCallback(
    async (recorder: MediaRecorder) => {
      releaseMicrophone();
      clearRecordingTimer();
      const chunks = recordingChunksRef.current;
      recordingChunksRef.current = [];
      setRecording(false);
      if (discardRecordingRef.current) {
        discardRecordingRef.current = false;
        return;
      }
      if (!chunks.length || !mountedRef.current) return;

      const audio = new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type || "audio/webm" });
      const abort = new AbortController();
      transcriptionAbortRef.current = abort;
      setTranscribing(true);
      setError(null);
      try {
        const result = await transcribeAudioRef.current(audio, abort.signal);
        if (!mountedRef.current || abort.signal.aborted || !result.text.trim()) return;
        const existing = draftRef.current.trim();
        const next = existing ? `${existing}\n${result.text}` : result.text;
        draftRef.current = next;
        onDraftChange(next);
      } catch (transcriptionError) {
        if (!abort.signal.aborted && mountedRef.current) {
          setError(transcriptionError instanceof Error ? transcriptionError.message : fallbacks.transcriptionFailed);
        }
      } finally {
        if (transcriptionAbortRef.current === abort) transcriptionAbortRef.current = null;
        if (mountedRef.current) setTranscribing(false);
      }
    },
    [clearRecordingTimer, fallbacks.transcriptionFailed, onDraftChange, releaseMicrophone]
  );

  const toggleRecording = useCallback(async () => {
    setError(null);
    const activeRecorder = recorderRef.current;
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

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const mimeType = preferredRecordingMimeType();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorderRef.current = recorder;
      mediaStreamRef.current = stream;
      recordingChunksRef.current = [];
      discardRecordingRef.current = false;
      recorder.ondataavailable = (event) => {
        if (event.data.size) recordingChunksRef.current.push(event.data);
      };
      recorder.onerror = () => setError(fallbacks.microphoneUnavailable);
      recorder.onstop = () => {
        recorderRef.current = null;
        void finishRecording(recorder);
      };
      recorder.start(250);
      recordingTimerRef.current = window.setTimeout(() => {
        if (recorder.state === "recording") recorder.stop();
      }, MAX_RECORDING_DURATION_MS);
      setRecording(true);
    } catch (microphoneError) {
      setError(dictationMicrophoneErrorMessage(microphoneError, fallbacks));
    }
  }, [fallbacks, finishRecording]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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
    };
  }, [clearRecordingTimer, releaseMicrophone]);

  return {
    capabilities,
    transcriptionEnabled: capabilities.transcription.enabled,
    recording,
    transcribing,
    error,
    toggleRecording
  };
}
