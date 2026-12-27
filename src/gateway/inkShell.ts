import { assertCompleteInk, normalizeInk, type SketchStroke, type VoiceInkStep } from '../shared/voiceInk.js';
import { designBounds, screenLayout } from '../shared/inkDesign.js';

type Bounds = [number, number, number, number];
type Shell = {
  viewBox: [number, number];
  body: Bounds;
  strokes: SketchStroke[];
  labels: VoiceInkStep[];
  existing: Set<string>;
};

export function extractShell(frame: VoiceInkStep, steps: VoiceInkStep[]): Shell | undefined {
  const layout = screenLayout(frame);
  if (!layout || !frame.viewBox || !frame.strokes) return;
  const {body, boxes} = layout;
  const [left, top] = body;

  const strokes = frame.strokes.filter((_, i) => boxes[i] === body || boxes[i][3] <= top || boxes[i][2] <= left)
    .map(({id, ...stroke}) => stroke);
  const local = steps.filter(s => s?.op === 'write' && s.to === frame.id && !s.hidden && Array.isArray(s.at) &&
    (s.at[0] < left || s.at[1] < top));
  if (!local.length || local.length > 16 || strokes.length > 32) return;
  const labels = normalizeInk({steps: local})?.steps;
  if (labels?.length !== local.length || labels.some(s => !s.at) ||
      !labels.some(s => s.at![1] < top) || !labels.some(s => s.at![1] >= top)) return;
  return { viewBox: frame.viewBox, body, strokes, labels, existing: new Set(steps.map(s => s?.id)) };
}

export function applyShell(steps: VoiceInkStep[], shell?: Shell) {
  if (!shell || !steps.length || steps.length > 48) return steps;
  const normalized = normalizeInk({steps, operation: 'append'});
  // Let the normal tool validator diagnose incomplete calls, including bad tuples.
  try { assertCompleteInk({steps, operation: 'append'}, normalized); } catch { return steps; }
  if (!normalized) return steps;
  const frames = new Map<string, SketchStroke[]>();
  const [left, top, right, bottom] = shell.body;
  const ids = new Set([...shell.existing, ...steps.map(s => s.id)]);
  for (const step of normalized.steps) {
    if (step.op !== 'sketch' || !step.strokes || !step.viewBox || shell.existing.has(step.id) ||
        step.viewBox.some((v, i) => v !== shell.viewBox[i])) continue;
    const content = step.strokes.filter(stroke => {
      const [x, y, x2, y2] = designBounds(stroke);
      if (x2 <= left || y2 <= top) return false;
      return !(x <= left + 2 && y <= top + 2 && x2 >= right - 2 && y2 >= bottom - 2);
    });
    frames.set(step.id, [...shell.strokes, ...content]);
  }
  if (!frames.size) return steps;
  const result: VoiceInkStep[] = [];
  for (const step of normalized.steps) {
    const strokes = step.op === 'sketch' && frames.get(step.id);
    if (strokes) {
      result.push({ ...step, strokes });
      let index = 0;
      for (const {at, text, label, color} of shell.labels) {
        let id: string;
        do { id = `${step.id.slice(0, 36)}_nav_${++index}`; } while (ids.has(id));
        ids.add(id);
        result.push({ op: 'write', id, to: step.id, at, text, label, color });
      }
    } else if (!(step.op === 'write' && step.to && frames.has(step.to) && step.at && (step.at[0] < left || step.at[1] < top))) {
      result.push(step);
    }
  }
  return result;
}
