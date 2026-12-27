import type { PlacementSide } from "../inkLayout.js";
import { parseInkPath, serializeInkPath } from "../inkPath.js";
import {
  CANVAS_BRUSHES,
  CANVAS_SEMANTIC_COLORS,
  CANVAS_STYLES,
  CANVAS_VIEWBOX_MAX,
  CANVAS_VIEWBOX_MIN,
  MAX_DIAGRAM_ITEMS_PER_CALL,
  MAX_FRAMES_PER_SCENE,
  MAX_LABELS_PER_CALL,
  MAX_LAYERS_PER_FRAME,
  MAX_STROKES_PER_CALL,
  type CanvasBoardOp,
  type CanvasBrush,
  type CanvasColor,
  type CanvasDiagramOp,
  type CanvasDrawOp,
  type CanvasEditOp,
  type CanvasFrameLabel,
  type CanvasSceneV2,
  type CanvasStroke,
  type CanvasStrokeReplacement,
  type CanvasStyle,
  type CanvasValidationResult,
  type DiagramEdge,
  type DiagramEmphasis,
  type DiagramGroup,
  type DiagramNode,
  type MathPlot
} from "./types.js";

const NAMED_HEX_COLORS: Record<string, `#${string}`> = {
  black: "#1a1a1a",
  white: "#ffffff",
  gray: "#7a7a7a",
  grey: "#7a7a7a",
  silver: "#c0c0c0",
  orange: "#e67e22",
  yellow: "#f1c40f",
  gold: "#d4a017",
  purple: "#8e44ad",
  violet: "#7c3aed",
  cyan: "#00bcd4",
  teal: "#0d9488",
  pink: "#e84393",
  magenta: "#d946ef",
  brown: "#8b5a2b",
  navy: "#1e3a5f",
  crimson: "#dc2626",
  coral: "#f97316",
  beige: "#e8dcc8",
  cream: "#f5efe0",
  ivory: "#f8f4e8",
  sky: "#38bdf8",
  lime: "#65a30d",
  olive: "#6b705c"
};

const PLACEMENT_SIDES: readonly PlacementSide[] = ["left", "right", "above", "below", "beside"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function sanitizeId(raw: unknown, maxLen = 64): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  if (Object.hasOwn(Object.prototype, trimmed) || trimmed === "__proto__" || trimmed === "constructor" || trimmed === "prototype") {
    return undefined;
  }
  return trimmed;
}

export function normalizeStyleV2(raw: unknown): CanvasStyle | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase();
  if (key === "free") return "ink";
  if ((CANVAS_STYLES as readonly string[]).includes(key)) return key as CanvasStyle;
  return undefined;
}

export function normalizeBrushV2(raw: unknown): CanvasBrush | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase();
  if (key === "none") return "flat";
  if ((CANVAS_BRUSHES as readonly string[]).includes(key)) return key as CanvasBrush;
  return undefined;
}

export function normalizeColorV2(raw: unknown): CanvasColor | "none" | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "transparent") return "none";
  if ((CANVAS_SEMANTIC_COLORS as readonly string[]).includes(lower)) return lower as CanvasColor;
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return lower as `#${string}`;
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    const [, r, g, b] = lower;
    return `#${r}${r}${g}${g}${b}${b}` as `#${string}`;
  }
  if (/^#[0-9a-f]{8}$/i.test(trimmed)) {
    return lower.slice(0, 7) as `#${string}`;
  }
  if (Object.hasOwn(NAMED_HEX_COLORS, lower)) return NAMED_HEX_COLORS[lower];
  return undefined;
}

export function normalizeSideV2(raw: unknown): PlacementSide | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "top") return "above";
  if (lower === "bottom") return "below";
  if ((PLACEMENT_SIDES as readonly string[]).includes(lower)) return lower as PlacementSide;
  return undefined;
}

export function normalizeViewBoxV2(raw: unknown): [number, number, number, number] | undefined {
  let values: number[] | undefined;
  if (Array.isArray(raw)) {
    if (raw.every((v) => typeof v === "number" && Number.isFinite(v))) {
      values = raw as number[];
    }
  } else if (typeof raw === "string") {
    const nums = raw.trim().split(/[\s,]+/).map(Number);
    if (nums.every((n) => Number.isFinite(n))) values = nums;
  } else if (isRecord(raw)) {
    const w = typeof raw.width === "number" ? raw.width : typeof raw.w === "number" ? raw.w : undefined;
    const h = typeof raw.height === "number" ? raw.height : typeof raw.h === "number" ? raw.h : undefined;
    const x = typeof raw.x === "number" ? raw.x : typeof raw.minX === "number" ? raw.minX : 0;
    const y = typeof raw.y === "number" ? raw.y : typeof raw.minY === "number" ? raw.minY : 0;
    if (w !== undefined && h !== undefined) values = [x, y, w, h];
  }

  if (!values) return undefined;
  let minX = 0;
  let minY = 0;
  let w = 0;
  let h = 0;
  if (values.length === 2) {
    [w, h] = values;
  } else if (values.length === 4) {
    [minX, minY, w, h] = values;
  } else {
    return undefined;
  }

  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    Math.abs(minX) > CANVAS_VIEWBOX_MAX ||
    Math.abs(minY) > CANVAS_VIEWBOX_MAX ||
    w < CANVAS_VIEWBOX_MIN ||
    w > CANVAS_VIEWBOX_MAX ||
    h < CANVAS_VIEWBOX_MIN ||
    h > CANVAS_VIEWBOX_MAX
  ) {
    return undefined;
  }
  return [Number(minX.toFixed(2)), Number(minY.toFixed(2)), Number(w.toFixed(2)), Number(h.toFixed(2))];
}

function bounded(raw: unknown, min: number, max: number): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.min(max, Math.max(min, raw)) : undefined;
}

function normalizePressure(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 12) return undefined;
  if (!raw.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1)) return undefined;
  return raw.map((n) => Number(n.toFixed(3)));
}

function viewBoxCoordBounds(vb: [number, number, number, number]): [number, number] {
  const padX = Math.max(120, vb[2] * 0.5);
  const padY = Math.max(120, vb[3] * 0.5);
  const min = Math.min(vb[0] - padX, vb[1] - padY);
  const max = Math.max(vb[0] + vb[2] + padX, vb[1] + vb[3] + padY);
  return [min, max];
}

function defaultStrokeWidthForViewBox(vb: [number, number, number, number]): number {
  const maxSide = Math.max(vb[2], vb[3]);
  return Number(Math.max(1, Math.min(6, maxSide * 0.0045)).toFixed(2));
}

function normalizeCompactTuple(raw: unknown[]): Record<string, unknown> | undefined {
  if (raw.length === 0 || typeof raw[0] !== "string") return undefined;
  const d = raw[0];
  // Auto-detect V1 compact tuple [path, widthNumber, opacity?, pressureProfile?, color?, id?, clip?, brush?]
  if (typeof raw[1] === "number") {
    const width = raw[1];
    const color = raw[4];
    if (width === 0) {
      return {
        d,
        fill: color ?? "ink",
        stroke: "none",
        strokeWidth: 0,
        opacity: raw[2],
        pressure: raw[3],
        id: raw[5],
        clip: raw[6],
        brush: raw[7]
      };
    }
    return {
      d,
      stroke: color ?? "ink",
      strokeWidth: width,
      opacity: raw[2],
      pressure: raw[3],
      id: raw[5],
      clip: raw[6],
      brush: raw[7]
    };
  }
  // V2 compact tuple: [d, stroke?, strokeWidth?, fill?, opacity?, pressure?, brush?, id?, clip?]
  return {
    d,
    stroke: raw[1],
    strokeWidth: raw[2],
    fill: raw[3],
    opacity: raw[4],
    pressure: raw[5],
    brush: raw[6],
    id: raw[7],
    clip: raw[8]
  };
}

export function normalizeStrokeV2(
  raw: unknown,
  viewBox: [number, number, number, number]
): { stroke?: CanvasStroke; warning?: string } {
  let obj: Record<string, unknown> | undefined;
  if (typeof raw === "string") {
    obj = { d: raw };
  } else if (Array.isArray(raw)) {
    obj = normalizeCompactTuple(raw);
  } else if (isRecord(raw)) {
    obj = raw;
  }
  if (!obj) return { warning: "unsupported stroke entry" };

  const rawPath = typeof obj.d === "string" ? obj.d : typeof obj.path === "string" ? obj.path : undefined;
  if (!rawPath || !rawPath.trim()) return { warning: "missing SVG path 'd'" };

  const [minCoord, maxCoord] = viewBoxCoordBounds(viewBox);
  const parsed = parseInkPath(rawPath, minCoord, maxCoord);
  if (!parsed) return { warning: "invalid or out-of-bounds SVG path" };
  const normalizedD = serializeInkPath(parsed);

  let clip: string | undefined;
  if (typeof obj.clip === "string" && obj.clip.trim()) {
    const clipParsed = parseInkPath(obj.clip, minCoord, maxCoord);
    if (clipParsed && clipParsed.some((c) => c.command === "Z")) {
      clip = serializeInkPath(clipParsed);
    }
  }

  const rawStrokeColor = normalizeColorV2(obj.stroke ?? obj.color);
  const rawFill = obj.fill === true ? (rawStrokeColor && rawStrokeColor !== "none" ? rawStrokeColor : "ink") : normalizeColorV2(obj.fill);
  const rawWidth = bounded(obj.strokeWidth ?? obj.width, 0, Math.max(64, Math.max(viewBox[2], viewBox[3]) * 0.2));

  let stroke: CanvasColor | "none" | undefined = rawStrokeColor;
  let fill: CanvasColor | "none" | undefined = rawFill;
  let strokeWidth: number | undefined = rawWidth;

  // Backward-friendly handling when model writes { d, color: "#...", width: 0 } expecting a fill.
  if (strokeWidth === 0 && (!fill || fill === "none")) {
    if (stroke && stroke !== "none") {
      fill = stroke;
      stroke = "none";
    }
  }

  // If explicit fill is set and stroke is omitted, keep pure fill (no accidental thick outline).
  if (fill && fill !== "none") {
    if (stroke === undefined) {
      stroke = "none";
      strokeWidth = 0;
    } else if (stroke !== "none" && strokeWidth === undefined) {
      strokeWidth = defaultStrokeWidthForViewBox(viewBox);
    }
  } else {
    // Stroke-only path
    if (!stroke || stroke === "none") stroke = "ink";
    if (strokeWidth === undefined || strokeWidth === 0) {
      strokeWidth = defaultStrokeWidthForViewBox(viewBox);
    }
    if (fill === "none") fill = undefined;
  }

  const fillOpacity = bounded(obj.fillOpacity, 0, 1);
  const opacity = bounded(obj.opacity, 0.02, 1);
  const brush = normalizeBrushV2(obj.brush);
  const pressure = normalizePressure(obj.pressure ?? obj.pressureProfile);
  const duration = bounded(obj.duration, 0.08, 8);
  const pauseAfter = bounded(obj.pauseAfter, 0, 2);
  const id = sanitizeId(obj.id, 64);

  return {
    stroke: {
      ...(id ? { id } : {}),
      d: normalizedD,
      ...(stroke ? { stroke } : {}),
      ...(strokeWidth !== undefined ? { strokeWidth } : {}),
      ...(fill ? { fill } : {}),
      ...(fillOpacity !== undefined ? { fillOpacity } : {}),
      ...(opacity !== undefined ? { opacity } : {}),
      ...(brush ? { brush } : {}),
      ...(pressure ? { pressure } : {}),
      ...(clip ? { clip } : {}),
      ...(duration !== undefined ? { duration } : {}),
      ...(pauseAfter !== undefined ? { pauseAfter } : {})
    }
  };
}

function normalizeLabelV2(
  raw: unknown,
  viewBox: [number, number, number, number],
  fallbackIndex: number
): { label?: CanvasFrameLabel; warning?: string } {
  if (!isRecord(raw)) return { warning: "label entry must be an object" };
  const text = typeof raw.text === "string" ? raw.text.trim() : typeof raw.label === "string" ? raw.label.trim() : "";
  if (!text) return { warning: "label missing text" };

  let x = typeof raw.x === "number" && Number.isFinite(raw.x) ? raw.x : undefined;
  let y = typeof raw.y === "number" && Number.isFinite(raw.y) ? raw.y : undefined;
  if ((x === undefined || y === undefined) && Array.isArray(raw.at) && raw.at.length === 2) {
    if (typeof raw.at[0] === "number" && Number.isFinite(raw.at[0])) x = raw.at[0];
    if (typeof raw.at[1] === "number" && Number.isFinite(raw.at[1])) y = raw.at[1];
  }
  if (x === undefined || y === undefined) return { warning: `label "${text.slice(0, 16)}" missing x/y coordinates` };

  const [minCoord, maxCoord] = viewBoxCoordBounds(viewBox);
  if (x < minCoord || x > maxCoord || y < minCoord || y > maxCoord) {
    return { warning: `label "${text.slice(0, 16)}" coordinates (${x},${y}) outside viewBox` };
  }

  const color = normalizeColorV2(raw.color);
  const align = raw.align === "center" || raw.align === "right" ? raw.align : "left";
  const size = bounded(raw.size, 6, Math.max(120, viewBox[3] * 0.25));
  const id = sanitizeId(raw.id, 64) ?? `lbl-${fallbackIndex}`;

  return {
    label: {
      id,
      text: text.slice(0, 160),
      x: Number(x.toFixed(2)),
      y: Number(y.toFixed(2)),
      ...(size !== undefined ? { size: Number(size.toFixed(2)) } : {}),
      ...(color && color !== "none" ? { color } : {}),
      ...(align !== "left" ? { align } : {})
    }
  };
}

export interface ValidateDrawOptions {
  /** Allow 0 strokes/labels during streaming preview before the first complete stroke arrives. */
  allowEmpty?: boolean;
}

/**
 * Single unified validator for `canvas_draw` — executed identically during
 * streaming preview and authoritative commit.
 */
export function validateDrawOp(
  scene: CanvasSceneV2,
  rawInput: unknown,
  options: ValidateDrawOptions = {}
): CanvasValidationResult<CanvasDrawOp> {
  const warnings: string[] = [];
  if (!isRecord(rawInput)) {
    return { ok: false, code: "INVALID_INPUT", error: "canvas_draw requires an object argument.", warnings };
  }

  const frameId = sanitizeId(rawInput.frameId ?? rawInput.frame ?? rawInput.id);
  if (!frameId) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      error: "frameId is required (non-empty string identifier, e.g. 'main' or 'astronaut').",
      warnings
    };
  }

  const existingFrame = scene.frames[frameId];
  const parsedViewBox = rawInput.viewBox !== undefined ? normalizeViewBoxV2(rawInput.viewBox) : undefined;

  if (!existingFrame) {
    if (!parsedViewBox) {
      const available = Object.keys(scene.frames);
      const hint = available.length
        ? `Available frames: [${available.join(", ")}]. Pass an existing frameId to add/replace a layer, or pass viewBox:[0,0,w,h] to create a new frame.`
        : `No frames exist on this board yet. Pass viewBox:[0,0,w,h] (e.g. [0,0,480,640]) to create frame "${frameId}".`;
      return {
        ok: false,
        code: "FRAME_NOT_FOUND",
        error: `Frame "${frameId}" does not exist. ${hint}`,
        warnings
      };
    }
    if (Object.keys(scene.frames).length >= MAX_FRAMES_PER_SCENE) {
      return {
        ok: false,
        code: "LIMIT_EXCEEDED",
        error: `Maximum ${MAX_FRAMES_PER_SCENE} frames per page reached. Clear or start a new page.`,
        warnings
      };
    }
  } else {
    if (scene.locks[frameId]) {
      return {
        ok: false,
        code: "TARGET_LOCKED",
        error: `Frame "${frameId}" is locked by the user and cannot be modified.`,
        warnings
      };
    }
    if (rawInput.placeBeside !== undefined) {
      warnings.push(`Ignored placeBeside on existing frame "${frameId}"; use canvas_edit to move an existing frame.`);
    }
  }

  const layerId = sanitizeId(rawInput.layerId ?? rawInput.layer) ?? (!existingFrame ? "base" : undefined);
  if (!layerId) {
    const existingLayers = Object.keys(existingFrame?.layers ?? {});
    return {
      ok: false,
      code: "INVALID_INPUT",
      error: `layerId is required when updating existing frame "${frameId}". Existing layers: [${existingLayers.join(", ") || "none"}].`,
      warnings
    };
  }

  if (scene.locks[layerId] || scene.locks[`${frameId}:${layerId}`]) {
    return {
      ok: false,
      code: "TARGET_LOCKED",
      error: `Layer "${layerId}" in frame "${frameId}" is locked by the user.`,
      warnings
    };
  }

  if (
    existingFrame &&
    !existingFrame.layers[layerId] &&
    existingFrame.layerOrder.length >= MAX_LAYERS_PER_FRAME
  ) {
    return {
      ok: false,
      code: "LIMIT_EXCEEDED",
      error: `Frame "${frameId}" already has ${MAX_LAYERS_PER_FRAME} layers. Replace an existing layerId instead.`,
      warnings
    };
  }

  const viewBox = existingFrame ? existingFrame.viewBox : parsedViewBox!;
  const mode: "replace" | "append" = rawInput.mode === "append" ? "append" : "replace";

  const rawStrokes = Array.isArray(rawInput.strokes) ? rawInput.strokes : [];
  const strokes: CanvasStroke[] = [];
  const strokeCap = Math.min(rawStrokes.length, MAX_STROKES_PER_CALL);
  if (rawStrokes.length > MAX_STROKES_PER_CALL) {
    warnings.push(`Truncated strokes from ${rawStrokes.length} to ${MAX_STROKES_PER_CALL} for this call.`);
  }
  for (let i = 0; i < strokeCap; i++) {
    const res = normalizeStrokeV2(rawStrokes[i], viewBox);
    if (res.stroke) strokes.push(res.stroke);
    else if (res.warning) warnings.push(`stroke[${i}]: ${res.warning}, skipped`);
  }

  const rawLabels = Array.isArray(rawInput.labels) ? rawInput.labels : [];
  const labels: CanvasFrameLabel[] = [];
  const labelCap = Math.min(rawLabels.length, MAX_LABELS_PER_CALL);
  if (rawLabels.length > MAX_LABELS_PER_CALL) {
    warnings.push(`Truncated labels from ${rawLabels.length} to ${MAX_LABELS_PER_CALL} for this call.`);
  }
  for (let i = 0; i < labelCap; i++) {
    const res = normalizeLabelV2(rawLabels[i], viewBox, i);
    if (res.label) labels.push(res.label);
    else if (res.warning) warnings.push(`label[${i}]: ${res.warning}, skipped`);
  }

  if (!options.allowEmpty && strokes.length === 0 && labels.length === 0) {
    return {
      ok: false,
      code: "EMPTY_DRAW",
      error:
        warnings.length > 0
          ? `No valid strokes or labels accepted (${warnings.slice(0, 3).join("; ")}).`
          : "Provide at least one valid stroke or label in canvas_draw.",
      warnings
    };
  }

  const style = normalizeStyleV2(rawInput.style);
  const title = typeof rawInput.title === "string" && rawInput.title.trim() ? rawInput.title.trim().slice(0, 120) : undefined;
  const placeBeside = !existingFrame ? sanitizeId(rawInput.placeBeside ?? rawInput.relativeTo) : undefined;
  const side = !existingFrame ? normalizeSideV2(rawInput.side) : undefined;
  const anchorNodeId = !existingFrame ? sanitizeId(rawInput.anchorNodeId ?? rawInput.from) : undefined;
  const say = typeof rawInput.say === "string" && rawInput.say.trim() ? rawInput.say.trim().slice(0, 240) : undefined;
  const zIndex = typeof rawInput.zIndex === "number" && Number.isInteger(rawInput.zIndex) ? rawInput.zIndex : undefined;
  const more = typeof rawInput.more === "boolean" ? rawInput.more : undefined;

  let at: [number, number] | undefined;
  if (
    !existingFrame &&
    Array.isArray(rawInput.at) &&
    rawInput.at.length === 2 &&
    rawInput.at.every((v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 100_000)
  ) {
    at = [Number(rawInput.at[0].toFixed(2)), Number(rawInput.at[1].toFixed(2))];
  }
  const worldWidth = !existingFrame ? bounded(rawInput.worldWidth, 60, 2400) : undefined;

  return {
    ok: true,
    value: {
      op: "draw",
      frameId,
      layerId,
      mode,
      ...(!existingFrame ? { viewBox } : {}),
      ...(title ? { title } : {}),
      ...(style ? { style } : {}),
      ...(placeBeside ? { placeBeside } : {}),
      ...(side ? { side } : {}),
      ...(anchorNodeId ? { anchorNodeId } : {}),
      ...(at ? { at } : {}),
      ...(worldWidth !== undefined ? { worldWidth } : {}),
      strokes,
      labels,
      ...(zIndex !== undefined ? { zIndex } : {}),
      ...(say ? { say } : {}),
      ...(more !== undefined ? { more } : {})
    },
    warnings
  };
}

/**
 * Single unified validator for `canvas_diagram` (declarative upsert of nodes, edges, groups, plots, emphases).
 */
export function validateDiagramOp(
  scene: CanvasSceneV2,
  rawInput: unknown
): CanvasValidationResult<CanvasDiagramOp> {
  const warnings: string[] = [];
  if (!isRecord(rawInput)) {
    return { ok: false, code: "INVALID_INPUT", error: "canvas_diagram requires an object argument.", warnings };
  }

  const reset = rawInput.reset === true;
  const title = typeof rawInput.title === "string" && rawInput.title.trim() ? rawInput.title.trim().slice(0, 120) : undefined;
  const style = normalizeStyleV2(rawInput.style);
  const say = typeof rawInput.say === "string" && rawInput.say.trim() ? rawInput.say.trim().slice(0, 240) : undefined;

  const nodes: DiagramNode[] = [];
  const rawNodes = Array.isArray(rawInput.nodes) ? rawInput.nodes.slice(0, MAX_DIAGRAM_ITEMS_PER_CALL) : [];
  for (let i = 0; i < rawNodes.length; i++) {
    const item = rawNodes[i];
    if (!isRecord(item)) {
      warnings.push(`nodes[${i}]: invalid object, skipped`);
      continue;
    }
    const id = sanitizeId(item.id);
    const label = typeof item.label === "string" ? item.label.trim() : typeof item.text === "string" ? item.text.trim() : "";
    if (!id || !label) {
      warnings.push(`nodes[${i}]: requires id and label, skipped`);
      continue;
    }
    if (!reset && scene.locks[id]) {
      warnings.push(`nodes[${i}] ("${id}"): locked by user, skipped`);
      continue;
    }
    const kind: DiagramNode["kind"] =
      item.kind === "text" || item.kind === "write" ? "text" : item.kind === "callout" ? "callout" : "box";
    const color = normalizeColorV2(item.color);
    const detail = typeof item.detail === "string" && item.detail.trim() ? item.detail.trim().slice(0, 280) : undefined;
    const parentId = sanitizeId(item.parentId ?? item.from);
    const targetId = sanitizeId(item.targetId ?? item.to);
    const placeBeside = sanitizeId(item.placeBeside ?? item.relativeTo);
    const side = normalizeSideV2(item.side);
    nodes.push({
      id,
      kind,
      label: label.slice(0, 140),
      ...(detail ? { detail } : {}),
      ...(parentId ? { parentId } : {}),
      ...(targetId ? { targetId } : {}),
      ...(color && color !== "none" ? { color } : {}),
      ...(placeBeside ? { placeBeside } : {}),
      ...(side ? { side } : {})
    });
  }

  const edges: DiagramEdge[] = [];
  const rawEdges = Array.isArray(rawInput.edges) ? rawInput.edges.slice(0, MAX_DIAGRAM_ITEMS_PER_CALL) : [];
  for (let i = 0; i < rawEdges.length; i++) {
    const item = rawEdges[i];
    if (!isRecord(item)) continue;
    const from = sanitizeId(item.from);
    const to = sanitizeId(item.to);
    if (!from || !to) {
      warnings.push(`edges[${i}]: requires from and to, skipped`);
      continue;
    }
    const id = sanitizeId(item.id) ?? `edge:${from}->${to}`;
    const label = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 80) : undefined;
    const color = normalizeColorV2(item.color);
    edges.push({
      id,
      from,
      to,
      ...(label ? { label } : {}),
      ...(color && color !== "none" ? { color } : {}),
      ...(item.dashed === true ? { dashed: true } : {})
    });
  }

  const groups: DiagramGroup[] = [];
  const rawGroups = Array.isArray(rawInput.groups) ? rawInput.groups.slice(0, MAX_DIAGRAM_ITEMS_PER_CALL) : [];
  for (let i = 0; i < rawGroups.length; i++) {
    const item = rawGroups[i];
    if (!isRecord(item)) continue;
    const id = sanitizeId(item.id);
    const label = typeof item.label === "string" ? item.label.trim() : "";
    const members = Array.isArray(item.members)
      ? item.members.map((m) => sanitizeId(m)).filter((m): m is string => Boolean(m))
      : [];
    if (!id || members.length === 0) {
      warnings.push(`groups[${i}]: requires id and non-empty members[], skipped`);
      continue;
    }
    const color = normalizeColorV2(item.color);
    groups.push({
      id,
      label: label.slice(0, 100),
      members,
      ...(color && color !== "none" ? { color } : {})
    });
  }

  const plots: MathPlot[] = [];
  const rawPlots = Array.isArray(rawInput.plots) ? rawInput.plots.slice(0, 16) : [];
  for (let i = 0; i < rawPlots.length; i++) {
    const item = rawPlots[i];
    if (!isRecord(item)) continue;
    const id = sanitizeId(item.id);
    const fn = typeof item.fn === "string" ? item.fn.trim() : "";
    if (!id || !fn || fn.length > 160) {
      warnings.push(`plots[${i}]: requires id and math expression fn, skipped`);
      continue;
    }
    if (!reset && scene.locks[id]) {
      warnings.push(`plots[${i}] ("${id}"): locked by user, skipped`);
      continue;
    }
    const fns = Array.isArray(item.fns)
      ? item.fns.filter((f): f is string => typeof f === "string" && Boolean(f.trim())).map((f) => f.trim().slice(0, 160)).slice(0, 6)
      : undefined;
    let domain: [number, number] | undefined;
    if (
      Array.isArray(item.domain) &&
      item.domain.length === 2 &&
      typeof item.domain[0] === "number" &&
      typeof item.domain[1] === "number" &&
      Number.isFinite(item.domain[0]) &&
      Number.isFinite(item.domain[1]) &&
      item.domain[0] < item.domain[1]
    ) {
      domain = [item.domain[0], item.domain[1]];
    }
    const tangentAt = typeof item.tangentAt === "number" && Number.isFinite(item.tangentAt) ? item.tangentAt : undefined;
    const label = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 100) : undefined;
    const color = normalizeColorV2(item.color);
    const placeBeside = sanitizeId(item.placeBeside ?? item.relativeTo);
    const side = normalizeSideV2(item.side);
    plots.push({
      id,
      fn,
      ...(fns?.length ? { fns } : {}),
      ...(domain ? { domain } : {}),
      ...(tangentAt !== undefined ? { tangentAt } : {}),
      ...(label ? { label } : {}),
      ...(color && color !== "none" ? { color } : {}),
      ...(placeBeside ? { placeBeside } : {}),
      ...(side ? { side } : {})
    });
  }

  const emphases: DiagramEmphasis[] = [];
  const rawEmphases = Array.isArray(rawInput.emphases) ? rawInput.emphases.slice(0, 32) : [];
  for (let i = 0; i < rawEmphases.length; i++) {
    const item = rawEmphases[i];
    if (!isRecord(item)) continue;
    const kind = item.kind === "underline" || item.kind === "strike" ? item.kind : item.kind === "circle" ? "circle" : undefined;
    const targetId = sanitizeId(item.targetId ?? item.to);
    if (!kind || !targetId) continue;
    const id = sanitizeId(item.id) ?? `${kind}:${targetId}`;
    const color = normalizeColorV2(item.color);
    emphases.push({
      id,
      kind,
      targetId,
      ...(color && color !== "none" ? { color } : {})
    });
  }

  if (!reset && nodes.length === 0 && edges.length === 0 && groups.length === 0 && plots.length === 0 && emphases.length === 0) {
    return {
      ok: false,
      code: "EMPTY_DRAW",
      error: "canvas_diagram requires at least one node, edge, group, plot, emphasis, or reset:true.",
      warnings
    };
  }

  return {
    ok: true,
    value: {
      op: "diagram",
      ...(title ? { title } : {}),
      ...(style ? { style } : {}),
      ...(reset ? { reset: true } : {}),
      nodes,
      edges,
      groups,
      plots,
      emphases,
      ...(say ? { say } : {})
    },
    warnings
  };
}

/**
 * Single unified validator for `canvas_edit` (transform or delete frames, layers, or diagram items).
 */
export function validateEditOp(
  scene: CanvasSceneV2,
  rawInput: unknown
): CanvasValidationResult<CanvasEditOp> {
  const warnings: string[] = [];
  if (!isRecord(rawInput)) {
    return { ok: false, code: "INVALID_INPUT", error: "canvas_edit requires an object argument.", warnings };
  }

  const rawAction = typeof rawInput.action === "string" ? rawInput.action.trim().toLowerCase() : "";
  const action =
    rawAction === "delete" || rawAction === "erase"
      ? "delete"
      : rawAction === "transform" || rawAction === "move" || rawAction === "rename"
        ? "transform"
        : rawAction === "patch_strokes" ||
            rawAction === "delete_strokes" ||
            rawAction === "remove_strokes" ||
            rawAction === "replace_strokes"
          ? "patch_strokes"
          : undefined;
  if (!action) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      error: "canvas_edit requires action: 'transform', 'delete', or 'patch_strokes'.",
      warnings
    };
  }

  const targetObj = isRecord(rawInput.target) ? rawInput.target : undefined;
  const targetFrameId = sanitizeId(rawInput.targetFrameId ?? rawInput.frameId ?? targetObj?.frameId);
  const targetLayerId = sanitizeId(rawInput.targetLayerId ?? rawInput.layerId ?? targetObj?.layerId);
  const targetNodeId = sanitizeId(rawInput.targetNodeId ?? rawInput.nodeId ?? rawInput.id ?? targetObj?.nodeId);

  if (action === "patch_strokes") {
    if (!targetFrameId || !targetLayerId) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        error: "patch_strokes requires both targetFrameId and targetLayerId.",
        warnings
      };
    }
  } else if (!targetFrameId && !targetNodeId) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      error: "Specify targetFrameId (and optional targetLayerId) or targetNodeId.",
      warnings
    };
  }

  if (targetFrameId) {
    const frame = scene.frames[targetFrameId];
    if (!frame) {
      return {
        ok: false,
        code: "TARGET_NOT_FOUND",
        error: `Frame "${targetFrameId}" not found. Available frames: [${Object.keys(scene.frames).join(", ") || "none"}].`,
        warnings
      };
    }
    if (scene.locks[targetFrameId]) {
      return {
        ok: false,
        code: "TARGET_LOCKED",
        error: `Frame "${targetFrameId}" is locked by the user.`,
        warnings
      };
    }
    if (targetLayerId) {
      if (!frame.layers[targetLayerId]) {
        return {
          ok: false,
          code: "TARGET_NOT_FOUND",
          error: `Layer "${targetLayerId}" not found in frame "${targetFrameId}". Available layers: [${frame.layerOrder.join(", ") || "none"}].`,
          warnings
        };
      }
      if (scene.locks[targetLayerId] || scene.locks[`${targetFrameId}:${targetLayerId}`]) {
        return {
          ok: false,
          code: "TARGET_LOCKED",
          error: `Layer "${targetLayerId}" in frame "${targetFrameId}" is locked by the user.`,
          warnings
        };
      }
    }
  } else if (targetNodeId) {
    const exists =
      Boolean(scene.nodes[targetNodeId]) ||
      Boolean(scene.edges[targetNodeId]) ||
      Boolean(scene.groups[targetNodeId]) ||
      Boolean(scene.plots[targetNodeId]) ||
      Boolean(scene.emphases[targetNodeId]) ||
      scene.userMarks.some((m) => m.id === targetNodeId);
    if (!exists) {
      return {
        ok: false,
        code: "TARGET_NOT_FOUND",
        error: `Target "${targetNodeId}" not found on the current board.`,
        warnings
      };
    }
    if (scene.locks[targetNodeId]) {
      return {
        ok: false,
        code: "TARGET_LOCKED",
        error: `Target "${targetNodeId}" is locked by the user.`,
        warnings
      };
    }
  }

  const dx = bounded(rawInput.dx, -20_000, 20_000);
  const dy = bounded(rawInput.dy, -20_000, 20_000);
  const scale = bounded(rawInput.scale, 0.1, 8);
  const rotation = bounded(rawInput.rotation ?? rawInput.angle, -360, 360);
  const placeBeside = sanitizeId(rawInput.placeBeside ?? rawInput.relativeTo);
  const side = normalizeSideV2(rawInput.side);
  const label = typeof rawInput.label === "string" && rawInput.label.trim() ? rawInput.label.trim().slice(0, 140) : undefined;
  const detail = typeof rawInput.detail === "string" ? rawInput.detail.trim().slice(0, 280) : undefined;
  const color = normalizeColorV2(rawInput.color);
  const say = typeof rawInput.say === "string" && rawInput.say.trim() ? rawInput.say.trim().slice(0, 240) : undefined;

  let removeStrokeIndices: number[] | undefined;
  let removeStrokeIds: string[] | undefined;
  let replaceStrokes: CanvasStrokeReplacement[] | undefined;

  if (action === "patch_strokes" && targetFrameId && targetLayerId) {
    const frame = scene.frames[targetFrameId]!;
    const layer = frame.layers[targetLayerId]!;
    const count = layer.strokes.length;

    if (Array.isArray(rawInput.removeStrokeIndices)) {
      const valid = new Set<number>();
      for (const rawIdx of rawInput.removeStrokeIndices) {
        if (typeof rawIdx === "number" && Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < count) {
          const strokeId = layer.strokes[rawIdx]?.id;
          if (strokeId && scene.locks[strokeId]) {
            warnings.push(`removeStrokeIndices[${rawIdx}] ("${strokeId}") is locked, skipped`);
          } else {
            valid.add(rawIdx);
          }
        } else {
          warnings.push(`removeStrokeIndices entry ${String(rawIdx)} out of range 0..${Math.max(0, count - 1)}, skipped`);
        }
      }
      if (valid.size > 0) removeStrokeIndices = [...valid].sort((a, b) => a - b);
    }

    if (Array.isArray(rawInput.removeStrokeIds)) {
      const validIds = new Set<string>();
      for (const rawId of rawInput.removeStrokeIds) {
        const sid = sanitizeId(rawId);
        if (!sid) continue;
        if (scene.locks[sid]) {
          warnings.push(`removeStrokeIds ("${sid}") is locked, skipped`);
        } else {
          validIds.add(sid);
        }
      }
      if (validIds.size > 0) removeStrokeIds = [...validIds];
    }

    if (Array.isArray(rawInput.replaceStrokes)) {
      const replaceList: unknown[] = rawInput.replaceStrokes;
      const parsedReplacements: CanvasStrokeReplacement[] = [];
      for (let i = 0; i < replaceList.length; i++) {
        const item = replaceList[i];
        if (!isRecord(item)) continue;
        const idx = typeof item.index === "number" && Number.isInteger(item.index) ? item.index : undefined;
        const sid = sanitizeId(item.id);
        if (idx === undefined && !sid) {
          warnings.push(`replaceStrokes[${i}]: specify index or id, skipped`);
          continue;
        }
        if (idx !== undefined && (idx < 0 || idx >= count)) {
          warnings.push(`replaceStrokes[${i}]: index ${idx} out of range 0..${Math.max(0, count - 1)}, skipped`);
          continue;
        }
        const existingStrokeId = sid ?? (idx !== undefined ? layer.strokes[idx]?.id : undefined);
        if (existingStrokeId && scene.locks[existingStrokeId]) {
          warnings.push(`replaceStrokes[${i}] ("${existingStrokeId}") is locked, skipped`);
          continue;
        }
        const normalized = normalizeStrokeV2(item.stroke, frame.viewBox);
        if (!normalized.stroke) {
          warnings.push(`replaceStrokes[${i}]: ${normalized.warning ?? "invalid stroke"}, skipped`);
          continue;
        }
        parsedReplacements.push({
          ...(idx !== undefined ? { index: idx } : {}),
          ...(sid ? { id: sid } : {}),
          stroke: normalized.stroke
        });
      }
      if (parsedReplacements.length > 0) replaceStrokes = parsedReplacements;
    }

    if (!removeStrokeIndices?.length && !removeStrokeIds?.length && !replaceStrokes?.length) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        error: `patch_strokes requires at least one valid removeStrokeIndices, removeStrokeIds, or replaceStrokes entry for layer "${targetLayerId}" (0..${Math.max(0, count - 1)}).`,
        warnings
      };
    }
  }

  return {
    ok: true,
    value: {
      op: "edit",
      action,
      ...(targetFrameId ? { targetFrameId } : {}),
      ...(targetLayerId ? { targetLayerId } : {}),
      ...(targetNodeId ? { targetNodeId } : {}),
      ...(dx !== undefined ? { dx } : {}),
      ...(dy !== undefined ? { dy } : {}),
      ...(scale !== undefined ? { scale } : {}),
      ...(rotation !== undefined ? { rotation } : {}),
      ...(placeBeside ? { placeBeside } : {}),
      ...(side ? { side } : {}),
      ...(label ? { label } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(color && color !== "none" ? { color } : {}),
      ...(removeStrokeIndices ? { removeStrokeIndices } : {}),
      ...(removeStrokeIds ? { removeStrokeIds } : {}),
      ...(replaceStrokes ? { replaceStrokes } : {}),
      ...(say ? { say } : {})
    },
    warnings
  };
}

export function validateBoardOp(rawInput: unknown): CanvasValidationResult<CanvasBoardOp> {
  const warnings: string[] = [];
  if (!isRecord(rawInput)) {
    return { ok: false, code: "INVALID_INPUT", error: "canvas_board requires an object argument.", warnings };
  }
  const action =
    rawInput.action === "clear" || rawInput.action === "new_page" || rawInput.action === "inspect"
      ? rawInput.action
      : undefined;
  if (!action) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      error: "canvas_board requires action: 'clear', 'new_page', or 'inspect'.",
      warnings
    };
  }
  const frameId = sanitizeId(rawInput.frameId);
  const title = typeof rawInput.title === "string" && rawInput.title.trim() ? rawInput.title.trim().slice(0, 120) : undefined;
  const style = normalizeStyleV2(rawInput.style);
  return {
    ok: true,
    value: {
      op: "board",
      action,
      ...(frameId ? { frameId } : {}),
      ...(title ? { title } : {}),
      ...(style ? { style } : {})
    },
    warnings
  };
}
