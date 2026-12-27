import { mapStroke, resolveInkEdits, strokeBounds } from './inkGeometry.js';
import type { SketchStroke, VoiceInkStep } from './voiceInk.js';

type Side = VoiceInkStep['side'];

/**
 * Conservative directional hint extractor ONLY used when the model completely omitted `side`.
 * Strips negated clauses ("不要放下面", "别画在下边", "而不是下方") so negated directions
 * NEVER hijack placement (e.g. "画在旁边而不是下边" -> 'beside', NEVER 'below').
 */
export function requestedSide(message: string): Side {
  if (!message.trim()) return undefined;
  // Strip negated direction clauses before inspecting desired placement.
  const cleaned = message
    .replace(/(?:不要|别|不是|而不是|而非|不要放|别放|不要画|别画)[^，。！？,.!?；;]*/g, ' ')
    .replace(/\b(?:not|don't|instead of|rather than)\s+(?:on\s+the\s+|to\s+the\s+)?(?:left|right|above|below|under|bottom|top)\b/gi, ' ');

  const sides: Side[] = [];
  if (/左[侧边面方]|on the left|to the left/i.test(cleaned)) sides.push('left');
  if (/右[侧边面方]|on the right|to the right/i.test(cleaned)) sides.push('right');
  if (/上[方边面]|\babove\b/i.test(cleaned)) sides.push('above');
  if (/下[方边面]|\bbelow\b/i.test(cleaned)) sides.push('below');
  if (sides.length) return sides.length === 1 ? sides[0] : undefined;
  if (/旁边|边上|\bbeside\b|\bnext to\b/i.test(cleaned)) return 'beside';
  return undefined;
}

// Keep a correctly composed object in place. Only translate the new strokes,
// never scale or move the existing drawing to make room at an edge.
function place(strokes: SketchStroke[], target: SketchStroke[], side: Side) {
  if (!side || !target.length) return strokes;
  const a = strokeBounds(target), b = strokeBounds(strokes);
  const horizontal = side !== 'above' && side !== 'below';
  const before = side === 'left' || side === 'above' || (side === 'beside' && b.right <= a.left);
  const gap = horizontal ? (before ? a.left - b.right : b.left - a.right) : (before ? a.top - b.bottom : b.top - a.bottom);
  const shift = gap >= 1 && gap <= 8 ? 0 : (before ? -1 : 1) * (3 - gap);
  const dx = horizontal ? shift : b.left >= a.right || b.right <= a.left ? (a.left + a.right - b.left - b.right) / 2 : 0;
  const dy = !horizontal ? shift : b.top >= a.bottom || b.bottom <= a.top ? (a.top + a.bottom - b.top - b.bottom) / 2 : 0;
  return strokes.map(s => mapStroke(s, (x, y) => [x + dx, y + dy]));
}

const NON_SKETCH_ANCHOR_OPS = new Set<VoiceInkStep['op']>(['write', 'box', 'arrow', 'plot', 'smile', 'group', 'callout']);

// Bind follow-up additions cleanly to existing sketches or non-sketch anchors
// while always honoring explicit `step.side` from the model.
export function attachInk(previous: VoiceInkStep[], incoming: VoiceInkStep[], message: string) {
  const squares = new Map<string, SketchStroke[]>();
  const frames = new Set<string>();
  const owners = new Map<string, string>();
  const parts = new Map<string, SketchStroke[]>();
  const nonSketchAnchors = new Set<string>();
  const erased = new Set<string>();

  function register(step: VoiceInkStep) {
    if (step.hidden) return;
    if (step.viewBox) frames.add(step.id);
    if (NON_SKETCH_ANCHOR_OPS.has(step.op)) {
      nonSketchAnchors.add(step.id);
      return;
    }
    if (!step.strokes?.length) return;
    const id = step.op === 'sketch' ? step.id : step.to;
    if (!id) return;
    const strokes = squares.get(id) ?? [];
    strokes.push(...step.strokes);
    squares.set(id, strokes);
    owners.set(step.id, id);
    for (const stroke of step.strokes) {
      if (!stroke.id) continue;
      owners.set(stroke.id, id);
      const group = parts.get(stroke.id) ?? [];
      group.push(stroke);
      parts.set(stroke.id, group);
    }
    if (step.op === 'add' && !parts.has(step.id)) parts.set(step.id, [...step.strokes]);
  }

  function removeSquare(squareId: string) {
    squares.delete(squareId);
    frames.delete(squareId);
    for (const [key, owner] of [...owners.entries()]) {
      if (owner === squareId || key === squareId) {
        owners.delete(key);
        parts.delete(key);
      }
    }
  }

  function applyErase(targetId: string) {
    erased.add(targetId);
    if (squares.has(targetId)) {
      removeSquare(targetId);
      return;
    }
    const owner = owners.get(targetId);
    if (owner) {
      const remaining = (squares.get(owner) ?? []).filter(s => s.id !== targetId);
      parts.delete(targetId);
      owners.delete(targetId);
      if (remaining.length) squares.set(owner, remaining);
      else removeSquare(owner);
      return;
    }
    for (const [squareId, strokes] of [...squares.entries()]) {
      const remaining = strokes.filter(s => s.name !== targetId);
      if (remaining.length === strokes.length) continue;
      if (!remaining.length) {
        removeSquare(squareId);
      } else {
        squares.set(squareId, remaining);
        for (const [partId, group] of [...parts.entries()]) {
          if (owners.get(partId) !== squareId) continue;
          const nextGroup = group.filter(s => s.name !== targetId);
          if (nextGroup.length) parts.set(partId, nextGroup);
          else { parts.delete(partId); owners.delete(partId); }
        }
      }
    }
  }

  for (const step of resolveInkEdits(previous)) register(step);
  const hint = requestedSide(message);
  let active = [...squares.keys()].at(-1);

  return incoming.map(step => {
    if (step.op === 'erase' && step.to) {
      applyErase(step.to);
      if (active && !squares.has(active)) active = [...squares.keys()].at(-1);
      return step;
    }
    if (NON_SKETCH_ANCHOR_OPS.has(step.op)) {
      nonSketchAnchors.add(step.id);
      if (step.op === 'write' && !step.to && !step.from && parts.size && (step.side || hint || /标注|标记|标上/.test(message))) {
        const label = step.label ?? step.text;
        const named = [...parts].find(([, strokes]) => strokes.some(p => p.name && message.includes(p.name)))?.[0];
        const matching = [...parts].find(([, strokes]) => strokes.some(p => p.name && p.name === label));
        const to = matching?.[0] ?? named;
        if (to) return { ...step, to, side: step.side ?? hint };
      }
      return step;
    }

    const legacy = step.op === 'sketch' && !step.at && !step.viewBox && !step.from && !step.relativeTo && !step.shape && step.side !== 'separate';
    if (!step.strokes?.length || (!legacy && step.op !== 'add')) {
      if (step.op === 'sketch') {
        register(step);
        if (squares.has(step.id)) active = step.id;
      }
      return step;
    }

    // Anchoring to a non-sketch element (write, box, arrow, plot, smile, group, callout):
    // promote to an anchored sketch so it places cleanly at `side` relative to that anchor.
    if (step.to && (nonSketchAnchors.has(step.to) || (!owners.has(step.to) && !erased.has(step.to)))) {
      const promoted: VoiceInkStep = { ...step, op: 'sketch', side: step.side ?? hint ?? 'beside' };
      register(promoted);
      active = promoted.id;
      return promoted;
    }

    // No surviving sketch square (or target sketch was just erased): promote cleanly.
    if (step.op === 'add' && (!squares.size || (step.to && erased.has(step.to) && !owners.has(step.to)))) {
      const promoted: VoiceInkStep = {
        ...step,
        op: 'sketch',
        to: step.to && !erased.has(step.to) ? step.to : undefined,
        side: step.side ?? hint
      };
      register(promoted);
      active = promoted.id;
      return promoted;
    }

    if (!squares.size) {
      if (step.op === 'sketch') {
        register(step);
        if (squares.has(step.id)) active = step.id;
      }
      return step;
    }

    const named = [...parts].find(([, strokes]) => strokes.some(p => p.name && message.includes(p.name)))?.[0];
    const target = step.to && owners.has(step.to) ? step.to : named;
    if (legacy && step.to && !owners.has(step.to) && !named) {
      register(step);
      if (squares.has(step.id)) active = step.id;
      return step;
    }

    const square = (target && owners.get(target)) || active;
    if (!square || !squares.has(square)) {
      if (step.op === 'sketch') {
        register(step);
        if (squares.has(step.id)) active = step.id;
      }
      return step;
    }

    active = square;
    const existing = squares.get(square)!;
    const part = target && target !== square ? parts.get(target) ?? [] : [];
    const samePart = step.strokes.some(s => s.id === target);
    // Always prioritize explicit `step.side` from the model over user-message heuristics.
    const composed = frames.has(square);
    const side = step.side ?? (!composed && (legacy || !samePart) ? hint : undefined);
    const group = !legacy && !side && part.length ? target : step.id;
    const strokes = step.strokes.map((s, i) => ({
      ...s,
      id: side && s.id === target ? step.id : s.id ?? group,
      name: s.name ?? (i === 0 && (legacy || side) ? step.label : undefined)
    }));
    const anchor = part.length ? part : side === 'beside' ? [] : existing;
    const added: VoiceInkStep = { ...step, op: 'add', to: square, side, strokes: place(strokes, anchor, side) };
    register(added);
    return added;
  });
}
