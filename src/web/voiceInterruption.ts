export type InterruptionMode = "smart" | "free" | "manual";

// Count voiced frames, not wall time: a click followed by silence or a stalled tab is not speech.
export class PlaybackSpeechGate {
  private voicedMs = 0;
  private lastFrame = 0;
  private lastVoice = -Infinity;

  update(now: number, voiced: boolean, mode: InterruptionMode) {
    const delta = now - this.lastFrame;
    this.lastFrame = now;
    if (now - this.lastVoice > 110 || delta > 90 || mode === 'manual') this.voicedMs = 0;
    else if (voiced) this.voicedMs += delta;
    if (voiced) this.lastVoice = now;
    return voiced && this.voicedMs >= (mode === 'free' ? 260 : 360);
  }
}

export type InterruptionAction = "submit" | "pause" | "resume" | "mute" | "ignore";
export type InterruptionVerdict = "valid" | "echo" | "noise" | "backchannel" | "empty" | "control";

export interface InterruptionClassification {
  action: InterruptionAction;
  verdict: InterruptionVerdict;
  reason: string;
}

const storageKey = "inkvoice:voice-interruption";

export function readInterruptionMode(): InterruptionMode {
  try {
    const mode = window.localStorage.getItem(storageKey);
    if (mode === "manual" || mode === "free") return mode;
  } catch {
    // Storage can be unavailable in private browsing.
  }
  return "smart";
}

export function storeInterruptionMode(mode: InterruptionMode) {
  try {
    window.localStorage.setItem(storageKey, mode);
  } catch {
    // The current page still keeps the selected mode.
  }
}

export function normalizeSpeechPhrase(text: string): string {
  return text
    .replace(/<\|[^|>]+\|>/g, "")
    .replace(/[[(（【](?:噪音|杂音|背景音|咳嗽声?|掌声|音乐|笑声|静音|叹气|敲击|键盘声?|noise|silence|music|inaudible|cough(?:ing)?|laughter|applause|typing|sigh)[\])）】]/gi, "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, "");
}

const NOISE_ONLY_PATTERN =
  /^(?:噪音|杂音|背景音|咳嗽声?|咳{1,4}|掌声|音乐|笑声|静音|叹气|敲击|键盘声?|哈{1,4}|呵{1,4}|嘿{1,3}|嘶{1,3}|呼{1,3}|啪{1,3}|哒{1,3}|砰{1,3}|咔{1,3}|喂|noise|silence|music|inaudible|cough(?:ing)?|laughter|applause|typing|uh+|um+|hm+|hmm+|ah+|oh+|er+|tsk|shh+)$/i;

const ASR_HALLUCINATION_PATTERN =
  /^(?:字幕(?:by|制作|组)?.*|感谢观看.*|谢谢收看.*|请订阅.*|thankyouforwatching.*|thanksforwatching.*|subtitlesby.*|mbc.*|amaraorg.*)$/i;

const PAUSE_COMMAND_PATTERN =
  /^(?:等等|等一下|等一等|稍等一下|稍等|先等等|停|先停|停一下|先停一下|暂停|暂停一下|先别说了|holdon|pause|wait)$/;

const MUTE_COMMAND_PATTERN =
  /^(?:你?继续写我自己看|我自己看|不用读了|不用念了|只显示文字|静音播放|stopreading|textonly)$/;

const RESUME_COMMAND_PATTERN =
  /^(?:你?继续|你?继续说|接着说|你接着说|往下说|继续播放|resume|goon|continue)$/;

const BACKCHANNEL_TOKEN =
  "(?:[嗯啊哦噢呃唔哎呀]{1,5}|对{1,4}|是的|好{1,3}的?|行|可以|明白[了]?|知道[了]?|我在听|收到|m+h+m*|uhhuh|ok(?:ay)?|yeah|yep|right|gotit|isee)";
const BACKCHANNEL_PATTERN = new RegExp(`^${BACKCHANNEL_TOKEN}{1,3}$`);

function charBigrams(s: string): Set<string> {
  const out = new Set<string>();
  const chars = Array.from(s);
  for (let i = 0; i < chars.length - 1; i++) {
    out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

/**
 * Detect whether a recognized microphone transcript is acoustic echo of what the assistant
 * is currently speaking or just spoke within the rolling TTS window.
 */
export function isLikelyAssistantEcho(candidateText: string, recentSpokenWindow: string): boolean {
  const candidate = normalizeSpeechPhrase(candidateText);
  const spoken = normalizeSpeechPhrase(recentSpokenWindow);
  if (!candidate || !spoken) return false;
  // Direct substring match for >= 3 CJK chars or >= 6 latin chars
  const cjkLen = (candidate.match(/[\p{Script=Han}]/gu) ?? []).length;
  if ((cjkLen >= 3 || candidate.length >= 6) && spoken.includes(candidate)) {
    return true;
  }
  // Fuzzy bigram containment ratio handles minor 1-2 character ASR distortion of echoed TTS
  if (candidate.length >= 4 && spoken.length >= 4) {
    const candBg = charBigrams(candidate);
    const spokenBg = charBigrams(spoken);
    if (candBg.size >= 3) {
      let overlap = 0;
      for (const bg of candBg) {
        if (spokenBg.has(bg)) overlap++;
      }
      if (overlap / candBg.size >= 0.65) return true;
    }
  }
  return false;
}

/**
 * Full semantic classification of recognized audio while assistant is speaking or idle.
 * Sound alone NEVER cancels TTS; only a confirmed meaningful user utterance (`valid`) triggers interruption.
 */
export function classifyInterruption(input: {
  text: string;
  spokenWindow: string;
  expectsReply: boolean;
  paused: boolean;
  assistantActive: boolean;
}): InterruptionClassification {
  const { text, spokenWindow, expectsReply, paused, assistantActive } = input;
  const trimmed = text.trim();
  if (!trimmed) {
    return { action: "ignore", verdict: "empty", reason: "未检测到语音" };
  }
  const phrase = normalizeSpeechPhrase(trimmed);
  if (!phrase) {
    return { action: "ignore", verdict: "empty", reason: "未检测到有效文字" };
  }
  if (NOISE_ONLY_PATTERN.test(phrase) || ASR_HALLUCINATION_PATTERN.test(phrase)) {
    return { action: "ignore", verdict: "noise", reason: "环境噪音/非人声，不打断回答" };
  }
  if (assistantActive && !paused && isLikelyAssistantEcho(trimmed, spokenWindow)) {
    return { action: "ignore", verdict: "echo", reason: "检测到助手播报回声，已自动忽略" };
  }
  if (assistantActive && PAUSE_COMMAND_PATTERN.test(phrase)) {
    return { action: "pause", verdict: "control", reason: "暂停播报" };
  }
  if (assistantActive && MUTE_COMMAND_PATTERN.test(phrase)) {
    return { action: "mute", verdict: "control", reason: "静音播报" };
  }
  if ((paused || (assistantActive && !expectsReply)) && RESUME_COMMAND_PATTERN.test(phrase)) {
    return { action: "resume", verdict: "control", reason: "继续播报" };
  }
  if (assistantActive && !expectsReply && BACKCHANNEL_PATTERN.test(phrase)) {
    return { action: "ignore", verdict: "backchannel", reason: "简短附和，继续当前回答" };
  }
  // Single isolated non-command character while assistant is actively speaking (often cough/click misheard as 1 syllable)
  if (assistantActive && !expectsReply && Array.from(phrase).length === 1 && !/^(?:停|错|不|改|换|删|画)$/.test(phrase)) {
    return { action: "ignore", verdict: "noise", reason: "单字杂音，不打断回答" };
  }
  return {
    action: "submit",
    verdict: "valid",
    reason: assistantActive ? "有效接话，将切换处理新输入" : "有效输入"
  };
}

/** Backward-compatible helper used by existing callers and tests. */
export function interruptionIntent(text: string, spoken: string, expectsReply: boolean, paused: boolean): InterruptionAction {
  return classifyInterruption({
    text,
    spokenWindow: spoken,
    expectsReply,
    paused,
    assistantActive: true
  }).action;
}

/**
 * Acoustic echo & speech-band energy gate evaluated per animation frame during VAD monitoring.
 * Combines live TTS output RMS with microphone speech-band (300Hz..3400Hz) energy ratio so
 * speaker bleed, low-frequency desk thumps, and broadband keyboard clicks are suppressed before capture.
 */
export function evaluateAcousticFrame(input: {
  inputRms: number;
  outputRms: number;
  baseThreshold: number;
  responding: boolean;
  voiceAlreadyDetected: boolean;
  playbackHeld: boolean;
  freqBins?: Uint8Array | null;
  sampleRate?: number;
}): { speechDetected: boolean; effectiveThreshold: number; speechBandRatio: number } {
  const {
    inputRms,
    outputRms,
    baseThreshold,
    responding,
    voiceAlreadyDetected,
    playbackHeld,
    freqBins,
    sampleRate = 48_000
  } = input;

  // Dynamic echo-aware threshold when TTS audio is actively coming out of the speakers.
  const ttsPlaying = responding && !playbackHeld && outputRms > 0.012;
  let effectiveThreshold = baseThreshold;
  if (responding && !voiceAlreadyDetected && !playbackHeld) {
    effectiveThreshold = Math.max(baseThreshold * 1.35, ttsPlaying ? outputRms * 0.38 + baseThreshold * 0.9 : baseThreshold * 1.35);
    effectiveThreshold = Math.min(effectiveThreshold, 0.14);
  }

  let speechBandRatio = 1;
  if (freqBins && freqBins.length >= 16 && !voiceAlreadyDetected) {
    const nyquist = sampleRate / 2;
    const hzPerBin = nyquist / freqBins.length;
    const lowBin = Math.max(1, Math.floor(280 / hzPerBin));
    const highBin = Math.min(freqBins.length - 1, Math.ceil(3400 / hzPerBin));
    let speechEnergy = 0;
    let totalEnergy = 0;
    for (let i = 1; i < freqBins.length; i++) {
      const v = freqBins[i];
      totalEnergy += v;
      if (i >= lowBin && i <= highBin) speechEnergy += v;
    }
    if (totalEnergy > 24) {
      speechBandRatio = speechEnergy / totalEnergy;
    }
  }

  // Require human voice spectral concentration (> 0.36) on onset to reject sharp broadband clicks/thumps
  const passesEnergy = inputRms >= effectiveThreshold;
  const passesSpectrum = voiceAlreadyDetected || speechBandRatio >= 0.34;
  return {
    speechDetected: passesEnergy && passesSpectrum,
    effectiveThreshold,
    speechBandRatio
  };
}
