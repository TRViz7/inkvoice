import { useEffect, useRef } from "react";
import type { VoiceAudioMeters } from "../useConversationSpeech.js";
import { VoiceLevelReader, type VoicePhaseName, VoiceOnsetDetector } from "../voiceAudioLevels.js";

export type VoiceLevelFrame = {
  /** Smoothed 0..1 amplitude of whichever side of the conversation is currently talking. */
  level: number;
  /** Low / mid / high split of the same signal. */
  bands: readonly number[];
  /** Above zero on the frame a new syllable starts, scaled by how sharp the attack was. */
  onset: number;
  elapsed: number;
};

/**
 * Runs the audio meters on an animation frame and hands each frame to a callback. Deliberately does not put
 * the level into React state: at 60fps that would re-render the whole page every frame. Callers mutate DOM
 * directly through refs instead.
 */
export function useVoiceLevel(
  meters: VoiceAudioMeters | null,
  phase: VoicePhaseName,
  onFrame: (frame: VoiceLevelFrame) => void
) {
  const stateRef = useRef({ meters, phase, onFrame });

  useEffect(() => {
    stateRef.current = { meters, phase, onFrame };
  }, [meters, onFrame, phase]);

  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const reader = new VoiceLevelReader();
    const onset = new VoiceOnsetDetector();
    let frame = 0;
    let timer = 0;
    let last = 0;
    let elapsed = 0;

    const step = (timestamp: number) => {
      frame = window.requestAnimationFrame(step);
      const delta = last ? Math.min((timestamp - last) / 1000, 0.1) : 1 / 60;
      last = timestamp;
      elapsed += delta;
      const { meters: live, phase: current, onFrame: emit } = stateRef.current;
      const { level, bands } = reader.read(live, current);
      emit({ level, bands, onset: onset.detect(level, delta), elapsed });
    };

    // Reduced motion still needs the level, just sampled slowly enough not to read as animation.
    const tick = () => {
      const { meters: live, phase: current, onFrame: emit } = stateRef.current;
      const { level, bands } = reader.read(live, current);
      elapsed += 0.5;
      emit({ level, bands, onset: 0, elapsed });
    };

    const start = () => {
      if (frame || timer) return;
      last = 0;
      if (reduced.matches) {
        tick();
        timer = window.setInterval(tick, 500);
        return;
      }
      frame = window.requestAnimationFrame(step);
    };
    const stop = () => {
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
      if (timer) window.clearInterval(timer);
      timer = 0;
    };

    // A backgrounded voice page should cost nothing.
    const onVisibility = () => (document.hidden ? stop() : start());
    const onPreference = () => {
      stop();
      start();
    };
    document.addEventListener("visibilitychange", onVisibility);
    reduced.addEventListener("change", onPreference);
    start();

    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
      reduced.removeEventListener("change", onPreference);
    };
  }, []);
}
