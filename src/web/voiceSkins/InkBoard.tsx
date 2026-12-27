import { createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { drawingMaterial, hexLuminance, screenPigment } from './inkMaterialPalette.js';
import { Crosshair, Eraser, Gauge, Minus, Pencil, Plus, Scan, ScanSearch } from 'lucide-react';
import { clampInkSpeed, composedSpeechAlign, formatInkSpeed, INK_SPEED_PRESETS, inkCatchUp, inkTimeline, MAX_INK_SPEED, MIN_INK_SPEED, strokeTime, tempoScale } from './inkTempo.js';
import { handAnchors, hitsPen, isShape, lockedTargets, markBox, objectId, penStroke, rootSelection, shapePath, shapePoints, withMargins, transformPen, type DrawingTool, type HandColor, type PenPoint, type EditAction } from './inkEditing.js';
import type { InkColor } from '../../shared/voiceInk.js';
import { Copy, CornerDownRight, Highlighter, Lock, MousePointer2, PenTool, RotateCw, SquarePen, SquarePlus, Trash2, Type, Unlock, Workflow, ZoomIn, ZoomOut } from 'lucide-react';
import { ArrowUpRight, ChevronUp, Circle, Diamond, Ellipsis, Hand, PencilRuler, RectangleHorizontal, Slash, X } from 'lucide-react';
import { boardSpeechMatcher, cueMatchesSpeech, revealedClauseText } from '../../shared/spokenCue.js';
import { drawingSteps, type VoiceFolio } from '../../shared/voiceFolio.js';
import { boardLabel, inkMarkdown, isSketchDiscussion, isSketchMap, spatialInkRequest, type VoiceInkOverrides, type VoiceInkStep } from '../../shared/voiceInk.js';
import { resolveInkEdits } from '../../shared/inkGeometry.js';
import { chooseDesign, inkContextBudget } from '../../shared/inkDesign.js';
import type { VoiceFolioDesk } from './types.js';
import { INK_FONT_FAMILY, SKETCH_FONT_FAMILY, loadFallbackFonts, loadLetters, preloadCommonHanzi, subscribeHanGlyphs } from './inkLetters.js';
import { freehandRibbonPath } from './inkSketch.js';
import { InkMaterialContext, InkMaterials, useSurface } from './InkMaterials.js';
import { InkNodeEditor, type NodeCommand } from './InkNodeEditor.js';
import { inkScene, type Bounds, type Mark } from './inkScene.js';
import { compileSceneV2 } from './canvasSceneV2.js';
import { CanvasV2PlaybackState } from './canvasDiffPlayback.js';
import { animateInkEdit } from './inkEditMotion.js';
import { useInkCamera, type InkView } from './useInkCamera.js';

// Reuse loaded strokes immediately on return from another tab or the focus portal.
const loaded = new WeakMap<InkCursor, VoiceInkStep[]>();
let cursorKey = 0;

export type InkCursor = InkView & {
  key: number;
  step: number;
  mark: number;
  fraction: number;
  restMs?: number;
  /** Per-mark absolute SVG path length already drawn — allows a single growing stroke to continue without flashback or replay! */
  drawnLengths?: Map<string, number>;
  /** Stable keys of completed marks (legacy compatibility). */
  drawnKeys?: Set<string>;
  /** Standalone Canvas V2 diff playback state machine (index-independent, zero-remount). */
  v2Playback?: CanvasV2PlaybackState;
  stopped?: boolean;
  interrupted?: boolean;
  replay?: boolean;
  editFrom?: number;
  firstNewStep?: number;
};

const position = (step: number) => ({ step, mark: 0, fraction: 0, restMs: 0 });

function estimatedSpeech(clause: string, elapsedMs: number) {
  const seconds = Math.max(0.4, Array.from(clause).length / (/\p{Script=Han}/u.test(clause) ? 6.2 : 16));
  return revealedClauseText(clause, elapsedMs / (seconds * 1000));
}

export function newCursor(step = 0): InkCursor {
  return {
    key: ++cursorKey,
    ...position(step),
    drawnLengths: new Map(),
    drawnKeys: new Set(),
    v2Playback: new CanvasV2PlaybackState()
  };
}

export type UserInkMark = {
  points?: PenPoint[];
  size?: number;
  color?: HandColor;
  reference?: boolean;
  highlighter?: boolean;
  id: string;
  gesture: 'point' | 'circle' | 'delete' | 'arrow' | 'stroke';
  trace?: [number, number][];
  sent?: boolean;
  path: string;
  ribbon?: boolean;
  targetIds: string[];
  fromId?: string;
  toId?: string;
  at: [number, number];
  fromAt?: [number, number];
};

export type InkHitTarget = { id: string; name?: string; op?: VoiceInkStep['op']; box: Bounds; pen?: UserInkMark };

const penColors: [HandColor, string, string][] = [
  ['ink', '墨色', 'Ink'], ['#2874e0', '蓝色', 'Blue'], ['#14976b', '绿色', 'Green'],
  ['#ed8b1b', '橙色', 'Orange'], ['#eb414b', '红色', 'Red'], ['#9254df', '紫色', 'Violet']
];
const markerColors: typeof penColors = [
  ['#ffda00', '黄色', 'Yellow'], ['#ff8515', '橙色', 'Orange'], ['#ff4294', '粉色', 'Pink'],
  ['#a364ff', '紫色', 'Violet'], ['#269cff', '蓝色', 'Blue'], ['#26d985', '绿色', 'Green']
];
const toolKeys: Record<DrawingTool, string> = {
  select: 'V', pan: 'H', rect: 'R', diamond: 'D', ellipse: 'O', arrow: 'A', line: 'L',
  pen: 'P', highlight: 'M', red: 'B', erase: 'E', text: 'T'
};
type Brush = { color: HandColor; thickness: number };
const initialBrushes: Record<Exclude<DrawingTool, 'select' | 'pan' | 'text'>, Brush> = {
  pen: { color: 'ink', thickness: 3 }, highlight: { color: markerColors[0][0], thickness: 4 },
  red: { color: '#eb414b', thickness: 4 }, erase: { color: 'ink', thickness: 5 },
  rect: { color: 'ink', thickness: 2 }, ellipse: { color: 'ink', thickness: 2 }, diamond: { color: 'ink', thickness: 2 },
  arrow: { color: 'ink', thickness: 3 }, line: { color: 'ink', thickness: 2 }
};
function brushKey(tool: DrawingTool) {
  if (tool !== 'select' && tool !== 'pan' && tool !== 'text') return tool;
}

function useDrawingTools() {
  const [tool, setTool] = useState<DrawingTool>('select');
  const [brushes, setBrushes] = useState(initialBrushes);
  return useMemo(() => ({ tool, setTool, brushes, setBrushes }), [tool, brushes]);
}

const DrawingToolsContext = createContext<ReturnType<typeof useDrawingTools> | null>(null);

// Keep the user's tools outside the keyed playback canvas and the focus portal.
export function InkDrawingTools({ children }: { children: ReactNode }) {
  const tools = useDrawingTools();
  return <DrawingToolsContext.Provider value={tools}>{children}</DrawingToolsContext.Provider>;
}

export function collectHitTargets(
  rawSteps: VoiceInkStep[],
  scene = inkScene(rawSteps),
  _overrides?: VoiceInkOverrides
): InkHitTarget[] {
  const targets = new Map<string, InkHitTarget>();
  for (const step of scene.resolved) {
    if (step.hidden || step.op === 'erase' || step.op === 'transform') continue;
    for (const part of step.strokes ?? []) {
      const box = part.id && scene.anchors.get(part.id);
      if (part.id && box) {
        targets.set(part.id, { id: part.id, name: part.name ?? targets.get(part.id)?.name, op: step.op, box });
      }
    }
    const box = scene.anchors.get(step.id);
    if (box && !targets.has(step.id)) {
      targets.set(step.id, { id: step.id, name: boardLabel(step) || step.fn || undefined, op: step.op, box });
    }
  }
  return [...targets.values()];
}

function pointToBoxDist(px: number, py: number, b: Bounds): number {
  const dx = px < b.x ? b.x - px : px > b.x + b.w ? px - (b.x + b.w) : 0;
  const dy = py < b.y ? b.y - py : py > b.y + b.h ? py - (b.y + b.h) : 0;
  return Math.hypot(dx, dy);
}

function nearestTarget(px: number, py: number, targets: InkHitTarget[], maxDist = 34): InkHitTarget | undefined {
  targets = targets.filter(t => !t.pen?.points || (pointToBoxDist(px,py,t.box) <= maxDist &&
    hitsPen(t.pen.points,px,py,maxDist + (t.pen.size ?? 3)/2)));
  const containing = targets
    .filter(t => px >= t.box.x - 6 && px <= t.box.x + t.box.w + 6 && py >= t.box.y - 6 && py <= t.box.y + t.box.h + 6)
    .sort((a, b) => a.box.w * a.box.h - b.box.w * b.box.h);
  if (containing.length) return containing[0];
  let best: InkHitTarget | undefined;
  let bestDist = maxDist;
  for (const t of targets) {
    const d = pointToBoxDist(px, py, t.box);
    if (d <= bestDist) {
      bestDist = d;
      best = t;
    }
  }
  return best;
}

/** Count sharp direction reversals (>123 deg) along a downsampled gesture path for scratch-delete detection. */
function countSharpReversals(pts: { x: number; y: number }[]): number {
  const simplified: { x: number; y: number }[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const prev = simplified[simplified.length - 1];
    if (Math.hypot(pts[i].x - prev.x, pts[i].y - prev.y) >= 8) simplified.push(pts[i]);
  }
  if (simplified.length < 3) return 0;
  let reversals = 0;
  for (let i = 1; i < simplified.length - 1; i++) {
    const v1x = simplified[i].x - simplified[i - 1].x, v1y = simplified[i].y - simplified[i - 1].y;
    const v2x = simplified[i + 1].x - simplified[i].x, v2y = simplified[i + 1].y - simplified[i].y;
    const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
    if (l1 > 4 && l2 > 4) {
      const cos = (v1x * v2x + v1y * v2y) / (l1 * l2);
      if (cos < -0.55) reversals++;
    }
  }
  return reversals;
}

/** Compute signed cumulative turning angle in degrees around centroid to distinguish true closed loops from scribbles. */
function cumulativeTurningDeg(pts: { x: number; y: number }[], cx: number, cy: number): number {
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const a0 = Math.atan2(pts[i - 1].y - cy, pts[i - 1].x - cx);
    const a1 = Math.atan2(pts[i].y - cy, pts[i].x - cx);
    let delta = a1 - a0;
    while (delta > Math.PI) delta -= Math.PI * 2;
    while (delta < -Math.PI) delta += Math.PI * 2;
    total += delta;
  }
  return Math.abs((total * 180) / Math.PI);
}

/**
 * 5-class geometric user gesture classifier:
 * 1. `point` (tap < 16px)
 * 2. `delete` (scratch-out zig-zag >= 3 sharp reversals over a target)
 * 3. `circle` (closed loop with winding >= 220 deg)
 * 4. `arrow` (clean directional stroke from a target without reversals — never forces fake arrowheads on waves or handwriting)
 * 5. `stroke` (freehand annotation keeping original ribbon + trace + nearby targets)
 */
export function classifyUserGesture(
  pts: { x: number; y: number }[],
  targets: InkHitTarget[]
): Omit<UserInkMark, 'id'> | null {
  if (!pts.length) return null;
  const start = pts[0];
  const end = pts[pts.length - 1];
  let pathLen = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    if (i > 0) pathLen += Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y);
  }

  const r = (n: number) => Math.round(n);
  // 1. Tap / Point gesture
  if (pathLen < 16) {
    const hit = nearestTarget(start.x, start.y, targets, 38);
    const cx = r(start.x), cy = r(start.y);
    const loop = Array.from({ length: 14 }, (_, i) => {
      const a = (i / 12) * Math.PI * 2;
      return { x: cx + Math.cos(a) * 7.5, y: cy + Math.sin(a) * 7.5 };
    });
    return {
      gesture: 'point',
      path: freehandRibbonPath(loop, 3.8),
      ribbon: true,
      targetIds: hit ? [hit.id] : [],
      at: [cx, cy]
    };
  }

  const endDist = Math.hypot(end.x - start.x, end.y - start.y);
  const bw = maxX - minX, bh = maxY - minY;
  const midX = (minX + maxX) / 2, midY = (minY + maxY) / 2;
  const reversals = countSharpReversals(pts);

  const rawOverlapped = targets.filter(t => {
    const cx = t.box.x + t.box.w / 2, cy = t.box.y + t.box.h / 2;
    if (t.op === 'group') {
      // Only treat a boundary group container as circled when the loop spans most of its bounds.
      return (
        cx >= minX - 8 && cx <= maxX + 8 && cy >= minY - 8 && cy <= maxY + 8 &&
        bw >= t.box.w * 0.6 && bh >= t.box.h * 0.6
      );
    }
    return (
      (cx >= minX - 8 && cx <= maxX + 8 && cy >= minY - 8 && cy <= maxY + 8) ||
      (t.box.w <= bw * 1.6 && t.box.h <= bh * 1.6 && t.box.x < maxX && t.box.x + t.box.w > minX && t.box.y < maxY && t.box.y + t.box.h > minY)
    );
  });
  const concreteOverlapped = rawOverlapped.filter(t => t.op !== 'group' && t.op !== 'arrow');
  const overlapped = concreteOverlapped.length > 0 ? concreteOverlapped : rawOverlapped;

  // 2. Scratch-out Delete gesture (>= 3 sharp zig-zag reversals covering a target)
  if (reversals >= 3 && overlapped.length > 0) {
    overlapped.sort((a, b) => a.box.w * a.box.h - b.box.w * b.box.h);
    return {
      gesture: 'delete',
      path: freehandRibbonPath(pts, 4.2),
      ribbon: true,
      targetIds: [...new Set(overlapped.map(t => t.id))],
      at: [r(midX), r(midY)]
    };
  }

  // 3. Closed Loop / Circle gesture (requires genuine winding angle >= 220 deg)
  const winding = cumulativeTurningDeg(pts, midX, midY);
  if (
    pathLen >= 32 &&
    bw > 14 &&
    bh > 14 &&
    reversals < 3 &&
    winding >= 220 &&
    endDist < Math.max(14, Math.hypot(bw, bh) * 0.34)
  ) {
    const center = nearestTarget(midX, midY, targets, 10);
    if (!overlapped.length && center) overlapped.push(center);
    overlapped.sort((a, b) => a.box.w * a.box.h - b.box.w * b.box.h);
    return {
      gesture: 'circle',
      path: freehandRibbonPath(pts, 3.8),
      ribbon: true,
      targetIds: [...new Set(overlapped.map(t => t.id))],
      at: [r(midX), r(midY)]
    };
  }

  // 4. Directional Arrow / Move gesture (strict linearity & zero sharp reversals)
  const fromHit = nearestTarget(start.x, start.y, targets, 36);
  const toHit = nearestTarget(end.x, end.y, targets, 36);
  const isCleanArrow =
    Boolean(fromHit) &&
    fromHit!.id !== toHit?.id &&
    reversals === 0 &&
    endDist >= 0.72 * pathLen &&
    (Boolean(toHit) || endDist >= 80);

  if (!isCleanArrow) {
    // 5. Freehand annotation stroke
    const count = Math.min(12, pts.length);
    const trace = Array.from({ length: count }, (_, i): [number, number] => {
      const p = pts[Math.round((i * (pts.length - 1)) / Math.max(1, count - 1))];
      return [r(p.x), r(p.y)];
    });
    return {
      gesture: 'stroke',
      path: freehandRibbonPath(pts, 3.8),
      ribbon: true,
      trace,
      targetIds: [...new Set([fromHit, toHit].flatMap(hit => (hit ? [hit.id] : [])))],
      fromAt: trace[0],
      at: trace[count - 1]
    };
  }

  const tailRef = pts[Math.max(0, pts.length - Math.min(pts.length, 5))];
  const dx = end.x - tailRef.x, dy = end.y - tailRef.y;
  const dLen = Math.hypot(dx, dy) || 1;
  const ux = dx / dLen, uy = dy / dLen;
  const wing = 12;
  const w1 = { x: end.x - ux * wing - uy * 7, y: end.y - uy * wing + ux * 7 };
  const w2 = { x: end.x - ux * wing + uy * 7, y: end.y - uy * wing - ux * 7 };
  const shaftRibbon = freehandRibbonPath(pts, 4.0);
  const headRibbon = freehandRibbonPath([w1, end, w2], 3.8);
  const ids = [fromHit?.id, toHit?.id].filter((x): x is string => Boolean(x));
  return {
    gesture: 'arrow',
    path: `${shaftRibbon} ${headRibbon}`,
    ribbon: true,
    targetIds: [...new Set(ids)],
    fromId: fromHit?.id,
    toId: toHit?.id !== fromHit?.id ? toHit?.id : undefined,
    fromAt: [r(start.x), r(start.y)],
    at: [r(end.x), r(end.y)]
  };
}

/** Invert sampled travel times to map playback progress to arc length. */
function buildStrokeKinematics(el: {getPointAtLength(s: number): {x:number;y:number}}, totalLength: number, load?: (t: number) => number): { lut: Float32Array; turnFactor: number } | null {
  if ((!load && totalLength < 10) || typeof el.getPointAtLength !== 'function') return null;
  const N = load ? 48 : 16;
  const pts: { x: number; y: number }[] = [];
  for (let i = 0; i <= N; i++) {
    const p = el.getPointAtLength((totalLength * i) / N);
    pts.push({ x: p.x, y: p.y });
  }
  const weights = new Float32Array(N);
  let sum = 0;
  let sharpSum = 0;
  for (let i = 0; i < N; i++) {
    const mid = (i + 0.5) / N;
    const bell = 1 / (0.58 + 0.88 * Math.sin(Math.PI * mid));
    let corner = 1;
    if (i > 0) {
      const v1x = pts[i].x - pts[i - 1].x, v1y = pts[i].y - pts[i - 1].y;
      const v2x = pts[i + 1].x - pts[i].x, v2y = pts[i + 1].y - pts[i].y;
      const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
      if (l1 > 0.2 && l2 > 0.2) {
        const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
        if (cos < 0.86) {
          const penalty = Math.pow(0.86 - cos, 1.1) * 1.95;
          corner += penalty;
          sharpSum += penalty;
        }
      }
    }
    weights[i] = load ? (0.85 + 0.36 * load(mid) + 0.38 * (1 - mid) ** 6) * corner : bell * corner;
    if (load && i > 0) weights[i-1] *= 1 + 0.28 * (corner - 1);
  }
  for (const weight of weights) sum += weight;
  const cumTime = new Float32Array(N + 1);
  let acc = 0;
  for (let i = 0; i < N; i++) {
    acc += weights[i] / (sum || 1);
    cumTime[i + 1] = acc;
  }
  cumTime[N] = 1;
  const lut = new Float32Array(N + 1);
  lut[0] = 0;
  lut[N] = 1;
  let seg = 0;
  for (let k = 1; k < N; k++) {
    const u = k / N;
    while (seg < N - 1 && cumTime[seg + 1] < u) seg++;
    const t0 = cumTime[seg], t1 = cumTime[seg + 1];
    const local = t1 > t0 ? (u - t0) / (t1 - t0) : 0;
    lut[k] = (seg + local) / N;
  }
  return { lut, turnFactor: Math.min(1.42, 1 + sharpSum / (N * 2.4)) };
}

function penPoint(mark: Mark, point: { x: number; y: number }): [number, number] {
  const r = ((mark.slant ?? 0) * Math.PI) / 180;
  const x = point.x * mark.scale, y = point.y * mark.scale;
  return [mark.x + x * Math.cos(r) - y * Math.sin(r), mark.y + x * Math.sin(r) + y * Math.cos(r)];
}

function sampleLut(lut: Float32Array | null, t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  if (!lut) return clamped - 0.055 * Math.sin(clamped * Math.PI * 2);
  const maxIdx = lut.length - 1;
  const scaled = clamped * maxIdx;
  const idx = Math.min(maxIdx - 1, Math.floor(scaled));
  const frac = scaled - idx;
  return lut[idx] + (lut[idx + 1] - lut[idx]) * frac;
}

/**
 * Diagonal -45deg brush-gesture reveal clip-path for the fallback `<text>` case ONLY
 * (characters lacking stroke data). Sweeps naturally from top-left to bottom-right.
 */
function diagonalRevealClipPath(progress01: number): string {
  const p = Math.max(0, Math.min(1, progress01));
  if (p >= 0.999) return '';
  // Diagonal line x + y = c sweeps from -15% to 215% of glyph box
  const s = -15 + p * 230;
  const topX = Math.max(-15, Math.min(115, s + 15));
  const botX = Math.max(-15, Math.min(115, s - 105));
  return `polygon(-15% -20%, ${topX.toFixed(1)}% -20%, ${botX.toFixed(1)}% 120%, -15% 120%)`;
}

export function reopenPage<T extends VoiceFolio & { pen?: InkCursor }>(page: T): T {
  if (page.kind !== 'whiteboard') return page;
  if (page.sceneV2) {
    const compiled = compileSceneV2(page.sceneV2);
    const pen = page.pen ?? newCursor(compiled.groups.length);
    pen.v2Playback ??= new CanvasV2PlaybackState();
    pen.v2Playback.markAllComplete(compiled.groups);
    pen.drawnKeys ??= new Set();
    for (const g of compiled.groups) {
      for (const m of g.marks) pen.drawnKeys.add(m.key);
    }
    pen.step = compiled.groups.length;
    pen.mark = 0;
    pen.fraction = 0;
    pen.stopped = false;
    pen.replay = false;
    pen.interrupted = false;
    pen.camera = page.pen?.camera?.mode === 'manual' ? page.pen.camera : { mode: 'fit', x: 0, y: 0, zoom: 1 };
    return { ...page, pen };
  }
  if (page.pen?.interrupted) return { ...page, pen: { ...page.pen, key: ++cursorKey, drawnLengths: new Map(), drawnKeys: new Set() } };
  const pen = newCursor(drawingSteps(page).length);
  pen.camera = page.pen?.camera?.mode === 'manual' ? page.pen.camera : { mode: 'fit', x: 0, y: 0, zoom: 1 };
  return { ...page, pen };
}

export function visibleSteps(page: VoiceFolio & { pen?: InkCursor }) {
  const pen = page.pen;
  const steps = drawingSteps(page);
  return pen ? steps.slice(0, pen.step + Number(!!(pen.mark || pen.fraction))) : steps;
}

export function continueCursor(page: VoiceFolio & { pen?: InkCursor }): InkCursor {
  if (page.sceneV2) {
    const compiled = compileSceneV2(page.sceneV2);
    if (page.pen) {
      page.pen.v2Playback ??= new CanvasV2PlaybackState();
      page.pen.stopped = false;
      page.pen.replay = false;
      page.pen.interrupted = false;
      return page.pen;
    }
    const fresh = newCursor(compiled.groups.length);
    fresh.v2Playback!.markAllComplete(compiled.groups);
    return fresh;
  }
  if (!page.pen) {
    const count = drawingSteps(page).length;
    return { ...newCursor(count), firstNewStep: count };
  }
  const cursor: InkCursor = {
    ...page.pen,
    firstNewStep: page.pen.interrupted ? visibleSteps(page).length : drawingSteps(page).length,
    key: ++cursorKey,
    drawnLengths: new Map(page.pen.drawnLengths instanceof Map ? page.pen.drawnLengths : []),
    drawnKeys: new Set(page.pen.drawnKeys instanceof Set ? page.pen.drawnKeys : []),
    stopped: false,
    replay: false,
    interrupted: false
  };
  const previous = loaded.get(page.pen);
  if (page.pen.interrupted) {
    const count = visibleSteps(page).length;
    Object.assign(cursor, position(count));
    if (previous) loaded.set(cursor, previous.slice(0, count));
  } else if (previous) {
    loaded.set(cursor, previous);
  }
  return cursor;
}

export function inkContext(
  page?: VoiceFolio & { pen?: InkCursor },
  userMarks?: UserInkMark[],
  selectedIds?: string[],
  message?: string,
  budget = inkContextBudget()
) {
  if (page?.kind !== 'whiteboard') return;
  if (page.sceneV2) {
    const references = pendingMarks(userMarks);
    const compiled = references.length ? compileSceneV2(page.sceneV2, undefined, handAnchors(userMarks ?? [])) : undefined;
    const targets: InkHitTarget[] = compiled
      ? [...compiled.anchors.entries()].map(([id, box]) => ({ id, box }))
      : [];
    const pending = references.map(mark => {
      if (!mark.reference || !mark.points) return mark;
      const hint = classifyUserGesture(mark.points, targets);
      if (hint && hint.gesture !== 'arrow' && hint.gesture !== 'delete') return hint;
      return { ...mark, targetIds: hint?.targetIds ?? [], trace: mark.trace?.filter((_, i, t) => i % Math.ceil(t.length / 12) === 0) };
    });
    return JSON.stringify({
      version: 2,
      title: page.sceneV2.title,
      selectedIds: selectedIds ?? [],
      ...(pending.length ? { userMarks: pending } : {})
    });
  }
  const rawSteps = visibleSteps(page);
  const overrides = page.ink?.overrides;
  const hand = handAnchors(userMarks ?? []);
  const semantic = message !== undefined && !userMarks?.length && isSketchMap(rawSteps, page.ink?.style) && !spatialInkRequest.test(message);
  const scene = semantic ? undefined : inkScene(rawSteps, overrides, hand, 1, page.ink?.style);
  const resolved = scene?.resolved ?? resolveInkEdits(rawSteps);
  const references = pendingMarks(userMarks);
  const referenceTargets = references.length ? collectHitTargets(rawSteps, scene, overrides) : [];
  const pending = references.map(mark => {
    if (!mark.reference || !mark.points) return mark;
    // Red ink is always freehand. Only infer references when preparing the conversation.
    const hint = classifyUserGesture(mark.points, referenceTargets);
    if (hint && hint.gesture !== 'arrow' && hint.gesture !== 'delete') return hint;
    return { ...mark, targetIds: hint?.targetIds ?? [], trace: mark.trace?.filter((_, i, t) => i % Math.ceil(t.length / 12) === 0) };
  });
  const selected = new Set(selectedIds ?? []);
  const designReference = chooseDesign(resolved, [...selected], message ?? '');
  const targeted = new Set([...pending.flatMap(mark => mark.targetIds), ...selected]);
  if (designReference) targeted.add(designReference.id);
  const priority = (step: VoiceInkStep) => targeted.has(step.id) || (step.to && targeted.has(step.to)) || step.strokes?.some(s => s.id && targeted.has(s.id));
  type PartReference = { id: string; name?: string; color?: string; bounds: number[] };

  const visible = resolved
    .map((step, index) => ({ step, box: scene?.groups[index]?.bounds, frame: scene?.squares.get(step.id) }))
    .filter(({ step }) => {
      if (step.hidden || step.op === 'erase' || step.op === 'transform') return false;
      if ((step.op === 'sketch' || step.op === 'add') && !step.shape && !step.label && !step.text && !step.strokes?.length) return false;
      return true;
    })
    .map(({ step: { strokes, cue, say, ...step }, box, frame }) => ({
      ...step,
      ...(frame && {frameOrigin:[frame.x,frame.y].map(n => Number(n.toFixed(2))), frameScale:Number((frame.w / 100).toFixed(6))}),
      ...(box ? { box: [Math.round(box.x), Math.round(box.y), Math.round(box.w), Math.round(box.h)] } : {}),
      parts: undefined as PartReference[] | undefined,
      strokes: strokes?.map(({ points, duration, pauseAfter, ...stroke }) => ({
        ...stroke,
        points: points.map(n => Number(n.toFixed(2)))
      }))
    }));

  const last = resolved.at(-1);
  const marksPayload = pending.length
    ? pending.map(({ gesture, targetIds, fromId, toId, at, fromAt, trace }) => ({
        gesture,
        ...(targetIds.length ? { targetIds: targetIds.slice(0, 12) } : {}),
        ...(trace ? { trace } : {}),
        ...(fromId ? { fromId } : {}),
        ...(toId ? { toId } : {}),
        ...(fromAt ? { fromAt } : {}),
        at
      }))
    : undefined;

  const context = {
    style: page.ink?.style,
    title: page.title.slice(0, 120),
    designReference,
    lastTouched:
      last && ['circle', 'strike', 'underline', 'point', 'transform', 'erase', 'write', 'callout'].includes(last.op)
        ? last.to ?? last.id
        : last?.id,
    ...(selected.size ? { selectedIds: [...selected].slice(0, 8) } : {}),
    ...(overrides && Object.keys(overrides).length ? { overrides: Object.fromEntries(Object.entries(overrides)
      .sort(([a,x],[b,y]) => Number(!!y.locked)-Number(!!x.locked) || Number(targeted.has(b))-Number(targeted.has(a))).slice(0,32)) } : {}),
    hand: (userMarks ?? []).filter(m=>m.points).reverse()
      .sort((a,b)=>Number(targeted.has(b.id))-Number(targeted.has(a.id))).slice(0,16)
      .map(m=>{
        const box = hand.get(m.id)!;
        return {id:m.id,color:m.color,size:m.size,highlighter:m.highlighter,box,
          center:[box.x + box.w/2, box.y + box.h/2].map(n => Number(n.toFixed(2))),
          trace:m.trace?.filter((_,i,t)=>i===t.length-1 || i%Math.ceil(t.length/12)===0)};
      }),
    ...(marksPayload
      ? {
          userMarks: marksPayload,
          targets: referenceTargets
            .filter(t => targeted.has(t.id))
            .slice(0, 16)
            .map(({ id, name, op, box }) => ({ id, name, op, box: [box.x, box.y, box.w, box.h].map(Math.round) }))
        }
      : {}),
    steps: visible
  };

  const full = JSON.stringify(context);
  if (full.length <= budget) return full;
  // Account for each entry once; repeatedly serializing a large board blocks the microphone.
  let size = full.length;
  const rank = (s: VoiceInkStep) => s.id === designReference?.id ? 4 : priority(s) ? 3 : s.viewBox ? 2 : s.op === 'write' && s.to ? 0 : 1;
  const ordered = [...visible].sort((a, b) => rank(a) - rank(b));
  for (const item of ordered) {
    if (size <= budget) break;
    if (priority(item)) continue;
    if (item.strokes) {
      const before = JSON.stringify(item).length;
      // Summaries must not look like valid path strokes: points on a path are its bounds.
      const parts = new Map<string, PartReference>();
      for (const { id, name, color, points } of item.strokes) {
        if (!id) continue;
        const part = parts.get(id) ?? { id, name, color, bounds: [Infinity, Infinity, -Infinity, -Infinity] };
        const b = part.bounds;
        for (let i = 0; i < points.length; i += 2) {
          b[0] = Math.min(b[0], points[i]); b[1] = Math.min(b[1], points[i+1]);
          b[2] = Math.max(b[2], points[i]); b[3] = Math.max(b[3], points[i+1]);
        }
        parts.set(id, part);
      }
      item.parts = [...parts.values()];
      item.strokes = undefined;
      size += JSON.stringify(item).length - before;
    }
  }
  const removed = new Set<typeof visible[number]>();
  for (const item of ordered) {
    if (size <= budget) break;
    removed.add(item);
    size -= JSON.stringify(item).length + (removed.size === visible.length ? 0 : 1);
  }
  context.steps = visible.filter(item => !removed.has(item));
  if (designReference && [...removed].some(s => s.id === designReference.id || s.to === designReference.id)) context.designReference = undefined;
  while (context.hand.length && JSON.stringify(context).length > budget) context.hand.pop();
  if (JSON.stringify(context).length > budget) return JSON.stringify({selectedIds:context.selectedIds,steps:[]});
  return JSON.stringify(context);
}

export function pendingMarks(marks:UserInkMark[] = []) {
  return marks.filter(m => !m.sent && (!m.points || m.reference)).slice(-6);
}

export const InkBoard = memo(function InkBoard({
  page,
  desk,
  zh,
  preview,
  drawing: hasInk = false,
  statusBadge,
  boardOverlay,
  children
}: {
  page?: VoiceFolio;
  desk: VoiceFolioDesk;
  zh: boolean;
  preview?: boolean;
  drawing?: boolean;
  statusBadge?: ReactNode;
  boardOverlay?: ReactNode;
  children?: ReactNode;
}) {
  const { material: preferredMaterial } = useContext(InkMaterialContext);
  const v2Scene = page?.sceneV2;
  const style = v2Scene ? (v2Scene.style === 'ink' ? 'free' : v2Scene.style) : page?.ink?.style;
  const pencil = style === 'sketch';
  const material = useMemo(() => drawingMaterial(style, preferredMaterial), [style, preferredMaterial]);
  const clipPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const { palette: { penWeight, colors, isDark }, surface } = useSurface(material);
  const [local] = useState(() => newCursor());
  const cursor = page && desk.inkCursor ? desk.inkCursor : local;
  const { tool: chosenTool, setTool, brushes, setBrushes } = useContext(DrawingToolsContext)!;
  const [textEdit, setTextEdit] = useState<{ x: number; y: number; source?: VoiceInkStep }>();
  const tool = !hasInk ? 'select' : textEdit ? 'text' : chosenTool;
  const brush = brushKey(tool);
  const { color, thickness } = brushes[brush ?? 'pen'];
  const brushSize = isShape(tool) ? thickness : tool === 'erase' ? thickness * 4
    : Math.min(40, Math.max(1, thickness * penWeight * (tool === 'highlight' ? 4 : 1)));
  const resolveColor = useCallback(
    (c: string, options?: { fill?: boolean; preserveDarkInk?: boolean }) =>
      c.startsWith('#') ? screenPigment(c, isDark, options) : colors[c as InkColor],
    [colors, isDark]
  );
  const roundCursor = tool === 'pen' || tool === 'highlight' || tool === 'red' || tool === 'erase';
  const lastPointer = useRef<{ x: number; y: number } | undefined>(undefined);
  const [erasing, setErasing] = useState<string[]>([]);
  const [paletteOpen,setPaletteOpen] = useState<false | 'tools' | 'paper' | 'more'>(false);
  const [speedOpen, setSpeedOpen] = useState(false);
  const speedWrapRef = useRef<HTMLDivElement>(null);
  const [nodeCommand, setNodeCommand] = useState<NodeCommand>();
  const annotating = tool !== 'select' && tool !== 'pan';
  const hud = useRef<HTMLDivElement>(null);
  const pointerIcon = useRef<SVGSVGElement>(null);
  useEffect(() => {
    if (!paletteOpen && !speedOpen && !desk.selectedIds?.length && tool === 'select') return;
    const dismiss = (e: PointerEvent) => {
      if ((e.target as Element).closest('.menu-popover')) return;
      if (!hud.current?.contains(e.target as Node)) setPaletteOpen(false);
      if (!speedWrapRef.current?.contains(e.target as Node)) setSpeedOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (viewport.current?.closest('[data-ink-inactive="true"]')) return;
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || (e.target as Element)?.closest?.('input:not([type=range]),textarea,[contenteditable=true]') || document.querySelector('.ink-scrim,.ink-history,.voice-skin-portal,.menu-popover')) return;
      e.preventDefault();
      if (!paletteOpen && !speedOpen) setTool('select');
      setPaletteOpen(false);
      setSpeedOpen(false);
      if (desk.selectedIds?.length) desk.onSelectObjects?.([]);
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('keydown', escape);
    };
  }, [paletteOpen, speedOpen, tool, setTool, desk.selectedIds, desk.onSelectObjects]);
  const draftStroke = useRef<SVGPathElement>(null);
  const marquee = useRef<SVGRectElement>(null);
  const [gestureActive, setGestureActive] = useState(false);
  const [localMarks, setLocalMarks] = useState<UserInkMark[]>([]);
  const [glyphVersion, setGlyphVersion] = useState(0);
  const userMarks = desk.userAnnotations ?? localMarks;
  const setUserMarks = desk.onUserAnnotationsChange ?? setLocalMarks;
  const userMarksRef = useRef(userMarks);
  userMarksRef.current = userMarks;

  const selectedIds = desk.selectedIds ?? [];
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;

  const { viewport, world, background, brushCursor, textInput, controls, percent } = useInkCamera(cursor, hasInk, !!children, !!preview, annotating,
    Boolean(v2Scene ? Object.keys(v2Scene.frames).length : page?.ink?.steps[0]?.viewBox), Boolean(desk.inkSpeech && (desk.inkSpeaking || desk.inkHeld)), tool === 'pan');

  useLayoutEffect(() => {
    const ring = brushCursor.current;
    const point = lastPointer.current;
    if (ring && point) {
      ring.style.transform = `translate3d(${point.x}px,${point.y}px,0) translate(-50%,-50%)`;
      ring.hidden = false;
    }
  }, [tool]);

  // Preload common Hanzi strokes immediately so first-turn Chinese writes stroke-by-stroke with zero stall.
  useEffect(() => {
    if (pencil) return;
    void preloadCommonHanzi();
    return subscribeHanGlyphs(() => setGlyphVersion(v => v + 1));
  }, [pencil]);

  const overrides = page?.ink?.overrides;
  const signature = useMemo(() => (!v2Scene && page && hasInk ? JSON.stringify(drawingSteps(page)) : '[]'), [v2Scene, page?.ink?.steps, page?.diagram, hasInk]);
  const steps = useMemo(() => JSON.parse(signature) as VoiceInkStep[], [signature]);
  const map = v2Scene
    ? v2Scene.style === 'sketch' && Object.keys(v2Scene.frames).length === 0 && Object.keys(v2Scene.plots).length === 0
    : isSketchDiscussion(steps, style);
  const [loadedSteps, setReady] = useState<VoiceInkStep[]>(() => {
    const prior = loaded.get(cursor);
    if (prior && JSON.stringify(prior) === signature) return steps;
    return prior ?? steps.slice(0, cursor.step);
  });
  const ready = v2Scene || map || !steps.length ? steps : loadedSteps;
  const stopped = !!cursor.stopped;
  const [finished, setFinished] = useState(false);
  const drawing = useRef<SVGSVGElement>(null);
  const tip = useRef<SVGGElement>(null);
  const tempo = desk.tempo ?? 'natural';
  const drawSpeed = clampInkSpeed(desk.drawSpeed ?? 1);
  const drawSpeedRef = useRef(drawSpeed);
  drawSpeedRef.current = drawSpeed;
  const firstStrokeReportedRef = useRef<string | null>(null);
  const narratedStepsRef = useRef(new Set<string>());

  // Incremental speech tracker (prefers WebAudio hardware SpeechClock when available)
  const pastSpeechRef = useRef('');
  const activeClauseRef = useRef('');
  const clauseStartRef = useRef(0);
  const waiting = useRef(!!desk.inkSpeaking);
  const paused = desk.inkHeld || stopped;
  const instant = map && !paused && !cursor.replay;

  useEffect(() => {
    pastSpeechRef.current = '';
    activeClauseRef.current = '';
    clauseStartRef.current = 0;
    firstStrokeReportedRef.current = null;
    narratedStepsRef.current.clear();
  }, [page?.id]);

  // Load Hanzi stroke data cleanly before publishing unstarted steps (240ms generous grace window so cold buckets win!)
  useEffect(() => {
    if (map) {
      loaded.set(cursor, steps);
      return;
    }
    if (!steps.length || ready === steps) return;
    let cancelled = false;
    const allText = steps
      .map(s => [boardLabel(s), s.detail, s.fn, ...(s.fns ?? [])].filter(Boolean).join(''))
      .join('');
    const hasUncachedHan = Array.from(allText).some(c => /\p{Script=Han}/u.test(c));

    const publish = (fromLoad = false) => {
      if (cancelled) return;
      loaded.set(cursor, steps);
      setReady(steps);
      if (fromLoad) setGlyphVersion(v => v + 1);
    };

    const timer = window.setTimeout(() => publish(false), hasUncachedHan ? 240 : 40);
    void (pencil ? loadFallbackFonts(allText) : loadLetters(allText)).then(
      () => {
        window.clearTimeout(timer);
        publish(true);
      },
      () => {
        window.clearTimeout(timer);
        publish(false);
      }
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [steps, cursor, ready, pencil, map]);

  useEffect(() => {
    if (map) void loadFallbackFonts('');
  }, [map]);

  useEffect(() => {
    const incoming = desk.inkSpeech?.trim() ?? '';
    if (incoming && incoming !== activeClauseRef.current) {
      if (activeClauseRef.current) {
        pastSpeechRef.current = `${pastSpeechRef.current} ${activeClauseRef.current}`.slice(-1000).toLowerCase();
      }
      activeClauseRef.current = incoming;
      clauseStartRef.current = performance.now();
    }
    waiting.current = !!desk.inkSpeaking;
  }, [desk.inkSpeech, desk.inkSpeaking]);

  const [drag, setDrag] = useState<{ids:string[];dx:number;dy:number} | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const liveMarks = useMemo(() => drag ? userMarks.map(m => drag.ids.includes(m.id) ? transformPen(m,drag) : m) : userMarks, [drag,userMarks]);
  const hand = useMemo(() => handAnchors(liveMarks), [liveMarks]);
  // Independent annotations don't change the layout or playback of existing objects.
  const linkedHand = useMemo(() => {
    if (!hand.size) return;
    const linked = (id?: string) => !!id && hand.has(id);
    if (ready.some(s => linked(s.from) || linked(s.to) || linked(s.relativeTo) || s.members?.some(linked) || s.strokes?.some(p => linked(p.id)))) return hand;
  }, [hand, ready]);
  const liveOffsets = useMemo(() => {
    if (!drag || drag.ids.every(id => hand.has(id))) return overrides;
    const next = {...overrides};
    for (const id of drag.ids) next[id] = {dx:(next[id]?.dx ?? 0)+drag.dx,dy:(next[id]?.dy ?? 0)+drag.dy};
    return next;
  },[drag,overrides,hand]);
  const v2Compiled = useMemo(
    () => (v2Scene ? compileSceneV2(v2Scene, liveOffsets, linkedHand, penWeight) : null),
    [v2Scene, liveOffsets, linkedHand, penWeight, glyphVersion]
  );
  const legacyScene = useMemo(
    () => (v2Scene ? null : inkScene(ready, liveOffsets, linkedHand, penWeight, style)),
    [v2Scene, ready, liveOffsets, glyphVersion, linkedHand, penWeight, style]
  );
  const scene = v2Compiled ?? legacyScene!;
  const { groups } = scene;
  const focusedCursor = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const start = cursor.firstNewStep;
    if (!pencil || start == null || cursor.replay || cursor.stopped || focusedCursor.current === cursor.key) return;
    const frame = scene.resolved.slice(start).find(step => step.viewBox && (step.from || step.relativeTo || step.to) && !step.hidden);
    const bounds = frame && scene.anchors.get(frame.id);
    if (!bounds || !controls.current) return;
    focusedCursor.current = cursor.key;
    controls.current.focusFrame(bounds);
  }, [pencil, cursor, scene, controls]);
  const playback = useMemo(() => inkTimeline(groups), [groups]);
  const growing = !!preview && ['sketch', 'add'].includes((v2Scene ? groups.at(-1)?.op : ready.at(-1)?.op) ?? '');
  // Reuse the toolbar glyph, including its 4,4 tip, for a pixel-aligned selection cursor.
  useLayoutEffect(() => {
    if (!pointerIcon.current || !viewport.current) return;
    const svg = pointerIcon.current.cloneNode(true) as SVGSVGElement;
    svg.setAttribute('stroke', isDark ? '#fff' : '#171717');
    svg.setAttribute('fill', isDark ? '#171717' : '#fff');
    viewport.current.style.setProperty('--ink-pointer', `url("data:image/svg+xml,${encodeURIComponent(svg.outerHTML)}") 4 4, default`);
  }, [hasInk, isDark, viewport]);
  const {width,height,minX,minY} = useMemo(() => {
    const x0 = scene.minX;
    const y0 = scene.minY;
    const x1 = scene.minX + (scene.width || 640);
    const y1 = scene.minY + (scene.height || 420);
    return withMargins({
      x: x0,
      y: y0,
      w: Math.max(640, x1 - x0),
      h: Math.max(420, y1 - y0)
    }, liveMarks);
  }, [scene, liveMarks]);
  const effectiveReady = v2Scene ? scene.resolved : ready;
  const targets = useMemo<InkHitTarget[]>(() => [
    ...collectHitTargets(effectiveReady,scene),
    ...liveMarks.filter(m=>m.points).map(pen=>({id:pen.id,box:hand.get(pen.id)!,pen}))
  ],[scene,effectiveReady,liveMarks,hand]);
  // Older red annotations only have a rendered outline, not editable centreline points.
  const legacyMarks = useMemo(() => userMarks.filter(m => !m.points).map(mark => ({
    id: mark.id, box: markBox(mark), path: typeof Path2D === 'undefined' ? undefined : new Path2D(mark.path)
  })), [userMarks]);
  const editingLocked = Boolean(
    preview ||
    desk.inkBusy ||
    (hasInk && (v2Scene ? groups.length > 0 : steps.length > 0) && !finished && !stopped)
  );

  // Object mutations are locked during playback.
  useEffect(() => {
    if (!editingLocked) return;
    setNodeCommand(undefined);
    if (selectedIdsRef.current.length) desk.onSelectObjects?.([]);
  }, [editingLocked, desk.onSelectObjects]);

  const protectedIds = useMemo(() => {
    if (v2Scene) return new Set(Object.keys(v2Scene.locks));
    return page?.ink ? lockedTargets(page.ink) : new Set<string>();
  }, [v2Scene, page?.ink]);
  const chooseTool = (id: DrawingTool, showOptions = true) => {
    if (id === 'text' && !desk.onEditObjects) return;
    if (editingLocked && (id === 'erase' || id === 'text')) return;
    setPaletteOpen(showOptions && brushKey(id) && (tool !== id || paletteOpen !== 'tools') ? 'tools' : false);
    setTool(id);
    desk.onSelectObjects?.([]);
  };
  const beginText = (point: PenPoint, id?: string) => {
    if (editingLocked || !desk.onEditObjects || (id && protectedIds.has(id))) return;
    const source = id ? scene.resolved.find(s => s.id === id && s.op === 'write' && !s.hidden) : undefined;
    const box = source && scene.anchors.get(source.id);
    controls.current?.freeze();
    setPaletteOpen(false);
    desk.onSelectObjects?.([]);
    setTextEdit({ x: box?.x ?? point.x, y: box?.y ?? point.y, source });
  };
  useLayoutEffect(() => {
    const el = textInput.current;
    if (!el || !textEdit) return;
    el.style.height = `${el.scrollHeight}px`;
    el.focus({ preventScroll: true });
    el.select();
  }, [textEdit]);
  const finishText = (value: string) => {
    if (!textEdit) return;
    const { x, y, source } = textEdit;
    const label = value.trim();
    setTextEdit(undefined);
    if (!label || editingLocked || (source && label === boardLabel(source))) return;
    const id = objectId();
    desk.onEditObjects?.({ action: 'map', step: source
      ? { id, op: 'transform', to: source.id, label }
      : { id, op: 'write', at: [x, y], units: 'world', color: 'ink', label } });
    if (chosenTool === 'select') desk.onSelectObjects?.([source?.id ?? id]);
  };
  const handlers = { setUserMarks, gesture:desk.onInkGesture, select:desk.onSelectObjects, edit:desk.onEditObjects,
    firstStroke:desk.onFirstStrokePainted, stepNarration:desk.onStepNarration, inkProgress:desk.onInkProgress,
    targets, legacyMarks, ready: effectiveReady, protectedIds, tool, color, brushSize, chooseTool, beginText, preview, editingLocked };
  const callbacks = useRef(handlers);
  callbacks.current = handlers;
  const [spokenId,setSpokenId] = useState<string>();
  const [hoverId, setHoverId] = useState<string>();
  useEffect(() => { setHoverId(undefined); }, [page?.id, tool, editingLocked]);
  useEffect(() => { setSpokenId(undefined); }, [page?.id]);
  useEffect(() => {
    if (desk.inkHeld && desk.inkSpeech) return;
    if (!desk.inkSpeaking || !desk.inkSpeech || !hasInk || cursor.replay) {
      setSpokenId(undefined);
      controls.current?.spotlight();
      return;
    }
    if (paused || drag) return;
    const match = boardSpeechMatcher(scene.resolved.flatMap((s,index) =>
      s.hidden || s.op === 'arrow' || !scene.anchors.has(s.id) ? [] :
        [{id:s.id, index, cue:s.cue, label:boardLabel(s), detail:s.detail}]), cursor.firstNewStep);
    let lastText = '', lastStep = -1, lastStart = -1;
    const sync = () => {
      const clock = desk.speechClock?.current;
      if (clock?.held) return;
      if (clock && !clock.active) {
        setSpokenId(undefined);
        controls.current?.spotlight();
        return;
      }
      const start = clock?.clauseStartTime ?? clauseStartRef.current;
      if (start !== lastStart) {
        lastStart = start;
        lastText = '';
      }
      const prefix = clock ? revealedClauseText(clock.activeClause, clock.clauseProgress)
        : estimatedSpeech(activeClauseRef.current, performance.now() - clauseStartRef.current);
      // A late stream duration correction must not rewind the presentation.
      const text = prefix.length < lastText.length ? lastText : prefix;
      if (text === lastText && lastStep === cursor.step) return;
      lastText = text;
      lastStep = cursor.step;
      const id = match(text, cursor.step, clock?.pastText ?? pastSpeechRef.current);
      if (id) setSpokenId(id);
    };
    sync();
    const timer = window.setInterval(sync, 70);
    return () => window.clearInterval(timer);
  },[desk.inkSpeech,desk.inkSpeaking,desk.inkHeld,desk.speechClock,hasInk,paused,drag,scene,cursor,controls]);

  useEffect(() => {
    if (spokenId && !paused && !drag && !cursor.replay && desk.inkSpeaking && desk.inkSpeech) {
      const bounds = scene.anchors.get(spokenId);
      if (bounds) controls.current?.spotlight(bounds);
    }
  }, [spokenId,scene,paused,drag,cursor,controls,desk.inkSpeaking,desk.inkSpeech]);

  // Keep one pointer session through streamed scene changes. Commit a drag once on release.
  useEffect(() => {
    const el=viewport.current;
    if (!el || !hasInk) return;
    let active:number|undefined;
    let mode:DrawingTool|'move'|'tap'|'marquee'='select';
    let pts:PenPoint[]=[];
    let shapeOrigin: PenPoint;
    let ids:string[]=[];
    let wasSelected=false, started=false;
    let startX=0,startY=0;
    let strokeColor:HandColor='ink', size=3;
    const point=(e:PointerEvent):PenPoint|undefined=>{
      const pt=controls.current?.screenToWorld(e.clientX,e.clientY);
      if (pt) return {...pt,pressure:e.pointerType==='pen' && e.pressure>0 ? e.pressure : undefined};
    };
    const rect=(a:PenPoint,b:PenPoint)=>({x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),w:Math.abs(a.x-b.x),h:Math.abs(a.y-b.y)});
    const overUi = (e:PointerEvent) => (e.target as Element).closest('button,a,input,select,textarea,.ink-board-overlay,.ink-ref-drawer');
    const hitAt = (e:PointerEvent, p:PenPoint) => {
      const { targets } = callbacks.current;
      const arrow = (e.target as Element).closest('[data-ink-arrow]')?.getAttribute('data-object-id');
      return nearestTarget(p.x,p.y,targets.filter(t=>t.op!=='arrow'),10) ?? (arrow ? targets.find(t=>t.id===arrow) : undefined);
    };
    const clearHover = () => setHoverId(undefined);
    const hideBrush = () => {
      if (brushCursor.current && !brushCursor.current.hidden) brushCursor.current.hidden = true;
      lastPointer.current = undefined;
    };
    const trackBrush = (e: PointerEvent) => {
      const ring = brushCursor.current;
      if (e.pointerType === 'touch' || (e.buttons & 4) || overUi(e)) { hideBrush(); return; }
      const box = el.getBoundingClientRect();
      const x = e.clientX - box.left, y = e.clientY - box.top;
      lastPointer.current = { x, y };
      if (!ring) return;
      ring.style.transform = `translate3d(${x}px,${y}px,0) translate(-50%,-50%)`;
      ring.hidden = false;
    };
    let hitContext: CanvasRenderingContext2D | null = null;
    let erasingInk = false;
    let previewFrame: number | undefined;
    let latest: PenPoint;
    // Keep the full input trace for the final edit. Only the latest preview needs painting.
    const paintPreview = () => {
      previewFrame = undefined;
      if (mode === 'move') {
        setDrag({ ids, dx: latest.x - pts[0].x, dy: latest.y - pts[0].y });
      } else if (mode === 'marquee') {
        const box = rect(pts[0], latest);
        const node = marquee.current;
        if (!node) return;
        node.setAttribute('x', String(box.x));
        node.setAttribute('y', String(box.y));
        node.setAttribute('width', String(box.w));
        node.setAttribute('height', String(box.h));
      } else if (mode === 'erase') {
        setErasing([...ids]);
      } else {
        draftStroke.current?.setAttribute('d', isShape(mode) ? shapePath(pts) : freehandRibbonPath(pts, size));
      }
    };
    const schedulePreview = () => { previewFrame ??= requestAnimationFrame(paintPreview); };
    const eraseTo = (p: PenPoint) => {
      const { targets, legacyMarks, protectedIds } = callbacks.current;
      const start = pts[0], radius = size / 2;
      const before = ids.length, wasInk = erasingInk;
      // If the sweep crosses handwriting, leave the objects underneath intact.
      const hitInk = (id: string) => {
        if (!erasingInk) { erasingInk = true; ids = []; }
        if (!ids.includes(id) && !protectedIds.has(id)) ids.push(id);
      };
      // Sweep between pointer events so fast passes don't skip thin strokes.
      const count = Math.max(1, Math.ceil(Math.hypot(p.x - start.x, p.y - start.y) / radius));
      for (let i = 1; i <= count; i++) {
        const x = start.x + (p.x - start.x) * i / count, y = start.y + (p.y - start.y) * i / count;
        for (const mark of legacyMarks) {
          if (pointToBoxDist(x, y, mark.box) > radius) continue;
          if (mark.path) {
            hitContext ??= document.createElement('canvas').getContext('2d');
            if (hitContext) {
              hitContext.lineWidth = size;
              if (!hitContext.isPointInStroke(mark.path, x, y) && !hitContext.isPointInPath(mark.path, x, y)) continue;
            }
          }
          hitInk(mark.id);
        }
        for (const t of targets) {
          if (!t.pen?.points || pointToBoxDist(x, y, t.box) > radius || !hitsPen(t.pen.points, x, y, radius + (t.pen.size ?? 3) / 2)) continue;
          hitInk(t.id);
        }
        if (!erasingInk) {
          const hit = nearestTarget(x, y, targets.filter(t => !t.pen && t.op !== 'arrow' && pointToBoxDist(x, y, t.box) <= radius), radius);
          if (hit && !ids.includes(hit.id) && !protectedIds.has(hit.id)) ids.push(hit.id);
        }
      }
      pts[0] = p;
      if (before !== ids.length || wasInk !== erasingInk) schedulePreview();
    };
    const onDown=(e:PointerEvent)=>{
      clearHover();
      trackBrush(e);
      if (e.button!==0 || active!==undefined || overUi(e)) return;
      if (textInput.current) { textInput.current.blur(); return; }
      const p=point(e);
      if(!p) return;
      const cb=callbacks.current;
      setPaletteOpen(false);
      if (cb.tool === 'pan') return;
      el.focus({ preventScroll: true });
      mode=cb.tool;
      if (cb.editingLocked && (mode==='select'||mode==='text'||mode==='erase')) return;
      if (mode === 'text') {
        e.preventDefault();
        e.stopImmediatePropagation();
        cb.beginText(p, nearestTarget(p.x, p.y, cb.targets.filter(t => t.op === 'write'), 4)?.id);
        return;
      }
      const hit=mode==='select' ? hitAt(e,p) : undefined;
      ids=hit ? [hit.id] : [];
      wasSelected=!!hit && selectedIdsRef.current.includes(hit.id);
      if(mode==='select') {
        if(hit && hit.op!=='arrow' && (wasSelected || e.pointerType!=='touch') && !cb.protectedIds.has(hit.id)) {
          mode='move';
          if(wasSelected) ids=selectedIdsRef.current.filter(id=>!cb.protectedIds.has(id) && !cb.targets.some(t=>t.id===id && t.op==='arrow'));
        } else mode=!hit ? 'marquee' : 'tap';
      }
      if (mode!=='tap' || e.pointerType==='mouse') {
        e.stopImmediatePropagation();
        el.setPointerCapture(e.pointerId);
      }
      started=mode!=='move' && mode!=='marquee' && mode!=='tap';
      if (started) {
        controls.current?.freeze();
        setGestureActive(true);
        cb.gesture?.(true);
      }
      startX=e.clientX; startY=e.clientY; active=e.pointerId; pts=[p];
      shapeOrigin = p;
      strokeColor=cb.color;
      size=cb.brushSize;
      if (mode === 'erase') {
        erasingInk = false;
        eraseTo(p);
        const arrow = (e.target as Element).closest('[data-ink-arrow]')?.getAttribute('data-object-id');
        if (!ids.length && arrow && !cb.protectedIds.has(arrow)) ids.push(arrow);
      }
      if(mode==='pen'||mode==='red'||mode==='highlight') schedulePreview();
    };
    const onMove=(e:PointerEvent)=>{
      trackBrush(e);
      if (active === undefined && e.pointerType === 'mouse') {
        const cb = callbacks.current;
        const p = !e.buttons && !e.shiftKey && cb.tool === 'select' && !cb.editingLocked && !overUi(e) ? point(e) : undefined;
        setHoverId(p ? hitAt(e, p)?.id : undefined);
        return;
      }
      if(e.pointerId!==active || mode==='tap') return;
      if(!started) {
        if(Math.hypot(e.clientX-startX,e.clientY-startY)<5) return;
        started=true;
        controls.current?.freeze();
        setGestureActive(true);
        callbacks.current.gesture?.(true);
        if(mode==='move' && !wasSelected) callbacks.current.select?.(ids);
        const origin=controls.current?.screenToWorld(startX,startY);
        if(origin) pts[0]=origin;
      }
      const p=point(e);
      if(!p) return;
      const last=pts[pts.length-1];
      if(mode==='move' || mode==='marquee') {
        latest = p;
        schedulePreview();
      } else if(isShape(mode)) {
        pts = shapePoints(mode, shapeOrigin, p, size, e.shiftKey);
        schedulePreview();
      }
      else if(mode==='erase') eraseTo(p);
      else if(Math.hypot(p.x-last.x,p.y-last.y)>1.1){
        if(pts.length>=768) pts=pts.filter((_,i)=>i%2===0);
        pts.push(p); schedulePreview();
      }
    };
    const reset=()=>{
      if (previewFrame !== undefined) cancelAnimationFrame(previewFrame);
      previewFrame = undefined;
      draftStroke.current?.removeAttribute('d');
      marquee.current?.removeAttribute('width');
      setGestureActive(false);
      if(active!==undefined && started) callbacks.current.gesture?.(false);
      if (mode === 'erase') setErasing([]);
      active=undefined; pts=[]; setDrag(null);
    };
    const onFinish=(e:PointerEvent)=>{
      if(e.pointerId!==active) return;
      const cb=callbacks.current, p=point(e);
      if(!p){reset();return;}
      onMove(e);
      const a=pts[0];
      const tap=Math.hypot(e.clientX-startX,e.clientY-startY)<5;
      if(mode==='marquee') {
        const r=rect(a,p);
        const enclosed=cb.targets.filter(({box:b})=>b.x>=r.x && b.y>=r.y && b.x+b.w<=r.x+r.w && b.y+b.h<=r.y+r.h);
        cb.select?.(rootSelection(cb.ready,enclosed.map(t=>t.id)));
      } else if(mode==='tap'||mode==='move') {
        if(tap) cb.select?.(wasSelected?[]:ids);
        else if(mode==='move') cb.edit?.({action:'move',ids,dx:p.x-a.x,dy:p.y-a.y});
      } else if(mode==='erase') {
        if(ids.length) cb.edit?.({action:'delete',ids});
      } else {
        if (isShape(mode) && tap) { reset(); return; }
        const mark = penStroke(pts,strokeColor,size,mode==='highlight',undefined,!isShape(mode));
        if (mode === 'red') {
          mark.reference = true;
          const hint = classifyUserGesture(pts, cb.targets.filter(t => !t.pen));
          if (hint) {
            mark.gesture = hint.gesture;
            mark.targetIds = hint.targetIds;
            mark.at = hint.at;
            if (hint.fromAt) mark.fromAt = hint.fromAt;
            if (hint.fromId) mark.fromId = hint.fromId;
            if (hint.toId) mark.toId = hint.toId;
          }
        }
        userMarksRef.current=[...userMarksRef.current,mark];
        cb.setUserMarks(userMarksRef.current);
      }
      reset();
    };
    const onCancel=(e:PointerEvent)=>{if(active===e.pointerId) { reset(); hideBrush(); }};
    const keyDown = (e: KeyboardEvent) => {
      if (viewport.current?.closest('[data-ink-inactive="true"]')) return;
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.repeat || !hud.current) return;
      if (e.target !== document.body && e.target !== el && !hud.current.contains(e.target as Node)) return;
      if (!(e.target instanceof Element) || e.target.closest('input,textarea,select,[contenteditable=true]') || document.querySelector('.ink-scrim,.ink-history,.menu-popover,.voice-skin-portal')) return;
      if (active !== undefined) {
        if (e.key === 'Escape') { e.preventDefault(); reset(); }
        return;
      }
      const id = (Object.keys(toolKeys) as DrawingTool[]).find(tool => toolKeys[tool] === e.key.toUpperCase());
      if (!id) return;
      e.preventDefault();
      callbacks.current.chooseTool(id, false);
      el.focus({ preventScroll: true });
    };
    const listeners={pointerdown:onDown,pointermove:onMove,pointerup:onFinish,lostpointercapture:onCancel,pointercancel:onCancel};
    document.addEventListener('keydown', keyDown);
    el.addEventListener('pointerenter', trackBrush);
    el.addEventListener('pointerleave', hideBrush);
    el.addEventListener('pointerleave', clearHover);
    el.addEventListener('wheel', clearHover);
    for(const [name,fn] of Object.entries(listeners)) el.addEventListener(name,fn as EventListener,true);
    return ()=>{
      document.removeEventListener('keydown', keyDown);
      el.removeEventListener('pointerenter', trackBrush);
      el.removeEventListener('pointerleave', hideBrush);
      el.removeEventListener('pointerleave', clearHover);
      el.removeEventListener('wheel', clearHover);
      hideBrush();
      for(const [name,fn] of Object.entries(listeners)) el.removeEventListener(name,fn as EventListener,true);
      if(active!==undefined) reset();
    };
  },[controls,hasInk,viewport]);

  // Dedicated Canvas V2 diff-driven playback loop — completely decoupled from V1 (cursor.step, cursor.mark) arrays.
  useLayoutEffect(() => {
    if (!v2Scene) return;
    const svg = drawing.current, pen = tip.current;
    if (!svg || !pen) return;
    const state = cursor.v2Playback ?? (cursor.v2Playback = new CanvasV2PlaybackState());
    if (cursor.replay) {
      state.reset(true);
      cursor.replay = false;
    }

    const rows = [...svg.querySelectorAll<SVGGElement>('g[data-action]')];
    const reduced = !state.replaying && !paused && typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const plan = state.reconcile(groups, { instant: instant || reduced || Boolean(dragRef.current) });

    const groupHasVisible = new Set<number>();
    for (const item of plan.items) {
      if (item.status === 'done' || item.status === 'active') groupHasVisible.add(item.groupIdx);
    }
    rows.forEach((row, gi) => {
      row.style.visibility = groupHasVisible.has(gi) ? 'visible' : 'hidden';
    });

    const snapDone = (el: Element, mark: Mark) => {
      el.removeAttribute('visibility');
      if (mark.dash) el.setAttribute('stroke-dasharray', mark.dash);
      else el.removeAttribute('stroke-dasharray');
      el.removeAttribute('stroke-dashoffset');
      el.removeAttribute('mask');
      (el as SVGElement).style.clipPath = '';
      if (mark.brush) el.setAttribute('d', mark.brush.outline());
      if (mark.fill) el.setAttribute('fill-opacity', String(mark.fillOpacity ?? 0.24));
    };

    for (const item of plan.items) {
      const el = rows[item.groupIdx]?.children[item.markIdx] as SVGPathElement | undefined;
      if (!el) continue;
      const { mark } = item;
      if (item.status === 'done') {
        snapDone(el, mark);
      } else if (item.status === 'active' && state.activeFraction > 0) {
        el.removeAttribute('visibility');
        if (!mark.sweep) el.removeAttribute('mask');
        (el as SVGElement).style.clipPath = '';
        if (mark.brush) {
          el.setAttribute('d', mark.brush.outline(state.activeFraction));
        } else if (mark.sweep) {
          el.setAttribute('mask', `url(#sweep-${clipPrefix}-${item.groupIdx}-${item.markIdx})`);
          el.setAttribute('fill-opacity', String(mark.fillOpacity ?? 0.24));
        } else if (mark.fill) {
          el.setAttribute('fill-opacity', String(state.activeFraction * (mark.fillOpacity ?? 0.24)));
        } else if (mark.path && typeof el.getTotalLength === 'function') {
          try {
            const total = el.getTotalLength();
            if (total > 0) {
              el.setAttribute('stroke-dasharray', `${total} ${total + 1}`);
              el.setAttribute('stroke-dashoffset', String(total * (1 - state.activeFraction)));
            }
          } catch { /* ignore */ }
        }
      } else {
        el.setAttribute('visibility', 'hidden');
        el.removeAttribute('stroke-dasharray');
        el.removeAttribute('stroke-dashoffset');
        el.removeAttribute('mask');
        (el as SVGElement).style.clipPath = '';
        if (mark.fill) el.setAttribute('fill-opacity', '0');
      }
    }

    const reportV2Progress = (now: number, active: boolean, doneNow: number, remMs: number, force = false) => {
      if (!callbacks.current.inkProgress) return;
      if (!force && now - lastProgressReport < 120) return;
      lastProgressReport = now;
      if (!active) {
        callbacks.current.inkProgress({
          active: false,
          pageId: page?.id,
          fraction: 1,
          remainingMs: 0,
          pendingMarks: 0,
          hasMore: Boolean(preview)
        });
        return;
      }
      const total = Math.max(1, plan.totalCount);
      callbacks.current.inkProgress({
        active: true,
        pageId: page?.id,
        fraction: Math.max(0, Math.min(1, doneNow / total)),
        remainingMs: Math.max(0, remMs),
        pendingMarks: Math.max(0, plan.totalCount - doneNow),
        hasMore: Boolean(preview)
      });
    };
    let lastProgressReport = 0;

    const placeNib = (x: number, y: number, color: string, nibState: 'down' | 'lift' | 'pointer' | 'hover') => {
      const liftOffset = nibState === 'lift' ? -4.5 : nibState === 'hover' ? -3 : 0;
      pen.setAttribute('transform', `translate(${x.toFixed(2)} ${(y + liftOffset).toFixed(2)})`);
      pen.style.color = color.startsWith('#') ? screenPigment(color, isDark) : '';
      pen.setAttribute('class', `ink-pen-nib pen-${color.startsWith('#') ? 'ink' : color} is-${nibState}`);
      pen.style.visibility = paused ? 'hidden' : 'visible';
    };

    const notifyFirstV2Stroke = (el: SVGGraphicsElement, mark: Mark) => {
      const reportKey = `${page?.id ?? ''}:${v2Scene.revision}`;
      if (firstStrokeReportedRef.current === reportKey || !callbacks.current.firstStroke || state.replaying ||
          document.hidden || mark.pointer || mark.opacity === 0 ||
          (mark.fill && mark.fillOpacity === 0) || el.getAttribute('visibility') === 'hidden') return;
      const box = el.getBoundingClientRect();
      const view = viewport.current?.getBoundingClientRect();
      if (!view || (!box.width && !box.height) || box.right < Math.max(0, view.left) || box.left > Math.min(innerWidth, view.right) ||
          box.bottom < Math.max(0, view.top) || box.top > Math.min(innerHeight, view.bottom)) return;
      firstStrokeReportedRef.current = reportKey;
      const report = callbacks.current.firstStroke;
      requestAnimationFrame(() => {
        if (el.isConnected && !document.hidden && !state.replaying) report();
        else firstStrokeReportedRef.current = null;
      });
    };

    pen.style.visibility = 'hidden';
    if (plan.activeIndex < 0) {
      setFinished(!preview);
      reportV2Progress(performance.now(), false, plan.doneCount, 0, true);
      if (!preview && cursor.camera?.mode === 'follow') controls.current?.pullBack();
      return;
    }

    setFinished(false);
    const estimate = (m: Mark) =>
      (m.duration ? m.duration * 1000 : m.letter ? 340 / (m.glyphSize ?? 1) : m.fast || m.halo ? 0 : 380) +
      (m.pauseAfter ?? 0) * 1000;
    let remaining = 0;
    for (let k = plan.activeIndex; k < plan.items.length; k++) {
      if (plan.items[k].status !== 'done') remaining += estimate(plan.items[k].mark);
    }
    const speedFactor = pencil ? 0.38 : 1;
    let pace = (speedFactor * tempoScale(tempo, remaining)) / drawSpeedRef.current;

    let frame = 0, hiddenTimer = 0, stoppedLoop = false;
    let last = performance.now(), lift = 0, liftTotal = 0;
    let lastPenX = 0, lastPenY = 0, hasLastPen = false;
    let nextPenX = 0, nextPenY = 0, nextPenColor = 'blue', hasNextPen = false;
    let itemIdx = plan.activeIndex;
    let doneCount = plan.doneCount;
    let currentEl: Element | null = null;
    let length = 0, duration = 0, markSpeedBase = drawSpeedRef.current;
    let sweepCuts: SVGPathElement[] = [];
    let sweptPass = -1;
    let kinematics: { lut: Float32Array; turnFactor: number } | null = null;
    let currentMarkStartFraction = 0;

    const resolveItemStart = (idx: number) => {
      const it = plan.items[idx];
      if (!it) return false;
      const m = it.mark;
      const e = rows[it.groupIdx]?.children[it.markIdx] as SVGPathElement | undefined;
      if (!e || m.halo || (m.wash && !m.sweep)) return false;
      const sweepStart = m.sweep?.at(0);
      if (sweepStart) {
        [nextPenX, nextPenY] = penPoint(m, { x: sweepStart.tip[0], y: sweepStart.tip[1] });
        nextPenColor = m.color;
        return true;
      }
      if (m.path && typeof e.getPointAtLength === 'function') {
        try {
          [nextPenX, nextPenY] = penPoint(m, (m.brush ?? e).getPointAtLength(0));
          nextPenColor = m.color;
          return true;
        } catch {
          return false;
        }
      }
      nextPenX = m.x;
      nextPenY = m.y;
      nextPenColor = m.color;
      return true;
    };

    const advanceToNextPending = (fromIdx: number): number => {
      for (let k = fromIdx; k < plan.items.length; k++) {
        if (!state.completedKeys.has(plan.items[k].mark.key)) return k;
      }
      return -1;
    };

    const paintV2 = (now: number) => {
      if (stoppedLoop) return;
      const rawElapsed = Math.max(0, now - last);
      const isHidden = document.hidden || Boolean(viewport.current?.closest('[data-ink-inactive="true"]'));
      const catchingUp = isHidden || rawElapsed > 250;
      let dt = catchingUp ? Math.min(60_000, rawElapsed) : Math.min(80, rawElapsed);
      const maxBatch = catchingUp ? 2048 : 48;
      last = now;

      for (let batch = 0; batch < maxBatch; batch++) {
        if (itemIdx < 0 || itemIdx >= plan.items.length) {
          state.activeKey = null;
          state.activeFraction = 0;
          state.replaying = false;
          setFinished(!preview);
          pen.style.visibility = 'hidden';
          if (hiddenTimer) { clearInterval(hiddenTimer); hiddenTimer = 0; }
          reportV2Progress(now, false, doneCount, 0, true);
          if (!preview && cursor.camera?.mode === 'follow') controls.current?.pullBack();
          return;
        }

        if (state.restMs > 0) {
          if (paused) return;
          const elapsed = Math.min(dt, state.restMs);
          state.restMs -= elapsed;
          dt -= elapsed;
          if (state.restMs > 0) {
            if (hasLastPen) placeNib(lastPenX, lastPenY, plan.items[itemIdx]?.mark.color ?? 'ink', 'hover');
            break;
          }
        }

        if (lift > 0) {
          if (paused) return;
          const elapsed = Math.min(dt, lift);
          lift -= elapsed;
          dt -= elapsed;
          if (lift > 0) {
            if (hasLastPen && hasNextPen && liftTotal > 14) {
              const u = 1 - lift / liftTotal;
              const ease = u * u * (3 - 2 * u);
              const arc = -Math.min(18, Math.hypot(nextPenX - lastPenX, nextPenY - lastPenY) * 0.12) * Math.sin(Math.PI * ease);
              placeNib(lastPenX + (nextPenX - lastPenX) * ease, lastPenY + (nextPenY - lastPenY) * ease + arc, nextPenColor, 'lift');
            }
            break;
          }
        }

        const item = plan.items[itemIdx];
        if (state.completedKeys.has(item.mark.key)) {
          currentEl = null;
          itemIdx = advanceToNextPending(itemIdx + 1);
          state.activeKey = itemIdx >= 0 ? plan.items[itemIdx].mark.key : null;
          state.activeFraction = 0;
          continue;
        }

        const row = rows[item.groupIdx];
        const el = row?.children[item.markIdx] as SVGPathElement | undefined;
        if (!row || !el) {
          state.markComplete(item.mark.key);
          doneCount++;
          currentEl = null;
          itemIdx = advanceToNextPending(itemIdx + 1);
          state.activeKey = itemIdx >= 0 ? plan.items[itemIdx].mark.key : null;
          state.activeFraction = 0;
          continue;
        }

        if (paused && state.activeFraction === 0) return;

        const { mark, group } = item;
        state.activeKey = mark.key;

        // Fire layer narration once when a layer begins drawing.
        const sayText = group.say?.trim();
        if (!state.replaying && !instant && sayText) {
          const sayKey = `${page?.id ?? ''}:${group.objectId}:${sayText}`;
          if (!state.narratedLayers.has(sayKey)) {
            state.narratedLayers.add(sayKey);
            callbacks.current.stepNarration?.(sayKey, sayText);
          }
        }

        const center = mark.brush ?? el;
        if (currentEl !== el) {
          currentEl = el;
          sweepCuts = [];
          sweptPass = -1;
          if (mark.sweep) {
            const id = `sweep-${clipPrefix}-${item.groupIdx}-${item.markIdx}`;
            sweepCuts = [...svg.querySelectorAll<SVGPathElement>(`[data-sweep="${id}"]`)];
            for (const cut of sweepCuts) cut.setAttribute('d', 'M0 0');
            if (sweepCuts.length) el.setAttribute('mask', `url(#${id})`);
          }
          row.style.visibility = 'visible';
          el.removeAttribute('visibility');
          if (mark.halo) {
            state.markComplete(mark.key);
            doneCount++;
            currentEl = null;
            itemIdx = advanceToNextPending(itemIdx + 1);
            state.activeKey = itemIdx >= 0 ? plan.items[itemIdx].mark.key : null;
            state.activeFraction = 0;
            continue;
          }
          markSpeedBase = drawSpeedRef.current;
          const pending = Math.max(1, plan.totalCount - doneCount);
          const catchUp = mark.composed && !pencil && !state.replaying ? inkCatchUp(tempo, pending, !preview && waiting.current) : 1;
          pace = (speedFactor * catchUp * tempoScale(tempo, remaining)) / markSpeedBase;
          length = mark.path && center.getTotalLength ? center.getTotalLength() : 0;
          const priorLen = mark.wash ? 0 : (state.drawnLengths.get(mark.key) ?? 0);
          currentMarkStartFraction = length > 0 && priorLen > 0 ? Math.min(0.99, priorLen / length) : 0;
          if (currentMarkStartFraction > state.activeFraction) state.activeFraction = currentMarkStartFraction;
          kinematics = length && !mark.sweep ? buildStrokeKinematics(center, length, mark.brush?.load) : null;
          if (length && !mark.wash && !mark.brush) el.setAttribute('stroke-dasharray', `${length} ${length + 1}`);
          if (item.markIdx === 0 && state.activeFraction === 0 && !paused) {
            controls.current?.reveal(group.bounds ?? group.target);
          }
          duration = pace * strokeTime(mark, length * mark.scale, kinematics?.turnFactor ?? 1);
          remaining = Math.max(0, remaining - estimate(mark));
        }

        const liveSpeedRatio = drawSpeedRef.current / Math.max(0.1, markSpeedBase);
        const effDuration = duration / Math.max(0.1, liveSpeedRatio);
        const cost = (1 - state.activeFraction) * effDuration;
        if (!paused && dt >= cost) {
          dt -= cost;
          const sweepEnd = mark.sweep?.at(1);
          if (sweepEnd) {
            [lastPenX, lastPenY] = penPoint(mark, { x: sweepEnd.tip[0], y: sweepEnd.tip[1] });
            hasLastPen = true;
          } else if (mark.wash) {
            hasLastPen = false;
            pen.style.visibility = 'hidden';
          } else if (length && center.getPointAtLength) {
            [lastPenX, lastPenY] = penPoint(mark, center.getPointAtLength(length));
            hasLastPen = true;
          } else if (mark.letter) {
            hasLastPen = false;
          }
          snapDone(el, mark);
          state.markComplete(mark.key, length);
          doneCount++;
          notifyFirstV2Stroke(el, mark);
          state.restMs = (mark.pauseAfter ?? 0) * 1000 * pace;
          currentEl = null;

          const nextIdx = advanceToNextPending(itemIdx + 1);
          itemIdx = nextIdx;
          state.activeKey = nextIdx >= 0 ? plan.items[nextIdx].mark.key : null;
          state.activeFraction = 0;

          hasNextPen = nextIdx >= 0 && hasLastPen && resolveItemStart(nextIdx);
          if (hasNextPen) {
            const hop = Math.hypot(nextPenX - lastPenX, nextPenY - lastPenY);
            if (hop > 16 && !mark.fast) {
              const glyphStroke = mark.letter || plan.items[nextIdx].mark.letter;
              liftTotal = pace * (glyphStroke ? 36 : Math.min(100, 16 + hop * 0.14));
              lift = liftTotal;
            }
          }
          continue;
        }

        if (!paused) state.activeFraction = Math.min(1, state.activeFraction + dt / Math.max(1, effDuration));
        reportV2Progress(now, !paused, doneCount, remaining * pace);
        const t = state.activeFraction;
        const progress =
          currentMarkStartFraction > 0
            ? currentMarkStartFraction + (1 - currentMarkStartFraction) * sampleLut(kinematics?.lut ?? null, (t - currentMarkStartFraction) / Math.max(0.01, 1 - currentMarkStartFraction))
            : sampleLut(kinematics?.lut ?? null, t);

        if (mark.sweep && sweepCuts.length) {
          const sweep = mark.sweep.at(t);
          while (sweptPass + 1 < sweep.index) {
            sweptPass++;
            sweepCuts[sweptPass].setAttribute('d', mark.sweep.passes[sweptPass].complete);
          }
          sweepCuts[sweep.index].setAttribute('d', sweep.edge);
          el.setAttribute('fill-opacity', String(mark.fillOpacity ?? 0.24));
          [lastPenX, lastPenY] = penPoint(mark, { x: sweep.tip[0], y: sweep.tip[1] });
          hasLastPen = true;
          placeNib(lastPenX, lastPenY, mark.color, 'down');
        } else if (length) {
          const currentLen = length * progress;
          state.drawnLengths.set(mark.key, Math.max(state.drawnLengths.get(mark.key) ?? 0, currentLen));
          if (mark.wash) {
            el.setAttribute('fill-opacity', String(progress * (mark.fillOpacity ?? 0.24)));
            pen.style.visibility = 'hidden';
            if (progress > 0) notifyFirstV2Stroke(el, mark);
            break;
          }
          if (mark.brush) el.setAttribute('d', mark.brush.outline(progress));
          else el.setAttribute('stroke-dashoffset', String(length - currentLen));
          const pt = center.getPointAtLength(mark.pointer ? Math.min(length, currentLen * 1.75) : currentLen);
          const [x, y] = penPoint(mark, pt);
          lastPenX = x;
          lastPenY = y;
          hasLastPen = true;
          placeNib(x, y, mark.color, mark.pointer ? 'pointer' : 'down');
        } else if (mark.letter && mark.text) {
          el.setAttribute('visibility', 'visible');
          (el as SVGElement).style.clipPath = diagonalRevealClipPath(t);
          const adv = mark.advance ?? 24 * mark.scale;
          const x = mark.x + adv * (0.08 + 0.84 * t);
          const y = mark.y + (5 + 17 * t + Math.sin(t * Math.PI * 2) * 2.2) * mark.scale;
          lastPenX = x;
          lastPenY = y;
          hasLastPen = true;
          placeNib(x, y, mark.color, 'down');
        } else {
          pen.style.visibility = 'hidden';
          el.setAttribute('visibility', t ? 'visible' : 'hidden');
        }
        if (t > 0) notifyFirstV2Stroke(el, mark);
        break;
      }

      if (!paused && !document.hidden) frame = requestAnimationFrame(paintV2);
    };

    const syncVisibilityLoop = () => {
      if (stoppedLoop || paused) return;
      if (document.hidden) {
        if (frame) { cancelAnimationFrame(frame); frame = 0; }
        if (!hiddenTimer) hiddenTimer = window.setInterval(() => paintV2(performance.now()), 180);
      } else {
        if (hiddenTimer) { clearInterval(hiddenTimer); hiddenTimer = 0; }
        if (!frame) paintV2(performance.now());
      }
    };
    document.addEventListener('visibilitychange', syncVisibilityLoop);
    paintV2(last);
    if (document.hidden && !paused) syncVisibilityLoop();
    return () => {
      stoppedLoop = true;
      document.removeEventListener('visibilitychange', syncVisibilityLoop);
      if (frame) cancelAnimationFrame(frame);
      if (hiddenTimer) clearInterval(hiddenTimer);
      reportV2Progress(performance.now(), false, doneCount, 0, true);
    };
  }, [v2Scene, cursor, groups, paused, controls, preview, page?.id, tempo, pencil, clipPrefix, instant, isDark]);

  // Legacy V1 progressive pen animation loop (kept strictly for archived V1 pages without sceneV2).
  useLayoutEffect(() => {
    if (v2Scene) return;
    const svg = drawing.current, pen = tip.current;
    if (!svg || !pen) return;
    if (!(cursor.drawnLengths instanceof Map)) cursor.drawnLengths = new Map();
    if (!(cursor.drawnKeys instanceof Set)) cursor.drawnKeys = new Set();
    const drawnLengths = cursor.drawnLengths;
    const drawnKeys = cursor.drawnKeys;

    // Stream complete map objects directly. Replay still uses the normal pen timeline.
    if (instant) {
      const first = Math.max(cursor.firstNewStep ?? 0, cursor.step);
      Object.assign(cursor, position(groups.length));
      for (const g of groups) {
        for (const mk of g.marks) drawnKeys.add(mk.key);
      }
      setFinished(true);
      pen.style.visibility = 'hidden';
      if (cursor.camera?.mode === 'follow' && !drag) controls.current?.pullBack();
      if (!callbacks.current.firstStroke || firstStrokeReportedRef.current === String(cursor.key)) return;
      for (let i = first; i < groups.length; i++) {
        const mark = groups[i].marks[0];
        if (!mark) continue;
        const el = svg.querySelector<SVGGraphicsElement>(`g[data-action="${i}"] > :first-child`);
        if (el) notifyFirstStrokeOnce(el, mark);
        if (firstStrokeReportedRef.current === String(cursor.key)) break;
      }
      return;
    }
    const rows = [...svg.querySelectorAll<SVGGElement>('g[data-action]')];
    const reduced = ready === steps && !cursor.replay && !paused && typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) Object.assign(cursor, position(0), playback.position(playback.total, growing));

    // Check if the previously-completed last mark of a live streaming sketch grew longer (single long stroke!)
    if ((preview || ready !== steps) && cursor.step < rows.length && cursor.mark > 0) {
      const prevIdx = cursor.mark - 1;
      const prevMark = groups[cursor.step]?.marks[prevIdx];
      const prevEl = rows[cursor.step]?.children[prevIdx] as SVGPathElement | undefined;
      if (prevMark?.path && !prevMark.brush && prevEl?.getTotalLength) {
        const newTotal = prevEl.getTotalLength();
        const alreadyDrawn = drawnLengths.get(prevMark.key) ?? newTotal;
        if (newTotal > alreadyDrawn + 1.5) {
          cursor.mark = prevIdx;
          cursor.fraction = Math.min(0.99, alreadyDrawn / Math.max(1, newTotal));
        }
      }
    }

    rows.forEach((row, i) => {
      const rowHasDrawnV2 = Boolean(v2Scene && !cursor.replay && groups[i]?.marks.some((mk) => drawnKeys.has(mk.key)));
      row.style.visibility = i <= cursor.step || rowHasDrawnV2 ? 'visible' : 'hidden';
      for (const [j, el] of [...row.children].entries()) {
        const mark = groups[i]?.marks[j];
        const past = i < cursor.step || (i === cursor.step && j < cursor.mark) || Boolean(v2Scene && !cursor.replay && mark && drawnKeys.has(mark.key));
        if (past && mark?.dash) el.setAttribute('stroke-dasharray', mark.dash);
        else el.removeAttribute('stroke-dasharray');
        el.removeAttribute('stroke-dashoffset');
        (el as SVGElement).style.clipPath = '';
        el.removeAttribute('visibility');
        if (mark?.fill) {
          const activeFill = i === cursor.step && j === cursor.mark && cursor.fraction > 0;
          el.setAttribute('fill-opacity', String(past ? mark.fillOpacity ?? 0.24 : activeFill ? cursor.fraction * (mark.fillOpacity ?? 0.24) : 0));
          el.removeAttribute('mask');
        }
        if (mark?.brush) {
          if (past) {
            el.setAttribute('d', mark.brush.outline());
          } else if (i === cursor.step && j === cursor.mark && cursor.fraction > 0) {
            el.setAttribute('d', mark.brush.outline(cursor.fraction));
          } else {
            el.setAttribute('visibility', 'hidden');
          }
          continue;
        }
        if (past) {
          if (mark) drawnKeys.add(mark.key);
          // Only the last mark of the active step can grow on the next stream update.
          if (i === cursor.step && j === cursor.mark - 1 && mark?.path && (el as SVGPathElement).getTotalLength) {
            try { drawnLengths.set(mark.key, (el as SVGPathElement).getTotalLength()); } catch { /* ignore */ }
          }
        } else if (i === cursor.step && j === cursor.mark && mark?.path && (el as SVGPathElement).getTotalLength) {
          const total = (el as SVGPathElement).getTotalLength();
          const priorLen = drawnLengths.get(mark.key) ?? 0;
          if (!mark.wash && priorLen > 0 && total > 0) {
            cursor.fraction = Math.max(cursor.fraction, Math.min(0.99, priorLen / total));
            el.setAttribute('stroke-dasharray', `${total} ${total + 1}`);
            el.setAttribute('stroke-dashoffset', String(total * (1 - cursor.fraction)));
          } else if (mark.wash && cursor.fraction > 0) {
            el.removeAttribute('visibility');
          } else {
            el.setAttribute('visibility', 'hidden');
          }
        } else {
          el.setAttribute('visibility', 'hidden');
        }
      }
    });

    const placeNib = (x: number, y: number, color: string, state: 'down' | 'lift' | 'pointer' | 'hover') => {
      const liftOffset = state === 'lift' ? -4.5 : state === 'hover' ? -3 : 0;
      pen.setAttribute('transform', `translate(${x.toFixed(2)} ${(y + liftOffset).toFixed(2)})`);
      pen.style.color = color.startsWith('#') ? screenPigment(color, isDark) : '';
      pen.setAttribute('class', `ink-pen-nib pen-${color.startsWith('#') ? 'ink' : color} is-${state}`);
      pen.style.visibility = paused ? 'hidden' : 'visible';
    };

    pen.style.visibility = 'hidden';
    const isAllDone = cursor.step >= groups.length && ready === steps;
    setFinished(isAllDone);
    if (!rows.length) return;
    if (cursor.step >= rows.length) {
      if (!preview && ready === steps && cursor.camera?.mode === 'follow') controls.current?.pullBack();
      return;
    }
    if (!cursor.mark && !cursor.fraction && !paused) {
      controls.current?.reveal(groups[cursor.step].bounds ?? groups[cursor.step].target);
    }

    // Keep speech alignment gentle. A new cue can change pace between steps, never mid-stroke.
    const estimate = (m: Mark) => (m.duration ? m.duration * 1000 : m.letter ? 340 / (m.glyphSize ?? 1) : m.fast || m.halo ? 0 : 380) + (m.pauseAfter ?? 0) * 1000;
    let remaining = 0;
    for (let i = cursor.step; i < groups.length; i++) {
      const marks = groups[i].marks;
      for (let j = i === cursor.step ? cursor.mark : 0; j < marks.length; j++) {
        remaining += estimate(marks[j]);
      }
    }
    const speedFactor = pencil ? 0.38 : 1;
    let pace = (speedFactor * tempoScale(tempo, remaining)) / drawSpeedRef.current;

    let frame = 0, hiddenTimer = 0, stoppedLoop = false;
    let last = performance.now(), wait = 0, lift = 0, liftTotal = 0;
    let lastProgressReport = 0;
    let lastPenX = 0, lastPenY = 0, hasLastPen = false;
    let nextPenX = 0, nextPenY = 0, nextPenColor = 'blue', hasNextPen = false;
    let current: Element | null = null, length = 0, duration = 0, markSpeedBase = drawSpeedRef.current;
    const totalMarks = Math.max(1, playback.total);
    const startMarkIndex = playback.index(cursor.firstNewStep ?? 0, 0);
    const turnMarks = Math.max(1, totalMarks - startMarkIndex);
    const reportProgress = (now: number, active: boolean, force = false) => {
      if (!callbacks.current.inkProgress) return;
      if (!force && now - lastProgressReport < 120) return;
      lastProgressReport = now;
      if (!active) {
        callbacks.current.inkProgress({
          active: false,
          pageId: page?.id,
          fraction: 1,
          remainingMs: 0,
          pendingMarks: 0,
          hasMore: false
        });
        return;
      }
      const doneIdx = playback.index(cursor.step, cursor.mark);
      const pendingMarks = Math.max(0, totalMarks - doneIdx);
      const doneInTurn = Math.max(0, doneIdx - startMarkIndex);
      const fraction = Math.max(0, Math.min(1, doneInTurn / turnMarks));
      const estRemMs = Math.max(0, remaining * pace);
      callbacks.current.inkProgress({
        active: true,
        pageId: page?.id,
        fraction,
        remainingMs: estRemMs,
        pendingMarks,
        hasMore: Boolean(preview || page?.ink?.more)
      });
    };
    let sweepCuts: SVGPathElement[] = [];
    let sweptPass = -1;
    let kinematics: { lut: Float32Array; turnFactor: number } | null = null;
    let currentMarkStartFraction = 0;

    const resolveMarkStartPoint = (stepIdx: number, markIdx: number) => {
      const r = rows[stepIdx], g = groups[stepIdx];
      const m = g?.marks[markIdx];
      const e = r?.children[markIdx] as SVGPathElement | undefined;
      if (!m || !e) return false;
      if (m.halo || (m.wash && !m.sweep)) return false;
      const sweepStart = m.sweep?.at(0);
      if (sweepStart) {
        [nextPenX, nextPenY] = penPoint(m, {x:sweepStart.tip[0], y:sweepStart.tip[1]});
        nextPenColor = m.color;
        return true;
      }
      if (m.path && typeof e.getPointAtLength === 'function') {
        try {
          [nextPenX, nextPenY] = penPoint(m, (m.brush ?? e).getPointAtLength(0));
          nextPenColor = m.color;
          return true;
        } catch {
          return false;
        }
      }
      nextPenX = m.x;
      nextPenY = m.y;
      nextPenColor = m.color;
      return true;
    };

    const spokenSoFar = (now: number) => {
      const clock = desk.speechClock?.current;
      if (clock && (clock.active || clock.pastText || clock.activeClause)) {
        const revealed = clock.activeClause
          ? revealedClauseText(clock.activeClause, clock.clauseProgress)
          : '';
        return `${clock.pastText} ${revealed}`.toLowerCase();
      }
      const clause = activeClauseRef.current;
      if (!clause) return pastSpeechRef.current;
      return `${pastSpeechRef.current} ${estimatedSpeech(clause, now - clauseStartRef.current)}`.toLowerCase();
    };

    function notifyFirstStrokeOnce(el: SVGGraphicsElement, mark: Mark) {
      const reportKey = String(cursor.key);
      if (firstStrokeReportedRef.current === reportKey || !callbacks.current.firstStroke || cursor.replay ||
          cursor.step < (cursor.firstNewStep ?? 0) || document.hidden || mark.pointer || mark.opacity === 0 ||
          (mark.fill && mark.fillOpacity === 0) || el.getAttribute('visibility') === 'hidden') return;
      const box = el.getBoundingClientRect();
      const view = viewport.current?.getBoundingClientRect();
      if (!view || (!box.width && !box.height) || box.right < Math.max(0, view.left) || box.left > Math.min(innerWidth, view.right) ||
          box.bottom < Math.max(0, view.top) || box.top > Math.min(innerHeight, view.bottom)) return;
      firstStrokeReportedRef.current = reportKey;
      const report = callbacks.current.firstStroke;
      requestAnimationFrame(() => {
        if (el.isConnected && !document.hidden && !cursor.replay) report();
        else firstStrokeReportedRef.current = null;
      });
    };

    const paint = (now: number) => {
      if (stoppedLoop) return;
      const rawElapsed = Math.max(0, now - last);
      const isHidden = document.hidden || Boolean(viewport.current?.closest('[data-ink-inactive="true"]'));
      // Advance by real wall-clock time when hidden or returning from a background tab
      // so drawings finish continuously whether or not the user is watching.
      const catchingUp = isHidden || rawElapsed > 250;
      let dt = catchingUp ? Math.min(60_000, rawElapsed) : Math.min(80, rawElapsed);
      const maxBatch = catchingUp ? 2048 : 48;
      last = now;
      for (let batch = 0; batch < maxBatch; batch++) {
        const row = rows[cursor.step], group = groups[cursor.step];
        if (!row) {
          setFinished(ready === steps);
          pen.style.visibility = 'hidden';
          if (hiddenTimer) { clearInterval(hiddenTimer); hiddenTimer = 0; }
          reportProgress(now, false, true);
          if (!preview && !page?.ink?.more && ready === steps && cursor.camera?.mode === 'follow') controls.current?.pullBack();
          return;
        }
        if (cursor.restMs) {
          if (paused) return;
          const elapsed = Math.min(dt, cursor.restMs);
          cursor.restMs -= elapsed;
          dt -= elapsed;
          if (cursor.restMs) {
            if (hasLastPen) placeNib(lastPenX,lastPenY,group.marks[cursor.mark-1]?.color ?? 'ink','hover');
            break;
          }
        }
        if (lift > 0) {
          const elapsed = Math.min(dt, lift);
          lift -= elapsed;
          dt -= elapsed;
          if (lift > 0) {
            if (hasLastPen && hasNextPen && liftTotal > 14) {
              const u = 1 - lift / liftTotal;
              const ease = u * u * (3 - 2 * u);
              const arc = -Math.min(18, Math.hypot(nextPenX - lastPenX, nextPenY - lastPenY) * 0.12) * Math.sin(Math.PI * ease);
              const gx = lastPenX + (nextPenX - lastPenX) * ease;
              const gy = lastPenY + (nextPenY - lastPenY) * ease + arc;
              placeNib(gx, gy, nextPenColor, 'lift');
            }
            break;
          }
        }

        const el = row.children[cursor.mark] as SVGPathElement | undefined;
        if (paused && !cursor.fraction) return;
        if (!el) {
          if (paused) return;
          const tailOp = v2Scene ? groups[cursor.step]?.op : ready[cursor.step]?.op;
          if ((preview || ready !== steps) && cursor.step === rows.length - 1 &&
              (tailOp === 'sketch' || tailOp === 'add')) {
            pen.style.visibility = 'hidden';
            return;
          }
          Object.assign(cursor, position(cursor.step + 1));
          wait = 0;
          hasNextPen = resolveMarkStartPoint(cursor.step, 0);
          const airDist = hasLastPen && hasNextPen ? Math.hypot(nextPenX - lastPenX, nextPenY - lastPenY) : 0;
          liftTotal = pace * (hasNextPen ? 85 + Math.min(120, airDist * 0.25) : 45);
          lift = liftTotal;
          if (!hasNextPen || airDist > 460) pen.style.visibility = 'hidden';
          continue;
        }

        // Pen-driven phase narration: speak step.say aloud right when the pen begins this step/stage.
        if (!cursor.replay && !instant && !cursor.mark && !cursor.fraction && cursor.step >= (cursor.firstNewStep ?? 0)) {
          const sayText = group.say?.trim();
          if (sayText) {
            const stepKey = `${page?.id ?? 'preview'}:${cursor.step}:${group.objectId}:${sayText}`;
            if (!narratedStepsRef.current.has(stepKey)) {
              narratedStepsRef.current.add(stepKey);
              callbacks.current.stepNarration?.(stepKey, sayText);
            }
          }
        }

        // Hardware SpeechClock-synced beat lock + lookahead unlock (prevents deadlock when speech skips a cue)
        const stepOp = ready[cursor.step]?.op;
        const isEmphasis = stepOp === 'circle' || stepOp === 'strike' || stepOp === 'underline' || stepOp === 'point';
        const cueBudget = isEmphasis ? 2400 : 1800;
        const selfTriggeredSay = Boolean(group.say?.trim() && group.cue?.trim() === group.say.trim());
        if (!cursor.replay && !cursor.mark && !cursor.fraction && group.cue && !selfTriggeredSay && waiting.current &&
            (cursor.step !== (cursor.firstNewStep ?? 0) || desk.speechClock?.current.active)) {
          const spoken = spokenSoFar(now);
          const matchedSelf = cueMatchesSpeech(spoken, group.cue);
          const matchedLookahead =
            (groups[cursor.step + 1]?.cue && cueMatchesSpeech(spoken, groups[cursor.step + 1].cue!)) ||
            (groups[cursor.step + 2]?.cue && cueMatchesSpeech(spoken, groups[cursor.step + 2].cue!));
          if (!matchedSelf && !matchedLookahead && wait < cueBudget) {
            wait += dt;
            if (resolveMarkStartPoint(cursor.step, 0)) {
              const breathe = style === 'wash' ? 0 : Math.sin(now / 170) * 1.6;
              placeNib(nextPenX, nextPenY + breathe, nextPenColor, 'hover');
            }
            break;
          }
        }

        const mark = group.marks[cursor.mark];
        const center = mark.brush ?? el;
        if (current !== el) {
          current = el;
          sweepCuts = [];
          sweptPass = -1;
          if (mark.sweep) {
            const id = `sweep-${clipPrefix}-${cursor.step}-${cursor.mark}`;
            sweepCuts = [...svg.querySelectorAll<SVGPathElement>(`[data-sweep="${id}"]`)];
            for (const cut of sweepCuts) cut.setAttribute('d', 'M0 0');
            if (sweepCuts.length) el.setAttribute('mask', `url(#${id})`);
          }
          row.style.visibility = 'visible';
          el.removeAttribute('visibility');
          if (mark.halo) {
            drawnKeys.add(mark.key);
            cursor.mark++;
            cursor.fraction = 0;
            continue;
          }
          if (!cursor.mark || mark.composed) {
            const clock = desk.speechClock?.current;
            const speechMs = !cursor.replay && waiting.current && clock?.active && clock.activeClause
              ? clock.clauseDurationSec * (1 - clock.clauseProgress) * 1000 : undefined;
            const pending = playback.total - playback.index(cursor.step, cursor.mark);
            const wrappingUp = !preview && !page?.ink?.more && !cursor.replay && waiting.current;
            const catchUp = mark.composed && !pencil && !cursor.replay ? inkCatchUp(tempo, pending, wrappingUp) : 1;
            markSpeedBase = drawSpeedRef.current;
            const basePace = (speedFactor * catchUp * tempoScale(tempo, remaining, mark.composed ? undefined : speechMs)) / markSpeedBase;
            pace = mark.composed && wrappingUp ? composedSpeechAlign(basePace, remaining, speechMs) : basePace;
          } else {
            markSpeedBase = drawSpeedRef.current;
          }
          length = mark.path && center.getTotalLength ? center.getTotalLength() : 0;
          const priorLen = mark.wash ? 0 : drawnLengths.get(mark.key) ?? 0;
          currentMarkStartFraction = length > 0 && priorLen > 0 ? Math.min(0.99, priorLen / length) : 0;
          if (currentMarkStartFraction > cursor.fraction) cursor.fraction = currentMarkStartFraction;
          kinematics = length && !mark.sweep ? buildStrokeKinematics(center, length, mark.brush?.load) : null;
          if (length && !mark.wash && !mark.brush) el.setAttribute('stroke-dasharray', `${length} ${length + 1}`);
          if (!cursor.mark && !cursor.fraction && !paused) {
            controls.current?.reveal(group.bounds ?? group.target);
          }

          duration = pace * strokeTime(mark, length * mark.scale, kinematics?.turnFactor ?? 1);
          remaining -= estimate(mark);
        }

        const liveSpeedRatio = drawSpeedRef.current / Math.max(0.1, markSpeedBase);
        const effDuration = duration / Math.max(0.1, liveSpeedRatio);
        const cost = (1 - cursor.fraction) * effDuration;
        if (!paused && dt >= cost) {
          dt -= cost;
          const sweepEnd = mark.sweep?.at(1);
          if (sweepEnd) {
            [lastPenX, lastPenY] = penPoint(mark, {x:sweepEnd.tip[0], y:sweepEnd.tip[1]});
            hasLastPen = true;
          } else if (mark.wash) {
            hasLastPen = false;
            pen.style.visibility = 'hidden';
          } else if (length && center.getPointAtLength) {
            drawnLengths.set(mark.key, length);
            [lastPenX, lastPenY] = penPoint(mark, center.getPointAtLength(length));
            hasLastPen = true;
          } else if (mark.letter) {
            hasLastPen = false;
          }
          if (mark.brush) el.setAttribute('d', mark.brush.outline());
          if (mark.fill) el.setAttribute('fill-opacity', String(mark.fillOpacity ?? 0.24));
          el.removeAttribute('mask');
          drawnKeys.add(mark.key);
          notifyFirstStrokeOnce(el, mark);
          cursor.restMs = (mark.pauseAfter ?? 0) * 1000 * pace;
          if (mark.dash) el.setAttribute('stroke-dasharray', mark.dash);
          else el.removeAttribute('stroke-dasharray');
          el.removeAttribute('stroke-dashoffset');
          (el as SVGElement).style.clipPath = '';
          cursor.mark++;
          cursor.fraction = 0;
          if (v2Scene && !cursor.replay) {
            while (cursor.mark < group.marks.length && drawnKeys.has(group.marks[cursor.mark].key)) {
              cursor.mark++;
            }
          }

          hasNextPen = cursor.mark < group.marks.length && hasLastPen && resolveMarkStartPoint(cursor.step, cursor.mark);
          if (hasNextPen) {
            const hop = Math.hypot(nextPenX - lastPenX, nextPenY - lastPenY);
            if (hop > 16 && !mark.fast) {
              const glyphStroke = mark.letter || group.marks[cursor.mark]?.letter;
              liftTotal = pace * (glyphStroke
                ? (group.marks[cursor.mark].x === mark.x ? 10 : 48)
                : Math.min(110, 18 + hop * 0.16));
              lift = liftTotal;
            }
          }
          continue;
        }

        if (!paused) cursor.fraction = Math.min(1, cursor.fraction + dt / Math.max(1, effDuration));
        reportProgress(now, !paused);
        const t = cursor.fraction;
        const progress = currentMarkStartFraction > 0
          ? currentMarkStartFraction + (1 - currentMarkStartFraction) * sampleLut(kinematics?.lut ?? null, (t - currentMarkStartFraction) / Math.max(0.01, 1 - currentMarkStartFraction))
          : sampleLut(kinematics?.lut ?? null, t);

        if (mark.sweep && sweepCuts.length) {
          const sweep = mark.sweep.at(t);
          while (sweptPass + 1 < sweep.index) {
            sweptPass++;
            sweepCuts[sweptPass].setAttribute('d', mark.sweep.passes[sweptPass].complete);
          }
          sweepCuts[sweep.index].setAttribute('d', sweep.edge);
          el.setAttribute('fill-opacity', String(mark.fillOpacity ?? 0.24));
          [lastPenX, lastPenY] = penPoint(mark, {x:sweep.tip[0], y:sweep.tip[1]});
          hasLastPen = true;
          placeNib(lastPenX, lastPenY, mark.color, 'down');
        } else if (length) {
          const currentLen = length * progress;
          drawnLengths.set(mark.key, Math.max(drawnLengths.get(mark.key) ?? 0, currentLen));
          if (mark.wash) {
            el.setAttribute('fill-opacity', String(progress * (mark.fillOpacity ?? 0.24)));
            pen.style.visibility = 'hidden';
            if (progress > 0) notifyFirstStrokeOnce(el, mark);
            break;
          }
          if (mark.brush) el.setAttribute('d', mark.brush.outline(progress));
          else el.setAttribute('stroke-dashoffset', String(length - currentLen));
          const pt = center.getPointAtLength(mark.pointer ? Math.min(length, currentLen * 1.75) : currentLen);
          const [x, y] = penPoint(mark, pt);
          lastPenX = x;
          lastPenY = y;
          hasLastPen = true;
          placeNib(x, y, mark.color, mark.pointer ? 'pointer' : 'down');
        } else if (mark.letter && mark.text) {
          // Fallback font-reveal ONLY for characters genuinely missing stroke path data:
          // uses -45deg diagonal brush gesture instead of horizontal curtain!
          el.setAttribute('visibility', 'visible');
          (el as SVGElement).style.clipPath = diagonalRevealClipPath(t);
          const adv = mark.advance ?? 24 * mark.scale;
          const x = mark.x + adv * (0.08 + 0.84 * t);
          const y = mark.y + (5 + 17 * t + Math.sin(t * Math.PI * 2) * 2.2) * mark.scale;
          lastPenX = x;
          lastPenY = y;
          hasLastPen = true;
          placeNib(x, y, mark.color, 'down');
        } else {
          pen.style.visibility = 'hidden';
          el.setAttribute('visibility', t ? 'visible' : 'hidden');
        }
        if (t > 0) notifyFirstStrokeOnce(el, mark);
        break;
      }
      if (!paused && !document.hidden) frame = requestAnimationFrame(paint);
    };
    const syncVisibilityLoop = () => {
      if (stoppedLoop || paused) return;
      if (document.hidden) {
        if (frame) { cancelAnimationFrame(frame); frame = 0; }
        if (!hiddenTimer) {
          hiddenTimer = window.setInterval(() => paint(performance.now()), 180);
        }
      } else {
        if (hiddenTimer) { clearInterval(hiddenTimer); hiddenTimer = 0; }
        if (!frame) paint(performance.now());
      }
    };
    document.addEventListener('visibilitychange', syncVisibilityLoop);
    paint(last);
    if (document.hidden && !paused) syncVisibilityLoop();
    return () => {
      stoppedLoop = true;
      document.removeEventListener('visibilitychange', syncVisibilityLoop);
      if (frame) cancelAnimationFrame(frame);
      if (hiddenTimer) clearInterval(hiddenTimer);
      reportProgress(performance.now(), false, true);
    };
  }, [cursor, groups, playback, growing, ready, steps, paused, controls, preview, page?.id, page?.ink?.more, desk.speechClock, tempo, pencil, style, clipPrefix, instant, isDark]);

  useLayoutEffect(() => {
    const from = cursor.editFrom;
    if (!drawing.current || from == null || ready !== steps || preview || paused) return;
    delete cursor.editFrom;
    if (instant || cursor.replay || cursor.step < from || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const before = inkScene(steps.slice(0, from), liveOffsets, handAnchors(liveMarks), penWeight, style);
    return animateInkEdit(drawing.current, before, scene, steps.slice(from));
  }, [cursor, ready, steps, preview, paused, liveOffsets, liveMarks, penWeight, style, scene, instant]);

  const summary = useMemo(() => inkMarkdown({ operation: 'replace', steps }), [steps]);
  const fit = zh ? '查看全图' : 'Fit all';
  const focusLabel = zh ? '聚焦选中' : 'Focus selection';
  const follow = hasInk && !finished ? (zh ? '跟随笔尖' : 'Follow pen') : (zh ? '恢复默认视角' : 'Reset view');
  const minus = zh ? '缩小' : 'Zoom out';
  const plus = zh ? '放大' : 'Zoom in';
  const tools: [DrawingTool,typeof Pencil,string][] = [
    ['select',MousePointer2,zh?'选择与移动':'Select and move'], ['pan',Hand,zh?'平移画布':'Pan canvas'],
    ['rect',RectangleHorizontal,zh?'矩形':'Rectangle'], ['diamond',Diamond,zh?'菱形':'Diamond'], ['ellipse',Circle,zh?'椭圆':'Ellipse'],
    ['arrow',ArrowUpRight,zh?'箭头':'Arrow'], ['line',Slash,zh?'直线':'Line'],
    ['pen',PenTool,zh?'钢笔':'Pen'], ['highlight',Highlighter,zh?'荧光笔':'Highlighter'],
    ['red',Pencil,zh?'红笔':'Red pen'], ['erase',Eraser,zh?'擦除对象':'Erase object'], ['text',Type,zh?'添加文字':'Add text']
  ];
  const paperLabel = zh ? '纸笔设置' : 'Paper & pen';
  const expanded = paletteOpen === 'more';
  const moreLabel = expanded ? (zh ? '收起绘图工具' : 'Collapse drawing tools') : (zh ? '更多绘图工具' : 'More drawing tools');
  const compactTool = ['select', 'pan', 'erase'].includes(tool) ? 'pen' : tool;
  const openNode = (command: NodeCommand) => {
    if (command === 'edit' && selectedNode?.op === 'write') {
      beginText(scene.anchors.get(selectedNode.id)!, selectedNode.id);
      return;
    }
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setPaletteOpen(false);
    setNodeCommand(command);
  };
  const locked = selectedIds.length > 0 && selectedIds.every(id => v2Scene ? Boolean(v2Scene.locks[id]) : Boolean(overrides?.[id]?.locked));
  const nodes = scene.resolved.filter(s => !s.hidden && (s.op === 'box' || s.op === 'write'));
  const selectedNode = selectedIds.length === 1 ? nodes.find(s => s.id === selectedIds[0]) : undefined;
  const nodeTools: [NodeCommand, typeof Pencil, string, boolean?][] = selectedNode ? [
    ['edit', SquarePen, zh ? '编辑内容' : 'Edit content', locked],
    ['box', CornerDownRight, zh ? '添加分支' : 'Add branch'],
    ['arrow', Workflow, zh ? '连接节点' : 'Connect nodes', nodes.length < 2]
  ] : [];
  const edits: [EditAction,typeof Pencil,string][] = [
    ['shrink',ZoomOut,zh?'缩小对象':'Shrink'],['grow',ZoomIn,zh?'放大对象':'Enlarge'],['rotate',RotateCw,zh?'旋转 15 度':'Rotate 15 degrees'],
    ['clone',Copy,zh?'复制对象':'Duplicate'],['lock',locked?Unlock:Lock,locked?(zh?'解锁':'Unlock'):(zh?'锁定':'Lock')],['delete',Trash2,zh?'删除选中':'Delete selection']
  ];
  const clearMarksLabel = zh ? '清除红笔标记' : 'Clear red marks';
  const demo = desk.onInkDemo && page?.id.startsWith('ink-demo-') && page.version === 1;

  const selectedBoxes = useMemo(() => {
    return Array.from(new Set(spokenId ? [...selectedIds,spokenId] : selectedIds))
      .map(id => ({ id, box: scene.anchors.get(id) ?? hand.get(id) }))
      .filter((entry): entry is { id: string; box: Bounds } => Boolean(entry.box));
  }, [selectedIds, scene.anchors, hand, spokenId]);
  const selectionBounds = useMemo(() => {
    // Speech can highlight a node outside the user's selection.
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const { id, box } of selectedBoxes) {
      if (id === spokenId && !selectedIds.includes(id)) continue;
      left = Math.min(left, box.x);
      top = Math.min(top, box.y);
      right = Math.max(right, box.x + box.w);
      bottom = Math.max(bottom, box.y + box.h);
    }
    if (!Number.isFinite(left)) return;
    return { x: left, y: top, w: right - left, h: bottom - top };
  }, [selectedBoxes, selectedIds, spokenId]);
  const hoverBox = hoverId && !editingLocked && tool === 'select' && !selectedIds.includes(hoverId)
    ? scene.anchors.get(hoverId) ?? hand.get(hoverId) : undefined;

  // Identify composed color illustrations (grouped by parent frame ID across sketch + add steps)
  // that paint opaque light fills so dark outlines drawn over light fills keep crisp black lines in dark mode.
  const frameKeyForIndex = useCallback(
    (index: number, objectId: string) => {
      if (v2Compiled) return v2Compiled.frameKeyByGroupIndex.get(index) ?? objectId;
      const step = ready[index];
      return step?.op === 'add' && !step.side && step.to ? step.to : objectId;
    },
    [v2Compiled, ready]
  );

  const paintedFrameIds = useMemo(() => {
    if (v2Compiled) return v2Compiled.paintedFrameIds;
    const counts = new Map<string, number>();
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const frameKey = frameKeyForIndex(i, g.objectId);
      let lightFills = 0;
      for (const m of g.marks) {
        if (!m.fill || (m.opacity != null && m.opacity < 0.45)) continue;
        const luma = m.color.startsWith('#') ? hexLuminance(m.color) : null;
        if (luma != null && luma >= 130) lightFills++;
      }
      if (lightFills > 0) {
        counts.set(frameKey, (counts.get(frameKey) ?? 0) + lightFills);
      }
    }
    const painted = new Set<string>();
    for (const [id, count] of counts) {
      if (count >= 2) painted.add(id);
    }
    return painted;
  }, [v2Compiled, groups, frameKeyForIndex]);

  const shouldApplyWashFilter = useCallback(
    (m: Mark) => {
      if (m.medium !== "wash") return false;
      if (style === "wash") return true;
      if (!m.fill) return true;
      const effectiveOpacity = (m.fillOpacity ?? 1) * (m.opacity ?? 1);
      return effectiveOpacity <= 0.72;
    },
    [style]
  );

  const hasWashMarks = useMemo(
    () => groups.some((g) => g.marks.some((m) => shouldApplyWashFilter(m))),
    [groups, shouldApplyWashFilter]
  );

  const editingId = textEdit?.source?.id;
  const artwork = useMemo(() => (
    <>
      <defs>
        {hasWashMarks && (
          <>
            <filter id={`${clipPrefix}-wash-soft`} x="-12%" y="-12%" width="124%" height="124%" colorInterpolationFilters="sRGB">
              <feTurbulence type="fractalNoise" baseFrequency="0.032" numOctaves="3" seed="7" result="noise" />
              <feDisplacementMap in="SourceGraphic" in2="noise" scale="2.2" xChannelSelector="R" yChannelSelector="G" result="bleed" />
              <feGaussianBlur in="bleed" stdDeviation="0.85" />
            </filter>
            <filter id={`${clipPrefix}-wash-stroke`} x="-10%" y="-10%" width="120%" height="120%" colorInterpolationFilters="sRGB">
              <feTurbulence type="fractalNoise" baseFrequency="0.045" numOctaves="2" seed="11" result="noise" />
              <feDisplacementMap in="SourceGraphic" in2="noise" scale="1.4" xChannelSelector="R" yChannelSelector="G" result="bleed" />
              <feGaussianBlur in="bleed" stdDeviation="0.5" />
            </filter>
          </>
        )}
        {groups.map(({ marks, objectId }, i) => {
        const preserveDarkInk = paintedFrameIds.has(frameKeyForIndex(i, objectId));
        return marks.map((m,j) => {
        const id = `${clipPrefix}-${i}-${j}`;
        const ramp = m.brush?.pigment;
        const sweep = m.sweep;
        const hex = resolveColor(m.color, { fill: Boolean(m.fill), preserveDarkInk });
        return [m.clip && <clipPath key={id} id={id}>
          <path d={m.clip} style={{ fill:'black', stroke:'none' }} />
        </clipPath>, ramp && <linearGradient key={`pigment-${id}`} id={`pigment-${id}`} gradientUnits="userSpaceOnUse"
          x1={ramp.x1} y1={ramp.y1} x2={ramp.x2} y2={ramp.y2}>
          {ramp.stops.map(({offset,opacity}, k) => <stop key={k} offset={offset} stopColor={hex} stopOpacity={opacity} />)}
        </linearGradient>, sweep && sweep.passes.map((pass,k) => (
          <clipPath key={`sweep-${id}-${k}`} id={`sweep-${id}-${k}`}>
            <path data-sweep={`sweep-${id}`} d="M0 0" style={{fill:'black',stroke:'none',opacity:1}} />
          </clipPath>
        )), sweep && <mask key={`sweep-${id}`} id={`sweep-${id}`} maskUnits="userSpaceOnUse"
          x={sweep.bounds[0]-1} y={sweep.bounds[1]-1} width={sweep.bounds[2]-sweep.bounds[0]+2} height={sweep.bounds[3]-sweep.bounds[1]+2}>
          {sweep.passes.map((pass,k) => <path key={k} d={pass.path} clipPath={`url(#sweep-${id}-${k})`}
            style={{fill:'white',stroke:'none',opacity:1}} />)}
        </mask>];
      });
      })}</defs>
      {groups.map(({ marks, objectId, op }, i) => {
        const preserveDarkInk = paintedFrameIds.has(frameKeyForIndex(i, objectId));
        return (
        <g data-action={i} data-object-id={objectId} data-ink-arrow={op==='arrow' || undefined} key={v2Scene ? `v2g:${op}:${objectId}` : `${objectId}:${i}:${instant}`}
          display={editingId === objectId ? 'none' : undefined} className={erasing.includes(objectId) ? 'is-erasing' : undefined}>
          {marks.map((m,j) => {
            if (m.halo && m.w && m.h) {
              return (
                <rect
                  key={m.key}
                  x={m.x}
                  y={m.y}
                  width={m.w}
                  height={m.h}
                  rx={4}
                  className="ink-label-halo"
                />
              );
            }
            const tf = m.slant
              ? `translate(${m.x} ${m.y}) rotate(${m.slant}) scale(${m.scale})`
              : `translate(${m.x} ${m.y}) scale(${m.scale})`;
            const textTf = m.slant
              ? `translate(${m.x} ${m.y}) rotate(${m.slant})`
              : `translate(${m.x} ${m.y})`;
            const markColor = m.color.startsWith('#')
              ? resolveColor(m.color, { fill: Boolean(m.fill), preserveDarkInk })
              : undefined;
            const washFilter = shouldApplyWashFilter(m)
              ? `url(#${clipPrefix}-${m.fill ? 'wash-soft' : 'wash-stroke'})`
              : undefined;
            return m.path ? (
              <path
                key={m.key}
                d={m.brush ? m.brush.outline() : m.path}
                clipPath={m.clip ? `url(#${clipPrefix}-${i}-${j})` : undefined}
                filter={washFilter}
                strokeDasharray={m.dash}
                fillOpacity={m.fill && m.fillOpacity != null ? m.fillOpacity : undefined}
                className={`pen-${m.color.startsWith('#') ? 'ink' : m.color}${m.hachure ? ' is-hachure' : ''}${m.medium === 'wash' ? ' is-wash' : ''}`}
                style={{
                  color: markColor,
                  stroke: m.fill || m.pointer || m.brush ? 'none' : undefined,
                  strokeWidth: m.fill || m.pointer || m.brush ? 0 : `calc(var(--weight, 1) * ${m.width})`,
                  opacity: m.opacity != null ? `calc(var(--pen-opacity, 1) * ${m.opacity})` : undefined,
                  fill: m.brush?.pigment ? `url(#pigment-${clipPrefix}-${i}-${j})` : m.fill || m.brush ? 'currentColor' : undefined
                }}
                transform={tf}
              />
            ) : (
              <text
                key={m.key}
                x={0}
                y={23.5 * m.scale}
                fontSize={26.5 * m.scale}
                fontFamily={pencil ? SKETCH_FONT_FAMILY : INK_FONT_FAMILY}
                style={{
                  ...(markColor ? { color: markColor } : undefined),
                  ...(pencil ? { fontFamily: SKETCH_FONT_FAMILY, letterSpacing: 0, opacity: m.opacity } : undefined)
                }}
                className={`pen-${m.color.startsWith('#') ? 'ink' : m.color} ink-hand-text`}
                transform={textTf}
              >
                {m.text}
              </text>
            );
          })}
        </g>
        );
      })}
    </>
  ), [groups, clipPrefix, hasWashMarks, shouldApplyWashFilter, resolveColor, paintedFrameIds, frameKeyForIndex, pencil, instant, erasing, editingId]);

  const annotations = useMemo(() => liveMarks.length > 0 && (
    <g className="ink-user-annotations" aria-hidden="true">
      {liveMarks.map((um) => (
        <path
          key={um.id}
          d={um.path}
          style={{ color: resolveColor(um.color ?? 'red'), strokeWidth: !um.ribbon ? um.size : undefined, opacity: erasing.includes(um.id) ? .13 : undefined }}
          className={`user-mark is-${um.gesture}${um.ribbon ? ' is-ribbon' : ''}${um.sent && !um.points ? ' is-sent' : ''}${um.highlighter?' is-highlight':''}`}
        />
      ))}
    </g>
  ), [liveMarks, resolveColor, erasing]);

  const floatingStatus = preview && hasInk
    ? <div className="ink-progress"><i /><span role="status">{zh ? '正在落笔…' : 'Drawing…'}</span></div>
    : statusBadge;

  return (
    <section className={`ink-board${hasInk ? ' has-ink' : ''}${annotating ? ' is-annotating' : ''}`} data-style={page?.sceneV2?.style ?? page?.ink?.style} aria-label={page?.title ?? (zh ? '工作台' : 'Desk')}>
      {nodeCommand && !editingLocked && <InkNodeEditor command={nodeCommand} source={selectedNode} nodes={nodes} zh={zh}
        onClose={() => setNodeCommand(undefined)} onSave={step => {
          desk.onEditObjects?.({ action: 'map', step });
          setNodeCommand(undefined);
          if (chosenTool === 'select') desk.onSelectObjects?.([step.op === 'transform' ? step.to! : step.id]);
          if (step.op === 'box') requestAnimationFrame(() => controls.current?.fit());
        }} />}
      <div
        ref={viewport}
        data-editing={gestureActive || textEdit ? '' : undefined}
        {...surface}
        className={`ink-viewport${hasInk || !page ? ' ink-stock' : ''}${annotating || (gestureActive && !drag) ? ' is-annotating' : ''}${drag ? ' is-moving' : ''}${tool === 'pan' ? ' is-panning' : ''}${tool === 'text' ? ' is-typing' : ''}`}
        onDoubleClick={event => {
          if (tool !== 'select' || (event.target as Element).closest('button,a,input,textarea,.ink-board-overlay')) return;
          const p = controls.current?.screenToWorld(event.clientX, event.clientY);
          if (!p) return;
          const target = nearestTarget(p.x, p.y, targets, 6);
          if (!target || target.op === 'write') beginText(p, target?.id);
        }}
        tabIndex={0}
        role="region"
        aria-label={zh ? '无限画布，方向键移动，加减键缩放' : 'Canvas, arrow keys to pan, plus or minus to zoom'}
      >
        <div ref={background} className="ink-sheet-background" aria-hidden="true" />
        {boardOverlay && <div className="ink-board-overlay">{boardOverlay}</div>}
        {roundCursor && <div ref={brushCursor} hidden aria-hidden="true" className={`ink-brush-cursor${tool === 'erase' ? ' is-eraser' : ''}`}
          style={{ '--ink-zoom': cursor.camera?.zoom ?? 1, width: `max(5px, calc(${brushSize}px * var(--ink-zoom, 1)))`, color: resolveColor(color) } as React.CSSProperties} />}
        <div
          ref={world}
          className="ink-world"
          data-min-x={minX}
          data-min-y={minY}
          style={hasInk ? ({ width, height, '--sheet-left': `${minX}px` } as React.CSSProperties) : undefined}
        >
          {children}
          {textEdit && <textarea ref={textInput} className="ink-inline-text" rows={1} maxLength={100}
            aria-label={zh ? '画布文字' : 'Canvas text'} defaultValue={textEdit.source ? boardLabel(textEdit.source) : ''}
            style={{ '--ink-zoom': cursor.camera?.zoom ?? 1, left: textEdit.x, top: textEdit.y, color: resolveColor(textEdit.source?.color ?? 'ink'), fontFamily: pencil ? SKETCH_FONT_FAMILY : INK_FONT_FAMILY } as React.CSSProperties}
            onInput={event => {
              event.currentTarget.style.height = 'auto';
              event.currentTarget.style.height = `${event.currentTarget.scrollHeight}px`;
            }}
            onBlur={event => finishText(event.currentTarget.value)}
            onKeyDown={event => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.currentTarget.value = '';
                event.currentTarget.blur();
              } else if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }} />}
          {hasInk && (
            <svg
              ref={drawing}
              role="img"
              aria-label={summary}
              width={width || 1}
              height={height || 1}
              viewBox={width && height ? `${minX} ${minY} ${width} ${height}` : undefined}
              style={{ position: 'relative', left: minX, top: minY }}
            >
              {artwork}
              {hoverBox && <rect className="ink-hover-box" aria-hidden="true" rx={8}
                x={hoverBox.x - 6} y={hoverBox.y - 6} width={hoverBox.w + 12} height={hoverBox.h + 12} />}
              {selectedBoxes.length > 0 && (
                <g className="ink-selection-layer" aria-hidden="true">
                  {selectedBoxes.map(({ id, box }) => (
                    <rect
                      key={id}
                      x={box.x - 6}
                      y={box.y - 6}
                      width={box.w + 12}
                      height={box.h + 12}
                      rx={8}
                      className={spokenId===id?'ink-spotlight':'ink-selected-box'}
                    />
                  ))}
                </g>
              )}
              {annotations}
              <g ref={tip} className="ink-pen-nib" aria-hidden="true" style={{ visibility: 'hidden' }}>
                <ellipse className="nib-shadow" cx="2.5" cy="3" rx="4.5" ry="2" />
                <path className="nib-cone" d="M0 0 L8 -13.5 Q11 -11.5 12.5 -9 Z" />
                <path className="nib-body" d="M8 -13.5 L20.5 -27.5 Q24 -25 25.5 -22 L12.5 -9 Z" />
                <circle className="nib-point" cx="0" cy="0" r="1.95" />
              </g>
            </svg>
          )}
          {hasInk && (
            <svg
              className="ink-gesture-preview"
              width={width || 1}
              height={height || 1}
              viewBox={width && height ? `${minX} ${minY} ${width} ${height}` : undefined}
              style={{ left: minX, top: minY }}
              aria-hidden="true"
            >
              <rect ref={marquee} className="ink-selected-box" />
              <g className="ink-user-annotations">
                <path ref={draftStroke} style={{ color: resolveColor(color), strokeWidth: isShape(tool) ? thickness : undefined }}
                  className={`user-mark is-draft${isShape(tool) ? '' : ' is-ribbon'}${tool==='highlight'?' is-highlight':''}`} />
              </g>
            </svg>
          )}
        </div>
      </div>

      {hasInk && (
        <div className="ink-drawing-hud" ref={hud}>
            <div className={`ink-pen-tools ink-drawing-tools${expanded ? ' is-expanded' : ''}`} role="group" aria-label={zh ? '绘图工具' : 'Drawing tools'}>
              {tools.map(([id, Icon, label]) => {
                const key = brushKey(id);
                if (id === 'text' && !desk.onEditObjects) return null;
                return <button type="button" key={id} className={`ink-pill ink-tool-${id}${id === compactTool ? ' ink-tool-current' : ''}`} title={`${label} (${toolKeys[id]})`} aria-label={label} aria-keyshortcuts={toolKeys[id]}
                  disabled={editingLocked && (id === 'erase' || id === 'text')}
                  aria-expanded={key ? tool === id && paletteOpen === 'tools' : undefined}
                  aria-pressed={tool === id} onClick={() => chooseTool(id)}>
                  <Icon ref={id === 'select' ? pointerIcon : undefined} />
                  {key && id !== 'erase' && (!isShape(id) || brushes[key].color !== 'ink') && <b style={{ background: resolveColor(brushes[key].color) }} />}
                </button>;
              })}
              {desk.onEditObjects && <>
                <button type="button" className="ink-pill" title={zh ? '添加节点' : 'Add node'} aria-label={zh ? '添加节点' : 'Add node'}
                  disabled={editingLocked} onClick={() => { desk.onSelectObjects?.([]); openNode('box'); }}><SquarePlus /></button>
              </>}
              <i />
              <button type="button" className="ink-pill" title={paperLabel} aria-label={paperLabel} aria-expanded={paletteOpen === 'paper'}
                aria-haspopup="dialog" onClick={() => {
                  if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
                  desk.onSelectObjects?.([]);
                  setPaletteOpen(paletteOpen === 'paper' ? false : 'paper');
                }}><PencilRuler /></button>
              <button type="button" className="ink-pill ink-tool-more" title={moreLabel} aria-label={moreLabel} aria-expanded={expanded}
                onClick={() => {
                  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
                  setPaletteOpen(expanded ? false : 'more');
                }}>{expanded ? <ChevronUp /> : <Ellipsis />}</button>
              {(paletteOpen === 'tools' || (!paletteOpen && selectedIds.length > 0 && !editingLocked)) && (
                <div className={`ink-editing${selectionBounds && !editingLocked ? ' has-selection' : ''}`} {...surface}>
                  {paletteOpen === 'tools' && brush && (
                    <div className="ink-swatches">
                      {tool !== 'red' && tool !== 'erase' && (tool === 'highlight' ? markerColors : penColors).map(([c, cn, en]) => {
                        const label = zh ? cn : en;
                        return (
                          <button
                            type="button"
                            key={c}
                            className="ink-pill"
                            aria-pressed={color === c}
                            aria-label={label}
                            title={label}
                            onClick={() => setBrushes(prev => ({ ...prev, [brush]: { ...prev[brush], color: c } }))}
                          >
                            <b style={{ background: resolveColor(c) }} />
                          </button>
                        );
                      })}
                      <label className="ink-stroke-width">
                        <span>{tool === 'erase' ? (zh ? '橡皮' : 'Eraser') : (zh ? '笔宽' : 'Width')}</span>
                        <input type="range" min={1} max={9} value={thickness} onChange={e => {
                          const width = e.target.valueAsNumber;
                          setBrushes(prev => ({ ...prev, [brush]: { ...prev[brush], thickness: width } }));
                        }} />
                        <output>{Math.round(brushSize)} px</output>
                      </label>
                      {tool === 'erase' && !editingLocked && legacyMarks.length > 0 && (
                        <button type="button" className="ink-pill" title={clearMarksLabel} aria-label={clearMarksLabel}
                          onClick={() => setUserMarks(userMarks.filter(m => m.points))}><Trash2 /></button>
                      )}
                    </div>
                  )}
                  {desk.onEditObjects && !editingLocked && selectedNode && (
                    <div>
                      {nodeTools.map(([command, Icon, label, disabled]) => (
                        <button key={command} type="button" className="ink-pill" title={label} aria-label={label}
                          disabled={disabled} onClick={() => openNode(command)}><Icon /></button>
                      ))}
                    </div>
                  )}
                  {!editingLocked && selectedIds.length > 0 && (
                    <div>
                      {selectionBounds && <>
                        <button type="button" className="ink-pill" title={focusLabel} aria-label={focusLabel}
                          onClick={() => controls.current?.focusSelection(selectionBounds)}><ScanSearch /></button>
                        <i aria-hidden="true" />
                      </>}
                      {edits.map(([action, Icon, label]) => (
                        <button
                          type="button"
                          key={action}
                          className="ink-pill"
                          title={label}
                          aria-label={label}
                          disabled={locked && action !== 'lock'}
                          onClick={() => desk.onEditObjects?.({ ids: selectedIds, action })}
                        >
                          <Icon />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          {paletteOpen === 'paper' && desk.onMaterial && (
            <section className="ink-preferences ink-paper-panel" role="dialog" aria-label={paperLabel}>
              <header><strong>{paperLabel}</strong>
                <button type="button" className="ink-pill" title={zh ? '关闭纸笔设置' : 'Close paper settings'}
                  aria-label={zh ? '关闭纸笔设置' : 'Close paper settings'} onClick={() => setPaletteOpen(false)}><X /></button>
              </header>
              <InkMaterials material={material} change={desk.onMaterial} zh={zh} />
            </section>
          )}
          {demo && !paletteOpen && !selectedIds.length && (
            <div className="ink-pen-points">
              <button type="button" className="ink-pill" aria-pressed={steps[0]?.op === 'sketch'} onClick={() => desk.onInkDemo?.()}>{zh ? '机位图' : 'Camera'}</button>
              {[-2, 1, 2].map(x => (
                <button type="button" key={x} className="ink-pill" aria-pressed={x === steps[0]?.tangentAt} onClick={() => desk.onInkDemo?.(x)}>{`x=${x}`}</button>
              ))}
            </div>
          )}
        </div>
      )}

      {floatingStatus && !paletteOpen && <div className="ink-hud-status">{floatingStatus}</div>}

      <div className="ink-hud-right">
        {hasInk && desk.setDrawSpeed && (
          <div className="ink-speed-wrap" ref={speedWrapRef}>
            {speedOpen && (
              <div className="ink-speed-popover" role="dialog" aria-label={zh ? '调整绘制速度' : 'Adjust drawing speed'}>
                <div className="ink-speed-popover-head">
                  <span>{zh ? '绘制速度' : 'Draw speed'}</span>
                  <strong>{formatInkSpeed(drawSpeed)}</strong>
                </div>
                <input
                  type="range"
                  min={MIN_INK_SPEED}
                  max={MAX_INK_SPEED}
                  step={0.1}
                  value={drawSpeed}
                  aria-label={zh ? '绘制速度滑块' : 'Drawing speed slider'}
                  onChange={e => desk.setDrawSpeed?.(e.target.valueAsNumber)}
                />
                <div className="ink-speed-presets">
                  {INK_SPEED_PRESETS.map(preset => (
                    <button
                      type="button"
                      key={preset}
                      aria-pressed={Math.abs(drawSpeed - preset) < 0.05}
                      onClick={() => desk.setDrawSpeed?.(preset)}
                    >
                      {formatInkSpeed(preset)}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="ink-pen-tools">
              <button
                type="button"
                className="ink-pill ink-speed-btn"
                title={zh ? `绘制速度 ${formatInkSpeed(drawSpeed)}（点击实时调整）` : `Drawing speed ${formatInkSpeed(drawSpeed)} (click to adjust live)`}
                aria-label={zh ? '绘制速度' : 'Drawing speed'}
                aria-expanded={speedOpen}
                aria-haspopup="dialog"
                onClick={() => setSpeedOpen(open => !open)}
              >
                <Gauge size={14} />
                <span>{formatInkSpeed(drawSpeed)}</span>
              </button>
            </div>
          </div>
        )}
        <div className="ink-pen-tools ink-zoom-tools">
          <button type="button" className="ink-pill ink-zoom-step" title={minus} aria-label={minus} onClick={() => controls.current?.zoom(0.8)}><Minus /></button>
          <button type="button" className="ink-pill ink-scale" title={fit} aria-label={fit} onClick={() => controls.current?.fit()}><Scan /><small ref={percent}>{Math.round((cursor.camera?.zoom ?? 1) * 100)}%</small></button>
          <button type="button" className="ink-pill ink-zoom-step" title={plus} aria-label={plus} onClick={() => controls.current?.zoom(1.25)}><Plus /></button>
          <button type="button" className="ink-pill" title={follow} aria-label={follow} onClick={() => controls.current?.follow()}><Crosshair /></button>
        </div>
      </div>
    </section>
  );
});
