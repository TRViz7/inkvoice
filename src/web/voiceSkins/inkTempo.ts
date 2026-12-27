import type { Mark } from './inkScene.js';

export const tempos = { slow: ['舒展', 'Unhurried'], natural: ['从容', 'Natural'], brisk: ['明快', 'Brisk'] } as const;
export type Tempo = keyof typeof tempos;

export const MIN_INK_SPEED = 0.5;
export const MAX_INK_SPEED = 3.0;
export const DEFAULT_INK_SPEED = 1.0;
export const INK_SPEED_PRESETS = [0.7, 1.0, 1.5, 2.0, 3.0] as const;
const INK_SPEED_KEY = 'inkvoice.ink.speed';

export function clampInkSpeed(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_INK_SPEED;
  return Math.round(Math.max(MIN_INK_SPEED, Math.min(MAX_INK_SPEED, value)) * 10) / 10;
}

export function formatInkSpeed(speed: number): string {
  const clamped = clampInkSpeed(speed);
  return `${Number.isInteger(clamped) ? clamped.toFixed(0) : clamped.toFixed(1)}x`;
}

export function readInkSpeed(): number {
  try {
    const raw = localStorage.getItem(INK_SPEED_KEY);
    if (raw != null && raw.trim()) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return clampInkSpeed(parsed);
    }
  } catch { /* Browser storage is optional. */ }
  return DEFAULT_INK_SPEED;
}

export function storeInkSpeed(speed: number): number {
  const clamped = clampInkSpeed(speed);
  try {
    localStorage.setItem(INK_SPEED_KEY, String(clamped));
  } catch { /* Browser storage is optional. */ }
  return clamped;
}

// Preserve a position inside the last group while a streamed step can still grow.
export function inkTimeline(groups: { marks: readonly unknown[] }[]) {
  const offsets = [0];
  for (const group of groups) offsets.push(offsets[offsets.length - 1] + group.marks.length);
  const total = offsets[offsets.length - 1];
  return {
    total,
    index(step: number, mark: number) {
      return Math.min(total, (offsets[step] ?? total) + mark);
    },
    position(index: number, growing: boolean) {
      const value = Math.max(0, Math.min(total, index));
      let step = 0;
      while (step < groups.length && offsets[step + 1] <= value) step++;
      if (growing && step && step === groups.length) step--;
      return { step, mark: value - offsets[step] };
    }
  };
}

export function inkCatchUp(tempo: Tempo, pending: number, wrappingUp = false) {
  if (tempo === 'slow' || pending <= 8) return 1;
  const floor = wrappingUp
    ? (tempo === 'brisk' ? 0.16 : 0.22)
    : (tempo === 'brisk' ? 0.25 : 0.32);
  return Math.max(floor, Math.sqrt(8 / pending));
}

export function readTempo(): Tempo {
  try {
    const v = localStorage.getItem('inkvoice.ink.tempo');
    if (v === 'slow' || v === 'brisk') return v;
  } catch { /* Browser storage is optional. */ }
  return 'natural';
}

export function strokeTime(mark: Mark, distance: number, bend: number) {
  if (mark.duration) return mark.duration * 1000;
  if (mark.pointer) return 880;
  const weight = mark.role === 'title' ? 1.17 : mark.role === 'annotation' ? 0.88 : 1;
  if (mark.letter) {
    if (!mark.path) return 205 * weight;
    const n = Math.max(1, mark.glyphSize ?? 1);
    return weight * Math.min(178, 23 + 138 / n + Math.min(60, distance * 1.45));
  }
  if (mark.hachure) return Math.min(480, 112 + distance * 0.11);
  if (mark.fast) return Math.min(220, 55 + distance * 0.52);
  if (mark.composed) {
    if (mark.wash) return Math.min(1450, 380 + distance * 0.86);
    return Math.min(2700, 155 + 3.4 * Math.min(420, distance) * bend + Math.max(0, distance - 420) * 0.85);
  }
  return weight * Math.min(1500, 90 + 2.05 * Math.min(380, distance) * bend + Math.max(0, distance - 380) * 0.39);
}

export function tempoScale(tempo: Tempo, remaining: number, speechMs?: number) {
  const pace = tempo === 'slow' ? 1.42 : tempo === 'brisk' ? 0.68 : 1;
  // Only gently catch up to speech. Long demonstrations have no fixed deadline.
  return pace * (speechMs == null ? 1 : Math.max(0.78, Math.min(1.12, speechMs / Math.max(1, remaining * pace))));
}

/**
 * Smooth wrap-up alignment for composed illustrations when the closing voice narration is active.
 * Keeps strokes graceful (never teleporting) while converging toward the spoken ending.
 */
export function composedSpeechAlign(basePace: number, remaining: number, speechMs?: number): number {
  if (speechMs == null || speechMs <= 120 || remaining <= 0) return basePace;
  const expectedMs = remaining * basePace;
  if (expectedMs <= speechMs) return basePace;
  const ratio = Math.max(0.35, Math.min(1.0, speechMs / expectedMs));
  return basePace * ratio;
}
