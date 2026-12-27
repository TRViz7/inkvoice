import type { InterruptionVerdict } from "./voiceInterruption.js";

export type VoiceCandidateSource = "live" | "ptt";
export type PttSubmitMode = "auto" | "confirm";

export type VoiceCandidateStatus =
  | "recording"
  | "transcribing"
  | "reviewing"
  | "ignored"
  | "control"
  | "submitting"
  | "submitted"
  | "discarded";

export type VoiceCandidateVerdict = "pending" | InterruptionVerdict;

export interface TranscriptCorrection {
  from: string;
  to: string;
  reason: string;
}

export interface VoiceCandidate {
  id: string;
  source: VoiceCandidateSource;
  status: VoiceCandidateStatus;
  rawText: string;
  correctedText: string;
  editedText: string;
  corrections: TranscriptCorrection[];
  verdict: VoiceCandidateVerdict;
  verdictReason: string;
  interruptedPlayback: boolean;
  createdAt: number;
  speechEndAt?: number;
  sttMs?: number;
  submittedOnce: boolean;
}

const PTT_SUBMIT_MODE_KEY = "inkvoice.voice.ptt-submit-mode";

export function readPttSubmitMode(): PttSubmitMode {
  try {
    return window.localStorage.getItem(PTT_SUBMIT_MODE_KEY) === "confirm" ? "confirm" : "auto";
  } catch {
    return "auto";
  }
}

export function storePttSubmitMode(mode: PttSubmitMode) {
  try {
    window.localStorage.setItem(PTT_SUBMIT_MODE_KEY, mode);
  } catch {
    // Storage may be unavailable in private browsing.
  }
}

const DOMAIN_CORRECTIONS: Array<{ pattern: RegExp; replace: string; label: string }> = [
  { pattern: /正[玄贤]|政弦/g, replace: "正弦", label: "数学术语纠错" },
  { pattern: /余玄|于弦/g, replace: "余弦", label: "数学术语纠错" },
  { pattern: /正且/g, replace: "正切", label: "数学术语纠错" },
  { pattern: /抛物先|炮物线/g, replace: "抛物线", label: "数学术语纠错" },
  { pattern: /坐表/g, replace: "坐标", label: "画布术语纠错" },
  { pattern: /见头|剑头|剪头/g, replace: "箭头", label: "画布术语纠错" },
  { pattern: /三叫形|三脚形/g, replace: "三角形", label: "几何术语纠错" },
  { pattern: /圆行|园形/g, replace: "圆形", label: "几何术语纠错" },
  { pattern: /白版/g, replace: "白板", label: "画布术语纠错" },
  { pattern: /画版/g, replace: "画板", label: "画布术语纠错" },
  { pattern: /画部/g, replace: "画布", label: "画布术语纠错" },
  { pattern: /(刚才|之前|前面|上次|打开|调出|把)的?(那[个张幅]?)话/g, replace: "$1$2画", label: "同音字纠错" }
];

export function createVoiceCandidate(source: VoiceCandidateSource): VoiceCandidate {
  return {
    id: `vc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    source,
    status: "recording",
    rawText: "",
    correctedText: "",
    editedText: "",
    corrections: [],
    verdict: "pending",
    verdictReason: "",
    interruptedPlayback: false,
    createdAt: Date.now(),
    submittedOnce: false
  };
}

/**
 * Clean ASR markup artifacts and apply domain-aware whiteboard/math homophone corrections.
 * Returns both corrected text and explicit correction diffs for transparent display in the candidate card.
 */
export function correctVoiceTranscript(
  rawText: string,
  vocabulary?: readonly string[]
): { correctedText: string; corrections: TranscriptCorrection[] } {
  const corrections: TranscriptCorrection[] = [];
  let text = rawText.trim();

  // 1. Strip ASR control tags (e.g. FunASR SenseVoice <|zh|><|NEUTRAL|><|Speech|>)
  const stripped = text
    .replace(/<\|[^|>]+\|>/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/([，。！？,.!?])\1+/g, "$1")
    .trim();
  if (stripped !== text) {
    corrections.push({ from: text, to: stripped, reason: "清理识别标记" });
    text = stripped;
  }

  // 2. Domain-specific homophone corrections
  for (const rule of DOMAIN_CORRECTIONS) {
    rule.pattern.lastIndex = 0;
    const match = rule.pattern.exec(text);
    if (!match) continue;
    rule.pattern.lastIndex = 0;
    const next = text.replace(rule.pattern, rule.replace);
    if (next !== text) {
      corrections.push({ from: match[0], to: rule.replace.includes("$1") ? next : rule.replace, reason: rule.label });
      text = next;
    }
  }

  // 3. Active whiteboard vocabulary normalization (case-preserving match for technical/ASCII labels)
  if (vocabulary && vocabulary.length > 0 && text) {
    for (const term of vocabulary) {
      const cleanTerm = term.trim();
      if (cleanTerm.length < 2 || cleanTerm.length > 32) continue;
      if (!/^[a-zA-Z][a-zA-Z0-9_.-]+$/.test(cleanTerm)) continue;
      const escaped = cleanTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`\\b${escaped}\\b`, "gi");
      const matched = text.match(re);
      if (matched && matched.some(m => m !== cleanTerm)) {
        const next = text.replace(re, cleanTerm);
        if (next !== text) {
          corrections.push({ from: matched[0], to: cleanTerm, reason: "画布术语匹配" });
          text = next;
        }
      }
    }
  }

  return { correctedText: text.trim(), corrections };
}

/**
 * Determine whether an ASR result or error represents empty/silent speech that must NEVER
 * raise a red technical error banner.
 */
export function isEmptyOrSilentRecognition(text: string | null | undefined, error?: unknown): boolean {
  if (error !== undefined && error !== null) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/no speech was detected|audio recording is empty|empty audio|silent|too short|no audio/i.test(msg)) {
      return true;
    }
    return false;
  }
  const cleaned = (text ?? "")
    .replace(/<\|[^|>]+\|>/g, "")
    .replace(/[\s\p{P}\p{S}]/gu, "");
  return cleaned.length === 0;
}

/**
 * Strict idempotency guard ensuring one voice candidate / utterance is submitted AT MOST ONCE
 * even across rapid UI clicks, Enter key + auto-timer races, or multi-segment merges.
 */
export class CandidateSubmissionGuard {
  private readonly submittedIds = new Set<string>();
  private inFlightId: string | null = null;

  canSubmit(candidateId: string): boolean {
    if (!candidateId) return false;
    return !this.submittedIds.has(candidateId) && this.inFlightId !== candidateId;
  }

  claim(candidateId: string): boolean {
    if (!this.canSubmit(candidateId)) return false;
    this.inFlightId = candidateId;
    this.submittedIds.add(candidateId);
    if (this.submittedIds.size > 128) {
      const oldest = this.submittedIds.values().next().value;
      if (oldest) this.submittedIds.delete(oldest);
    }
    return true;
  }

  release(candidateId: string, succeeded: boolean) {
    if (this.inFlightId === candidateId) this.inFlightId = null;
    // If submission actually failed before reaching the server, allow explicit manual retry.
    if (!succeeded) this.submittedIds.delete(candidateId);
  }

  hasSubmitted(candidateId: string): boolean {
    return this.submittedIds.has(candidateId);
  }

  reset() {
    this.submittedIds.clear();
    this.inFlightId = null;
  }
}
