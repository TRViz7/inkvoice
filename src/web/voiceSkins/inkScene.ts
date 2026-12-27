import { frameScale, resolveInkEdits, strokeBounds } from '../../shared/inkGeometry.js';
import { inkPathBounds, parseInkPath } from '../../shared/inkPath.js';
import { drawMapLinks, placeBranch, placeRelativeToAnchor, routeArrowBetween, type InkBounds, type MapLink, type PlacementSide, type RoutedArrow } from '../../shared/inkLayout.js';
import { boardLabel, isSketchDiscussion, type InkColor, type InkStepColor, type SketchStroke, type VoiceInk, type VoiceInkOverrides, type VoiceInkStep } from '../../shared/voiceInk.js';
import {
  geometrySeed,
  outlines,
  roughWorldBox,
  roughWorldEllipse,
  roughWorldLine,
  roughWorldPath,
  sketchStrokeParts
} from './inkSketch.js';
import { letter } from './inkLetters.js';
import { pressureBrush, type InkBrush } from './inkBrush.js';
import { inkFillSweep, type InkFillSweep } from './inkFillSweep.js';
import { resolveInkMaterialPalette } from './inkMaterialPalette.js';
import { compilePlotFn, estimatePlotYRange, plotCurvePaths } from './inkMath.js';

export type Bounds = InkBounds;
export type MarkRole = 'title' | 'node' | 'emphasis' | 'annotation' | 'formula' | 'curve' | 'stroke';

export type Mark = {
  partId?: string;
  medium?: SketchStroke['brush'];
  profile?: number[];
  /** Stable deterministic key used for progressive streaming continuation without flashback. */
  key: string;
  role?: MarkRole;
  pointer?: boolean;
  fill?: boolean;
  fillOpacity?: number;
  clip?: string;
  brush?: InkBrush;
  sweep?: InkFillSweep;
  composed?: boolean;
  duration?: number;
  pauseAfter?: number;
  opacity?: number;
  dash?: string;
  wash?: boolean;
  halo?: boolean;
  hachure?: boolean;
  letter?: boolean;
  glyphSize?: number;
  fast?: boolean;
  slant?: number;
  advance?: number;
  x: number;
  y: number;
  w?: number;
  h?: number;
  path?: string;
  text?: string;
  color: InkColor | string;
  width: number;
  scale: number;
};

export type InkGroup = {
  objectId: string;
  op: VoiceInkStep['op'];
  marks: Mark[];
  cue?: string;
  say?: string;
  target?: Bounds;
  bounds?: Bounds;
};

const rd = (n: number) => Number(n.toFixed(2));
const PLOT_COLORS: InkColor[] = ['blue', 'red', 'green', 'amber'];
const standardColors = resolveInkMaterialPalette().colors;

// Live previews repeat earlier geometry. Cache only deterministic path strings,
// not labels, mutable marks or layout, so dragging still updates connectors.
const mapPaths = new Map<string, string>();
function mapPath(key: string, draw: () => string) {
  const previous = mapPaths.get(key);
  if (previous !== undefined) return previous;
  const path = draw();
  if (mapPaths.size >= 512) mapPaths.delete(mapPaths.keys().next().value!);
  mapPaths.set(key, path);
  return path;
}

function isPlacementSide(side?: VoiceInkStep['side']): side is PlacementSide {
  return side === 'left' || side === 'right' || side === 'above' || side === 'below' || side === 'beside';
}

// Place each new object using earlier anchors + unified relative placement + user drag overrides.
// Streamed prefixes never reflow existing nodes.
export function inkScene(steps: VoiceInkStep[], overrides?: VoiceInkOverrides, userAnchors?: Map<string, Bounds>, penWeight = 1, style?: VoiceInk['style']) {
  const pencil = style === 'sketch', wash = style === 'wash';
  const map = isSketchDiscussion(steps, style);
  const groups: InkGroup[] = [];
  const squares = new Map<string, Bounds>();
  const frames = new Set(steps.filter(s => s.viewBox).map(s => s.id));
  const anchors = new Map<string, Bounds>(userAnchors);
  let row = 28;
  let lastBox: Bounds | undefined;
  let rightEdge = 0, minX = 0, minY = 0;

  function include(b: Bounds) {
    minX = Math.min(minX, b.x - 24);
    minY = Math.min(minY, b.y - 24);
    rightEdge = Math.max(rightEdge, b.x + b.w);
    row = Math.max(row, b.y + b.h + 64);
  }

  const obstacles: Bounds[] = [];
  const occupied: Bounds[] = [];
  const nodeBounds: Bounds[] = [];
  const pendingLinks: MapLink[] = [];
  const lines = new Map<Bounds, Bounds[]>();
  const resolved = resolveInkEdits(steps);
  const referencedSquares = new Set(
    resolved.filter(s => s.op === 'add' && s.to && s.strokes?.length).map(s => s.to!)
  );

  // Allocate ports in arrival order. Later branches cannot move existing ink.
  const outgoingArrows = new Map<string, string[]>();
  const incomingArrows = new Map<string, string[]>();
  const fanoutChildren = new Map<string, string[]>();

  for (const s of resolved) {
    if (s.hidden) continue;
    if (s.from && (s.op === 'write' || s.op === 'box' || s.op === 'sketch' || s.op === 'plot')) {
      const list = fanoutChildren.get(s.from) ?? [];
      list.push(s.id);
      fanoutChildren.set(s.from, list);
      const out = outgoingArrows.get(s.from) ?? [];
      out.push(s.id);
      outgoingArrows.set(s.from, out);
      const inc = incomingArrows.get(s.id) ?? [];
      inc.push(s.from);
      incomingArrows.set(s.id, inc);
    }
    if (s.op === 'arrow' && s.from && s.to) {
      const out = outgoingArrows.get(s.from) ?? [];
      out.push(s.id);
      outgoingArrows.set(s.from, out);
      const inc = incomingArrows.get(s.to) ?? [];
      inc.push(s.id);
      incomingArrows.set(s.to, inc);
    }
  }

  function portOffset(map: Map<string, string[]>, nodeId: string, edgeId: string): number {
    const list = map.get(nodeId);
    if (!list || list.length <= 1) return 0;
    const idx = list.indexOf(edgeId);
    if (idx < 0) return 0;
    return (idx % 2 ? -1 : 1) * Math.min(0.32, Math.ceil(idx / 2) * 0.13);
  }

  for (const [index, step] of resolved.entries()) {
    const marks: Mark[] = [];
    let localMarkSeq = 0;
    const nextKey = (tag?: string) => `${step.id}:${tag ?? localMarkSeq++}`;

    if (step.hidden && !referencedSquares.has(step.id)) {
      groups.push({ objectId: step.id, op: step.op, marks });
      continue;
    }

    const composed = !!step.viewBox || !!(step.to && frames.has(step.to));
    const nextStep = resolved[index + 1];
    const frameId = step.viewBox ? step.id : step.to;
    const nextBeat = composed && nextStep?.op === 'add' && nextStep.to === frameId;
    const color: InkStepColor = step.color ?? (step.op === 'circle' || step.op === 'underline' || step.op === 'strike' ? 'red' : composed || wash ? 'ink' : 'blue');
    const stepSeed = geometrySeed(step.id, [index + 1]);

    const path = (
      d: string,
      x = 0,
      y = 0,
      width = 2,
      ink: InkColor | string = color,
      scale = 1,
      letterMark = false,
      extra?: { fast?: boolean; slant?: number; hachure?: boolean; wash?: boolean; keyTag?: string; role?: MarkRole }
    ) => {
      if (!d) return;
      // SVG restarts dashes at each move, but getPointAtLength traverses the whole path.
      // Only area fills need compound contours (e.g. a hole in a wash).
      const chunks = extra?.wash ? [d] : d.trim().split(/\s*(?=M)/);
      for (const [ci, stroke] of chunks.entries()) {
        if (!stroke) continue;
        marks.push({
          key: nextKey(extra?.keyTag ? `${extra.keyTag}:${ci}` : undefined),
          role: extra?.role,
          letter: letterMark,
          fast: extra?.fast,
          hachure: extra?.hachure,
          slant: extra?.slant,
          path: stroke,
          x,
          y,
          width: extra?.wash ? 0 : width,
          ...(extra?.wash ? { wash: true, fill: true } : {}),
          color: ink,
          scale
        });
      }
    };

    function write(
      text: string,
      x: number,
      y: number,
      limit: number,
      scale = 1,
      rows?: Bounds[],
      ink: InkColor | string = color,
      role: MarkRole = 'node'
    ) {
      let left = x;
      // A map label is one SVG text element per line, not a pen path per glyph.
      if (map) {
        let line = '';
        const flush = () => {
          if (line.trim()) {
            rows?.push({ x, y, w: left - x, h: 27 * scale });
            marks.push({ key: nextKey(), role, letter: true, text: line, x, y, advance: left - x,
              color: ink, width: 0, scale });
          }
          left = x;
          line = '';
        };
        for (const c of text) {
          const width = letter(c).advance * scale;
          if (c === '\n' || (line && left + width > x + limit + 0.1)) {
            flush();
            y += 36 * scale;
            if (c === '\n') continue;
          }
          line += c;
          left += width;
        }
        flush();
        return y + 30 * scale;
      }
      function recordLine() {
        if (left > x) rows?.push({ x, y, w: left - x, h: 27 * scale });
      }
      const chars = Array.from(text);
      for (const [i, c] of chars.entries()) {
        const { advance, strokes } = letter(c);
        if (left + advance * scale > x + limit + 0.1 || c === '\n') {
          recordLine();
          left = x;
          y += 38 * scale;
          if (c === '\n') continue;
        }
        const top = y + Math.sin(i * 1.8 + index * 1.3) * 0.7 * scale;
        const variation = 0.985 + 0.022 * Math.sin(i * 3.3 + index * 1.1);
        const slant = Number((Math.sin(i * 2.5 + index * 1.7) * 1.1).toFixed(2));
        const baseWeight = role === 'title' ? 2.15 : role === 'annotation' ? 1.55 : 1.9;
        if (!pencil && strokes?.length) {
          for (const [si, stroke] of strokes.entries()) {
            marks.push({
              key: nextKey(`ch${i}_${si}`),
              role,
              letter: true,
              glyphSize: strokes.length,
              path: stroke,
              x: left,
              y: top,
              scale: scale * variation,
              slant,
              width: strokes.length > 7 ? baseWeight * 0.85 : baseWeight,
              color: ink
            });
          }
        } else if (c.trim()) {
          marks.push({
            key: nextKey(`txt${i}`),
            role,
            letter: true,
            text: c,
            x: left,
            y: top,
            advance: advance * scale,
            color: ink,
            width: 0,
            scale: scale * variation,
            slant
          });
        }
        left += advance * scale;
      }
      recordLine();
      return y + 30 * scale;
    }

    function handBox(x: number, y: number, w: number, h: number, ink: InkStepColor = 'ink', lineWidth = 1.9, dashed = false) {
      const boxSeed = geometrySeed(`box-${step.id}`, [Math.round(x), Math.round(y), Math.round(w), Math.round(h)]);
      if (dashed) {
        const seg = 13;
        const chunks: string[] = [];
        const edge = (x1: number, y1: number, x2: number, y2: number, sOff: number) => {
          const len = Math.hypot(x2 - x1, y2 - y1);
          const n = Math.max(2, Math.round(len / seg));
          for (let k = 0; k < n; k++) {
            const t0 = k / n;
            const t1 = Math.min(1, t0 + 0.56 / n);
            chunks.push(
              roughWorldLine(
                x1 + (x2 - x1) * t0,
                y1 + (y2 - y1) * t0,
                x1 + (x2 - x1) * t1,
                y1 + (y2 - y1) * t1,
                boxSeed + sOff + k,
                0.85
              )
            );
          }
        };
        edge(x + 6, y, x + w - 6, y, 10);
        edge(x + w, y + 6, x + w, y + h - 6, 110);
        edge(x + w - 6, y + h, x + 6, y + h, 210);
        edge(x, y + h - 6, x, y + 6, 310);
        path(chunks.join(' '), 0, 0, lineWidth * 0.85, ink, 1, false, { fast: true, keyTag: 'dashbox', role: 'annotation' });
        return;
      }
      const { hachure, outline } = map
        ? { hachure: undefined, outline: mapPath(`box:${boxSeed}:${x}:${y}:${w}:${h}`, () => roughWorldBox(x, y, w, h, boxSeed, false).outline) }
        : roughWorldBox(x, y, w, h, boxSeed, !pencil);
      if (hachure && !pencil) {
        path(hachure, 0, 0, 1.2, step.color ?? 'blue', 1, false, { fast: true, hachure: true, keyTag: 'boxfill', role: 'annotation' });
      }
      path(outline, 0, 0, lineWidth, ink, 1, false, { keyTag: 'boxoutline', role: 'node' });
    }

    function drawArrow(
      a: Bounds,
      b: Bounds,
      opts: { label?: string; fromId?: string; toId?: string; scale?: number; dx?: number; dy?: number } = {},
      route?: RoutedArrow
    ): Bounds {
      const arrowScale = Math.max(0.5, Math.min(3.5, opts.scale ?? 1));
      const pA = opts.fromId ? portOffset(outgoingArrows, opts.fromId, step.id) : 0;
      const pB = opts.toId ? portOffset(incomingArrows, opts.toId, step.id) : 0;
      const routed = route ?? routeArrowBetween({ a, b, occupied, portOffsetA: pA, portOffsetB: pB });
      const aSeed = geometrySeed(`arw-${step.id}`, [Math.round(routed.start[0]), Math.round(routed.start[1])]);

      const shaftWidth = Number((1.95 * Math.pow(arrowScale, 0.7)).toFixed(2));
      const shaft = () => roughWorldPath(routed.svgPath, aSeed, 0.95);
      path(map ? mapPath(`arrow:${aSeed}:${routed.svgPath}`, shaft) : shaft(), 0, 0, shaftWidth, color, 1, false, {
        keyTag: 'shaft',
        role: 'curve'
      });

      const [tx, ty] = routed.end;
      const [endDirX, endDirY] = routed.endDir;
      const eLen = Math.hypot(endDirX, endDirY) || 1;
      const ux = endDirX / eLen, uy = endDirY / eLen;
      const wing = 11.5 * arrowScale;
      const spread = 6.5 * arrowScale;
      const w1x = tx - ux * wing - uy * spread, w1y = ty - uy * wing + ux * spread;
      const w2x = tx - ux * wing + uy * spread, w2y = ty - uy * wing - ux * spread;
      path(roughWorldLine(w1x, w1y, tx, ty, aSeed + 3, 0.9), 0, 0, shaftWidth, color, 1, false, { keyTag: 'wing1', role: 'stroke' });
      path(roughWorldLine(tx, ty, w2x, w2y, aSeed + 5, 0.9), 0, 0, shaftWidth, color, 1, false, { keyTag: 'wing2', role: 'stroke' });

      let minAx = Math.min(routed.bounds.x, w1x - 4, w2x - 4);
      let maxAx = Math.max(routed.bounds.x + routed.bounds.w, w1x + 4, w2x + 4);
      let minAy = Math.min(routed.bounds.y, w1y - 4, w2y - 4);
      let maxAy = Math.max(routed.bounds.y + routed.bounds.h, w1y + 4, w2y + 4);

      if (opts.label) {
        const labelScale = Math.min(1.15, 0.68 * Math.pow(arrowScale, 0.35));
        const estW = Math.min(168, Math.max(36, Array.from(opts.label).reduce((n, c) => n + letter(c).advance * labelScale, 0) + 8));
        const [mx, my] = routed.mid;
        const lx = (routed.across ? mx - estW / 2 : mx + 12) + (opts.dx ?? 0) * frameScale();
        const ly = (routed.across ? my - 28 * labelScale - 6 : my - 13) + (opts.dy ?? 0) * frameScale();
        const labelRows: Bounds[] = [];
        const beforeCount = marks.length;
        const endY = write(opts.label, lx, ly, 168, labelScale, labelRows, color, 'annotation');
        if (labelRows.length) {
          const rx1 = Math.min(...labelRows.map(r => r.x)) - 5;
          const ry1 = Math.min(...labelRows.map(r => r.y)) - 3;
          const rx2 = Math.max(...labelRows.map(r => r.x + r.w)) + 5;
          const ry2 = Math.max(endY, ...labelRows.map(r => r.y + r.h)) + 2;
          // Insert paper-colored halo behind edge label so shaft never slashes through text.
          marks.splice(beforeCount, 0, {
            key: nextKey('halo'),
            halo: true,
            fast: true,
            x: rx1,
            y: ry1,
            w: rx2 - rx1,
            h: ry2 - ry1,
            color: 'ink',
            width: 0,
            scale: 1
          });
          minAx = Math.min(minAx, rx1);
          maxAx = Math.max(maxAx, rx2);
          minAy = Math.min(minAy, ry1);
          maxAy = Math.max(maxAy, ry2);
        }
      }
      return { x: minAx, y: minAy, w: Math.max(12, maxAx - minAx), h: Math.max(12, maxAy - minAy) };
    }

    const sketchExtents: Bounds[] = [];
    function drawSketch(originX: number, originY: number, size: number) {
      let area: Bounds | undefined;
      for (const [si, stroke] of (step.strokes ?? []).entries()) {
        const offset = stroke.id && stroke.id !== step.id ? overrides?.[stroke.id] : undefined;
        const left = originX + (offset?.dx ?? 0), y = originY + (offset?.dy ?? 0);
        const first = marks.length;
        const b = strokeBounds([stroke]);
        const clip = stroke.clip && parseInkPath(stroke.clip, -100000, 100000);
        if (clip) {
          const [l,t,r,bottom] = inkPathBounds(clip);
          b.left = Math.max(l,b.left);
          b.top = Math.max(t,b.top);
          b.right = Math.max(b.left, Math.min(r,b.right));
          b.bottom = Math.max(b.top, Math.min(bottom,b.bottom));
        }
        const extent = {
          x: left + (b.left * size) / 100,
          y: y + (b.top * size) / 100,
          w: ((b.right - b.left) * size) / 100,
          h: ((b.bottom - b.top) * size) / 100
        };
        if (!area) area = extent;
        else {
          const x = Math.min(area.x, extent.x), y = Math.min(area.y, extent.y);
          area = { x, y, w: Math.max(area.x + area.w, extent.x + extent.w) - x,
            h: Math.max(area.y + area.h, extent.y + extent.h) - y };
        }
        sketchExtents.push(extent);
        const stableKey = `${step.id}:${stroke.id ?? `s${si}`}:${stroke.kind}`;
        const medium = stroke.brush ?? (style === 'free' ? 'flat' : undefined);
        const legacyPencil = pencil && !medium;
        const useWash = medium ? medium === 'wash' : wash;
        const paint = stroke.color ?? step.color ?? (medium === 'pencil' ? 'ink' : color);
        // The legacy sketch palette maps every named color to graphite.
        const pigment = pencil && medium && paint !== 'ink' && !paint.startsWith('#') ? standardColors[paint as InkColor] : paint;

        if (stroke.kind === 'stamp' && stroke.shape) {
          const [a, b0, c, d] = stroke.points;
          const side = Math.min(Math.abs(c - a), Math.abs(d - b0));
          const scale = (side * size) / 10000;
          const sx = left + ((a + c - side) * size) / 200;
          const sy = y + ((b0 + d - side) * size) / 200;
          if (stroke.id) anchors.set(stroke.id, { x: sx, y: sy, w: scale * 100, h: scale * 100 });
          path(outlines[stroke.shape], sx, sy, 2.0 / scale, pigment, scale, false, {
            keyTag: `st${si}`,
            role: 'stroke'
          });
        } else {
          const line = legacyPencil && stroke.fill ? { ...stroke, fill: false }
            : (useWash || medium) && stroke.kind === 'fill' ? { ...stroke, fill: true }
            : useWash && stroke.layer === 'wash' && stroke.kind === 'path' && !stroke.fill && !/Z$/i.test(stroke.path ?? '')
              ? { ...stroke, layer: undefined } : stroke;
          const omit = legacyPencil && (stroke.layer === 'shade' || stroke.layer === 'wash' || stroke.kind === 'hatch' || stroke.kind === 'fill');
          const parts = omit ? [] : sketchStrokeParts(line, stableKey, composed || pencil || wash || medium ? size / 100 : undefined, medium === 'flat');
          for (const [pi, part] of parts.entries()) {
            const strokeWidth = part.hachure ? (1.3 * 100) / size : (2.05 * 100) / size;
            path(part.d, left, y, strokeWidth, pigment, size / 100, false, {
              fast: part.fast,
              hachure: part.hachure,
              wash: part.wash,
              keyTag: `${stroke.id ?? 's'}_${si}_${pi}`,
              role: part.hachure ? 'annotation' : part.smooth ? 'curve' : 'stroke'
            });
          }
        }
        const [weight, opacity] = ({ guide: [0.56,0.36], wash: [0.7,0.85], shade: [1.35,0.38], contour: [1.16,1], detail: [0.7,0.88] })[stroke.layer ?? 'contour'];
        for (let k = first; k < marks.length; k++) {
          const mark = marks[k];
          mark.medium = medium;
          mark.partId = stroke.id ?? stroke.name;
          mark.profile = stroke.pressureProfile;
          mark.composed = composed;
          if (mark.wash) mark.fillOpacity = stroke.fill || stroke.opacity != null || (medium && stroke.kind === 'fill') ? 1 : 0.24;
          else mark.width = stroke.width ?? mark.width * (stroke.layer || composed ? weight : 1) * (stroke.pressure ?? 1);
          mark.opacity = stroke.opacity ?? (stroke.layer ? opacity : undefined);
          if (useWash && mark.wash && stroke.opacity == null) {
            mark.fillOpacity = 1;
            mark.opacity = stroke.layer === 'wash' ? 0.16 : 0.32;
          }
          mark.clip = stroke.clip;
          if (stroke.duration) mark.duration = stroke.duration / (marks.length - first);
          if (mark.wash && mark.path) {
            mark.sweep = inkFillSweep(mark.path, mark.scale);
            if (mark.sweep) mark.duration ??= mark.sweep.duration;
          }
          if (k === marks.length - 1) {
            mark.pauseAfter = stroke.pauseAfter ?? (nextBeat && si === step.strokes!.length - 1 ? 0.32 : undefined);
          }
          // A softened straight rule is still a line, not a pressure-sensitive curve.
          const expressive = medium !== 'flat' && composed && (stroke.layer ?? 'contour') === 'contour' && !mark.fast &&
            (stroke.kind !== 'line' || medium === 'pen' || (stroke.points?.length ?? 0) > 4);
          if (medium === 'pencil' && mark.path && !mark.wash) {
            mark.brush = pressureBrush(mark.path, mark.width * penWeight, stroke.pressureProfile, 1 / mark.scale, true);
          } else if (!legacyPencil && (useWash || stroke.pressureProfile || expressive) && mark.path && !mark.wash && ['line','curve','path'].includes(stroke.kind)) {
            const width = mark.width * penWeight * (stroke.pressureProfile || stroke.width != null ? 1 : 1.18);
            mark.brush = pressureBrush(mark.path, width, stroke.pressureProfile, 1 / mark.scale, false, useWash);
            if (mark.brush?.load && !mark.duration) {
              const span = mark.brush.getTotalLength() * mark.scale;
              const detail = stroke.layer === 'detail' || span < 80;
              mark.duration = detail ? Math.min(0.55, 0.11 + span * 0.0024) : Math.min(3.4, 0.2 + span * 0.0042);
              if (span > 320 && mark.pauseAfter == null) mark.pauseAfter = 0.36;
            }
          }
        }
        if (stroke.id && stroke.kind !== 'stamp') {
          const prior = anchors.get(stroke.id);
          const x1 = Math.min(prior?.x ?? Infinity, left + (b.left * size) / 100);
          const y1 = Math.min(prior?.y ?? Infinity, y + (b.top * size) / 100);
          const x2 = Math.max(prior ? prior.x + prior.w : -Infinity, left + (b.right * size) / 100);
          const y2 = Math.max(prior ? prior.y + prior.h : -Infinity, y + (b.bottom * size) / 100);
          anchors.set(stroke.id, { x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
        }
      }
      return area;
    }

    const from = anchors.get(step.from ?? '');
    const to = anchors.get(step.to ?? '');
    const relTarget = step.relativeTo ? anchors.get(step.relativeTo) : undefined;
    const compactLayout = pencil && step.layout === 'compact';
    const blockers = compactLayout ? nodeBounds : occupied;
    let bounds: Bounds | undefined;
    let added: Bounds | undefined;
    let arrowBounds: Bounds | undefined;
    let groupBounds: Bounds | undefined;
    let deferFromArrow = false;

    if (step.op === 'add' && step.to && squares.has(step.to)) {
      const square = squares.get(step.to);
      if (square && step.strokes?.length) {
        const area = drawSketch(square.x, square.y, square.w)!;
        added = area;
        anchors.set(step.id, area);
      }
    } else if ((step.op === 'point' || step.op === 'transform') && to) {
      const x = to.x + to.w / 2, y = to.y + to.h / 2;
      path('M30 -21 Q-6 -6 0 0 Q7 4 0 0 L0 1', x, y, 0, 'red', 1, false, { keyTag: 'ptr', role: 'emphasis' });
      marks[0].pointer = true;
    } else if (step.op === 'smile' || step.op === 'sketch' || (step.op === 'add' && step.strokes?.length)) {
      const smile = step.op === 'smile';
      const shape = smile ? 'smile' : step.shape;
      const label = smile ? '' : boardLabel(step);
      const hasStrokes = !!step.strokes?.length;
      const hasFrame = step.viewBox || hasStrokes || (referencedSquares.has(step.id) && step.strokes);
      const size = hasFrame ? 100 * frameScale(step.viewBox) : smile ? 110 : 142;
      if (!smile && !shape && !label && !hasStrokes && !referencedSquares.has(step.id)) {
        groups.push({ objectId: step.id, op: step.op, marks, cue: step.cue, say: step.say });
        continue;
      }
      const anchor = relTarget ?? from ?? to ?? (smile ? occupied.at(-1) : undefined);
      const labelWidth = Array.from(label).reduce((n, c) => n + letter(c).advance * 0.78, 0);
      const sb = hasStrokes ? strokeBounds(step.strokes!) : undefined;
      const tightAnchor = !step.viewBox && !!anchor && hasStrokes && !shape && !!sb;
      const inkW = tightAnchor ? Math.max(16, ((sb!.right - sb!.left) * size) / 100) : size * (step.viewBox?.[0] ?? 100) / 100;
      const inkH = tightAnchor ? Math.max(16, ((sb!.bottom - sb!.top) * size) / 100) : size * (step.viewBox?.[1] ?? 100) / 100;
      const offX = tightAnchor ? (sb!.left * size) / 100 : 0;
      const offY = tightAnchor ? (sb!.top * size) / 100 : 0;
      const w = Math.max(inkW, Math.min(250, labelWidth + 10));
      const estLabelH = label ? 36 : 0;
      const h = inkH + estLabelH;
      const owner = anchor && blockers.find(b => b.x <= anchor.x && b.y <= anchor.y && b.x + b.w >= anchor.x + anchor.w && b.y + b.h >= anchor.y + anchor.h);
      const edge = owner ?? anchor;
      const dir: PlacementSide | undefined = anchor
        ? (isPlacementSide(step.side) ? step.side : 'beside')
        : undefined;

      let x = 32;
      let y = row;
      if (step.at) {
        const parent = step.units !== 'world' && step.to ? squares.get(step.to) : undefined;
        const factor = parent ? parent.w / 100 : 1;
        x = (parent?.x ?? 0) + step.at[0] * factor + offX - (w - inkW) / 2;
        y = (parent?.y ?? 0) + step.at[1] * factor + offY;
      } else if (compactLayout && edge && !step.side) {
        ({x,y} = placeBranch(edge,w,h,blockers));
      } else if (anchor && edge && dir) {
        ({ x, y } = placeRelativeToAnchor({
          anchor,
          edge,
          w,
          h,
          side: dir,
          gap: from ? 92 : 42,
          occupied: blockers
        }));
      } else {
        for (const other of blockers) {
          if (other.x < x + w + 20 && other.x + other.w + 20 > x) y = Math.max(y, other.y + other.h + 30);
        }
      }
      const left = x + (w - inkW) / 2 - offX;
      const sqY = y - offY;
      bounds = { x, y, w, h: inkH };
      if (from) deferFromArrow = true;
      if (shape) path(outlines[shape], left, sqY, (2.1 * 100) / size, color, size / 100, false, { keyTag: 'shape', role: 'stroke' });
      squares.set(step.id, { x: left, y: sqY, w: size, h: size });
      drawSketch(left, sqY, size);
      if (label) {
        const rows: Bounds[] = [];
        bounds.h = write(label, x + Math.max(0, (w - labelWidth) / 2), y + inkH + 6, w, 0.78, rows, color, 'annotation') - y;
        lines.set(bounds, rows);
      }
      lastBox = undefined;
    } else if (step.op === 'plot') {
      lastBox = undefined;
      const plotW = 500, plotH = 236;
      const primary = compilePlotFn(step.fn);
      const extraFns = (step.fns ?? []).map(f => compilePlotFn(f)).filter(c => !c.unsupported);
      const anchor = relTarget ?? from ?? to;
      let plotX = 28, y = row;
      if (anchor && step.side !== 'separate') {
        const side: PlacementSide = isPlacementSide(step.side) ? step.side : 'beside';
        ({ x: plotX, y } = placeRelativeToAnchor({
          anchor,
          w: plotW,
          h: plotH,
          side,
          gap: from ? 88 : 42,
          occupied
        }));
      } else {
        for (const other of occupied) {
          if (other.x < plotX + plotW + 20 && other.x + other.w + 20 > plotX) y = Math.max(y, other.y + other.h + 32);
        }
      }

      if (primary.unsupported) {
        write(primary.label, plotX + 4, y, 480, 1, undefined, color, 'formula');
      } else {
        const [xMin, xMax] = step.domain ?? primary.suggestedDomain;
        const allCompiled = [primary, ...extraFns];
        let minVal = Infinity, maxVal = -Infinity, clipAbsY = 8;
        for (const compiled of allCompiled) {
          const r = estimatePlotYRange(compiled, xMin, xMax);
          minVal = Math.min(minVal, r.minVal);
          maxVal = Math.max(maxVal, r.maxVal);
          clipAbsY = Math.max(clipAbsY, r.clipAbsY);
        }
        const spanY = Math.max(1e-3, maxVal - minVal);
        const spanX = Math.max(1e-3, xMax - xMin);
        const axisLeft = plotX + 20;
        const axisW = 276;
        const plotTop = y + 20;
        const innerH = 190;
        const mapX = (xv: number) => axisLeft + ((xv - xMin) / spanX) * axisW;
        const mapY = (yv: number) => plotTop + innerH - ((yv - minVal) / spanY) * innerH;
        const zeroY = Math.min(plotTop + innerH + 6, Math.max(plotTop - 6, mapY(0)));
        const zeroX = Math.min(axisLeft + axisW - 8, Math.max(axisLeft + 8, mapX(0)));

        // X and Y axes with crisp arrowheads
        path(roughWorldLine(axisLeft - 4, zeroY, axisLeft + axisW + 8, zeroY, stepSeed + 1, 0.85), 0, 0, 1.75, 'ink', 1, false, { keyTag: 'xaxis', role: 'stroke' });
        path(roughWorldPath(`M${rd(axisLeft + axisW)} ${rd(zeroY - 5)} L${rd(axisLeft + axisW + 8)} ${rd(zeroY)} L${rd(axisLeft + axisW)} ${rd(zeroY + 5)}`, stepSeed + 2, 0.7), 0, 0, 1.75, 'ink', 1, false, { keyTag: 'xarw', role: 'stroke' });
        path(roughWorldLine(zeroX, plotTop + innerH + 10, zeroX, plotTop - 12, stepSeed + 3, 0.85), 0, 0, 1.75, 'ink', 1, false, { keyTag: 'yaxis', role: 'stroke' });
        path(roughWorldPath(`M${rd(zeroX - 5)} ${rd(plotTop - 4)} L${rd(zeroX)} ${rd(plotTop - 12)} L${rd(zeroX + 5)} ${rd(plotTop - 4)}`, stepSeed + 4, 0.7), 0, 0, 1.75, 'ink', 1, false, { keyTag: 'yarw', role: 'stroke' });

        // Adaptive smooth cubic Bézier curves for primary + overlaid functions
        for (const [fi, compiled] of allCompiled.entries()) {
          const curveColor = fi === 0 ? color : PLOT_COLORS[fi % PLOT_COLORS.length];
          const curves = plotCurvePaths(compiled, xMin, xMax, mapX, mapY, clipAbsY, 0.45);
          for (const [ci, curve] of curves.entries()) {
            path(curve, 0, 0, 2.25, curveColor, 1, false, { keyTag: `fn${fi}_${ci}`, role: 'curve' });
          }
          write(compiled.label, plotX + 312, y + 18 + fi * 38, 186, 0.86, undefined, curveColor, 'formula');
        }

        if (step.tangentAt != null) {
          const n = Math.max(xMin, Math.min(xMax, step.tangentAt));
          const yn = primary.evalAt(n);
          const kn = primary.derivativeAt(n);
          if (Number.isFinite(yn) && Number.isFinite(kn)) {
            const px = mapX(n), py = mapY(yn);
            const screenSlope = -(kn * (innerH / spanY)) / (axisW / spanX);
            const dx = Math.min(58, 72 / Math.max(0.15, Math.abs(screenSlope)));
            path(roughWorldLine(px - dx, py - screenSlope * dx, px + dx, py + screenSlope * dx, stepSeed + 40, 0.9), 0, 0, 1.95, 'red', 1, false, { keyTag: 'tan', role: 'emphasis' });
            path(roughWorldEllipse(px, py, 14, 14, stepSeed + 41), 0, 0, 1.95, 'red', 1, false, { keyTag: 'tanpt', role: 'emphasis' });
            const labelBaseY = y + 24 + allCompiled.length * 38;
            write(`x=${Number(n.toFixed(2))}`, plotX + 312, labelBaseY, 186, 0.82, undefined, 'red', 'formula');
            write(`k≈${Number(kn.toFixed(3))}`, plotX + 312, labelBaseY + 34, 186, 0.82, undefined, 'red', 'formula');
          }
        }
      }
      bounds = { x: plotX, y, w: plotW, h: primary.unsupported ? 104 : plotH };
      if (from) deferFromArrow = true;
    } else if (step.op === 'callout' && to) {
      const text = boardLabel(step);
      const scale = 0.76;
      const w = Math.min(230, Math.max(52, Array.from(text).reduce((n, c) => n + letter(c).advance * scale, 0) + 8));
      const rows: Bounds[] = [];
      const first = marks.length;
      const h = write(text, 0, 0, w, scale, rows, color, 'annotation');
      const words = marks.splice(first);
      const cx = to.x + to.w / 2, cy = to.y + to.h / 2;
      const slots = {
        right: { x: to.x + to.w + 42, y: cy - h / 2 - 10 },
        above: { x: cx - w / 2 + 18, y: to.y - h - 38 },
        below: { x: cx - w / 2 + 18, y: to.y + to.h + 38 },
        left: { x: to.x - w - 42, y: cy - h / 2 - 10 }
      };
      const preferred = step.side && step.side in slots ? slots[step.side as keyof typeof slots] : undefined;
      const candidates = [preferred ?? slots.right, slots.above, slots.right, slots.below, slots.left];
      const score = ({ x, y }: { x: number; y: number }) =>
        obstacles.reduce((n, b) => n + Number(x < b.x + b.w + 8 && x + w + 8 > b.x && y < b.y + b.h + 8 && y + h + 8 > b.y), 0);
      const chosen = candidates.slice().sort((a, b) => score(a) - score(b))[0];
      const { x, y } = chosen;
      const noteCx = x + w / 2, noteCy = y + h / 2;
      const dx = cx - noteCx, dy = cy - noteCy;
      const startX = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? x + w + 4 : x - 4) : noteCx;
      const startY = Math.abs(dx) > Math.abs(dy) ? noteCy : (dy > 0 ? y + h + 2 : y - 2);
      const endX = Math.max(to.x, Math.min(to.x + to.w, startX)) + (startX < to.x ? -4 : startX > to.x + to.w ? 4 : 0);
      const endY = Math.max(to.y, Math.min(to.y + to.h, startY)) + (startY < to.y ? -4 : startY > to.y + to.h ? 4 : 0);
      const ctrlX = (startX + endX) / 2 + (endY - startY) * 0.16;
      const ctrlY = (startY + endY) / 2 - (endX - startX) * 0.16;
      path(roughWorldPath(`M${rd(startX)} ${rd(startY)} Q${rd(ctrlX)} ${rd(ctrlY)} ${rd(endX)} ${rd(endY)}`, stepSeed + 3, 0.95), 0, 0, 1.65, color, 1, false, { keyTag: 'leader', role: 'annotation' });
      path(roughWorldEllipse(endX, endY, 6, 6, stepSeed + 4), 0, 0, 1.75, color, 1, false, { keyTag: 'dot', role: 'annotation' });
      for (const item of [...words, ...rows]) { item.x += x; item.y += y; }
      marks.push(...words);
      bounds = { x, y, w, h };
      lines.set(bounds, rows);
      lastBox = undefined;
    } else if (step.op === 'group') {
      const ids = step.members?.length ? step.members : [step.from, step.to].filter((id): id is string => Boolean(id));
      const memberBoxes = ids.map(id => anchors.get(id)).filter((b): b is Bounds => Boolean(b));
      if (memberBoxes.length) {
        const title = boardLabel(step);
        let gx1 = Infinity, gy1 = Infinity, gx2 = -Infinity, gy2 = -Infinity;
        for (const mb of memberBoxes) {
          gx1 = Math.min(gx1, mb.x);
          gy1 = Math.min(gy1, mb.y);
          gx2 = Math.max(gx2, mb.x + mb.w);
          gy2 = Math.max(gy2, mb.y + mb.h);
        }
        const topPad = title ? 38 : 18;
        const gx = gx1 - 18, gy = gy1 - topPad;
        const gw = Math.max(64, gx2 - gx1 + 36), gh = Math.max(48, gy2 - gy1 + topPad + 18);
        handBox(gx, gy, gw, gh, step.color ?? 'ink', 1.75, true);
        if (title) {
          write(title, gx + 12, gy + 5, gw - 24, 0.72, undefined, step.color ?? 'ink', 'annotation');
        }
        groupBounds = { x: gx, y: gy, w: gw, h: gh };
        anchors.set(step.id, groupBounds);
        include(groupBounds);
      }
    } else if (step.op === 'write' && step.at && (step.to ? squares.has(step.to) : step.units === 'world')) {
      const frame = step.to ? squares.get(step.to) : undefined;
      const x = frame ? frame.x + step.at[0] * frame.w / 100 : step.at[0];
      const y = frame ? frame.y + step.at[1] * frame.w / 100 : step.at[1];
      const rows: Bounds[] = [];
      const bottom = write(boardLabel(step), x, y, 360, 0.78, rows, color, 'annotation');
      bounds = { x, y, w: Math.max(1, ...rows.map(r => r.w)), h: bottom - y };
      lines.set(bounds, rows);
      lastBox = undefined;
    } else if (step.op === 'write' && to && !from) {
      const text = boardLabel(step);
      const scale = 0.78;
      const w = Math.min(220, Array.from(text).reduce((n, c) => n + letter(c).advance * scale, 0) + 4);
      const rows: Bounds[] = [];
      const h = write(text, 0, 0, w, scale, rows, color, 'annotation');
      const cx = to.x + to.w / 2, cy = to.y + to.h / 2;
      const slots = {
        right: { x: to.x + to.w + 14, y: cy - h / 2 },
        left: { x: to.x - w - 14, y: cy - h / 2 },
        above: { x: cx - w / 2, y: to.y - h - 14 },
        below: { x: cx - w / 2, y: to.y + to.h + 14 }
      };
      const preferred = step.side && step.side in slots ? slots[step.side as keyof typeof slots] : undefined;
      const slotsInOrder = [preferred ?? slots.right, ...Object.values(slots)];
      const score = ({ x, y }: typeof slots.right) => obstacles.reduce((n, b) => n + Number(
        x < b.x + b.w + 4 && x + w + 4 > b.x && y < b.y + b.h + 4 && y + h + 4 > b.y), 0);
      const { x, y } = preferred ? preferred : slotsInOrder.sort((a, b) => score(a) - score(b))[0];
      for (const item of [...marks, ...rows]) { item.x += x; item.y += y; }
      bounds = { x, y, w, h };
      lines.set(bounds, rows);
      lastBox = undefined;
    } else if ((step.op === 'write' && (!step.to || from || !steps.some(s => s.op === 'erase' && s.to === step.to))) || step.op === 'box') {
      const text = boardLabel(step);
      const length = Array.from(text).reduce((n, c) => n + letter(c).advance, 0);
      const compact = step.op === 'box' || !!from;
      const detail = step.op === 'box' ? step.detail : undefined;
      const w = detail ? 310 : Math.min(compact ? 274 : 530, Math.max(step.op === 'box' ? 148 : 58, length + 28));
      const pad = step.op === 'box' ? 14 : 5;

      const first = marks.length;
      const rows: Bounds[] = [];
      const textInk = step.op === 'box' ? (step.color ?? 'ink') : color;
      const textRole: MarkRole = index === 0 && step.op === 'write' && !from ? 'title' : 'node';
      let rawEnd = write(text, 0, 0, w - (detail ? 28 : 18), 1, rows, textInk, textRole);
      if (detail) {
        const splitY = rawEnd + 6;
        path(roughWorldLine(0, splitY, w - 28, splitY, stepSeed, 0.6), 0, 0, 1.1, 'muted', 1, false, { role: 'annotation' });
        rawEnd = write(detail, 0, splitY + 11, w - 28, 0.76, rows, 'muted', 'annotation');
      }
      const h = rawEnd + pad * 2;
      const words = marks.splice(first);

      const relAnchor = relTarget ?? ((step.op === 'box' && to && !from) ? to : from);
      const explicitDir = isPlacementSide(step.side) ? step.side : undefined;

      let x = 32;
      let y = row;
      if (relAnchor && explicitDir) {
        ({ x, y } = placeRelativeToAnchor({
          anchor: relAnchor,
          w,
          h,
          side: explicitDir,
          gap: from ? 96 : 52,
          occupied: blockers
        }));
      } else if (compactLayout && relAnchor) {
        ({x,y} = placeBranch(relAnchor,w,h,blockers));
      } else if (from) {
        const siblings = fanoutChildren.get(step.from!) ?? [step.id];
        const sibIdx = Math.max(0, siblings.indexOf(step.id));
        const vSpread = h + 44;
        const baseY = from.y + (from.h - h) / 2 + (sibIdx % 2 ? 1 : -1) * Math.ceil(sibIdx / 2) * vSpread;
        ({ x, y } = placeRelativeToAnchor({
          anchor: { x: from.x, y: baseY, w: from.w, h },
          w,
          h,
          side: 'right',
          gap: 104,
          occupied
        }));
      } else {
        // Older unstyled diagrams express a row as two labels followed by a separate arrow.
        const prev = resolved[index - 1];
        const linkedLabel = !style && step.op === 'write' && !step.to && !step.side && !step.relativeTo && !step.at &&
          prev?.op === 'write' && !prev.hidden && nextStep?.op === 'arrow' && !nextStep.hidden &&
          nextStep.from === prev.id && nextStep.to === step.id ? anchors.get(prev.id) : undefined;
        const parent = step.op === 'box' && !to && lastBox && lastBox.x < 680 ? lastBox : linkedLabel;
        x = parent ? parent.x + parent.w + 96 : 32;
        y = parent?.y ?? row;
        for (const other of blockers) {
          if (other.x < x + w + 28 && other.x + other.w + 28 > x) y = Math.max(y, other.y + other.h + 56);
        }
      }

      const startX = x + (detail ? pad : Math.max(10, (w - Math.min(w - 20, length)) / 2));
      const startY = y + pad;
      for (const item of [...words, ...rows]) {
        item.x += startX;
        item.y += startY;
      }

      bounds = { x, y, w, h };
      lines.set(bounds, rows);
      if (from) deferFromArrow = true;
      if (step.op === 'box') {
        handBox(x, y, w, h, step.color ?? 'ink', 1.85, false);
      }
      marks.push(...words);
      lastBox = step.op === 'box' ? bounds : undefined;
    } else if (step.op === 'arrow' && from && to) {
      const options = {
        label: boardLabel(step),
        fromId: step.from,
        toId: step.to,
        scale: step.scale,
        dx: step.dx,
        dy: step.dy
      };
      // Archived positions include the original arrow extent. Keep it for
      // legacy placement only, then draw the final path around all nodes.
      arrowBounds = drawArrow(from, to, options);
      if (map) pendingLinks.push({a:from, b:to, explicit:true, draw: route => {
        marks.length = 0;
        const box = drawArrow(from, to, options, route);
        anchors.set(step.id, box);
        groups[index].bounds = box;
        include(box);
      }});
      anchors.set(step.id, arrowBounds);
      obstacles.push(arrowBounds);
      occupied.push(arrowBounds);
      include(arrowBounds);
    } else if (to && step.op === 'strike') {
      for (const [li, line] of (lines.get(to) ?? [to]).entries()) {
        const w = line.w + 10;
        path(roughWorldLine(line.x - 4, line.y + line.h / 2 + 1, line.x - 4 + w, line.y + line.h / 2 - 1, stepSeed + li, 1.25), 0, 0, 2.35, color, 1, false, { keyTag: `strike${li}`, role: 'emphasis' });
      }
    } else if (to && step.op === 'underline') {
      path(roughWorldLine(to.x - 2, to.y + to.h + 5, to.x + to.w + 3, to.y + to.h + 4, stepSeed, 1.25), 0, 0, 2.15, color, 1, false, { keyTag: 'ul', role: 'emphasis' });
    } else if (to && step.op === 'circle') {
      path(roughWorldEllipse(to.x + to.w / 2, to.y + to.h / 2, to.w + 24, to.h + 22, stepSeed), 0, 0, 2.15, color, 1, false, { keyTag: 'circ', role: 'emphasis' });
    }

    // Apply unified spatial transform (dx, dy, angle, scale) + user drag override to non-arrow objects
    // BEFORE emitting dependent inline `from` arrows so connections always stay cleanly attached!
    const effectiveBounds = bounds ?? added ?? groupBounds;
    const override = overrides?.[step.id];
    const hasSpatialTransform =
      step.op !== 'transform' &&
      step.op !== 'arrow' &&
      effectiveBounds &&
      (step.dx || step.dy || step.angle || (step.scale != null && step.scale !== 1) || override);

    if (hasSpatialTransform && effectiveBounds) {
      const cx = effectiveBounds.x + effectiveBounds.w / 2;
      const cy = effectiveBounds.y + effectiveBounds.h / 2;
      const scale = Math.max(0.1, Math.min(6, step.scale ?? 1));
      const angle = ((step.angle ?? 0) * Math.PI) / 180;
      const cos = Math.cos(angle), sin = Math.sin(angle);
      const dx = (step.dx ?? 0) * frameScale() + (override?.dx ?? 0);
      const dy = (step.dy ?? 0) * frameScale() + (override?.dy ?? 0);

      const mapPoint = (x: number, y: number): [number, number] => {
        const px = (x - cx) * scale, py = (y - cy) * scale;
        return [cx + dx + px * cos - py * sin, cy + dy + px * sin + py * cos];
      };
      for (const mark of marks) {
        [mark.x, mark.y] = mapPoint(mark.x, mark.y);
        mark.scale *= scale;
        if (angle) mark.slant = (mark.slant ?? 0) + step.angle!;
      }
      const mapBounds = (b: Bounds): Bounds => {
        const pts = [mapPoint(b.x, b.y), mapPoint(b.x + b.w, b.y), mapPoint(b.x + b.w, b.y + b.h), mapPoint(b.x, b.y + b.h)];
        const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
        return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
      };
      const oldBounds = effectiveBounds;
      const nextBounds = mapBounds(oldBounds);
      const oldLines = lines.get(oldBounds);
      if (oldLines) {
        lines.delete(oldBounds);
        lines.set(nextBounds, oldLines.map(mapBounds));
      }
      // Shift sub-part anchors belonging to this sketch as well.
      // Preserve uniform sketch frame scale (do NOT inflate w/h via rotated AABB).
      const square = squares.get(step.id);
      if (square) {
        const [sx, sy] = mapPoint(square.x, square.y);
        squares.set(step.id, { x: sx, y: sy, w: square.w * scale, h: square.h * scale });
      }
      for (const [i, extent] of sketchExtents.entries()) sketchExtents[i] = mapBounds(extent);
      for (const id of new Set(step.strokes?.map(s => s.id))) {
        const partBox = id && anchors.get(id);
        if (id && partBox) anchors.set(id, mapBounds(partBox));
      }
      if (bounds === oldBounds) bounds = nextBounds;
      if (added === oldBounds) added = nextBounds;
      if (groupBounds === oldBounds) groupBounds = nextBounds;
      anchors.set(step.id, nextBounds);
      for (const list of [occupied, obstacles]) {
        const idx = list.indexOf(oldBounds);
        if (idx >= 0) list[idx] = nextBounds;
      }
    }

    if (deferFromArrow && from && bounds) {
      const destination = bounds;
      const draw = (route?: RoutedArrow) => {
        const preMarks = marks.splice(0);
        const box = drawArrow(from, destination, { fromId: step.from, toId: step.id }, route);
        if (route) include(box);
        marks.push(...preMarks);
      };
      if (map) pendingLinks.push({a:from, b:destination, explicit:false, draw});
      else draw();
    }

    for (const extent of sketchExtents) {
      obstacles.push(extent);
      include(extent);
    }

    if (bounds) {
      anchors.set(step.id, bounds);
      occupied.push(bounds);
      if (!(step.op === 'write' && step.at && step.to && frames.has(step.to))) nodeBounds.push(bounds);
      if ((step.op !== 'sketch' && step.op !== 'add') || !step.strokes?.length) obstacles.push(bounds);
      else obstacles.push(...(lines.get(bounds) ?? []));
      include(bounds);
    }

    if (map && !step.strokes) {
      for (const mark of marks) {
        if (mark.color === 'muted') mark.opacity = 0.76;
        if (mark.role === 'emphasis') mark.color = standardColors.red;
      }
    } else if (pencil) {
      for (const mark of marks) {
        if (mark.medium) continue;
        mark.color = 'ink';
        mark.duration = undefined;
        mark.pauseAfter = Math.min(0.09, mark.pauseAfter ?? 0);
        if (!mark.path || mark.pointer) continue;
        const width = Math.max(0.85, Math.min(4.8, mark.width * mark.scale)) / mark.scale;
        mark.brush = pressureBrush(mark.path, width, mark.profile, 1 / mark.scale, true);
      }
    }
    const finalBounds = bounds ?? added ?? arrowBounds ?? groupBounds;
    groups.push({
      objectId: step.id,
      op: step.op,
      marks,
      cue: step.cue,
      say: step.say,
      target: from ?? finalBounds ?? to,
      bounds: finalBounds
    });
  }

  if (pendingLinks.length) drawMapLinks(pendingLinks, nodeBounds);
  return {
    groups,
    squares,
    anchors,
    resolved,
    minX,
    minY,
    width: rightEdge || minX ? rightEdge + 32 - minX : 0,
    height: rightEdge || minX ? Math.max(32,row - 32 - minY) : 0
  };
}
