import type { SketchStroke, VoiceInkStep } from './voiceInk.js';
import { ellipseToCubicPath, roundedRectToPath } from './inkCurve.js';
import { inkPathBounds, mapInkPath, parseInkPath } from './inkPath.js';

export function frameScale(viewBox?: VoiceInkStep['viewBox']) {
  return viewBox ? Math.min(3.98, 955 / Math.max(...viewBox)) : 3.98;
}

// Resolved whole-object offsets use legacy units. Keep the source event untouched.
function translateObject(object: VoiceInkStep, edit: VoiceInkStep) {
  const scale = edit.units === 'world' ? frameScale() : 1;
  if (edit.dx) object.dx = (object.dx ?? 0) + edit.dx / scale;
  if (edit.dy) object.dy = (object.dy ?? 0) + edit.dy / scale;
}

export function strokeBounds(strokes: SketchStroke[]) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const stroke of strokes) {
    if (stroke.path) {
      const cmds = parseInkPath(stroke.path, -100000, 100000);
      if (cmds) {
        const [l, t, r, b] = inkPathBounds(cmds);
        left = Math.min(left, l); right = Math.max(right, r);
        top = Math.min(top, t); bottom = Math.max(bottom, b);
        continue;
      }
    }
    for (let i = 0; i < stroke.points.length; i += 2) {
      left = Math.min(left, stroke.points[i]); right = Math.max(right, stroke.points[i]);
      top = Math.min(top, stroke.points[i + 1]); bottom = Math.max(bottom, stroke.points[i + 1]);
    }
  }
  return { left, top, right, bottom };
}

export function hatchLines([x, y, u, v]: number[]) {
  return Array.from({ length: 9 }, (_, i) => [x + ((u - x) * i) / 10, v, x + ((u - x) * (i + 2)) / 10, y]);
}

/** Keep identical bounds for placement, hit testing and rendering, even after rotation. */
export function mapStroke(s: SketchStroke, map: (x: number, y: number) => [number, number]): SketchStroke {
  if (s.clip) s = { ...s, clip: mapInkPath(s.clip, map) };
  if (s.path) {
    const path = mapInkPath(s.path, map);
    const commands = parseInkPath(path, -100000, 100000);
    if (commands) return { ...s, path, points: inkPathBounds(commands) };
    return s;
  }
  const points: number[] = [];
  for (let i = 0; i < s.points.length; i += 2) points.push(...map(s.points[i], s.points[i + 1]));
  return { ...s, points };
}

function transformStrokes(parts: SketchStroke[], edit: VoiceInkStep): SketchStroke[] {
  const { left, top, right, bottom } = strokeBounds(parts);
  if (!Number.isFinite(left) || !Number.isFinite(top)) return parts;
  const cx = (left + right) / 2;
  const cy = (top + bottom) / 2;
  const r = ((edit.angle ?? 0) * Math.PI) / 180;
  const cos = Math.cos(r);
  const sin = Math.sin(r);

  // Convert axis-aligned rect/oval into exact affine-invariant SVG cubic/line paths on rotation
  // so ellipses NEVER degrade into jagged 31-point polylines across repeated rotations!
  const rotated = parts.map(s => {
    let base: SketchStroke = s;
    const [a, b, c, d] = s.points;
    if (r && s.kind === 'rect') {
      const path = roundedRectToPath(Math.min(a, c), Math.min(b, d), Math.abs(c - a), Math.abs(d - b), 0);
      base = { ...s, kind: 'path', path };
    } else if (r && s.kind === 'oval') {
      const path = ellipseToCubicPath((a + c) / 2, (b + d) / 2, Math.abs(c - a) / 2, Math.abs(d - b) / 2);
      base = { ...s, kind: 'path', path };
    }
    return mapStroke(base, (x, y) => [
      (x - cx) * cos - (y - cy) * sin,
      (x - cx) * sin + (y - cy) * cos
    ]);
  });

  // Limit enlargement without shrinking an already wide drawing on translation or rotation.
  const b = strokeBounds(rotated);
  const spanX = Math.max(1e-3, b.right - b.left);
  const spanY = Math.max(1e-3, b.bottom - b.top);
  const requestedScale = edit.scale ?? 1;
  const scale = Math.min(requestedScale, Math.max(1, 600 / Math.max(spanX, spanY)));
  const dx = cx + (edit.dx ?? 0);
  const dy = cy + (edit.dy ?? 0);
  return rotated.map(s =>
    mapStroke(s, (x, y) => [
      Math.round((x * scale + dx) * 100) / 100,
      Math.round((y * scale + dy) * 100) / 100
    ])
  );
}

/**
 * Resolve all object edits (`transform`, `erase`, `add`) on a fresh copy using unified
 * object identity across freehand sketches, sketch sub-parts, text, boxes, arrows,
 * function plots, callouts, groups, and emphasis marks.
 *
 * Retains step slots for cursor continuity, replay, and undo/redo.
 */
export function resolveInkEdits(steps: VoiceInkStep[]): VoiceInkStep[] {
  let seenSketchIds: Set<string> | undefined;
  const needsPass = steps.some(s => {
    if (s.op === 'transform' || s.op === 'erase' || s.op === 'add') return true;
    if (s.op === 'sketch') {
      seenSketchIds ??= new Set();
      if (!s.viewBox && !s.at && !s.side && (s.to || seenSketchIds.has(s.id))) return true;
      seenSketchIds.add(s.id);
    }
    return false;
  });
  if (!needsPass) return steps;

  const squares = new Set<string>();
  const scales = new Map<string, number>();
  const owners = new Map<string, string>();

  const result = steps.map(s => {
    // If the model accidentally emits an unframed `op: "sketch"` (no viewBox/at/side)
    // referencing an already-created sketch by `id` or `to`, treat it as `op: "add"`
    // in that sketch's local coordinate frame rather than spawning an overlapping unframed sketch.
    const implicitAddTarget =
      s.op === 'sketch' && !s.viewBox && !s.at && !s.side && s.strokes?.length
        ? (squares.has(s.id) ? s.id : (s.to && squares.has(s.to) ? s.to : undefined))
        : undefined;
    const normalizedInput: VoiceInkStep = implicitAddTarget
      ? { ...s, op: 'add', to: implicitAddTarget }
      : s;

    // When adding detail directly onto an existing sketch part (without a directional `side`),
    // keep its parent coordinate system and part identity.
    const owner = normalizedInput.op === 'add' && normalizedInput.to && !normalizedInput.side ? owners.get(normalizedInput.to) : undefined;
    const targetSquare = normalizedInput.op === 'add' && normalizedInput.to && !normalizedInput.side
      ? (squares.has(normalizedInput.to) ? normalizedInput.to : owner)
      : undefined;
    const step: VoiceInkStep = owner && normalizedInput.strokes
      ? { ...normalizedInput, to: owner, strokes: normalizedInput.strokes.map(p => ({ ...p, id: p.id ?? normalizedInput.to })) }
      : {
          ...normalizedInput,
          ...(normalizedInput.strokes ? { strokes: normalizedInput.strokes.map(st => ({ ...st, points: st.points.slice() })) } : {}),
          ...(normalizedInput.members ? { members: normalizedInput.members.slice() } : {})
        };

    const square = step.op === 'add' ? (targetSquare ?? step.id) : (step.op === 'sketch' ? step.id : undefined);
    if (step.op === 'sketch') scales.set(step.id, frameScale(step.viewBox));
    if (square && (step.strokes?.length || step.op === 'sketch')) {
      squares.add(square);
      for (const stroke of step.strokes ?? []) {
        if (stroke.id && stroke.id !== square) owners.set(stroke.id, square);
      }
    }
    return step;
  });

  // Process edits in strict chronological order so `add` deduplication respects prior `erase`/`transform`.
  const frameForStep = (st: VoiceInkStep) => (st.op === 'sketch' ? st.id : st.op === 'add' && !st.side ? st.to : undefined);

  for (const [index, edit] of result.entries()) {
    if (edit.op === 'add' && !edit.side && edit.to && edit.strokes?.length) {
      const targetFrame = edit.to;
      const existingByKey = new Map<string, { step: VoiceInkStep; strokeIndex: number }>();
      for (let i = 0; i < index; i++) {
        const prev = result[i];
        if (prev.hidden || frameForStep(prev) !== targetFrame || !prev.strokes?.length) continue;
        for (const [si, st] of prev.strokes.entries()) {
          if (!st.path) continue;
          existingByKey.set(`${st.fill ? 'F' : 'S'}:${st.path}`, { step: prev, strokeIndex: si });
        }
      }
      if (existingByKey.size) {
        let matchedCount = 0;
        for (const st of edit.strokes) {
          if (st.path && existingByKey.has(`${st.fill ? 'F' : 'S'}:${st.path}`)) matchedCount++;
        }
        if (matchedCount > 0 && matchedCount * 2 >= edit.strokes.length) {
          const kept: SketchStroke[] = [];
          for (const st of edit.strokes) {
            const key = st.path ? `${st.fill ? 'F' : 'S'}:${st.path}` : null;
            const hit = key ? existingByKey.get(key) : undefined;
            if (hit) {
              const prevStroke = hit.step.strokes![hit.strokeIndex];
              hit.step.strokes![hit.strokeIndex] = {
                ...prevStroke,
                ...(st.color !== undefined ? { color: st.color } : edit.color !== undefined ? { color: edit.color } : {}),
                ...(st.width !== undefined ? { width: st.width } : {}),
                ...(st.opacity !== undefined ? { opacity: st.opacity } : {}),
                ...(st.pressureProfile !== undefined ? { pressureProfile: st.pressureProfile } : {}),
                ...(st.brush !== undefined ? { brush: st.brush } : {}),
                ...(st.layer !== undefined ? { layer: st.layer } : {}),
                ...(st.clip !== undefined ? { clip: st.clip } : {})
              };
            } else {
              kept.push(st);
            }
          }
          if (kept.length) {
            edit.strokes = kept;
          } else {
            edit.strokes = [];
            edit.hidden = true;
          }
        }
      }
      continue;
    }

    if ((edit.op !== 'transform' && edit.op !== 'erase') || !edit.to) continue;
    const previous = result.slice(0, index);

    // 1. Direct match on any non-stroke canvas object (write, box, arrow, plot, callout, group, circle, underline, strike, smile, or shape-only sketch)
    const object = previous.find(s => s.id === edit.to && !s.hidden);
    if (object && !object.strokes?.length) {
      if (edit.op === 'erase') {
        object.hidden = true;
      } else {
        if (edit.label || edit.text) {
          object.label = edit.label ?? edit.text;
          object.text = undefined;
        }
        if (edit.color) object.color = edit.color;
        if (object.op === 'box' && edit.detail !== undefined) object.detail = edit.detail;
        translateObject(object, edit);
        if (edit.angle) object.angle = (object.angle ?? 0) + edit.angle;
        if (edit.scale) object.scale = Math.min(6, Math.max(0.1, (object.scale ?? 1) * edit.scale));
        if (edit.side && edit.side !== 'separate') {
          object.side = edit.side;
          if (edit.relativeTo) object.relativeTo = edit.relativeTo;
        } else if (edit.relativeTo) {
          object.relativeTo = edit.relativeTo;
        }
        if (object.op === 'plot') {
          if (edit.fn) object.fn = edit.fn;
          if (edit.fns?.length) object.fns = edit.fns;
          if (edit.domain) object.domain = edit.domain;
          if (edit.tangentAt !== undefined) object.tangentAt = edit.tangentAt;
        }
        if (object.op === 'arrow' && edit.from) {
          object.from = edit.from;
        }
        if (object.op === 'sketch' && edit.shape) {
          object.shape = edit.shape;
        }
        if (edit.strokes?.length && (object.op === 'sketch' || object.op === 'add')) {
          object.strokes = edit.strokes.map(st => ({ ...st, color: st.color ?? edit.color ?? object.color }));
        }
      }
      continue;
    }

    // 2. Match sketch or sketch sub-part (by step id, stroke id, or fallback by stroke name)
    const idTargets = previous.filter(
      s => !s.hidden && s.strokes?.length && (
        s.id === edit.to ||
        (s.op === 'add' && !s.side && s.to === edit.to) ||
        s.strokes.some(p => p.id === edit.to)
      )
    );
    const byName = !idTargets.length;
    const targets = byName
      ? previous.filter(s => !s.hidden && s.strokes?.some(p => p.name === edit.to))
      : idTargets;

    if (!targets.length) {
      // Fallback: match non-stroke objects by visible label/text when model refers to an object by name
      const byLabel = previous.find(
        s => !s.hidden && !s.strokes?.length && (s.label === edit.to || s.text === edit.to)
      );
      if (byLabel) {
        if (edit.op === 'erase') {
          byLabel.hidden = true;
        } else {
          if (edit.label || edit.text) { byLabel.label = edit.label ?? edit.text; byLabel.text = undefined; }
          if (edit.color) byLabel.color = edit.color;
          if (byLabel.op === 'box' && edit.detail !== undefined) byLabel.detail = edit.detail;
          translateObject(byLabel, edit);
          if (edit.angle) byLabel.angle = (byLabel.angle ?? 0) + edit.angle;
          if (edit.scale) byLabel.scale = Math.min(6, Math.max(0.1, (byLabel.scale ?? 1) * edit.scale));
          if (edit.side && edit.side !== 'separate') {
            byLabel.side = edit.side;
            if (edit.relativeTo) byLabel.relativeTo = edit.relativeTo;
          }
          if (byLabel.op === 'plot') {
            if (edit.fn) byLabel.fn = edit.fn;
            if (edit.fns?.length) byLabel.fns = edit.fns;
            if (edit.domain) byLabel.domain = edit.domain;
            if (edit.tangentAt !== undefined) byLabel.tangentAt = edit.tangentAt;
          }
        }
      }
      continue;
    }

    const isWholeStep = (s: VoiceInkStep) => !byName && (s.id === edit.to || (s.op === 'add' && !s.side && s.to === edit.to));
    const matchesStroke = (s: VoiceInkStep, p: SketchStroke) =>
      byName ? p.name === edit.to : isWholeStep(s) || p.id === edit.to;

    // Whole-sketch metadata updates (label/text, relative repositioning, color)
    if (edit.op === 'transform' && object && object.strokes?.length) {
      if (edit.label || edit.text) {
        object.label = edit.label ?? edit.text;
        object.text = undefined;
      }
      if (edit.color) object.color = edit.color;
      if (edit.side && edit.side !== 'separate') {
        object.side = edit.side;
        if (edit.relativeTo) object.relativeTo = edit.relativeTo;
      } else if (edit.relativeTo) {
        object.relativeTo = edit.relativeTo;
      }
    }

    // In-place redraw of an existing sketch / part when new strokes are provided on transform
    if (edit.op === 'transform' && edit.strokes?.length) {
      let inserted = false;
      for (const s of targets) {
        const nextStrokes: SketchStroke[] = [];
        for (const p of s.strokes ?? []) {
          if (matchesStroke(s, p)) {
            if (!inserted) {
              inserted = true;
              const inheritedColor = edit.color ?? p.color ?? s.color;
              const inheritedName = edit.label ?? edit.text ?? p.name;
              for (const replacement of edit.strokes) {
                nextStrokes.push({
                  ...replacement,
                  id: isWholeStep(s) ? replacement.id : p.id ?? edit.to,
                  name: replacement.name ?? inheritedName,
                  color: replacement.color ?? inheritedColor
                });
              }
            }
          } else {
            nextStrokes.push(p);
          }
        }
        s.strokes = nextStrokes;
      }
      continue;
    }

    if (edit.angle) {
      for (const s of targets) {
        s.strokes = s.strokes?.flatMap(p =>
          p.kind === 'hatch' && matchesStroke(s, p)
            ? hatchLines(p.points).map(points => ({ ...p, kind: 'line' as const, points }))
            : p
        );
      }
    }

    const parts = targets.flatMap(s => (s.strokes ?? []).filter(p => matchesStroke(s, p)));
    let localEdit = edit;
    if (edit.units === 'world' && (edit.dx || edit.dy)) {
      if (object?.op === 'sketch') {
        // Move the frame itself so later additions and labels share its new origin.
        translateObject(object, edit);
        localEdit = { ...edit, dx: 0, dy: 0 };
      } else {
        const first = targets[0];
        const parent = first.op === 'add' ? first.to : first.id;
        const scale = (parent && scales.get(parent)) || frameScale();
        localEdit = { ...edit, dx: (edit.dx ?? 0) / scale, dy: (edit.dy ?? 0) / scale };
      }
    }
    const hasGeomEdit = Boolean(localEdit.dx || localEdit.dy || edit.angle || (edit.scale != null && edit.scale !== 1));
    const replacements = parts.length && edit.op === 'transform'
      ? (hasGeomEdit ? transformStrokes(parts, localEdit) : parts.map(p => ({ ...p })))
      : [];

    const updates = new Map<SketchStroke, SketchStroke | undefined>(
      parts.map((p, i) => {
        const rep = replacements[i];
        if (!rep) return [p, undefined];
        return [
          p,
          {
            ...rep,
            ...(edit.color ? { color: edit.color } : {}),
            ...(edit.label && !isWholeStep(targets[0]) ? { name: edit.label } : {})
          }
        ];
      })
    );

    for (const s of targets) {
      s.strokes = s.strokes?.flatMap(p => (updates.has(p) ? (updates.get(p) ? [updates.get(p)!] : []) : [p]));
    }

    if (edit.op === 'erase') {
      for (const s of previous) {
        if (s.id === edit.to && s.op === 'sketch') {
          s.label = undefined;
          s.text = undefined;
          s.shape = undefined;
        }
      }
    }
  }

  // Keep original step slots for cursor/replay, but hide erased objects and their
  // dangling connectors/annotations while leaving unrelated branches untouched.
  const removed = new Set<string>();
  const survivingParts = new Set(result.flatMap(step => step.hidden || step.op === 'transform' ? [] : step.strokes?.map(s => s.id) ?? []));
  for (const [i, step] of result.entries()) {
    const original = steps[i];
    if (original.strokes?.length && !step.strokes?.length && !step.shape) step.hidden = true;
    if (step.hidden) removed.add(step.id);
    for (const part of original.strokes ?? []) {
      if (part.id && !survivingParts.has(part.id)) removed.add(part.id);
    }
  }

  // Propagate dangling cleanup transitively (e.g. callout attached to an erased arrow).
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of result) {
      if (step.hidden) continue;
      if (step.members) step.members = step.members.filter(id => !removed.has(id));
      if (
        (step.op === 'arrow' && step.from && removed.has(step.from)) ||
        (step.to && removed.has(step.to) && ['arrow', 'callout', 'point', 'circle', 'underline', 'strike', 'write'].includes(step.op)) ||
        (step.op === 'group' && step.members?.length === 0)
      ) {
        step.hidden = true;
        removed.add(step.id);
        changed = true;
      } else if (step.from && removed.has(step.from)) {
        step.from = undefined;
      }
    }
  }

  return result;
}
