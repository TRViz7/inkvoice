import type { VoiceAudioMeters, VoiceConversationPhase } from "./useConversationSpeech.js";

export type VoicePhaseName = VoiceConversationPhase | "wake";

/** Which side of the conversation the visuals should follow for a given phase. */
export function meterSideForPhase(phase: VoicePhaseName) {
  return phase === "speaking" ? "output" : "input";
}

/**
 * Reads a live amplitude and low/mid/high band split from the active analyser. Called once per animation
 * frame, so the sample buffers are allocated up front and reused.
 */
export class VoiceLevelReader {
  private timeDomain = new Float32Array(1024);
  private frequency = new Uint8Array(512);
  private smoothedLevel = 0;
  private smoothedBands: [number, number, number] = [0, 0, 0];
  private peak = 0.08;

  read(meters: VoiceAudioMeters | null, phase: VoicePhaseName) {
    const analyser = meters ? (meterSideForPhase(phase) === "output" ? meters.output : meters.input) : null;
    let level = 0;
    const bands: [number, number, number] = [0, 0, 0];

    if (!analyser) {
      // Decay the retained spectrum so the visuals settle instead of freezing on the last live frame.
      for (let index = 0; index < this.frequency.length; index += 1) this.frequency[index] *= 0.9;
    } else {
      if (this.timeDomain.length !== analyser.fftSize) this.timeDomain = new Float32Array(analyser.fftSize);
      if (this.frequency.length !== analyser.frequencyBinCount) this.frequency = new Uint8Array(analyser.frequencyBinCount);
      analyser.getFloatTimeDomainData(this.timeDomain);
      analyser.getByteFrequencyData(this.frequency);

      let sum = 0;
      for (const sample of this.timeDomain) sum += sample * sample;
      level = Math.sqrt(sum / this.timeDomain.length);

      // Split the spectrum into three broad bands; the top of the range carries little energy for speech,
      // so the high band stops at ~60% of the bins to stay responsive.
      const bins = this.frequency.length;
      // Each edge is forced at least one bin past the previous so no band is empty on a small fftSize.
      const edges = [0, 0.06, 0.22, 0.6].reduce<number[]>((accumulated, ratio, index) => {
        accumulated.push(index === 0 ? 0 : Math.max(Math.floor(bins * ratio), accumulated[index - 1] + 1));
        return accumulated;
      }, []);
      for (let band = 0; band < 3; band += 1) {
        let total = 0;
        for (let index = edges[band]; index < edges[band + 1]; index += 1) total += this.frequency[index];
        const width = Math.max(edges[band + 1] - edges[band], 1);
        bands[band] = total / width / 255;
      }
    }

    // Normalise against a decaying peak so quiet microphones still drive a full-range visual.
    this.peak = Math.max(level, this.peak * 0.995, 0.05);
    const normalized = Math.min(level / this.peak, 1.35);

    this.smoothedLevel += (normalized - this.smoothedLevel) * (normalized > this.smoothedLevel ? 0.35 : 0.08);
    for (let band = 0; band < 3; band += 1) {
      const target = bands[band];
      this.smoothedBands[band] += (target - this.smoothedBands[band]) * (target > this.smoothedBands[band] ? 0.4 : 0.1);
    }

    return { level: this.smoothedLevel, bands: this.smoothedBands, hasSignal: Boolean(analyser) };
  }
}

export type VoicePhaseTargets = {
  /** Core radius multiplier. */
  radius: number;
  /** Amplitude of the slow harmonic wobble that keeps the silhouette alive. */
  turbulence: number;
  /** How strongly live audio deforms the silhouette. */
  reactivity: number;
  /** Overall brightness of the glow. */
  intensity: number;
  /** Radius of the soft halo relative to the core. */
  bloom: number;
  /** 0 = listening cyan, 0.5 = thinking indigo, 1 = speaking warm. */
  hue: number;
  /** Vertical squash; above 0 the form tenses and flattens. */
  tension: number;
  /** Strength of the light churning visible inside the form. */
  churn: number;
};

/**
 * Intensity stays low across the board: the presence is built from many faint overlapping veils, so peak
 * brightness has to stay well under 1 or the centre blows out to flat white.
 */
export function phaseTargets(phase: VoicePhaseName, active: boolean, wakeArmed: boolean): VoicePhaseTargets {
  if (!active && phase === "wake") {
    // Standby stays deliberately dark so activation reads as a real change of state.
    return wakeArmed
      ? { radius: 0.9, turbulence: 0.46, reactivity: 0.3, intensity: 0.3, bloom: 1.5, hue: 0.06, tension: 0, churn: 0.3 }
      : { radius: 0.84, turbulence: 0.34, reactivity: 0.08, intensity: 0.19, bloom: 1.3, hue: 0.1, tension: 0, churn: 0.16 };
  }
  if (phase === "idle") return { radius: 0.88, turbulence: 0.42, reactivity: 0.22, intensity: 0.26, bloom: 1.45, hue: 0.06, tension: 0, churn: 0.26 };
  if (phase === "listening") return { radius: 0.96, turbulence: 0.58, reactivity: 0.8, intensity: 0.4, bloom: 1.7, hue: 0, tension: 0, churn: 0.4 };
  if (phase === "hearing") return { radius: 1.02, turbulence: 0.82, reactivity: 1.25, intensity: 0.56, bloom: 1.95, hue: 0, tension: 0, churn: 0.54 };
  // Thinking pulls inward and tenses: smaller, flatter, churning inside, shifted to violet.
  if (phase === "transcribing") return { radius: 0.8, turbulence: 0.6, reactivity: 0.26, intensity: 0.44, bloom: 1.4, hue: 0.5, tension: 0.3, churn: 0.85 };
  if (phase === "waiting") return { radius: 0.76, turbulence: 0.66, reactivity: 0.1, intensity: 0.4, bloom: 1.35, hue: 0.5, tension: 0.42, churn: 1 };
  return { radius: 1.1, turbulence: 0.7, reactivity: 1.1, intensity: 0.62, bloom: 2.2, hue: 1, tension: 0, churn: 0.46 };
}

/** Frame-rate independent exponential approach, so easing feels the same on 60Hz and 144Hz displays. */
export function approach(current: number, target: number, smoothing: number, delta: number) {
  return current + (target - current) * (1 - Math.exp(-smoothing * delta));
}

export function easeTargets(current: VoicePhaseTargets, target: VoicePhaseTargets, delta: number) {
  const next = { ...current };
  for (const key of Object.keys(target) as (keyof VoicePhaseTargets)[]) {
    // Colour and posture shifts read better slightly slower than the size response.
    const smoothing = key === "hue" || key === "tension" ? 3 : 6;
    next[key] = approach(current[key], target[key], smoothing, delta);
  }
  return next;
}

/**
 * Compares a fast and a slow envelope of the signal. When the fast one pulls clearly ahead the speaker has
 * just started a new syllable, which is what spawns a ripple. Rate limited so sustained speech does not
 * flood the scene.
 */
export class VoiceOnsetDetector {
  private fast = 0;
  private slow = 0;
  private cooldown = 0;
  private armed = true;

  detect(level: number, delta: number) {
    this.fast = approach(this.fast, level, 22, delta);
    this.slow = approach(this.slow, level, 2.6, delta);
    this.cooldown = Math.max(this.cooldown - delta, 0);
    const excess = this.fast - this.slow * 1.28;
    // Hysteresis: one attack yields one ripple. Re-arming needs the envelopes to converge again, which
    // stops a single rise from firing repeatedly while the slow envelope is still catching up.
    if (!this.armed) {
      if (excess < 0.008) this.armed = true;
      return 0;
    }
    if (this.cooldown > 0 || level < 0.12 || excess <= 0.035) return 0;
    this.armed = false;
    this.cooldown = 0.11;
    return Math.min(excess * 3.4, 1);
  }
}
