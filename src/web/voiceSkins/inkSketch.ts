import rough from 'roughjs';
import { getStroke } from 'perfect-freehand';
import {
  catmullRomToCubicPath,
  continuousPolygonHatchPath,
  ellipseToCubicPath,
  roundedRectToPath,
  type Point2D
} from '../../shared/inkCurve.js';
import type { SketchShape, SketchStroke } from '../../shared/voiceInk.js';
import { parseInkCenterline, parseInkPath, serializeInkPath, type InkPathCommand } from '../../shared/inkPath.js';

const gen = rough.generator();
const f = (n: number) => Number(n.toFixed(2));

/** Compact excessive decimals emitted by roughjs path strings. */
export function compactSvgPath(d: string): string {
  return d.replace(/-?\d+\.\d{3,}/g, (m) => Number(m).toFixed(2));
}

/**
 * Rough.js `gen.path()` emits a separate `M x y C ...` subpath for every segment of a
 * continuous polyline/rounded-rect/arrow, jittering each joint by ~1–4px.
 * In SVG, `stroke-dasharray` / `stroke-dashoffset` restarts at EVERY `M` subpath, which
 * causes all sides of a box or all legs of a multi-segment arrow to reveal simultaneously
 * while the pen is still tracing the first segment.
 *
 * Stitching adjacent `M` moves within `joinTolerance` merges continuous roughjs segments
 * into one single `M` subpath (closing corner cracks too) while preserving genuine
 * pen-lift jumps (e.g. disconnected contours or cross strokes).
 */
export function stitchRoughPaths(d: string, joinTolerance = 8): string {
  const trimmed = d.trim();
  if (!trimmed) return '';
  if (trimmed[0] === 'M' && !/[Mm]/.test(trimmed.slice(1))) return trimmed;
  const commands = parseInkCenterline(trimmed);
  if (!commands) return trimmed;
  const out: InkPathCommand[] = [];
  let hasSubpath = false;
  let prevWasZ = false;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;

  for (const cmd of commands) {
    if (cmd.command === 'M') {
      const [x, y] = cmd.values;
      if (!hasSubpath || prevWasZ || Math.hypot(x - cx, y - cy) > joinTolerance) {
        out.push(cmd);
        hasSubpath = true;
        prevWasZ = false;
        cx = sx = x;
        cy = sy = y;
      }
      // Within joinTolerance: omit redundant M so the next curve continues smoothly from (cx, cy).
      continue;
    }
    if (cmd.command === 'Z') {
      out.push(cmd);
      cx = sx;
      cy = sy;
      prevWasZ = true;
      continue;
    }
    if (cmd.command === 'C') {
      const [x1, y1, x2, y2, x, y] = cmd.values;
      // Drop degenerate zero-length closing cubics emitted by roughjs for Z commands.
      if (
        Math.hypot(x - cx, y - cy) < 0.05 &&
        Math.hypot(x1 - cx, y1 - cy) < 0.05 &&
        Math.hypot(x2 - cx, y2 - cy) < 0.05
      ) {
        continue;
      }
      out.push(cmd);
      cx = x;
      cy = y;
      prevWasZ = false;
      continue;
    }
    if (cmd.command === 'Q') {
      const [x1, y1, x, y] = cmd.values;
      if (Math.hypot(x - cx, y - cy) < 0.05 && Math.hypot(x1 - cx, y1 - cy) < 0.05) continue;
      out.push(cmd);
      cx = x;
      cy = y;
      prevWasZ = false;
      continue;
    }
    if (cmd.command === 'L') {
      const [x, y] = cmd.values;
      if (Math.hypot(x - cx, y - cy) < 0.05) continue;
      out.push(cmd);
      cx = x;
      cy = y;
      prevWasZ = false;
    }
  }
  return out.some((c) => c.command !== 'M' && c.command !== 'Z') ? serializeInkPath(out) : trimmed;
}

/**
 * Deterministic integer seed >= 1 from stable object identity (never from mutable full point arrays)
 * so streaming prefixes NEVER shimmer or re-randomize when new coordinates arrive.
 */
export function geometrySeed(tag: string, nums: number[]): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < tag.length; i++) h = Math.imul(h ^ tag.charCodeAt(i), 16777619) >>> 0;
  for (const n of nums) h = Math.imul(h ^ (Math.round(n * 100) + 65536), 16777619) >>> 0;
  return ((h >>> 0) % 2147483646) + 1;
}

/** Excalidraw Freedraw-style variable-width tapered ink ribbon via perfect-freehand. */
export function freehandRibbonPath(points: { x: number; y: number; pressure?: number }[], size = 4.2): string {
  if (!points.length) return '';
  const realPressure = points.some(p => p.pressure !== undefined);
  const input: number[][] =
    points.length === 1
      ? [[points[0].x, points[0].y], [points[0].x + 0.5, points[0].y + 0.5]]
      : points.map(p => realPressure ? [p.x,p.y,p.pressure ?? 0.5] : [p.x,p.y]);
  const outline = getStroke(input, {
    size,
    thinning: 0.56,
    smoothing: 0.55,
    streamline: 0.48,
    simulatePressure: !realPressure,
    last: true
  });
  if (!outline.length) return '';
  const parts: (string | number)[] = ['M', f(outline[0][0]), f(outline[0][1]), 'Q'];
  for (let i = 0; i < outline.length; i++) {
    const [x0, y0] = outline[i];
    const [x1, y1] = outline[(i + 1) % outline.length];
    parts.push(f(x0), f(y0), f((x0 + x1) / 2), f((y0 + y1) / 2));
  }
  parts.push('Z');
  return parts.join(' ');
}

/**
 * World-space (1 unit = 1px) single-pass organic hand-drawn helpers.
 * Uses `disableMultiStroke: true` so the pen traces each shape in ONE fluent pass
 * and continuous zig-zag hachure sweep so the nib never teleports across fill lines.
 */
export function roughWorldBox(x: number, y: number, w: number, h: number, seed: number, shade = true): { hachure?: string; outline: string } {
  const r = Math.min(9, w * 0.12, h * 0.18);
  const roundedD = roundedRectToPath(x, y, w, h, r);
  const drawable = gen.path(roundedD, {
    seed,
    disableMultiStroke: true,
    roughness: 1.2,
    bowing: 1.1,
    maxRandomnessOffset: 1.65
  });
  const paths = gen.toPaths(drawable);
  const rawOutline = paths.map((p) => compactSvgPath(p.d)).join(' ') || roundedD;
  const outline = stitchRoughPaths(rawOutline, 8) || roundedD;
  if (!shade) return { outline };
  const inset = 3;
  const hachure = continuousPolygonHatchPath(
    [
      { x: x + inset, y: y + inset },
      { x: x + w - inset, y: y + inset },
      { x: x + w - inset, y: y + h - inset },
      { x: x + inset, y: y + h - inset }
    ],
    -41,
    9.5,
    seed
  );
  return { hachure: hachure || undefined, outline };
}

export function roughWorldEllipse(cx: number, cy: number, w: number, h: number, seed: number): string {
  const drawable = gen.ellipse(cx, cy, w, h, {
    seed,
    disableMultiStroke: true,
    roughness: 1.25,
    bowing: 1.15,
    maxRandomnessOffset: 1.85,
    curveFitting: 0.96
  });
  return stitchRoughPaths(gen.toPaths(drawable).map((p) => compactSvgPath(p.d)).join(' '), 8);
}

export function roughWorldPath(svgPath: string, seed: number, roughness = 1.15): string {
  const drawable = gen.path(svgPath, {
    seed,
    disableMultiStroke: true,
    roughness,
    bowing: 1.1,
    maxRandomnessOffset: 1.55
  });
  return stitchRoughPaths(gen.toPaths(drawable).map((p) => compactSvgPath(p.d)).join(' '), 8);
}

export function roughWorldLine(x1: number, y1: number, x2: number, y2: number, seed: number, roughness = 1.15): string {
  const drawable = gen.line(x1, y1, x2, y2, {
    seed,
    disableMultiStroke: true,
    roughness,
    bowing: 1.1,
    maxRandomnessOffset: 1.5
  });
  return stitchRoughPaths(gen.toPaths(drawable).map((p) => compactSvgPath(p.d)).join(' '), 8);
}

// Base stamp silhouettes in 0..100 coordinates; rendered single-pass for fluid pen tracing.
const rawOutlines: Record<SketchShape, string> = {
  camera: 'M8 31 L29 27 L36 16 L59 15 L67 26 L92 26 L92 78 L8 79 Z M50 34 C24 34 24 73 50 73 C76 73 76 34 50 34 M16 21 L25 21',
  cube: 'M7 27 L47 6 L92 24 L54 46 Z M7 28 L9 74 L54 94 L92 70 L92 24 M54 46 L54 94',
  bottle: 'M38 15 L38 6 L61 5 L62 15 Z M40 16 L40 25 C40 34 25 31 25 47 L26 89 Q50 96 74 89 L75 47 C76 31 60 35 60 25 L60 16 M26 50 Q50 54 74 50 M26 78 Q50 82 73 78',
  person: 'M50 8 C30 8 30 36 50 36 C70 36 70 8 50 8 M50 36 L50 65 M20 55 L50 43 L79 55 M28 93 L50 65 L73 92',
  sun: 'M50 24 C22 24 22 76 50 76 C78 76 78 24 50 24 M50 4 L50 15 M84 15 L75 24 M85 50 L97 50 M75 75 L85 85 M50 85 L50 97 M24 76 L14 86 M3 50 L15 50 M15 15 L24 24',
  cloud: 'M25 77 C-2 77 0 44 21 44 C18 13 62 11 65 35 C83 25 88 47 84 48 C103 52 98 78 78 77 Z',
  heart: 'M50 88 C38 75 5 53 7 31 C8 12 33 4 50 29 C67 4 93 12 93 32 C92 53 62 76 50 88',
  star: 'M50 5 L62 36 L96 38 L70 59 L79 92 L50 73 L21 92 L30 59 L4 38 L38 36 Z',
  check: 'M10 49 L38 79 L91 17',
  cross: 'M14 15 L86 86 M85 14 L14 87',
  triangle: 'M49 10 L94 88 L6 88 Z',
  circle: 'M50 6 C10 6 10 94 50 94 C90 94 90 6 50 6',
  smile: 'M50 5 C12 5 6 95 50 95 C94 95 88 5 50 5 M33 34 L33 43 M66 34 L66 43 M27 60 Q50 83 74 59'
};

export const outlines: Record<SketchShape, string> = Object.fromEntries(
  (Object.entries(rawOutlines) as [SketchShape, string][]).map(([shape, d]) => {
    const seed = geometrySeed(shape, [shape.length]);
    const drawable = gen.path(d, { seed, disableMultiStroke: true, roughness: 0.9, bowing: 1.0, maxRandomnessOffset: 0.52 });
    return [shape, stitchRoughPaths(gen.toPaths(drawable).map((p) => compactSvgPath(p.d)).join(' '), 2.5)];
  })
) as Record<SketchShape, string>;

// Local 0..100 sketch space options (scaled ~3.98x in inkScene, so randomness scales proportionally).
const SKETCH_OPTS = {
  disableMultiStroke: true,
  roughness: 1.05,
  bowing: 1.05,
  maxRandomnessOffset: 0.5
} as const;

export type SketchSubMark = { d: string; hachure?: boolean; fast?: boolean; smooth?: boolean; wash?: boolean };

/**
 * Segment-by-segment deterministic polyline generator so extending a streaming polyline
 * preserves the exact SVG prefix for all earlier segments (monotonic prefix property!).
 */
function monotonicPolylinePath(poly: [number, number][], baseSeed: number): string {
  if (poly.length < 2) return '';
  const parts: string[] = [];
  for (let i = 0; i < poly.length - 1; i++) {
    const [x1, y1] = poly[i];
    const [x2, y2] = poly[i + 1];
    const d = gen.toPaths(gen.line(x1, y1, x2, y2, { ...SKETCH_OPTS, seed: baseSeed + i * 17 }))
      .map(p => compactSvgPath(p.d))
      .join(' ');
    if (d) {
      if (i === 0) {
        parts.push(d);
      } else {
        // Strip leading M x y so consecutive segments remain one continuous pen stroke
        parts.push(d.replace(/^M\s*-?[\d.]+\s+-?[\d.]+\s*/, ''));
      }
    }
  }
  return parts.join(' ');
}

function softenOpenLines(path: string, key: string, worldScale: number): string {
  const commands = parseInkPath(path, -100000, 100000);
  if (!commands?.some(c => c.command === 'L')) return path;
  let changed = false;
  for (let start = 0; start < commands.length;) {
    let end = start + 1;
    while (end < commands.length && commands[end].command !== 'M') end++;
    const subpath = commands.slice(start, end);
    let [x, y] = subpath[0].values;
    const [lastX, lastY] = subpath.at(-1)!.values.slice(-2);
    if (!subpath.some(c => c.command === 'Z') && (x !== lastX || y !== lastY)) {
      for (let i = start + 1; i < end; i++) {
        const { command, values } = commands[i];
        const [nextX, nextY] = values.slice(-2);
        const dx = nextX - x, dy = nextY - y;
        const length = Math.hypot(dx, dy);
        const worldLength = length * worldScale;
        if (command === 'L' && worldLength > 56) {
          // A small normal offset at the control point leaves both joins fixed.
          const seed = geometrySeed(key, [i]);
          const signed = (seed % 2 ? 1 : -1) * (0.7 + (seed % 37) / 120);
          const offset = signed * Math.min(3.6, (worldLength - 56) * 0.027) / worldScale;
          const control = [
            f(x + dx / 2 - dy / length * offset),
            f(y + dy / 2 + dx / length * offset),
            nextX, nextY
          ];
          commands[i] = { command: 'Q', values: control };
          changed = true;
        }
        x = nextX;
        y = nextY;
      }
    }
    start = end;
  }
  return changed ? serializeInkPath(commands) : path;
}

export function sketchStrokeParts(stroke: SketchStroke, stableKey: string, frameScale?: number, exact = stroke.brush === 'flat'): SketchSubMark[] {
  const { kind, points } = stroke;
  if (kind === 'stamp') return [];
  if ((stroke.fill || stroke.layer === 'wash') && ['fill','path','oval','rect'].includes(kind)) {
    const [x,y,u,v] = points;
    const d = kind === 'fill' ? `M${points.join(' ')} Z`
      : kind === 'path' ? stroke.path
      : kind === 'rect' ? roundedRectToPath(Math.min(x,u),Math.min(y,v),Math.abs(x-u),Math.abs(y-v))
      : ellipseToCubicPath((x+u)/2,(y+v)/2,Math.abs(x-u)/2,Math.abs(y-v)/2);
    if (!d) return [];
    return [{ d, wash:true, smooth:true }];
  }
  if (exact || frameScale || stroke.pressureProfile) {
    const [x,y,u,v] = points;
    const canSoften = !exact && frameScale && !stroke.fill && !stroke.clip && !stroke.pressureProfile &&
      (stroke.layer ?? 'contour') === 'contour';
    if (kind === 'path' && stroke.path) {
      return [{ d: canSoften ? softenOpenLines(stroke.path, stableKey, frameScale) : stroke.path, smooth: true }];
    }
    if (kind === 'line') {
      const d = `M${points.join(' ')}`;
      return [{ d: canSoften ? softenOpenLines(d, stableKey, frameScale) : d }];
    }
    if (kind === 'oval') return [{ d: ellipseToCubicPath((x+u)/2,(y+v)/2,Math.abs(u-x)/2,Math.abs(v-y)/2) }];
    if (kind === 'rect') return [{ d: roundedRectToPath(Math.min(x,u),Math.min(y,v),Math.abs(x-u),Math.abs(y-v),0) }];
  }
  if (kind === 'fill') {
    const baseSeed = geometrySeed(stableKey, [points[0] ?? 0, points[1] ?? 0]);
    const poly: Point2D[] = [];
    for (let i = 0; i < points.length; i += 2) poly.push({ x: points[i], y: points[i + 1] });
    const hachure = continuousPolygonHatchPath(poly, -41, 3.2, baseSeed);
    const closed: [number, number][] = [...poly.map((p): [number, number] => [p.x, p.y]), [poly[0].x, poly[0].y]];
    const outline = monotonicPolylinePath(closed, baseSeed + 99);
    const out: SketchSubMark[] = [];
    if (hachure) out.push({ d: hachure, hachure: true, fast: true });
    if (outline) out.push({ d: outline });
    return out;
  }

  const d = strokePath(stroke, stableKey);
  if (!d) return [];
  if (kind === 'hatch') return [{ d, hachure: true, fast: true }];
  if (kind === 'dash') return [{ d, fast: true }];
  if (kind === 'curve' || kind === 'path') return [{ d, smooth: true }];
  return [{ d }];
}

export function strokePath(stroke: SketchStroke, stableKey?: string): string {
  const { kind, points } = stroke;
  const [x, y, u, v] = points;
  const seed = stableKey
    ? geometrySeed(stableKey, [points[0] ?? 0, points[1] ?? 0])
    : geometrySeed(`${kind}:${stroke.id ?? ''}`, points.slice(0, 4));

  switch (kind) {
    case 'path': {
      // Preserve true continuous smooth Bézier curves (M/L/Q/C/Z) instead of jagged polygonizing!
      if (!stroke.path) return '';
      const commands = parseInkPath(stroke.path, -100000, 100000);
      if (!commands) return '';
      const hasCurves = commands.some(c => c.command === 'C' || c.command === 'Q');
      if (hasCurves) {
        return commands.map(({ command, values }) => command === 'Z' ? 'Z' : `${command}${values.join(' ')}`).join(' ');
      }
      // Pure straight-line path gets gentle deterministic hand-drawn warmth per segment.
      const drawable = gen.path(stroke.path, { ...SKETCH_OPTS, seed });
      return stitchRoughPaths(gen.toPaths(drawable).map(p => compactSvgPath(p.d)).join(' '), 2.5);
    }
    case 'stamp':
      return ''; // Placed using its own transform in inkScene.
    case 'fill': {
      const poly: Point2D[] = [];
      for (let i = 0; i < points.length; i += 2) poly.push({ x: points[i], y: points[i + 1] });
      return continuousPolygonHatchPath(poly, -41, 3.0, seed);
    }
    case 'hatch': {
      const l = Math.min(x, u), t = Math.min(y, v);
      const r = Math.max(x, u), b = Math.max(y, v);
      return continuousPolygonHatchPath(
        [
          { x: l, y: t },
          { x: r, y: t },
          { x: r, y: b },
          { x: l, y: b }
        ],
        -41,
        3.2,
        seed
      );
    }
    case 'dash': {
      const len = Math.hypot(u - x, v - y);
      const count = Math.min(18, Math.max(2, Math.round(len / 5.5)));
      return Array.from({ length: count }, (_, i) => {
        const t0 = i / count;
        const t1 = Math.min(1, t0 + 0.55 / count);
        const d = gen.line(
          x + (u - x) * t0,
          y + (v - y) * t0,
          x + (u - x) * t1,
          y + (v - y) * t1,
          { ...SKETCH_OPTS, seed: seed + i }
        );
        return gen.toPaths(d).map((p) => compactSvgPath(p.d)).join(' ');
      }).join(' ');
    }
    case 'line': {
      // Preserve intentional corners cleanly for polylines of any vertex count (never melt hexagons into mush!).
      const poly: [number, number][] = [];
      for (let i = 0; i < points.length; i += 2) poly.push([points[i], points[i + 1]]);
      return monotonicPolylinePath(poly, seed);
    }
    case 'curve': {
      // Unified smooth curve pipeline:
      // 3 pts -> exact quadratic Bézier; 4 pts -> exact cubic Bézier;
      // 5+ pts -> centripetal Catmull-Rom continuous cubic Bézier spline!
      if (points.length === 6) {
        return `M${f(x)} ${f(y)} Q${points.slice(2).map(f).join(' ')}`;
      }
      if (points.length === 8) {
        return `M${f(x)} ${f(y)} C${points.slice(2).map(f).join(' ')}`;
      }
      const pts: Point2D[] = [];
      for (let i = 0; i < points.length; i += 2) pts.push({ x: points[i], y: points[i + 1] });
      const closed = pts.length >= 4 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 1.5;
      return catmullRomToCubicPath(pts, { closed });
    }
    case 'rect': {
      const l = Math.min(x, u), t = Math.min(y, v);
      const w = Math.max(0.8, Math.abs(u - x)), h = Math.max(0.8, Math.abs(v - y));
      const d = gen.rectangle(l, t, w, h, { ...SKETCH_OPTS, seed });
      return stitchRoughPaths(gen.toPaths(d).map((p) => compactSvgPath(p.d)).join(' '), 2.5);
    }
    case 'oval': {
      const cx = (x + u) / 2, cy = (y + v) / 2;
      const rx = Math.max(0.5, Math.abs(u - x) / 2), ry = Math.max(0.5, Math.abs(v - y) / 2);
      // Smooth continuous cubic ellipse with slight deterministic organic variation
      const jitter = ((seed % 11) - 5) * 0.008;
      return ellipseToCubicPath(cx, cy, rx * (1 + jitter), ry * (1 - jitter));
    }
    case 'arrow': {
      const len = Math.hypot(u - x, v - y) || 1;
      const size = Math.min(8.2, len * 0.35) / len;
      const dx = (u - x) * size, dy = (v - y) * size;
      const shaft = gen.line(x, y, u, v, { ...SKETCH_OPTS, seed });
      const head = gen.linearPath(
        [
          [u - dx - dy * 0.56, v - dy + dx * 0.56],
          [u, v],
          [u - dx + dy * 0.58, v - dy - dx * 0.58]
        ],
        { ...SKETCH_OPTS, seed: seed + 7 }
      );
      return [
        stitchRoughPaths(gen.toPaths(shaft).map((p) => compactSvgPath(p.d)).join(' '), 2.5),
        stitchRoughPaths(gen.toPaths(head).map((p) => compactSvgPath(p.d)).join(' '), 2.5)
      ].filter(Boolean).join(' ');
    }
  }
}
