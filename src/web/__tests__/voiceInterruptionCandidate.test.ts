import { describe, expect, it } from "vitest";
import {
  classifyInterruption,
  evaluateAcousticFrame,
  PlaybackSpeechGate,
  isLikelyAssistantEcho
} from "../voiceInterruption.js";
import {
  CandidateSubmissionGuard,
  correctVoiceTranscript,
  isEmptyOrSilentRecognition
} from "../voiceCandidate.js";
import { formatDurationCompact, VoiceLatencyTracker } from "../voiceLatency.js";
import { cueMatchesSpeech, normalizeSpokenText, revealedClauseText } from "../../shared/spokenCue.js";

describe("Version 2.0: Acoustic echo gating & semantic interruption classification", () => {
  it('requires sustained speech, tolerates syllable gaps and resets after isolated noises', () => {
    const gate = new PlaybackSpeechGate();
    for (let t = 0; t <= 180; t += 20) expect(gate.update(t, true, 'smart')).toBe(false);
    for (let t = 500; t < 900; t += 20) expect(gate.update(t, t !== 720 && t !== 740, 'smart')).toBe(false);
    expect(gate.update(900, true, 'smart')).toBe(true);
    expect(gate.update(920, true, 'manual')).toBe(false);
  });
  it("suppresses speaker bleed and broadband keyboard clicks before capturing", () => {
    // Active TTS speaker output raises effective acoustic threshold
    const speakerEcho = evaluateAcousticFrame({
      inputRms: 0.045,
      outputRms: 0.14,
      baseThreshold: 0.025,
      responding: true,
      voiceAlreadyDetected: false,
      playbackHeld: false
    });
    expect(speakerEcho.speechDetected).toBe(false);
    expect(speakerEcho.effectiveThreshold).toBeGreaterThan(0.05);

    // Broadband keyboard click (energy spread across all bins, <34% in 280..3400Hz speech band)
    const clickBins = new Uint8Array(512).fill(180);
    for (let i = 3; i <= 75; i++) clickBins[i] = 20;
    const clickFrame = evaluateAcousticFrame({
      inputRms: 0.08,
      outputRms: 0,
      baseThreshold: 0.025,
      responding: true,
      voiceAlreadyDetected: false,
      playbackHeld: false,
      freqBins: clickBins,
      sampleRate: 48_000
    });
    expect(clickFrame.speechDetected).toBe(false);
    expect(clickFrame.speechBandRatio).toBeLessThan(0.34);

    // Clear human voice concentrated inside 280..3400Hz passes cleanly
    const speechBins = new Uint8Array(512).fill(5);
    for (let i = 6; i <= 72; i++) speechBins[i] = 220;
    const voiceFrame = evaluateAcousticFrame({
      inputRms: 0.09,
      outputRms: 0.04,
      baseThreshold: 0.025,
      responding: true,
      voiceAlreadyDetected: false,
      playbackHeld: false,
      freqBins: speechBins,
      sampleRate: 48_000
    });
    expect(voiceFrame.speechDetected).toBe(true);
  });

  it("ignores coughs, keyboard sounds, empty recognition, backchannels, and echoed TTS without stopping playback", () => {
    const spokenWindow = "我们来看一下正弦函数的图像，当 x 等于二分之派时函数取得最大值一。";

    // Echoed assistant speech (exact substring & minor ASR distortion)
    expect(isLikelyAssistantEcho("正弦函数的图像", spokenWindow)).toBe(true);
    expect(isLikelyAssistantEcho("当x等于二分之派时函数取得最大之一", spokenWindow)).toBe(true);

    expect(
      classifyInterruption({
        text: "正弦函数的图像",
        spokenWindow,
        expectsReply: false,
        paused: false,
        assistantActive: true
      })
    ).toMatchObject({ action: "ignore", verdict: "echo" });

    // Non-speech / cough / keyboard / ASR hallucinations
    for (const noise of ["[咳嗽]", "咳咳", "键盘声", "字幕by某某", "   ", "..."]) {
      const cls = classifyInterruption({
        text: noise,
        spokenWindow,
        expectsReply: false,
        paused: false,
        assistantActive: true
      });
      expect(cls.action).toBe("ignore");
      expect(["noise", "empty"]).toContain(cls.verdict);
    }

    // Backchannels do not interrupt ongoing explanation
    expect(
      classifyInterruption({
        text: "嗯嗯好的",
        spokenWindow,
        expectsReply: false,
        paused: false,
        assistantActive: true
      })
    ).toMatchObject({ action: "ignore", verdict: "backchannel" });

    // Playback control commands
    expect(
      classifyInterruption({
        text: "先停一下",
        spokenWindow,
        expectsReply: false,
        paused: false,
        assistantActive: true
      })
    ).toMatchObject({ action: "pause", verdict: "control" });

    // Meaningful user follow-up DOES confirm valid interruption
    expect(
      classifyInterruption({
        text: "把这个箭头画大一点换成红色",
        spokenWindow,
        expectsReply: false,
        paused: false,
        assistantActive: true
      })
    ).toMatchObject({ action: "submit", verdict: "valid" });
  });
});

describe("Version 3.0: Voice candidate correction, empty silence handling, and single-submit idempotency", () => {
  it("strips SenseVoice markup, fixes domain homophones, and normalizes active whiteboard vocabulary", () => {
    const res = correctVoiceTranscript(
      "<|zh|><|NEUTRAL|>把正玄函数的见头往右边挪一下，还有这个 apiGateway",
      ["ApiGateway"]
    );
    expect(res.correctedText).toBe("把正弦函数的箭头往右边挪一下，还有这个 ApiGateway");
    expect(res.corrections.length).toBeGreaterThanOrEqual(3);
  });

  it("classifies empty/silent recognition cleanly without raising technical errors", () => {
    expect(isEmptyOrSilentRecognition("")).toBe(true);
    expect(isEmptyOrSilentRecognition("<|zh|><|NOSPEECH|> ... ")).toBe(true);
    expect(isEmptyOrSilentRecognition(null, new Error("No speech was detected."))).toBe(true);
    expect(isEmptyOrSilentRecognition(null, new Error("Network 502 Bad Gateway"))).toBe(false);
    expect(isEmptyOrSilentRecognition("画个圆")).toBe(false);
  });

  it("enforces strict single-submit idempotency per utterance candidate", () => {
    const guard = new CandidateSubmissionGuard();
    expect(guard.canSubmit("vc-1")).toBe(true);
    expect(guard.claim("vc-1")).toBe(true);
    // Second concurrent/rapid click or timer race MUST be rejected
    expect(guard.claim("vc-1")).toBe(false);
    guard.release("vc-1", true);
    // Even after completion, same candidate can never submit twice
    expect(guard.claim("vc-1")).toBe(false);
    expect(guard.hasSubmitted("vc-1")).toBe(true);

    // If transport failed before reaching server, allow explicit retry
    expect(guard.claim("vc-2")).toBe(true);
    guard.release("vc-2", false);
    expect(guard.claim("vc-2")).toBe(true);
  });
});

describe("Item 1 & Version 4.0: End-to-end voice-to-ink latency telemetry & spoken cue synchronization", () => {
  it("tracks recognition, turn check, model response, first draw action, and first stroke painted", () => {
    const tracker = new VoiceLatencyTracker();
    tracker.beginCapture("live", 1000);
    tracker.markSttDone(1420);
    tracker.markSubmit("live", 1650, 1000);
    tracker.bindTurn("turn-1");
    tracker.markModelFirstResponse("turn-1", 2100);
    tracker.markFirstDrawAction("turn-1", { modelFirstDeltaMs: 380, firstDrawActionMs: 720 }, 2450);
    tracker.markFirstStrokePainted(2510);

    const latest = tracker.getLatest()!;
    expect(latest.sttMs).toBe(420);
    expect(latest.turnCheckMs).toBe(230);
    expect(latest.modelResponseMs).toBe(450);
    expect(latest.firstDrawActionMs).toBe(800);
    expect(latest.firstStrokeMs).toBe(860);
    expect(latest.speechToDrawMs).toBe(1450);
    expect(latest.speechToFirstStrokeMs).toBe(1510);
    expect(latest.serverFirstDrawMs).toBe(720);
    expect(formatDurationCompact(420)).toBe("420ms");
    expect(formatDurationCompact(1510)).toBe("1.51s");
  });

  it("matches spoken math/number equivalents and syllable-weighted clause reveal", () => {
    expect(normalizeSpokenText("45°")).toBe(normalizeSpokenText("四十五度"));
    expect(cueMatchesSpeech("我们把相机倾斜四十五度俯拍", "45°")).toBe(true);
    expect(cueMatchesSpeech("这里画出正弦函数的波浪线", "sin(x)")).toBe(true);
    expect(revealedClauseText("你好世界", 0.5).length).toBeGreaterThanOrEqual(2);
    expect(revealedClauseText("你好世界", 1)).toBe("你好世界");
  });
});
