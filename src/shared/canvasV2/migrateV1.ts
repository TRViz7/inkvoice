import { catmullRomToCubicPath, ellipseToCubicPath, roundedRectToPath } from "../inkCurve.js";
import { frameScale, resolveInkEdits } from "../inkGeometry.js";
import type { VoiceFolio } from "../voiceFolio.js";
import type { SketchStroke, VoiceInk, VoiceInkStep } from "../voiceInk.js";
import { createEmptyDeskV2, createEmptySceneV2 } from "./reducer.js";
import {
  type CanvasBrush,
  type CanvasColor,
  type CanvasDeskV2,
  type CanvasFrame,
  type CanvasFrameLabel,
  type CanvasLayer,
  type CanvasSceneV2,
  type CanvasStroke,
  type CanvasStyle,
  type CanvasUserMark,
  type DiagramEdge,
  type DiagramEmphasis,
  type DiagramGroup,
  type DiagramNode,
  type MathPlot
} from "./types.js";
import { normalizeColorV2, normalizeSideV2, normalizeStyleV2, sanitizeId } from "./validate.js";

const rd = (n: number) => Number(n.toFixed(2));

function v1StyleToV2(style?: VoiceInk["style"]): CanvasStyle {
  return normalizeStyleV2(style) ?? "ink";
}

function v1BrushToV2(brush?: SketchStroke["brush"]): CanvasBrush | undefined {
  if (!brush) return undefined;
  if (brush === "flat" || brush === "pen" || brush === "pencil" || brush === "wash") return brush;
  return undefined;
}

function pointsToPairs(pts: number[]): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (let i = 0; i + 1 < pts.length; i += 2) {
    out.push({ x: pts[i], y: pts[i + 1] });
  }
  return out;
}

function v1StrokeToV2(stroke: SketchStroke, fallbackColor?: CanvasColor): CanvasStroke | undefined {
  let d = stroke.path;
  if (!d) {
    const pts = stroke.points ?? [];
    if (stroke.kind === "rect" && pts.length >= 4) {
      const [x1, y1, x2, y2] = pts;
      d = roundedRectToPath(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1), 0);
    } else if (stroke.kind === "oval" && pts.length >= 4) {
      const [x1, y1, x2, y2] = pts;
      d = ellipseToCubicPath((x1 + x2) / 2, (y1 + y2) / 2, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 2);
    } else if (stroke.kind === "curve" && pts.length >= 4) {
      d = catmullRomToCubicPath(pointsToPairs(pts));
    } else if ((stroke.kind === "line" || stroke.kind === "dash" || stroke.kind === "arrow") && pts.length >= 4) {
      const pairs = pointsToPairs(pts);
      d = pairs.map((p, i) => `${i ? "L" : "M"}${rd(p.x)} ${rd(p.y)}`).join(" ");
    } else if ((stroke.kind === "fill" || stroke.kind === "hatch") && pts.length >= 6) {
      const pairs = pointsToPairs(pts);
      d = `${pairs.map((p, i) => `${i ? "L" : "M"}${rd(p.x)} ${rd(p.y)}`).join(" ")} Z`;
    }
  }
  if (!d) return undefined;

  const rawColor = normalizeColorV2(stroke.color) ?? fallbackColor ?? "ink";
  const color: CanvasColor = rawColor === "none" ? "ink" : rawColor;
  const isPureFill = Boolean(stroke.fill || stroke.kind === "fill" || stroke.width === 0);

  return {
    ...(stroke.id ? { id: stroke.id } : {}),
    d,
    ...(isPureFill
      ? {
          stroke: "none",
          strokeWidth: 0,
          fill: color,
          ...(stroke.kind === "fill" && stroke.opacity === undefined ? { fillOpacity: 0.24 } : {})
        }
      : {
          stroke: color,
          strokeWidth: stroke.width ?? 2
        }),
    ...(stroke.opacity !== undefined ? { opacity: stroke.opacity } : {}),
    ...(v1BrushToV2(stroke.brush) ? { brush: v1BrushToV2(stroke.brush) } : {}),
    ...(stroke.pressureProfile?.length ? { pressure: stroke.pressureProfile } : {}),
    ...(stroke.clip ? { clip: stroke.clip } : {}),
    ...(stroke.duration !== undefined ? { duration: stroke.duration } : {}),
    ...(stroke.pauseAfter !== undefined ? { pauseAfter: stroke.pauseAfter } : {})
  };
}

/**
 * Pure deterministic converter from a V1 VoiceFolio whiteboard to CanvasSceneV2.
 * Preserves existing archived drawings, drag offsets, locks, and user marks.
 */
export function v1FolioToSceneV2(
  folio: VoiceFolio,
  opts: { marks?: CanvasUserMark[] } = {}
): CanvasSceneV2 {
  const scene = createEmptySceneV2({
    id: folio.id,
    title: folio.title || "白板",
    style: v1StyleToV2(folio.ink?.style),
    now: folio.updatedAt
  });

  const rawSteps = folio.ink?.steps ?? [];
  const overrides = folio.ink?.overrides ?? {};
  const resolved = resolveInkEdits(rawSteps).filter((s) => !s.hidden);

  const frames: Record<string, CanvasFrame> = {};
  const nodes: Record<string, DiagramNode> = {};
  const edges: Record<string, DiagramEdge> = {};
  const groups: Record<string, DiagramGroup> = {};
  const plots: Record<string, MathPlot> = {};
  const emphases: Record<string, DiagramEmphasis> = {};
  const order: string[] = [];
  const locks: Record<string, true> = {};

  for (const [id, ov] of Object.entries(overrides)) {
    if (ov?.locked) locks[id] = true;
  }

  let cursorX = 28;
  let layerSerial = 0;

  const ensureFrame = (step: VoiceInkStep): CanvasFrame => {
    const existing = frames[step.id];
    if (existing) return existing;
    const vb: [number, number, number, number] = step.viewBox
      ? [0, 0, step.viewBox[0], step.viewBox[1]]
      : [0, 0, 100, 100];
    const scale = frameScale(step.viewBox);
    const width = rd(vb[2] * scale);
    const ov = overrides[step.id];
    const baseX = step.at ? step.at[0] : cursorX;
    const baseY = step.at ? step.at[1] : 28;
    const worldX = rd(baseX + (step.dx ?? 0) * scale + (ov?.dx ?? 0));
    const worldY = rd(baseY + (step.dy ?? 0) * scale + (ov?.dy ?? 0));
    cursorX = Math.max(cursorX, worldX + width + 64);

    const frame: CanvasFrame = {
      id: step.id,
      ...(step.label ? { title: step.label } : {}),
      viewBox: vb,
      world: { x: worldX, y: worldY, width },
      ...(step.relativeTo || step.side || step.from
        ? {
            placement: {
              ...(step.relativeTo ? { relativeTo: step.relativeTo } : {}),
              ...(normalizeSideV2(step.side) ? { side: normalizeSideV2(step.side) } : {}),
              ...(step.from ? { anchorNodeId: step.from } : {})
            }
          }
        : {}),
      layerOrder: [],
      layers: {}
    };
    frames[step.id] = frame;
    if (!order.includes(step.id)) order.push(step.id);
    return frame;
  };

  for (const step of resolved) {
    const stepColorRaw = normalizeColorV2(step.color);
    const stepColor: CanvasColor | undefined = stepColorRaw && stepColorRaw !== "none" ? stepColorRaw : undefined;

    if (step.op === "sketch") {
      const frame = ensureFrame(step);
      const strokes = (step.strokes ?? [])
        .map((st) => v1StrokeToV2(st, stepColor))
        .filter((st): st is CanvasStroke => Boolean(st));
      const layerId = "base";
      const layer: CanvasLayer = {
        id: layerId,
        revision: 1,
        strokes,
        labels: [],
        ...(step.say ? { say: step.say } : {})
      };
      frame.layers[layerId] = layer;
      if (!frame.layerOrder.includes(layerId)) frame.layerOrder.push(layerId);
      continue;
    }

    if (step.op === "add") {
      const targetFrame = step.to && !step.side ? frames[step.to] : undefined;
      const strokes = (step.strokes ?? [])
        .map((st) => v1StrokeToV2(st, stepColor))
        .filter((st): st is CanvasStroke => Boolean(st));
      if (targetFrame) {
        const layerId = sanitizeId(step.id) ?? `layer-${++layerSerial}`;
        const uniqueLayerId = targetFrame.layers[layerId] ? `${layerId}-${++layerSerial}` : layerId;
        targetFrame.layers[uniqueLayerId] = {
          id: uniqueLayerId,
          revision: 1,
          strokes,
          labels: [],
          ...(step.say ? { say: step.say } : {})
        };
        targetFrame.layerOrder.push(uniqueLayerId);
      } else if (strokes.length > 0) {
        // Standalone side-placed add becomes its own frame.
        const frame = ensureFrame(step);
        frame.layers.base = {
          id: "base",
          revision: 1,
          strokes,
          labels: [],
          ...(step.say ? { say: step.say } : {})
        };
        if (!frame.layerOrder.includes("base")) frame.layerOrder.push("base");
      }
      continue;
    }

    if (step.op === "write" && step.to && step.at && frames[step.to]) {
      const targetFrame = frames[step.to];
      const text = (step.label ?? step.text ?? "").trim();
      if (text) {
        const labelsLayer =
          targetFrame.layers.labels ??
          (() => {
            const created: CanvasLayer = { id: "labels", revision: 1, strokes: [], labels: [] };
            targetFrame.layers.labels = created;
            targetFrame.layerOrder.push("labels");
            return created;
          })();
        const lbl: CanvasFrameLabel = {
          id: step.id,
          text,
          x: rd(step.at[0]),
          y: rd(step.at[1]),
          ...(stepColor ? { color: stepColor } : {})
        };
        labelsLayer.labels.push(lbl);
      }
      continue;
    }

    if (step.op === "box" || step.op === "write" || step.op === "callout") {
      const label = (step.label ?? step.text ?? "").trim();
      if (!label) continue;
      const ov = overrides[step.id];
      nodes[step.id] = {
        id: step.id,
        kind: step.op === "box" ? "box" : step.op === "callout" ? "callout" : "text",
        label,
        ...(step.detail ? { detail: step.detail } : {}),
        ...(step.from ? { parentId: step.from } : {}),
        ...(step.op === "callout" && step.to ? { targetId: step.to } : {}),
        ...(stepColor ? { color: stepColor } : {}),
        ...(step.relativeTo ? { placeBeside: step.relativeTo } : {}),
        ...(normalizeSideV2(step.side) ? { side: normalizeSideV2(step.side) } : {}),
        ...(step.at || ov
          ? {
              world: {
                x: rd((step.at?.[0] ?? 28) + (ov?.dx ?? 0)),
                y: rd((step.at?.[1] ?? 28) + (ov?.dy ?? 0))
              }
            }
          : {})
      };
      if (!order.includes(step.id)) order.push(step.id);
      continue;
    }

    if (step.op === "arrow" && step.from && step.to) {
      edges[step.id] = {
        id: step.id,
        from: step.from,
        to: step.to,
        ...(step.label || step.text ? { label: (step.label ?? step.text)!.trim() } : {}),
        ...(stepColor ? { color: stepColor } : {})
      };
      continue;
    }

    if (step.op === "group" && step.members?.length) {
      groups[step.id] = {
        id: step.id,
        label: (step.label ?? step.text ?? "").trim(),
        members: step.members.slice(),
        ...(stepColor ? { color: stepColor } : {})
      };
      continue;
    }

    if (step.op === "plot" && step.fn) {
      const ov = overrides[step.id];
      plots[step.id] = {
        id: step.id,
        fn: step.fn,
        ...(step.fns?.length ? { fns: step.fns.slice() } : {}),
        ...(step.domain ? { domain: step.domain } : {}),
        ...(step.tangentAt !== undefined ? { tangentAt: step.tangentAt } : {}),
        ...(step.label ? { label: step.label } : {}),
        ...(stepColor ? { color: stepColor } : {}),
        ...(step.relativeTo ? { placeBeside: step.relativeTo } : {}),
        ...(normalizeSideV2(step.side) ? { side: normalizeSideV2(step.side) } : {}),
        ...(ov ? { world: { x: rd(28 + ov.dx), y: rd(28 + ov.dy) } } : {})
      };
      if (!order.includes(step.id)) order.push(step.id);
      continue;
    }

    if ((step.op === "circle" || step.op === "underline" || step.op === "strike") && step.to) {
      emphases[step.id] = {
        id: step.id,
        kind: step.op,
        targetId: step.to,
        ...(stepColor ? { color: stepColor } : {})
      };
    }
  }

  return {
    ...scene,
    revision: 1,
    order,
    frames,
    nodes,
    edges,
    groups,
    plots,
    emphases,
    locks,
    userMarks: opts.marks ?? []
  };
}

export function isCanvasSceneV2(raw: unknown): raw is CanvasSceneV2 {
  return Boolean(
    raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      (raw as { version?: unknown }).version === 2 &&
      typeof (raw as { id?: unknown }).id === "string" &&
      typeof (raw as { frames?: unknown }).frames === "object"
  );
}

export function isCanvasDeskV2(raw: unknown): raw is CanvasDeskV2 {
  return Boolean(
    raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      (raw as { version?: unknown }).version === 2 &&
      Array.isArray((raw as { pageOrder?: unknown }).pageOrder) &&
      typeof (raw as { pages?: unknown }).pages === "object"
  );
}

/**
 * Upgrade a stored SQLite `voice_ink_desks` JSON payload (either V1 `{active, pages:[]}`
 * or already V2 `CanvasDeskV2`) into a clean `CanvasDeskV2`.
 */
export function migrateDeskPayloadToV2(raw: unknown): CanvasDeskV2 {
  if (isCanvasDeskV2(raw)) return raw;
  const desk = createEmptyDeskV2();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return desk;

  const obj = raw as { active?: unknown; activePageId?: unknown; pages?: unknown };
  const rawPages = Array.isArray(obj.pages) ? obj.pages : [];
  for (const item of rawPages) {
    if (!item || typeof item !== "object") continue;
    if (isCanvasSceneV2(item)) {
      desk.pages[item.id] = item;
      if (!desk.pageOrder.includes(item.id)) desk.pageOrder.push(item.id);
      continue;
    }
    const folio = item as VoiceFolio & { marks?: CanvasUserMark[] };
    if (folio.kind === "whiteboard" && typeof folio.id === "string") {
      const migrated = v1FolioToSceneV2(folio, { marks: folio.marks });
      desk.pages[migrated.id] = migrated;
      if (!desk.pageOrder.includes(migrated.id)) desk.pageOrder.push(migrated.id);
    }
  }

  const activeCandidate = typeof obj.activePageId === "string" ? obj.activePageId : typeof obj.active === "string" ? obj.active : null;
  desk.activePageId = activeCandidate && desk.pages[activeCandidate] ? activeCandidate : null;
  return desk;
}
