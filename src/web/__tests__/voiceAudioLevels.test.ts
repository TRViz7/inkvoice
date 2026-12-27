import { describe, expect, it } from "vitest";
import { VoiceLevelReader, VoiceOnsetDetector, approach, easeTargets, meterSideForPhase, phaseTargets } from "../voiceAudioLevels.js";

function stubAnalyser(amplitude: number, spectrumValue: number) {
  return {
    fftSize: 8,
    frequencyBinCount: 8,
    getFloatTimeDomainData: (target: Float32Array) => target.fill(amplitude),
    getByteFrequencyData: (target: Uint8Array) => target.fill(spectrumValue)
  } as unknown as AnalyserNode;
}

describe("meterSideForPhase", () => {
  it("follows playback while speaking and the microphone otherwise", () => {
    expect(meterSideForPhase("speaking")).toBe("output");
    for (const phase of ["wake", "idle", "listening", "hearing", "transcribing", "waiting"] as const) {
      expect(meterSideForPhase(phase)).toBe("input");
    }
  });
});

describe("phaseTargets", () => {
  it("separates listening, thinking, and speaking on the colour axis", () => {
    expect(phaseTargets("hearing", true, false).hue).toBe(0);
    expect(phaseTargets("waiting", true, false).hue).toBe(0.5);
    expect(phaseTargets("speaking", true, false).hue).toBe(1);
  });

  it("distinguishes armed standby from a fully idle screen", () => {
    const armed = phaseTargets("wake", false, true);
    const dormant = phaseTargets("wake", false, false);
    expect(armed.intensity).toBeGreaterThan(dormant.intensity);
    expect(armed.reactivity).toBeGreaterThan(dormant.reactivity);
  });

  it("tenses and churns hardest while thinking", () => {
    const thinking = ["transcribing", "waiting"] as const;
    const talking = ["hearing", "speaking", "listening"] as const;
    const quietestThinking = Math.min(...thinking.map((phase) => phaseTargets(phase, true, false).churn));
    for (const phase of thinking) expect(phaseTargets(phase, true, false).tension).toBeGreaterThan(0);
    for (const phase of talking) {
      expect(phaseTargets(phase, true, false).tension).toBe(0);
      expect(phaseTargets(phase, true, false).churn).toBeLessThan(quietestThinking);
    }
  });

  it("pulls inward while thinking and expands while speaking", () => {
    const listening = phaseTargets("hearing", true, false).radius;
    expect(phaseTargets("waiting", true, false).radius).toBeLessThan(listening);
    expect(phaseTargets("speaking", true, false).radius).toBeGreaterThan(listening);
  });

  it("blooms widest while speaking", () => {
    const speaking = phaseTargets("speaking", true, false).bloom;
    for (const phase of ["wake", "idle", "listening", "hearing", "transcribing", "waiting"] as const) {
      expect(phaseTargets(phase, phase !== "wake", false).bloom).toBeLessThan(speaking);
    }
  });

  it("drives the surface hardest when either party is actually talking", () => {
    const quiet = phaseTargets("waiting", true, false).reactivity;
    expect(phaseTargets("hearing", true, false).reactivity).toBeGreaterThan(quiet);
    expect(phaseTargets("speaking", true, false).reactivity).toBeGreaterThan(quiet);
  });
});

describe("approach", () => {
  it("converges toward the target and is frame-rate independent", () => {
    const oneStep = approach(0, 1, 6, 0.1);
    let twoSteps = approach(0, 1, 6, 0.05);
    twoSteps = approach(twoSteps, 1, 6, 0.05);
    expect(twoSteps).toBeCloseTo(oneStep, 10);
  });

  it("stays put when already at the target", () => {
    expect(approach(0.5, 0.5, 6, 0.016)).toBe(0.5);
  });
});

describe("easeTargets", () => {
  it("moves every channel toward the target without overshooting", () => {
    const from = phaseTargets("wake", false, false);
    const to = phaseTargets("speaking", true, false);
    let current = from;
    for (let step = 0; step < 240; step += 1) current = easeTargets(current, to, 1 / 60);
    for (const key of Object.keys(to) as (keyof typeof to)[]) {
      expect(current[key]).toBeCloseTo(to[key], 4);
    }
  });

  it("eases colour more slowly than geometry", () => {
    const from = { ...phaseTargets("hearing", true, false), hue: 0, radius: 0 };
    const to = { ...from, hue: 1, radius: 1 };
    const next = easeTargets(from, to, 1 / 60);
    expect(next.hue).toBeLessThan(next.radius);
  });
});

describe("VoiceOnsetDetector", () => {
  const frame = 1 / 60;

  it("stays silent through steady level with no attack", () => {
    const detector = new VoiceOnsetDetector();
    let fired = 0;
    for (let index = 0; index < 200; index += 1) if (detector.detect(0.5, frame) > 0) fired += 1;
    // The single ramp-in at the very start may fire; sustained level must not keep firing.
    expect(fired).toBeLessThanOrEqual(1);
  });

  it("never fires below the silence floor", () => {
    const detector = new VoiceOnsetDetector();
    for (let index = 0; index < 200; index += 1) expect(detector.detect(0.04, frame)).toBe(0);
  });

  it("fires on a sharp attack after quiet", () => {
    const detector = new VoiceOnsetDetector();
    for (let index = 0; index < 120; index += 1) detector.detect(0.05, frame);
    let strength = 0;
    for (let index = 0; index < 10 && strength === 0; index += 1) strength = detector.detect(0.9, frame);
    expect(strength).toBeGreaterThan(0);
    expect(strength).toBeLessThanOrEqual(1);
  });

  it("rate limits repeated attacks", () => {
    const detector = new VoiceOnsetDetector();
    let fired = 0;
    // Alternating quiet/loud every other frame would fire on every rise without the cooldown.
    for (let index = 0; index < 120; index += 1) if (detector.detect(index % 2 === 0 ? 0.15 : 0.95, frame) > 0) fired += 1;
    expect(fired).toBeGreaterThan(0);
    expect(fired).toBeLessThan(20);
  });
});

describe("VoiceLevelReader", () => {
  it("reports no signal when there is no analyser attached", () => {
    const reader = new VoiceLevelReader();
    const result = reader.read(null, "idle");
    expect(result.hasSignal).toBe(false);
    expect(result.level).toBe(0);
  });

  it("rises toward full range for a steady tone and decays once it stops", () => {
    const reader = new VoiceLevelReader();
    const meters = { input: stubAnalyser(0.3, 200), output: null };
    for (let frame = 0; frame < 60; frame += 1) reader.read(meters, "listening");
    const loud = reader.read(meters, "listening");
    expect(loud.hasSignal).toBe(true);
    expect(loud.level).toBeGreaterThan(0.8);

    for (let frame = 0; frame < 60; frame += 1) reader.read({ input: stubAnalyser(0, 0), output: null }, "listening");
    expect(reader.read({ input: stubAnalyser(0, 0), output: null }, "listening").level).toBeLessThan(0.1);
  });

  it("normalises quiet input against a decaying peak so it still reads full scale", () => {
    const reader = new VoiceLevelReader();
    const quiet = { input: stubAnalyser(0.012, 40), output: null };
    for (let frame = 0; frame < 120; frame += 1) reader.read(quiet, "listening");
    expect(reader.read(quiet, "listening").level).toBeGreaterThan(0.15);
  });

  it("splits the spectrum into three bands", () => {
    const reader = new VoiceLevelReader();
    const meters = { input: stubAnalyser(0.2, 255), output: null };
    for (let frame = 0; frame < 40; frame += 1) reader.read(meters, "listening");
    const { bands } = reader.read(meters, "listening");
    expect(bands).toHaveLength(3);
    for (const band of bands) expect(band).toBeGreaterThan(0.5);
  });

  it("decays the retained bands instead of freezing when the analyser goes away", () => {
    const reader = new VoiceLevelReader();
    const meters = { input: stubAnalyser(0.25, 255), output: null };
    for (let frame = 0; frame < 40; frame += 1) reader.read(meters, "listening");
    const held = reader.read(meters, "listening").bands[0];
    for (let frame = 0; frame < 60; frame += 1) reader.read(null, "listening");
    expect(reader.read(null, "listening").bands[0]).toBeLessThan(held);
  });

  it("reads the playback analyser while speaking", () => {
    const reader = new VoiceLevelReader();
    const meters = { input: stubAnalyser(0, 0), output: stubAnalyser(0.3, 220) };
    for (let frame = 0; frame < 60; frame += 1) reader.read(meters, "speaking");
    expect(reader.read(meters, "speaking").level).toBeGreaterThan(0.8);
  });
});
