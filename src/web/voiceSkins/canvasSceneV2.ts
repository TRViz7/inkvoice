import {
  frameWorldHeight,
  type CanvasBrush,
  type CanvasFrame,
  type CanvasLayer,
  type CanvasSceneV2,
  type CanvasStroke,
  type CanvasStyle
} from "../../shared/canvasV2/index.js";
import {
  inkPathBounds,
  parseInkCenterline,
  parseInkPath,
  serializeInkPath,
  type InkPathCommand
} from "../../shared/inkPath.js";
import { drawMapLinks, routeArrowBetween, type InkBounds, type MapLink, type RoutedArrow } from "../../shared/inkLayout.js";
import type { InkColor, VoiceInkOverrides, VoiceInkStep } from "../../shared/voiceInk.js";
import { pressureBrush } from "./inkBrush.js";
import { inkFillSweep } from "./inkFillSweep.js";
import { letter } from "./inkLetters.js";
import { hexLuminance, resolveInkMaterialPalette } from "./inkMaterialPalette.js";
import { compilePlotFn, estimatePlotYRange, plotCurvePaths } from "./inkMath.js";
import { geometrySeed, roughWorldBox, roughWorldEllipse, roughWorldLine, roughWorldPath } from "./inkSketch.js";
import type { Bounds, InkGroup, Mark, MarkRole } from "./inkScene.js";

const rd = (n: number) => Number(n.toFixed(2));
const PLOT_COLORS: InkColor[] = ["blue", "red", "green", "amber"];
const STANDARD_COLORS = resolveInkMaterialPalette().colors;

function fastHash(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function strokeContentSig(stroke: CanvasStroke): string {
  return fastHash(
    `${stroke.d}|${stroke.stroke ?? ""}|${stroke.strokeWidth ?? ""}|${stroke.fill ?? ""}|${stroke.fillOpacity ?? ""}|${stroke.opacity ?? ""}|${stroke.brush ?? ""}|${stroke.clip ?? ""}|${stroke.pressure?.join(",") ?? ""}`
  );
}

/**
 * Split any stroked SVG path into single-`M` subpaths (including normalizing lowercase
 * relative `m` commands to absolute `M`). SVG restarts `stroke-dasharray` / `stroke-dashoffset`
 * at every moveto, so every stroked mark MUST contain at most one subpath for the ink line
 * to strictly follow the pen nib tip.
 */
function splitSubpaths(d: string): string[] {
  const trimmed = d.trim();
  if (!trimmed) return [];
  if (trimmed[0] === "M" && !/[Mm]/.test(trimmed.slice(1))) {
    return [trimmed];
  }
  const commands = parseInkCenterline(trimmed);
  if (!commands) return trimmed.split(/\s*(?=M)/).filter(Boolean);
  const subpaths: string[] = [];
  let current: InkPathCommand[] = [];
  const flush = () => {
    if (current.some((c) => c.command !== "M" && c.command !== "Z")) {
      subpaths.push(serializeInkPath(current));
    }
    current = [];
  };
  for (const cmd of commands) {
    if (cmd.command === "M" && current.length) flush();
    current.push(cmd);
  }
  flush();
  return subpaths.length ? subpaths : [trimmed];
}

function makeStrokedMarks(
  keyPrefix: string,
  d: string,
  template: Omit<Mark, "key" | "path">
): Mark[] {
  const chunks = splitSubpaths(d);
  return chunks.map((chunk, ci) => ({
    ...template,
    key: chunks.length === 1 ? keyPrefix : `${keyPrefix}:${ci}`,
    path: chunk
  }));
}

function defaultBrushForStyle(style: CanvasStyle): CanvasBrush {
  switch (style) {
    case "precision":
      return "pen";
    case "sketch":
      return "pencil";
    case "wash":
      return "wash";
    default:
      return "flat";
  }
}

function toSketchMedium(brush: CanvasBrush): "flat" | "pen" | "pencil" | "wash" {
  if (brush === "pencil" || brush === "chalk") return "pencil";
  if (brush === "wash") return "wash";
  if (brush === "pen" || brush === "fountain" || brush === "marker") return "pen";
  return "flat";
}

function resolveHexForLuma(color: string): string | undefined {
  if (/^#[0-9a-f]{6}$/i.test(color)) return color;
  if (color in STANDARD_COLORS) return STANDARD_COLORS[color as InkColor];
  return undefined;
}

/**
 * Per-layer WeakMap compilation cache — unchanged immutable layers hit in O(1)
 * during live streaming without re-running pressureBrush or inkFillSweep.
 */
const layerMarksCache = new WeakMap<
  CanvasLayer,
  {
    cacheKey: string;
    marks: Mark[];
    partBounds: Map<string, Bounds>;
    lightFillCount: number;
  }
>();

function compileFrameLayer(
  frame: CanvasFrame,
  layer: CanvasLayer,
  worldX: number,
  worldY: number,
  scale: number,
  rotation: number,
  penWeight: number,
  style: CanvasStyle
) {
  const originX = rd(worldX - frame.viewBox[0] * scale);
  const originY = rd(worldY - frame.viewBox[1] * scale);
  const cacheKey = `${originX}|${originY}|${rd(scale)}|${rotation}|${rd(penWeight)}|${style}`;
  const cached = layerMarksCache.get(layer);
  if (cached && cached.cacheKey === cacheKey) {
    return cached;
  }

  const marks: Mark[] = [];
  const partBounds = new Map<string, Bounds>();
  let lightFillCount = 0;
  const fallbackBrush = defaultBrushForStyle(style);
  // Track content signature occurrences so stroke keys are 100% invariant to earlier stroke deletions/insertions!
  const sigOccurrences = new Map<string, number>();

  for (let si = 0; si < layer.strokes.length; si++) {
    const stroke = layer.strokes[si];
    const sig = strokeContentSig(stroke);
    const occ = sigOccurrences.get(sig) ?? 0;
    sigOccurrences.set(sig, occ + 1);
    const baseKey = stroke.id
      ? `v2:${frame.id}:${layer.id}:id:${stroke.id}:${sig}`
      : `v2:${frame.id}:${layer.id}:${sig}#${occ}`;
    const brushKind = stroke.brush ?? fallbackBrush;
    const medium = toSketchMedium(brushKind);
    const useWash = medium === "wash";

    const hasFill = Boolean(stroke.fill && stroke.fill !== "none");
    const hasStroke = Boolean(stroke.stroke && stroke.stroke !== "none" && (stroke.strokeWidth ?? 0) > 0);

    if (hasFill) {
      const fillColor = stroke.fill!;
      const effOpacity = (stroke.opacity ?? 1) * (stroke.fillOpacity ?? 1);
      const hex = resolveHexForLuma(fillColor);
      const luma = hex ? hexLuminance(hex) : null;
      if (luma != null && effOpacity >= 0.45 && luma >= 130) {
        lightFillCount++;
      }

      const sweep = inkFillSweep(stroke.d, scale);
      marks.push({
        key: `${baseKey}:fill`,
        partId: stroke.id,
        medium,
        role: "stroke",
        composed: true,
        wash: true,
        fill: true,
        fillOpacity: stroke.fillOpacity ?? 1,
        opacity: stroke.opacity,
        clip: stroke.clip,
        path: stroke.d,
        x: originX,
        y: originY,
        slant: rotation || undefined,
        width: 0,
        color: fillColor,
        scale,
        sweep,
        duration: stroke.duration ?? sweep?.duration,
        pauseAfter: hasStroke ? undefined : stroke.pauseAfter
      });
    }

    if (hasStroke) {
      const strokeColor = stroke.stroke!;
      const strokeWidth = stroke.strokeWidth ?? 2;
      const chunks = splitSubpaths(stroke.d);

      for (let ci = 0; ci < chunks.length; ci++) {
        const chunk = chunks[ci];
        const mark: Mark = {
          key: `${baseKey}:s${ci}`,
          partId: stroke.id,
          medium,
          profile: stroke.pressure,
          role: "stroke",
          composed: true,
          opacity: stroke.opacity,
          clip: stroke.clip,
          path: chunk,
          x: originX,
          y: originY,
          slant: rotation || undefined,
          width: strokeWidth,
          color: strokeColor,
          scale,
          duration: stroke.duration ? stroke.duration / chunks.length : undefined,
          pauseAfter: ci === chunks.length - 1 ? stroke.pauseAfter : undefined
        };

        // Variable-width organic brush only when requested by brush medium or explicit pressure profile.
        const isClosedSmooth =
          medium === "pen" &&
          !stroke.pressure &&
          chunk.endsWith("Z") &&
          /[CQ]/.test(chunk) &&
          !chunk.slice(1).includes("M");
        const effectiveProfile = stroke.pressure ?? (isClosedSmooth ? [0.84, 0.68, 0.94, 1, 0.78, 0.84] : undefined);

        if (medium === "pencil") {
          mark.brush = pressureBrush(chunk, strokeWidth * penWeight, effectiveProfile, 1 / scale, true);
        } else if (medium === "wash" || stroke.pressure || (medium === "pen" && strokeWidth <= 10)) {
          mark.brush = pressureBrush(chunk, strokeWidth * penWeight, effectiveProfile, 1 / scale, false, useWash);
          if (mark.brush?.load && !mark.duration) {
            const span = mark.brush.getTotalLength() * scale;
            mark.duration = span < 80 ? Math.min(0.55, 0.11 + span * 0.0024) : Math.min(2.8, 0.18 + span * 0.0038);
          }
        }
        marks.push(mark);
      }
    }

    if (stroke.id) {
      const parsed = parseInkPath(stroke.d, -100000, 100000);
      if (parsed) {
        const [l, t, r, b] = inkPathBounds(parsed);
        const wx1 = originX + l * scale;
        const wy1 = originY + t * scale;
        const wx2 = originX + r * scale;
        const wy2 = originY + b * scale;
        const prev = partBounds.get(stroke.id);
        const x1 = Math.min(prev?.x ?? Infinity, wx1);
        const y1 = Math.min(prev?.y ?? Infinity, wy1);
        const x2 = Math.max(prev ? prev.x + prev.w : -Infinity, wx2);
        const y2 = Math.max(prev ? prev.y + prev.h : -Infinity, wy2);
        partBounds.set(stroke.id, { x: rd(x1), y: rd(y1), w: rd(Math.max(4, x2 - x1)), h: rd(Math.max(4, y2 - y1)) });
      }
    }
  }

  for (let li = 0; li < layer.labels.length; li++) {
    const lbl = layer.labels[li];
    const lblScale = lbl.size ? (lbl.size * scale) / 26.5 : Math.max(0.45, Math.min(1.1, 0.62 * Math.sqrt(scale)));
    const advance = Array.from(lbl.text).reduce((sum, ch) => sum + letter(ch).advance * lblScale, 0);
    let lx = originX + lbl.x * scale;
    if (lbl.align === "center") lx -= advance / 2;
    else if (lbl.align === "right") lx -= advance;
    const ly = originY + lbl.y * scale;
    marks.push({
      key: `v2:${frame.id}:${layer.id}:lbl:${lbl.id}:${fastHash(`${lbl.text}|${lbl.x}|${lbl.y}|${lbl.color ?? ""}`)}`,
      partId: lbl.id,
      role: "annotation",
      letter: true,
      text: lbl.text,
      x: rd(lx),
      y: rd(ly),
      advance: rd(advance),
      color: lbl.color ?? "ink",
      width: 0,
      scale: rd(lblScale),
      slant: rotation || undefined
    });
  }

  const entry = { cacheKey, marks, partBounds, lightFillCount };
  layerMarksCache.set(layer, entry);
  return entry;
}

export interface CompiledCanvasSceneV2 {
  groups: InkGroup[];
  squares: Map<string, Bounds>;
  anchors: Map<string, Bounds>;
  resolved: VoiceInkStep[];
  minX: number;
  minY: number;
  width: number;
  height: number;
  /** Frame IDs whose layers contain >=2 bright opaque fills (dark-mode dark-outline preservation). */
  paintedFrameIds: Set<string>;
  /** Maps InkGroup index -> owning frameId for dark-mode outline lookup. */
  frameKeyByGroupIndex: Map<number, string>;
}

/**
 * Compile a declarative `CanvasSceneV2` directly into InkBoard's renderable `InkGroup[]`,
 * with O(changed layers) WeakMap caching, exact aspect ratio preservation, and stable stroke keys.
 */
export function compileSceneV2(
  scene: CanvasSceneV2,
  overrides?: VoiceInkOverrides,
  userAnchors?: Map<string, Bounds>,
  penWeight = 1
): CompiledCanvasSceneV2 {
  const groups: InkGroup[] = [];
  const squares = new Map<string, Bounds>();
  const anchors = new Map<string, Bounds>(userAnchors);
  const resolved: VoiceInkStep[] = [];
  const paintedFrameIds = new Set<string>();
  const frameKeyByGroupIndex = new Map<number, string>();
  const nodeBoundsList: Bounds[] = [];
  const pendingLinks: MapLink[] = [];
  const diagPrefix = scene.resetEpoch ? `v2:r${scene.resetEpoch}:` : "v2:";

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const include = (b: Bounds) => {
    minX = Math.min(minX, b.x - 24);
    minY = Math.min(minY, b.y - 24);
    maxX = Math.max(maxX, b.x + b.w + 24);
    maxY = Math.max(maxY, b.y + b.h + 24);
  };

  const makeDiagramTextMarks = (
    keyPrefix: string,
    text: string,
    x: number,
    y: number,
    limit: number,
    scale: number,
    color: string,
    role: MarkRole
  ): { marks: Mark[]; endY: number; rows: Bounds[] } => {
    const out: Mark[] = [];
    const rows: Bounds[] = [];
    let left = x;
    let curY = y;
    let line = "";
    let lineIdx = 0;

    const flush = () => {
      if (line.trim()) {
        rows.push({ x, y: curY, w: left - x, h: 27 * scale });
        out.push({
          key: `${keyPrefix}:ln${lineIdx++}:${fastHash(line)}`,
          role,
          letter: true,
          text: line,
          x: rd(x),
          y: rd(curY),
          advance: rd(left - x),
          color,
          width: 0,
          scale
        });
      }
      left = x;
      line = "";
    };

    const measureToken = (token: string) => {
      let sum = 0;
      for (const ch of token) sum += letter(ch).advance * scale;
      return sum;
    };

    const tokenizeLine = (raw: string): string[] => {
      const tokens: string[] = [];
      let asciiWord = "";
      for (const ch of raw) {
        if (/[A-Za-z0-9_./+-]/.test(ch)) {
          asciiWord += ch;
        } else {
          if (asciiWord) {
            tokens.push(asciiWord);
            asciiWord = "";
          }
          tokens.push(ch);
        }
      }
      if (asciiWord) tokens.push(asciiWord);
      return tokens;
    };

    const rawLines = text.split("\n");
    for (let rl = 0; rl < rawLines.length; rl++) {
      if (rl > 0) {
        flush();
        curY += 34 * scale;
      }
      for (const token of tokenizeLine(rawLines[rl])) {
        const adv = measureToken(token);
        if (line && left + adv > x + limit + 0.1) {
          flush();
          curY += 34 * scale;
          if (token === " ") continue;
        }
        // Only split inside a single overlong token if it alone exceeds the entire box width.
        if (!line && adv > limit + 0.1 && token.length > 1) {
          for (const ch of token) {
            const chAdv = letter(ch).advance * scale;
            if (line && left + chAdv > x + limit + 0.1) {
              flush();
              curY += 34 * scale;
            }
            line += ch;
            left += chAdv;
          }
          continue;
        }
        if (!line && token === " ") continue;
        line += token;
        left += adv;
      }
    }
    flush();
    return { marks: out, endY: curY + 28 * scale, rows };
  };

  const buildArrowMarks = (
    keyPrefix: string,
    from: Bounds,
    to: Bounds,
    color: string,
    label: string | undefined,
    dashed: boolean | undefined,
    preRouted?: RoutedArrow
  ): { marks: Mark[]; bounds: Bounds } => {
    const routed = preRouted ?? routeArrowBetween({ a: from, b: to, occupied: nodeBoundsList });
    const [ex, ey] = routed.end;
    const [dx, dy] = routed.endDir;
    const angle = Math.atan2(dy, dx);
    const wing = (r: number) => `${rd(ex - 11 * Math.cos(angle + r))} ${rd(ey - 11 * Math.sin(angle + r))}`;
    const headPath = `M${wing(0.5)} L${rd(ex)} ${rd(ey)} L${wing(-0.5)}`;
    const seed = geometrySeed(keyPrefix, [Math.round(routed.start[0]), Math.round(ey)]);
    const marks: Mark[] = [
      ...makeStrokedMarks(`${keyPrefix}:shaft`, roughWorldPath(routed.svgPath, seed, dashed ? 1.2 : 0.7), {
        role: "stroke",
        x: 0,
        y: 0,
        width: 1.9,
        color,
        scale: 1,
        opacity: dashed ? 0.78 : undefined,
        ...(dashed ? { dash: "8 6" } : {})
      }),
      ...makeStrokedMarks(`${keyPrefix}:head`, roughWorldPath(headPath, seed + 7, 0.55), {
        role: "stroke",
        x: 0,
        y: 0,
        width: 1.9,
        color,
        scale: 1
      })
    ];
    let bounds: Bounds = { ...routed.bounds };
    if (label?.trim()) {
      const adv = Array.from(label).reduce((n, c) => n + letter(c).advance * 0.74, 0);
      const lx = routed.mid[0] - adv / 2;
      const ly = routed.mid[1] - 12;
      marks.push(
        {
          key: `${keyPrefix}:halo`,
          role: "annotation",
          halo: true,
          x: rd(lx - 4),
          y: rd(ly - 2),
          w: rd(adv + 8),
          h: 22,
          width: 0,
          color,
          scale: 1
        },
        {
          key: `${keyPrefix}:lbl:${fastHash(label)}`,
          role: "annotation",
          letter: true,
          text: label,
          x: rd(lx),
          y: rd(ly),
          advance: rd(adv),
          color,
          width: 0,
          scale: 0.74
        }
      );
      const minBx = Math.min(bounds.x, lx - 4);
      const minBy = Math.min(bounds.y, ly - 2);
      const maxBx = Math.max(bounds.x + bounds.w, lx + adv + 4);
      const maxBy = Math.max(bounds.y + bounds.h, ly + 22);
      bounds = { x: rd(minBx), y: rd(minBy), w: rd(maxBx - minBx), h: rd(maxBy - minBy) };
    }
    return { marks, bounds };
  };

  // 1. Compile top-level ordered frames, diagram nodes, and math plots
  const seenIds = new Set<string>();
  const topIds = [
    ...scene.order,
    ...Object.keys(scene.frames),
    ...Object.keys(scene.nodes),
    ...Object.keys(scene.plots)
  ];

  for (const id of topIds) {
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const frame = scene.frames[id];
    if (frame) {
      const ov = overrides?.[frame.id];
      const worldX = rd(frame.world.x + (ov?.dx ?? 0));
      const worldY = rd(frame.world.y + (ov?.dy ?? 0));
      const worldW = frame.world.width;
      const worldH = frameWorldHeight(frame);
      const scale = worldW / Math.max(1, frame.viewBox[2]);
      const rotation = frame.world.rotation ?? 0;
      const frameBox: Bounds = { x: worldX, y: worldY, w: worldW, h: worldH };

      squares.set(frame.id, frameBox);
      anchors.set(frame.id, frameBox);
      nodeBoundsList.push(frameBox);
      include(frameBox);

      let frameLightFills = 0;

      for (let li = 0; li < frame.layerOrder.length; li++) {
        const lid = frame.layerOrder[li];
        const layer = frame.layers[lid];
        if (!layer) continue;
        const compiled = compileFrameLayer(
          frame,
          layer,
          worldX,
          worldY,
          scale,
          rotation,
          penWeight,
          scene.style
        );
        frameLightFills += compiled.lightFillCount;
        for (const [partId, pBox] of compiled.partBounds) {
          const prev = anchors.get(partId);
          if (prev) {
            const x1 = Math.min(prev.x, pBox.x);
            const y1 = Math.min(prev.y, pBox.y);
            const x2 = Math.max(prev.x + prev.w, pBox.x + pBox.w);
            const y2 = Math.max(prev.y + prev.h, pBox.y + pBox.h);
            anchors.set(partId, { x: rd(x1), y: rd(y1), w: rd(x2 - x1), h: rd(y2 - y1) });
          } else {
            anchors.set(partId, pBox);
          }
        }

        const groupIdx = groups.length;
        frameKeyByGroupIndex.set(groupIdx, frame.id);
        groups.push({
          objectId: li === 0 ? frame.id : `${frame.id}:${layer.id}`,
          op: li === 0 ? "sketch" : "add",
          marks: compiled.marks,
          say: layer.say,
          bounds: frameBox
        });
        resolved.push({
          id: li === 0 ? frame.id : `${frame.id}:${layer.id}`,
          op: li === 0 ? "sketch" : "add",
          ...(li === 0 ? { viewBox: [frame.viewBox[2], frame.viewBox[3]] as [number, number] } : { to: frame.id }),
          ...(li === 0 && frame.title ? { label: frame.title } : {})
        });
      }

      if (frameLightFills >= 2) {
        paintedFrameIds.add(frame.id);
      }
      continue;
    }

    const node = scene.nodes[id];
    if (node) {
      const ov = overrides?.[node.id];
      const pad = node.kind === "box" ? 14 : 6;
      const w = node.world?.width ?? (node.detail ? 310 : Math.min(280, Math.max(130, node.label.length * 14 + 32)));
      const x = rd((node.world?.x ?? 28) + (ov?.dx ?? 0));
      const y = rd((node.world?.y ?? 28) + (ov?.dy ?? 0));
      const color = node.color ?? "ink";
      const marks: Mark[] = [];

      const titleText = makeDiagramTextMarks(
        `${diagPrefix}node:${node.id}:t`,
        node.label,
        x + pad,
        y + pad,
        w - pad * 2,
        1,
        color,
        "node"
      );
      let endY = titleText.endY;
      marks.push(...titleText.marks);

      if (node.detail) {
        const splitY = endY + 5;
        const seed = geometrySeed(`v2-node-${node.id}`, [Math.round(x), Math.round(y)]);
        marks.push(
          ...makeStrokedMarks(
            `${diagPrefix}node:${node.id}:sep`,
            roughWorldLine(x + pad, splitY, x + w - pad, splitY, seed, 0.55),
            {
              role: "annotation",
              x: 0,
              y: 0,
              width: 1.1,
              color: "muted",
              scale: 1
            }
          )
        );
        const detailText = makeDiagramTextMarks(
          `${diagPrefix}node:${node.id}:d`,
          node.detail,
          x + pad,
          splitY + 9,
          w - pad * 2,
          0.76,
          "muted",
          "annotation"
        );
        marks.push(...detailText.marks);
        endY = detailText.endY;
      }

      const h = Math.max(node.world?.height ?? 46, rd(endY - y + pad));
      const box: Bounds = { x, y, w, h };

      if (node.kind === "box") {
        const seed = geometrySeed(`v2-box-${node.id}`, [Math.round(x), Math.round(y), Math.round(w), Math.round(h)]);
        marks.unshift(
          ...makeStrokedMarks(`${diagPrefix}node:${node.id}:box`, roughWorldBox(x, y, w, h, seed).outline, {
            role: "node",
            x: 0,
            y: 0,
            width: 1.85,
            color,
            scale: 1
          })
        );
      } else if (node.kind === "callout" && node.targetId && anchors.has(node.targetId)) {
        const target = anchors.get(node.targetId)!;
        const sx = x + w / 2;
        const sy = y + h / 2;
        const tx = target.x + target.w / 2;
        const ty = target.y + target.h / 2;
        const mx = (sx + tx) / 2;
        const my = Math.min(sy, ty) - 24;
        marks.unshift(
          ...makeStrokedMarks(
            `${diagPrefix}node:${node.id}:leader`,
            `M${rd(sx)} ${rd(sy)} Q${rd(mx)} ${rd(my)} ${rd(tx)} ${rd(ty)}`,
            {
              role: "annotation",
              x: 0,
              y: 0,
              width: 1.4,
              color: node.color ?? "amber",
              scale: 1
            }
          )
        );
      }

      anchors.set(node.id, box);
      nodeBoundsList.push(box);
      include(box);

      const groupIdx = groups.length;
      groups.push({
        objectId: node.id,
        op: node.kind === "box" ? "box" : node.kind === "callout" ? "callout" : "write",
        marks,
        bounds: box
      });
      resolved.push({
        id: node.id,
        op: node.kind === "box" ? "box" : node.kind === "callout" ? "callout" : "write",
        label: node.label,
        ...(node.detail ? { detail: node.detail } : {}),
        ...(node.parentId ? { from: node.parentId } : {})
      });

      if (node.parentId && anchors.has(node.parentId)) {
        const parentBox = anchors.get(node.parentId)!;
        const hasExplicitEdge = Object.values(scene.edges).some((e) => e.from === node.parentId && e.to === node.id);
        if (!hasExplicitEdge) {
          pendingLinks.push({
            a: parentBox,
            b: box,
            explicit: false,
            draw: (route) => {
              const built = buildArrowMarks(`${diagPrefix}plink:${node.parentId}->${node.id}`, parentBox, box, "ink", undefined, false, route);
              groups[groupIdx].marks = [...built.marks, ...groups[groupIdx].marks];
              include(built.bounds);
            }
          });
        }
      }
      continue;
    }

    const plot = scene.plots[id];
    if (plot) {
      const ov = overrides?.[plot.id];
      const plotX = rd((plot.world?.x ?? 28) + (ov?.dx ?? 0));
      const plotY = rd((plot.world?.y ?? 28) + (ov?.dy ?? 0));
      const plotW = plot.world?.width ?? 480;
      const plotH = plot.world?.height ?? 240;
      const marks: Mark[] = [];
      const primary = compilePlotFn(plot.fn);
      const extraFns = (plot.fns ?? []).map((f) => compilePlotFn(f)).filter((c) => !c.unsupported);
      const color = plot.color ?? "blue";
      const seed = geometrySeed(`v2-plot-${plot.id}`, [Math.round(plotX), Math.round(plotY)]);

      if (!primary.unsupported) {
        const [xMin, xMax] = plot.domain ?? primary.suggestedDomain;
        const allCompiled = [primary, ...extraFns];
        let minVal = Infinity;
        let maxVal = -Infinity;
        let clipAbsY = 8;
        for (const compiled of allCompiled) {
          const r = estimatePlotYRange(compiled, xMin, xMax);
          minVal = Math.min(minVal, r.minVal);
          maxVal = Math.max(maxVal, r.maxVal);
          clipAbsY = Math.max(clipAbsY, r.clipAbsY);
        }
        const spanY = Math.max(1e-3, maxVal - minVal);
        const spanX = Math.max(1e-3, xMax - xMin);
        const axisLeft = plotX + 20;
        const axisW = Math.max(180, plotW - 200);
        const plotTop = plotY + 20;
        const innerH = Math.max(120, plotH - 46);
        const mapX = (xv: number) => axisLeft + ((xv - xMin) / spanX) * axisW;
        const mapY = (yv: number) => plotTop + innerH - ((yv - minVal) / spanY) * innerH;
        const zeroY = Math.min(plotTop + innerH + 6, Math.max(plotTop - 6, mapY(0)));
        const zeroX = Math.min(axisLeft + axisW - 8, Math.max(axisLeft + 8, mapX(0)));

        marks.push(
          ...makeStrokedMarks(
            `${diagPrefix}plot:${plot.id}:x`,
            roughWorldLine(axisLeft - 4, zeroY, axisLeft + axisW + 8, zeroY, seed + 1, 0.8),
            {
              role: "stroke",
              x: 0,
              y: 0,
              width: 1.75,
              color: "ink",
              scale: 1
            }
          ),
          ...makeStrokedMarks(
            `${diagPrefix}plot:${plot.id}:y`,
            roughWorldLine(zeroX, plotTop + innerH + 10, zeroX, plotTop - 12, seed + 2, 0.8),
            {
              role: "stroke",
              x: 0,
              y: 0,
              width: 1.75,
              color: "ink",
              scale: 1
            }
          )
        );

        for (let fi = 0; fi < allCompiled.length; fi++) {
          const compiled = allCompiled[fi];
          const curveColor = fi === 0 ? color : PLOT_COLORS[fi % PLOT_COLORS.length];
          const curves = plotCurvePaths(compiled, xMin, xMax, mapX, mapY, clipAbsY, 0.45);
          for (let ci = 0; ci < curves.length; ci++) {
            marks.push(
              ...makeStrokedMarks(`${diagPrefix}plot:${plot.id}:fn${fi}_${ci}`, curves[ci], {
                role: "curve",
                x: 0,
                y: 0,
                width: 2.25,
                color: curveColor,
                scale: 1
              })
            );
          }
          marks.push({
            key: `${diagPrefix}plot:${plot.id}:lbl${fi}`,
            role: "formula",
            letter: true,
            text: compiled.label,
            x: rd(axisLeft + axisW + 18),
            y: rd(plotY + 18 + fi * 34),
            width: 0,
            color: curveColor,
            scale: 0.84
          });
        }
      }

      const box: Bounds = { x: plotX, y: plotY, w: plotW, h: plotH };
      anchors.set(plot.id, box);
      nodeBoundsList.push(box);
      include(box);
      groups.push({ objectId: plot.id, op: "plot", marks, bounds: box });
      resolved.push({ id: plot.id, op: "plot", fn: plot.fn, label: plot.label });
    }
  }

  // 2. Compile explicit edges
  for (const edge of Object.values(scene.edges)) {
    const from = anchors.get(edge.from);
    const to = anchors.get(edge.to);
    if (!from || !to) continue;
    const groupIdx = groups.length;
    groups.push({ objectId: edge.id, op: "arrow", marks: [], bounds: from });
    resolved.push({ id: edge.id, op: "arrow", from: edge.from, to: edge.to, label: edge.label });
    pendingLinks.push({
      a: from,
      b: to,
      explicit: true,
      draw: (route) => {
        const built = buildArrowMarks(
          `${diagPrefix}edge:${edge.id}`,
          from,
          to,
          edge.color ?? "ink",
          edge.label,
          edge.dashed,
          route
        );
        groups[groupIdx].marks = built.marks;
        groups[groupIdx].bounds = built.bounds;
        anchors.set(edge.id, built.bounds);
        include(built.bounds);
      }
    });
  }

  // Precompute boundary group envelopes so long-range edges detouring around
  // external groups clear the group border and title label.
  const precomputedGroups: Array<{ grp: (typeof scene.groups)[string]; box: Bounds }> = [];
  for (const grp of Object.values(scene.groups)) {
    const memberBoxes = grp.members.map((m) => anchors.get(m)).filter((b): b is Bounds => Boolean(b));
    if (!memberBoxes.length) continue;
    const gx1 = Math.min(...memberBoxes.map((b) => b.x)) - 24;
    const gy1 = Math.min(...memberBoxes.map((b) => b.y)) - 40;
    const gx2 = Math.max(...memberBoxes.map((b) => b.x + b.w)) + 24;
    const gy2 = Math.max(...memberBoxes.map((b) => b.y + b.h)) + 22;
    precomputedGroups.push({
      grp,
      box: { x: rd(gx1), y: rd(gy1), w: rd(gx2 - gx1), h: rd(gy2 - gy1) }
    });
  }

  if (pendingLinks.length) {
    drawMapLinks(pendingLinks, [...nodeBoundsList, ...precomputedGroups.map((g) => g.box)]);
  }

  // 3. Compile boundary groups
  for (const { grp, box } of precomputedGroups) {
    const seed = geometrySeed(`v2-grp-${grp.id}`, [Math.round(box.x), Math.round(box.y)]);
    const marks: Mark[] = makeStrokedMarks(
      `${diagPrefix}grp:${grp.id}:box`,
      roughWorldBox(box.x, box.y, box.w, box.h, seed).outline,
      {
        role: "node",
        x: 0,
        y: 0,
        width: 1.4,
        color: grp.color ?? "muted",
        opacity: 0.72,
        dash: "8 6",
        scale: 1
      }
    );
    if (grp.label) {
      marks.push({
        key: `${diagPrefix}grp:${grp.id}:lbl:${fastHash(grp.label)}`,
        role: "annotation",
        letter: true,
        text: grp.label,
        x: rd(box.x + 12),
        y: rd(box.y + 6),
        width: 0,
        color: grp.color ?? "muted",
        scale: 0.78
      });
    }
    anchors.set(grp.id, box);
    include(box);
    groups.push({ objectId: grp.id, op: "group", marks, bounds: box });
    resolved.push({ id: grp.id, op: "group", label: grp.label, members: grp.members });
  }

  // 4. Compile emphasis marks
  for (const emp of Object.values(scene.emphases)) {
    const target = anchors.get(emp.targetId);
    if (!target) continue;
    const seed = geometrySeed(`v2-emp-${emp.id}`, [Math.round(target.x), Math.round(target.y)]);
    const color = emp.color ?? "red";
    const path =
      emp.kind === "circle"
        ? roughWorldEllipse(target.x + target.w / 2, target.y + target.h / 2, target.w + 24, target.h + 22, seed)
        : emp.kind === "underline"
          ? roughWorldLine(target.x - 2, target.y + target.h + 5, target.x + target.w + 3, target.y + target.h + 4, seed, 1.2)
          : roughWorldLine(target.x - 4, target.y + target.h / 2 + 1, target.x + target.w + 4, target.y + target.h / 2 - 1, seed, 1.2);
    const marks: Mark[] = makeStrokedMarks(`${diagPrefix}emp:${emp.id}`, path, {
      role: "emphasis",
      x: 0,
      y: 0,
      width: 2.2,
      color,
      scale: 1
    });
    groups.push({ objectId: emp.id, op: emp.kind, marks, target, bounds: target });
    resolved.push({ id: emp.id, op: emp.kind, to: emp.targetId });
  }

  if (!Number.isFinite(minX)) {
    return {
      groups,
      squares,
      anchors,
      resolved,
      minX: 0,
      minY: 0,
      width: 0,
      height: 0,
      paintedFrameIds,
      frameKeyByGroupIndex
    };
  }

  return {
    groups,
    squares,
    anchors,
    resolved,
    minX: rd(minX),
    minY: rd(minY),
    width: rd(Math.max(32, maxX - minX)),
    height: rd(Math.max(32, maxY - minY)),
    paintedFrameIds,
    frameKeyByGroupIndex
  };
}
