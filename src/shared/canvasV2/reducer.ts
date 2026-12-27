import { placeRelativeToAnchor, type InkBounds, type PlacementSide } from "../inkLayout.js";
import { inkPathBounds, mapInkPath, parseInkPath } from "../inkPath.js";
import type {
  CanvasDeskV2,
  CanvasDiagramOp,
  CanvasDrawOp,
  CanvasEditOp,
  CanvasFrame,
  CanvasLayer,
  CanvasOp,
  CanvasSceneManifest,
  CanvasSceneV2,
  CanvasStroke,
  CanvasStrokeIndexEntry,
  CanvasStyle,
  CanvasUserMark,
  CanvasUserPatchOp,
  DiagramNode,
  MathPlot
} from "./types.js";

const rd = (n: number) => Number(n.toFixed(2));

/**
 * Derive world height strictly from viewBox aspect ratio — structurally prevents squashing.
 */
export function frameWorldHeight(frame: Pick<CanvasFrame, "viewBox" | "world">): number {
  const [, , vw, vh] = frame.viewBox;
  return rd(frame.world.width * (vh / Math.max(1, vw)));
}

export function frameWorldBounds(frame: Pick<CanvasFrame, "viewBox" | "world">): InkBounds {
  return {
    x: frame.world.x,
    y: frame.world.y,
    w: frame.world.width,
    h: frameWorldHeight(frame)
  };
}

/**
 * Smooth, continuous default world width so small (200x200) and large (640x480, 1000x800)
 * frames land at comfortable readable scale (~240..680 world units on the long side)
 * while preserving 100% exact viewBox aspect ratio.
 */
export function defaultFrameWorldWidth(viewBox: [number, number, number, number]): number {
  const [, , vw, vh] = viewBox;
  const maxSide = Math.max(vw, vh, 1);
  const scale = Math.min(2.0, 680 / maxSide);
  return rd(vw * scale);
}

export function createEmptySceneV2(opts: {
  id?: string;
  title?: string;
  style?: CanvasStyle;
  now?: string;
} = {}): CanvasSceneV2 {
  return {
    version: 2,
    id: opts.id ?? `page-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    title: opts.title?.trim() || "白板",
    revision: 0,
    style: opts.style ?? "ink",
    order: [],
    frames: {},
    nodes: {},
    edges: {},
    groups: {},
    plots: {},
    emphases: {},
    locks: {},
    userMarks: [],
    updatedAt: opts.now ?? new Date().toISOString()
  };
}

export function createEmptyDeskV2(): CanvasDeskV2 {
  return {
    version: 2,
    activePageId: null,
    pageOrder: [],
    pages: {}
  };
}

/**
 * Returns true when a CanvasSceneV2 has zero authored content (no strokes, labels,
 * diagram nodes/edges/groups/plots/emphases, or user annotations). Used to prevent
 * auto-save and page refreshes from accumulating empty blank whiteboards.
 */
export function isCanvasSceneEmpty(scene: CanvasSceneV2): boolean {
  const hasFrameContent = Object.values(scene.frames).some((frame) =>
    Object.values(frame.layers).some((layer) => layer.strokes.length > 0 || layer.labels.length > 0)
  );
  return (
    !hasFrameContent &&
    Object.keys(scene.nodes).length === 0 &&
    Object.keys(scene.edges).length === 0 &&
    Object.keys(scene.groups).length === 0 &&
    Object.keys(scene.plots).length === 0 &&
    Object.keys(scene.emphases).length === 0 &&
    scene.userMarks.length === 0
  );
}

function estimateCharAdvance(ch: string): number {
  if (ch === " ") return 12;
  if (/[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/.test(ch)) return 30;
  if ("',.:;`!|l1i‘’·°¹ⁱᵢ".includes(ch)) return 13;
  if ("MWmw∞≈⇒⇔∑∏∫ΩΦΨ《》【】".includes(ch)) return 23.5;
  return 20;
}

function estimateTextAdvance(text: string, scale = 1): number {
  let total = 0;
  for (const ch of text) total += estimateCharAdvance(ch) * scale;
  return total;
}

function tokenizeForWrap(line: string): string[] {
  const tokens: string[] = [];
  let asciiWord = "";
  for (const ch of line) {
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
}

function countWrappedLines(text: string, maxWidth: number, scale: number): number {
  let count = 0;
  for (const rawLine of text.split("\n")) {
    if (!rawLine.trim()) {
      count += 1;
      continue;
    }
    let cur = 0;
    let hasContent = false;
    for (const token of tokenizeForWrap(rawLine)) {
      const adv = estimateTextAdvance(token, scale);
      if (hasContent && cur + adv > maxWidth + 0.1) {
        count += 1;
        cur = token === " " ? 0 : adv;
        hasContent = token !== " ";
      } else {
        if (!hasContent && token === " ") continue;
        cur += adv;
        hasContent = true;
      }
    }
    if (hasContent) count += 1;
  }
  return Math.max(1, count);
}

function estimateNodeBounds(node: DiagramNode): InkBounds {
  const pad = node.kind === "box" ? 14 : 6;
  const labelLines = node.label.split("\n");
  const detailLines = node.detail ? node.detail.split("\n") : [];
  const naturalLabelW = Math.max(0, ...labelLines.map((l) => estimateTextAdvance(l, 1)));
  const naturalDetailW = detailLines.length ? Math.max(0, ...detailLines.map((l) => estimateTextAdvance(l, 0.76))) : 0;
  const maxWidthCap = node.detail ? 400 : 360;
  const naturalW = Math.max(naturalLabelW, naturalDetailW) + pad * 2 + 12;
  const w = node.world?.width ?? rd(Math.min(maxWidthCap, Math.max(150, naturalW)));
  const innerW = Math.max(80, w - pad * 2);

  const wrappedTitleLines = countWrappedLines(node.label, innerW, 1);
  let textH = (wrappedTitleLines - 1) * 34 + 28;
  if (node.detail) {
    const wrappedDetailLines = countWrappedLines(node.detail, innerW, 0.76);
    textH += 14 + (wrappedDetailLines - 1) * (34 * 0.76) + 28 * 0.76;
  }
  const computedH = rd(textH + pad * 2 + 6);
  const h = Math.max(node.world?.height ?? 56, computedH);
  return { x: node.world?.x ?? 28, y: node.world?.y ?? 28, w, h };
}

function estimatePlotBounds(plot: MathPlot): InkBounds {
  return {
    x: plot.world?.x ?? 28,
    y: plot.world?.y ?? 28,
    w: plot.world?.width ?? 420,
    h: plot.world?.height ?? 290
  };
}

function collectOccupiedBounds(scene: CanvasSceneV2, excludeId?: string): Map<string, InkBounds> {
  const map = new Map<string, InkBounds>();
  for (const frame of Object.values(scene.frames)) {
    if (frame.id !== excludeId) map.set(frame.id, frameWorldBounds(frame));
  }
  for (const node of Object.values(scene.nodes)) {
    if (node.id !== excludeId && node.world) map.set(node.id, estimateNodeBounds(node));
  }
  for (const plot of Object.values(scene.plots)) {
    if (plot.id !== excludeId && plot.world) map.set(plot.id, estimatePlotBounds(plot));
  }
  return map;
}

function computeNewObjectOrigin(
  scene: CanvasSceneV2,
  w: number,
  h: number,
  opts: { placeBeside?: string; side?: PlacementSide; anchorNodeId?: string; at?: [number, number] } = {}
): { x: number; y: number } {
  if (opts.at) return { x: rd(opts.at[0]), y: rd(opts.at[1]) };

  const boundsById = collectOccupiedBounds(scene);
  const occupied = [...boundsById.values()];
  if (occupied.length === 0) return { x: 28, y: 28 };

  const anchorId = opts.placeBeside ?? opts.anchorNodeId;
  const anchor = anchorId ? boundsById.get(anchorId) : undefined;
  if (anchor) {
    const placed = placeRelativeToAnchor({
      anchor,
      w,
      h,
      side: opts.side ?? "right",
      gap: 48,
      occupied
    });
    return { x: rd(placed.x), y: rd(placed.y) };
  }

  // Place cleanly beside the rightmost existing top-level object if no explicit anchor was given.
  let rightmost = occupied[0];
  for (const b of occupied) {
    if (b.x + b.w > rightmost.x + rightmost.w) rightmost = b;
  }
  const placed = placeRelativeToAnchor({
    anchor: rightmost,
    w,
    h,
    side: opts.side ?? "right",
    gap: 56,
    occupied
  });
  return { x: rd(placed.x), y: rd(placed.y) };
}

function mergeAppendStrokes(existing: CanvasStroke[], incoming: CanvasStroke[]): CanvasStroke[] {
  const out = existing.slice();
  const byId = new Map<string, number>();
  for (let i = 0; i < out.length; i++) {
    const sid = out[i].id;
    if (sid) byId.set(sid, i);
  }
  for (const stroke of incoming) {
    if (stroke.id && byId.has(stroke.id)) {
      out[byId.get(stroke.id)!] = stroke;
    } else {
      if (stroke.id) byId.set(stroke.id, out.length);
      out.push(stroke);
    }
  }
  return out;
}

function transformLayerGeometry(
  layer: CanvasLayer,
  viewBox: [number, number, number, number],
  edit: Pick<CanvasEditOp, "dx" | "dy" | "scale" | "rotation" | "color">
): CanvasLayer {
  const cx = viewBox[0] + viewBox[2] / 2;
  const cy = viewBox[1] + viewBox[3] / 2;
  const rad = ((edit.rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const scale = edit.scale ?? 1;
  const dx = edit.dx ?? 0;
  const dy = edit.dy ?? 0;
  const hasAffine = Boolean(dx || dy || rad || scale !== 1);

  const mapPt = (x: number, y: number): [number, number] => {
    const rx = (x - cx) * scale;
    const ry = (y - cy) * scale;
    return [
      rd(cx + rx * cos - ry * sin + dx),
      rd(cy + rx * sin + ry * cos + dy)
    ];
  };

  const strokes = layer.strokes.map((stroke) => {
    const nextD = hasAffine ? mapInkPath(stroke.d, mapPt) : stroke.d;
    const nextClip = hasAffine && stroke.clip ? mapInkPath(stroke.clip, mapPt) : stroke.clip;
    const nextStrokeColor = edit.color && stroke.stroke && stroke.stroke !== "none" ? edit.color : stroke.stroke;
    const nextFillColor = edit.color && stroke.fill && stroke.fill !== "none" ? edit.color : stroke.fill;
    return {
      ...stroke,
      d: nextD,
      ...(nextClip ? { clip: nextClip } : {}),
      ...(nextStrokeColor ? { stroke: nextStrokeColor } : {}),
      ...(nextFillColor ? { fill: nextFillColor } : {})
    };
  });

  const labels = layer.labels.map((lbl) => {
    const [nx, ny] = hasAffine ? mapPt(lbl.x, lbl.y) : [lbl.x, lbl.y];
    return {
      ...lbl,
      x: nx,
      y: ny,
      ...(edit.color ? { color: edit.color } : {})
    };
  });

  return {
    ...layer,
    revision: layer.revision + 1,
    strokes,
    labels
  };
}

function applyDrawOp(scene: CanvasSceneV2, op: CanvasDrawOp, now: string): CanvasSceneV2 {
  const existingFrame = scene.frames[op.frameId];
  let frame: CanvasFrame;
  let order = scene.order;

  if (!existingFrame) {
    const viewBox = op.viewBox!;
    const worldWidth = op.worldWidth ?? defaultFrameWorldWidth(viewBox);
    const worldHeight = rd(worldWidth * (viewBox[3] / viewBox[2]));
    const origin = computeNewObjectOrigin(scene, worldWidth, worldHeight, {
      placeBeside: op.placeBeside,
      side: op.side,
      anchorNodeId: op.anchorNodeId,
      at: op.at
    });
    frame = {
      id: op.frameId,
      ...(op.title ? { title: op.title } : {}),
      viewBox,
      world: { x: origin.x, y: origin.y, width: worldWidth },
      ...(op.placeBeside || op.side || op.anchorNodeId
        ? {
            placement: {
              ...(op.placeBeside ? { relativeTo: op.placeBeside } : {}),
              ...(op.side ? { side: op.side } : {}),
              ...(op.anchorNodeId ? { anchorNodeId: op.anchorNodeId } : {})
            }
          }
        : {}),
      layerOrder: [],
      layers: {}
    };
    order = [...scene.order, op.frameId];
  } else {
    frame = existingFrame;
  }

  const prevLayer = frame.layers[op.layerId];
  const nextLayer: CanvasLayer =
    prevLayer && op.mode === "append"
      ? {
          id: op.layerId,
          revision: prevLayer.revision + 1,
          strokes: mergeAppendStrokes(prevLayer.strokes, op.strokes),
          labels: [...prevLayer.labels, ...op.labels],
          ...(op.say !== undefined ? { say: op.say } : prevLayer.say ? { say: prevLayer.say } : {})
        }
      : {
          id: op.layerId,
          revision: (prevLayer?.revision ?? 0) + 1,
          strokes: op.strokes,
          labels: op.labels,
          ...(op.say ? { say: op.say } : {})
        };

  let layerOrder = frame.layerOrder.slice();
  const existingIndex = layerOrder.indexOf(op.layerId);
  if (op.zIndex !== undefined) {
    if (existingIndex >= 0) layerOrder.splice(existingIndex, 1);
    const clamped = Math.max(0, Math.min(layerOrder.length, op.zIndex));
    layerOrder.splice(clamped, 0, op.layerId);
  } else if (existingIndex < 0) {
    layerOrder.push(op.layerId);
  }

  const updatedFrame: CanvasFrame = {
    ...frame,
    ...(op.title && !existingFrame ? { title: op.title } : {}),
    layerOrder,
    layers: { ...frame.layers, [op.layerId]: nextLayer }
  };

  return {
    ...scene,
    title: op.title && (!scene.order.length || scene.title === "白板") ? op.title : scene.title,
    style: op.style ?? scene.style,
    revision: scene.revision + 1,
    order,
    frames: { ...scene.frames, [op.frameId]: updatedFrame },
    updatedAt: now
  };
}

function applyDiagramOp(scene: CanvasSceneV2, op: CanvasDiagramOp, now: string): CanvasSceneV2 {
  const base: CanvasSceneV2 = op.reset
    ? {
        ...scene,
        resetEpoch: (scene.resetEpoch ?? 0) + 1,
        order: scene.order.filter((id) => Boolean(scene.frames[id])),
        nodes: {},
        edges: {},
        groups: {},
        plots: {},
        emphases: {}
      }
    : scene;

  const order = base.order.slice();
  const nodes = { ...base.nodes };
  const edges = { ...base.edges };
  const groups = { ...base.groups };
  const plots = { ...base.plots };
  const emphases = { ...base.emphases };

  const ensureOrder = (id: string) => {
    if (!order.includes(id)) order.push(id);
  };

  let workingScene: CanvasSceneV2 = { ...base, order, nodes, edges, groups, plots, emphases };

  // Graph-aware layered auto-layout for batches of unpositioned diagram nodes.
  const autoBatch = op.nodes.filter(
    (node) => !nodes[node.id]?.world && !node.world && !node.placeBeside && !node.targetId
  );
  const autoPositions = new Map<string, { x: number; y: number; width: number; height: number }>();

  // Incremental column-slot reuse: when adding unpositioned nodes to an existing diagram
  // (e.g. replacing a deleted node inside a group or between existing predecessor/successor columns),
  // place parallel peers into that anchored column instead of appending past the rightmost node.
  const existingBounds = collectOccupiedBounds(workingScene);
  const allOccupied: InkBounds[] = [...existingBounds.values()];
  const boxesOverlap = (a: InkBounds, b: InkBounds, pad = 16) =>
    a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;

  if (existingBounds.size > 0 && autoBatch.length >= 1) {
    const batchIdSet = new Set(autoBatch.map((n) => n.id));
    const estMap = new Map<string, InkBounds>();
    for (const node of autoBatch) estMap.set(node.id, estimateNodeBounds(node));

    const mergedGroups = new Map<string, string[]>();
    for (const grp of Object.values(base.groups)) mergedGroups.set(grp.id, grp.members);
    for (const grp of op.groups) mergedGroups.set(grp.id, grp.members);

    const allEdges = [...Object.values(base.edges), ...op.edges];
    const hasInternalEdge = new Set<string>();
    for (const edge of allEdges) {
      if (edge.from !== edge.to && batchIdSet.has(edge.from) && batchIdSet.has(edge.to)) {
        hasInternalEdge.add(edge.from);
        hasInternalEdge.add(edge.to);
      }
    }
    for (const node of autoBatch) {
      if (node.parentId && batchIdSet.has(node.parentId)) {
        hasInternalEdge.add(node.parentId);
        hasInternalEdge.add(node.id);
      }
    }

    interface AnchoredCandidate {
      node: DiagramNode;
      est: InkBounds;
      centerX: number;
      leftLimit: number | null;
      rightLimit: number | null;
      targetCenterY: number;
    }

    const anchoredCandidates: AnchoredCandidate[] = [];
    for (const node of autoBatch) {
      if (hasInternalEdge.has(node.id)) continue;
      const est = estMap.get(node.id)!;

      const sameGroupIds = new Set<string>();
      const groupSiblingBounds: InkBounds[] = [];
      for (const members of mergedGroups.values()) {
        if (!members.includes(node.id)) continue;
        for (const m of members) {
          if (m === node.id) continue;
          sameGroupIds.add(m);
          const b = existingBounds.get(m);
          if (b && !groupSiblingBounds.includes(b)) groupSiblingBounds.push(b);
        }
      }

      const predBounds: InkBounds[] = [];
      const succBounds: InkBounds[] = [];
      const addPred = (id: string) => {
        if (sameGroupIds.has(id)) return;
        const b = existingBounds.get(id);
        if (b && !predBounds.includes(b)) predBounds.push(b);
      };
      const addSucc = (id: string) => {
        if (sameGroupIds.has(id)) return;
        const b = existingBounds.get(id);
        if (b && !succBounds.includes(b)) succBounds.push(b);
      };

      if (node.parentId) addPred(node.parentId);
      for (const edge of allEdges) {
        if (edge.to === node.id && edge.from !== node.id) addPred(edge.from);
        if (edge.from === node.id && edge.to !== node.id) addSucc(edge.to);
      }

      // Compute horizontal corridor from external predecessors and successors (ignoring back-edges).
      const validPredRights = predBounds.map((b) => b.x + b.w);
      const validSuccLefts = succBounds.map((b) => b.x);
      let leftLimit = validPredRights.length ? Math.max(...validPredRights) : null;
      let rightLimit = validSuccLefts.length ? Math.min(...validSuccLefts) : null;
      if (leftLimit !== null && rightLimit !== null && rightLimit <= leftLimit) {
        // Ignore contradictory back-edges when determining corridor bounds.
        leftLimit = null;
        rightLimit = null;
      }

      let centerX: number | null = null;
      if (groupSiblingBounds.length > 0) {
        const sibCenterX =
          groupSiblingBounds.reduce((sum, b) => sum + b.x + b.w / 2, 0) / groupSiblingBounds.length;
        const fitsLeft = leftLimit === null || sibCenterX - est.w / 2 >= leftLimit + 28;
        const fitsRight = rightLimit === null || sibCenterX + est.w / 2 <= rightLimit - 28;
        const fitsCorridor =
          leftLimit === null || rightLimit === null || rightLimit - leftLimit >= est.w + 56;
        if (fitsCorridor && (fitsLeft || fitsRight)) {
          centerX = sibCenterX;
        }
      }
      if (centerX === null && leftLimit !== null && rightLimit !== null && rightLimit - leftLimit >= est.w + 72) {
        centerX = (leftLimit + rightLimit) / 2;
      }
      if (centerX === null) continue;

      const yRefs = [...predBounds, ...succBounds];
      const targetCenterY = yRefs.length
        ? yRefs.reduce((sum, b) => sum + b.y + b.h / 2, 0) / yRefs.length
        : groupSiblingBounds.length
          ? groupSiblingBounds.reduce((sum, b) => sum + b.y + b.h / 2, 0) / groupSiblingBounds.length
          : 160;

      anchoredCandidates.push({ node, est, centerX, leftLimit, rightLimit, targetCenterY });
    }

    // Group parallel anchored candidates sharing the same column (within 90 world units).
    const buckets: AnchoredCandidate[][] = [];
    for (const cand of anchoredCandidates) {
      const match = buckets.find((b) => Math.abs(b[0].centerX - cand.centerX) <= 90);
      if (match) match.push(cand);
      else buckets.push([cand]);
    }

    for (const bucket of buckets) {
      const colCenterX = bucket.reduce((sum, c) => sum + c.centerX, 0) / bucket.length;
      const colW = Math.max(...bucket.map((c) => c.est.w));
      const leftLimits = bucket.map((c) => c.leftLimit).filter((v): v is number => v !== null);
      const rightLimits = bucket.map((c) => c.rightLimit).filter((v): v is number => v !== null);
      const bucketLeftLimit = leftLimits.length ? Math.max(...leftLimits) : null;
      const bucketRightLimit = rightLimits.length ? Math.min(...rightLimits) : null;
      const targetCenterY = bucket.reduce((sum, c) => sum + c.targetCenterY, 0) / bucket.length;

      const resolveNodeX = (w: number) => {
        let x = colCenterX - w / 2;
        if (bucketLeftLimit !== null) x = Math.max(x, bucketLeftLimit + 32);
        if (bucketRightLimit !== null) x = Math.min(x, bucketRightLimit - w - 32);
        return rd(x);
      };

      const colLeft = resolveNodeX(colW);
      const colRight = colLeft + colW;
      const colOccupants = allOccupied
        .filter((b) => b.x < colRight + 24 && b.x + b.w > colLeft - 24)
        .sort((a, b) => a.y - b.y);

      const rowGap = bucket.length >= 2 ? 40 : 56;
      const blockH =
        bucket.reduce((sum, c) => sum + c.est.h, 0) + Math.max(0, bucket.length - 1) * rowGap;

      const candidateTops: number[] = [];
      if (colOccupants.length === 0) {
        candidateTops.push(targetCenterY - blockH / 2);
      } else {
        // Prefer interior gaps between existing column occupants when one fits cleanly.
        for (let i = 0; i < colOccupants.length - 1; i++) {
          const gapTop = colOccupants[i].y + colOccupants[i].h;
          const gapBottom = colOccupants[i + 1].y;
          if (gapBottom - gapTop >= blockH + 56) {
            candidateTops.push(gapTop + (gapBottom - gapTop - blockH) / 2);
          }
        }
        candidateTops.push(colOccupants[0].y - rowGap - blockH);
        candidateTops.push(colOccupants[colOccupants.length - 1].y + colOccupants[colOccupants.length - 1].h + rowGap);
      }

      let bestPlacement: Array<{ id: string; box: InkBounds }> | null = null;
      let bestScore = Infinity;

      for (const startY of candidateTops) {
        let curY = startY;
        const proposed: Array<{ id: string; box: InkBounds }> = [];
        let collides = false;
        for (const item of bucket) {
          const box: InkBounds = {
            x: resolveNodeX(item.est.w),
            y: rd(curY),
            w: item.est.w,
            h: item.est.h
          };
          if (allOccupied.some((occ) => boxesOverlap(box, occ, 16))) {
            collides = true;
            break;
          }
          proposed.push({ id: item.node.id, box });
          curY += item.est.h + rowGap;
        }
        if (collides) continue;

        const minY = Math.min(startY, ...colOccupants.map((o) => o.y));
        const maxY = Math.max(startY + blockH, ...colOccupants.map((o) => o.y + o.h));
        const columnMidY = (minY + maxY) / 2;
        const score = Math.abs(columnMidY - targetCenterY) + (startY < -140 ? 24 : 0);
        if (score < bestScore) {
          bestScore = score;
          bestPlacement = proposed;
        }
      }

      if (bestPlacement) {
        for (const { id, box } of bestPlacement) {
          autoPositions.set(id, { x: box.x, y: box.y, width: box.w, height: box.h });
          allOccupied.push(box);
        }
      }
    }
  }

  const remainingAutoBatch = autoBatch.filter((node) => !autoPositions.has(node.id));
  if (remainingAutoBatch.length >= 2) {
    const batchIds = new Set(remainingAutoBatch.map((n) => n.id));
    const estById = new Map<string, InkBounds>();
    for (const node of remainingAutoBatch) {
      estById.set(node.id, estimateNodeBounds(node));
    }

    const outgoing = new Map<string, string[]>();
    const inDegree = new Map<string, number>();
    for (const id of batchIds) {
      outgoing.set(id, []);
      inDegree.set(id, 0);
    }

    const addDirected = (from: string, to: string) => {
      if (from === to || !batchIds.has(from) || !batchIds.has(to)) return;
      const list = outgoing.get(from)!;
      if (!list.includes(to)) {
        list.push(to);
        inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
      }
    };

    for (const node of remainingAutoBatch) {
      if (node.parentId) addDirected(node.parentId, node.id);
    }
    for (const edge of op.edges) {
      addDirected(edge.from, edge.to);
    }

    // Assign topological ranks while cleanly ignoring cycle back-edges.
    const rankOf = new Map<string, number>();
    const roots = remainingAutoBatch.filter((n) => (inDegree.get(n.id) ?? 0) === 0).map((n) => n.id);
    if (!roots.length) roots.push(remainingAutoBatch[0].id);

    const queue: string[] = [];
    for (const r of roots) {
      rankOf.set(r, 0);
      queue.push(r);
    }

    const visitOrder = new Map<string, number>();
    let seq = 0;
    const bfs = (startIds: string[], baseRank: number) => {
      const q = [...startIds];
      while (q.length) {
        const cur = q.shift()!;
        if (!visitOrder.has(cur)) visitOrder.set(cur, seq++);
        const curRank = rankOf.get(cur) ?? baseRank;
        for (const next of outgoing.get(cur) ?? []) {
          if (!rankOf.has(next)) {
            rankOf.set(next, curRank + 1);
            q.push(next);
          } else if (!visitOrder.has(next) && rankOf.get(next)! < curRank + 1) {
            rankOf.set(next, curRank + 1);
          }
        }
      }
    };
    bfs(queue, 0);

    // Place any disconnected nodes in clean subsequent columns.
    for (const node of remainingAutoBatch) {
      if (!rankOf.has(node.id)) {
        const nextRank = rankOf.size ? Math.max(...rankOf.values()) + 1 : 0;
        rankOf.set(node.id, nextRank);
        bfs([node.id], nextRank);
      }
    }

    const columns = new Map<number, DiagramNode[]>();
    for (const node of remainingAutoBatch) {
      const r = rankOf.get(node.id) ?? 0;
      const list = columns.get(r) ?? [];
      list.push(node);
      columns.set(r, list);
    }

    const sortedRanks = [...columns.keys()].sort((a, b) => a - b);
    const groupIdByNode = new Map<string, string>();
    for (const grp of op.groups) {
      for (const m of grp.members) {
        if (!groupIdByNode.has(m)) groupIdByNode.set(m, grp.id);
      }
    }

    // Measure max labeled edge width between consecutive ranks so edge labels never collide with boxes.
    const edgeGapAfterRank = new Map<number, number>();
    for (const edge of op.edges) {
      const rf = rankOf.get(edge.from);
      const rt = rankOf.get(edge.to);
      if (rf !== undefined && rt !== undefined && rt === rf + 1) {
        const lblW = edge.label?.trim() ? estimateTextAdvance(edge.label.trim(), 0.74) + 56 : 96;
        const crossesGroup = groupIdByNode.get(edge.from) !== groupIdByNode.get(edge.to);
        const needed = Math.max(108, lblW + (crossesGroup ? 44 : 0));
        edgeGapAfterRank.set(rf, Math.max(edgeGapAfterRank.get(rf) ?? 108, needed));
      }
    }

    const rowGap = 68;
    const colWidths = new Map<number, number>();
    const colHeights = new Map<number, number>();
    for (const r of sortedRanks) {
      const col = columns.get(r)!;
      colWidths.set(r, Math.max(...col.map((n) => estById.get(n.id)!.w)));
      const hSum = col.reduce((sum, n) => sum + estById.get(n.id)!.h, 0) + Math.max(0, col.length - 1) * rowGap;
      colHeights.set(r, hSum);
    }
    const maxColH = Math.max(...colHeights.values(), 1);
    const totalW =
      sortedRanks.reduce((sum, r) => sum + (colWidths.get(r) ?? 0), 0) +
      sortedRanks.slice(0, -1).reduce((sum, r) => sum + (edgeGapAfterRank.get(r) ?? 116), 0);

    const hasGroupHeader = op.groups.length > 0;
    const placedScene: CanvasSceneV2 = {
      ...workingScene,
      nodes: {
        ...workingScene.nodes,
        ...Object.fromEntries(
          [...autoPositions.entries()].map(([id, world]) => [
            id,
            { ...(nodes[id] ?? autoBatch.find((n) => n.id === id)!), world }
          ])
        )
      }
    };
    const blockOrigin = computeNewObjectOrigin(placedScene, totalW, maxColH + (hasGroupHeader ? 40 : 0), {
      side: "right"
    });
    const baseTop = blockOrigin.y + (hasGroupHeader ? 40 : 0);

    let cursorX = blockOrigin.x;
    for (let idx = 0; idx < sortedRanks.length; idx++) {
      const r = sortedRanks[idx];
      const col = columns.get(r)!;
      const colW = colWidths.get(r)!;
      const colH = colHeights.get(r)!;
      let cursorY = baseTop + (maxColH - colH) / 2;
      for (const node of col) {
        const est = estById.get(node.id)!;
        const x = rd(cursorX + (colW - est.w) / 2);
        const y = rd(cursorY);
        autoPositions.set(node.id, { x, y, width: est.w, height: est.h });
        cursorY += est.h + rowGap;
      }
      cursorX += colW + (edgeGapAfterRank.get(r) ?? 116);
    }
  }

  for (const node of op.nodes) {
    const prev = nodes[node.id];
    const next: DiagramNode = {
      ...prev,
      ...node,
      world: prev?.world ?? node.world ?? autoPositions.get(node.id)
    };
    if (!next.world) {
      const est = estimateNodeBounds(next);
      const origin = computeNewObjectOrigin(workingScene, est.w, est.h, {
        placeBeside: next.placeBeside ?? next.parentId ?? next.targetId,
        side: next.side ?? (next.parentId ? "right" : "below")
      });
      next.world = { x: origin.x, y: origin.y, width: est.w, height: est.h };
    }
    nodes[node.id] = next;
    ensureOrder(node.id);
    workingScene = { ...workingScene, nodes };
  }

  for (const plot of op.plots) {
    const prev = plots[plot.id];
    const next: MathPlot = {
      ...prev,
      ...plot,
      world: prev?.world ?? plot.world
    };
    if (!next.world) {
      const est = estimatePlotBounds(next);
      const origin = computeNewObjectOrigin(workingScene, est.w, est.h, {
        placeBeside: next.placeBeside,
        side: next.side ?? "right"
      });
      next.world = { x: origin.x, y: origin.y, width: est.w, height: est.h };
    }
    plots[plot.id] = next;
    ensureOrder(plot.id);
    workingScene = { ...workingScene, plots };
  }

  for (const edge of op.edges) {
    edges[edge.id] = { ...edges[edge.id], ...edge };
  }
  for (const group of op.groups) {
    groups[group.id] = { ...groups[group.id], ...group };
  }
  for (const emphasis of op.emphases) {
    emphases[emphasis.id] = { ...emphases[emphasis.id], ...emphasis };
  }

  return {
    ...workingScene,
    title: op.title ?? base.title,
    style: op.style ?? base.style,
    revision: scene.revision + 1,
    updatedAt: now
  };
}

function deleteIdsFromScene(scene: CanvasSceneV2, idList: string[], now: string): CanvasSceneV2 {
  const toDelete = new Set(idList.filter((id) => !scene.locks[id]));
  if (toDelete.size === 0) return scene;

  const frames = { ...scene.frames };
  const nodes = { ...scene.nodes };
  const edges = { ...scene.edges };
  const groups = { ...scene.groups };
  const plots = { ...scene.plots };
  const emphases = { ...scene.emphases };
  const locks = { ...scene.locks };

  for (const id of toDelete) {
    delete frames[id];
    delete nodes[id];
    delete edges[id];
    delete groups[id];
    delete plots[id];
    delete emphases[id];
    delete locks[id];
  }

  // Cascade-remove dangling edges, emphases, and group memberships referencing deleted nodes/frames.
  for (const [edgeId, edge] of Object.entries(edges)) {
    if (toDelete.has(edge.from) || toDelete.has(edge.to)) delete edges[edgeId];
  }
  for (const [empId, emp] of Object.entries(emphases)) {
    if (toDelete.has(emp.targetId)) delete emphases[empId];
  }
  for (const [grpId, grp] of Object.entries(groups)) {
    const remaining = grp.members.filter((m) => !toDelete.has(m));
    if (remaining.length === 0) delete groups[grpId];
    else if (remaining.length !== grp.members.length) groups[grpId] = { ...grp, members: remaining };
  }

  const userMarks = scene.userMarks.filter((m) => !toDelete.has(m.id));
  const order = scene.order.filter((id) => !toDelete.has(id));

  return {
    ...scene,
    revision: scene.revision + 1,
    order,
    frames,
    nodes,
    edges,
    groups,
    plots,
    emphases,
    locks,
    userMarks,
    updatedAt: now
  };
}

function applyEditOp(scene: CanvasSceneV2, op: CanvasEditOp, now: string): CanvasSceneV2 {
  if (op.action === "patch_strokes") {
    if (!op.targetFrameId || !op.targetLayerId) return scene;
    const frame = scene.frames[op.targetFrameId];
    const layer = frame?.layers[op.targetLayerId];
    if (!frame || !layer) return scene;

    // 1. Apply replacements first while original 0-based indices are intact.
    const strokes = layer.strokes.slice();
    if (op.replaceStrokes?.length) {
      for (const rep of op.replaceStrokes) {
        if (rep.index !== undefined && rep.index >= 0 && rep.index < strokes.length) {
          strokes[rep.index] = rep.stroke;
        } else if (rep.id) {
          const foundIdx = strokes.findIndex((s) => s.id === rep.id);
          if (foundIdx >= 0) strokes[foundIdx] = rep.stroke;
        }
      }
    }

    // 2. Remove targeted indices and IDs in a single clean filter pass.
    const dropIndices = new Set(op.removeStrokeIndices ?? []);
    const dropIds = new Set(op.removeStrokeIds ?? []);
    const nextStrokes = strokes.filter((s, idx) => !dropIndices.has(idx) && !(s.id && dropIds.has(s.id)));

    const nextLayer: CanvasLayer = {
      ...layer,
      revision: layer.revision + 1,
      strokes: nextStrokes
    };
    return {
      ...scene,
      revision: scene.revision + 1,
      frames: {
        ...scene.frames,
        [op.targetFrameId]: {
          ...frame,
          layers: { ...frame.layers, [op.targetLayerId]: nextLayer }
        }
      },
      updatedAt: now
    };
  }

  if (op.action === "delete") {
    if (op.targetFrameId && op.targetLayerId) {
      const frame = scene.frames[op.targetFrameId];
      if (!frame || !frame.layers[op.targetLayerId]) return scene;
      const layers = { ...frame.layers };
      delete layers[op.targetLayerId];
      const layerOrder = frame.layerOrder.filter((id) => id !== op.targetLayerId);
      return {
        ...scene,
        revision: scene.revision + 1,
        frames: {
          ...scene.frames,
          [op.targetFrameId]: { ...frame, layerOrder, layers }
        },
        updatedAt: now
      };
    }
    const targetId = op.targetFrameId ?? op.targetNodeId;
    return targetId ? deleteIdsFromScene(scene, [targetId], now) : scene;
  }

  // action === 'transform'
  if (op.targetFrameId) {
    const frame = scene.frames[op.targetFrameId];
    if (!frame) return scene;

    if (op.targetLayerId) {
      const layer = frame.layers[op.targetLayerId];
      if (!layer) return scene;
      const updatedLayer = transformLayerGeometry(layer, frame.viewBox, op);
      return {
        ...scene,
        revision: scene.revision + 1,
        frames: {
          ...scene.frames,
          [op.targetFrameId]: {
            ...frame,
            layers: { ...frame.layers, [op.targetLayerId]: updatedLayer }
          }
        },
        updatedAt: now
      };
    }

    let x = frame.world.x + (op.dx ?? 0);
    let y = frame.world.y + (op.dy ?? 0);
    const width = rd(Math.max(60, Math.min(2400, frame.world.width * (op.scale ?? 1))));
    const rotation = op.rotation !== undefined ? rd(((frame.world.rotation ?? 0) + op.rotation) % 360) : frame.world.rotation;

    if (op.placeBeside || op.side) {
      const boundsById = collectOccupiedBounds(scene, frame.id);
      const anchor = op.placeBeside ? boundsById.get(op.placeBeside) : undefined;
      if (anchor) {
        const placed = placeRelativeToAnchor({
          anchor,
          w: width,
          h: rd(width * (frame.viewBox[3] / frame.viewBox[2])),
          side: op.side ?? "right",
          gap: 48,
          occupied: [...boundsById.values()]
        });
        x = placed.x;
        y = placed.y;
      }
    }

    return {
      ...scene,
      revision: scene.revision + 1,
      frames: {
        ...scene.frames,
        [op.targetFrameId]: {
          ...frame,
          ...(op.label ? { title: op.label } : {}),
          world: {
            x: rd(x),
            y: rd(y),
            width,
            ...(rotation ? { rotation } : {})
          }
        }
      },
      updatedAt: now
    };
  }

  if (op.targetNodeId) {
    if (scene.nodes[op.targetNodeId]) {
      const node = scene.nodes[op.targetNodeId];
      const baseBounds = estimateNodeBounds(node);
      let x = baseBounds.x + (op.dx ?? 0);
      let y = baseBounds.y + (op.dy ?? 0);
      if (op.placeBeside) {
        const boundsById = collectOccupiedBounds(scene, node.id);
        const anchor = boundsById.get(op.placeBeside);
        if (anchor) {
          const placed = placeRelativeToAnchor({
            anchor,
            w: baseBounds.w,
            h: baseBounds.h,
            side: op.side ?? "right",
            gap: 44,
            occupied: [...boundsById.values()]
          });
          x = placed.x;
          y = placed.y;
        }
      }
      return {
        ...scene,
        revision: scene.revision + 1,
        nodes: {
          ...scene.nodes,
          [op.targetNodeId]: {
            ...node,
            ...(op.label ? { label: op.label } : {}),
            ...(op.detail !== undefined ? { detail: op.detail } : {}),
            ...(op.color ? { color: op.color } : {}),
            world: { x: rd(x), y: rd(y), width: baseBounds.w, height: baseBounds.h }
          }
        },
        updatedAt: now
      };
    }

    if (scene.plots[op.targetNodeId]) {
      const plot = scene.plots[op.targetNodeId];
      const baseBounds = estimatePlotBounds(plot);
      const scale = op.scale ?? 1;
      return {
        ...scene,
        revision: scene.revision + 1,
        plots: {
          ...scene.plots,
          [op.targetNodeId]: {
            ...plot,
            ...(op.label ? { label: op.label } : {}),
            ...(op.color ? { color: op.color } : {}),
            world: {
              x: rd(baseBounds.x + (op.dx ?? 0)),
              y: rd(baseBounds.y + (op.dy ?? 0)),
              width: rd(baseBounds.w * scale),
              height: rd(baseBounds.h * scale)
            }
          }
        },
        updatedAt: now
      };
    }
  }

  return scene;
}

function applyUserPatchOp(scene: CanvasSceneV2, op: CanvasUserPatchOp, now: string): CanvasSceneV2 {
  const { patch } = op;
  switch (patch.kind) {
    case "replace_scene":
      return { ...patch.scene, revision: scene.revision + 1, updatedAt: now };
    case "set_title":
      return { ...scene, title: patch.title.trim() || scene.title, revision: scene.revision + 1, updatedAt: now };
    case "set_style":
      return { ...scene, style: patch.style, revision: scene.revision + 1, updatedAt: now };
    case "set_marks":
      return { ...scene, userMarks: patch.userMarks, revision: scene.revision + 1, updatedAt: now };
    case "lock": {
      const locks = { ...scene.locks };
      const shouldLock = patch.locked ?? patch.ids.some((id) => !locks[id]);
      for (const id of patch.ids) {
        if (shouldLock) locks[id] = true;
        else delete locks[id];
      }
      return { ...scene, locks, revision: scene.revision + 1, updatedAt: now };
    }
    case "delete":
      return deleteIdsFromScene(scene, patch.ids, now);
    case "move":
    case "transform": {
      let next = scene;
      const dx = patch.dx ?? 0;
      const dy = patch.dy ?? 0;
      const scale = patch.kind === "transform" ? patch.scale : undefined;
      const rotation = patch.kind === "transform" ? patch.rotation : undefined;
      const expandedIds: string[] = [];
      const seen = new Set<string>();
      const pushId = (id: string) => {
        if (seen.has(id) || next.locks[id]) return;
        seen.add(id);
        expandedIds.push(id);
      };
      for (const id of patch.ids) {
        if (next.locks[id]) continue;
        if (next.groups[id]) {
          for (const memberId of next.groups[id].members) pushId(memberId);
        } else {
          pushId(id);
        }
      }
      const movedMarkIds = new Set<string>();
      for (const id of expandedIds) {
        if (next.frames[id]) {
          next = applyEditOp(next, { op: "edit", action: "transform", targetFrameId: id, dx, dy, scale, rotation }, now);
        } else if (next.nodes[id] || next.plots[id]) {
          next = applyEditOp(next, { op: "edit", action: "transform", targetNodeId: id, dx, dy, scale, rotation }, now);
        } else if (next.userMarks.some((m) => m.id === id)) {
          movedMarkIds.add(id);
        }
      }
      if (movedMarkIds.size > 0 && (dx !== 0 || dy !== 0)) {
        const nextMarks: CanvasUserMark[] = next.userMarks.map((mark) => {
          if (!movedMarkIds.has(mark.id)) return mark;
          return {
            ...mark,
            path: mapInkPath(mark.path, (x, y) => [rd(x + dx), rd(y + dy)]),
            at: [rd(mark.at[0] + dx), rd(mark.at[1] + dy)],
            ...(mark.fromAt ? { fromAt: [rd(mark.fromAt[0] + dx), rd(mark.fromAt[1] + dy)] as [number, number] } : {}),
            ...(mark.points ? { points: mark.points.map((pt) => ({ ...pt, x: rd(pt.x + dx), y: rd(pt.y + dy) })) } : {}),
            ...(mark.trace ? { trace: mark.trace.map(([tx, ty]) => [rd(tx + dx), rd(ty + dy)] as [number, number]) } : {})
          };
        });
        next = { ...next, revision: next.revision + 1, userMarks: nextMarks, updatedAt: now };
      }
      return next;
    }
    case "clone": {
      let next = scene;
      const dx = patch.dx ?? 28;
      const dy = patch.dy ?? 28;
      for (const id of patch.ids) {
        if (next.locks[id]) continue;
        const copyId = `${id}-copy-${Date.now().toString(36).slice(-4)}`;
        if (next.frames[id]) {
          const src = next.frames[id];
          next = {
            ...next,
            revision: next.revision + 1,
            order: [...next.order, copyId],
            frames: {
              ...next.frames,
              [copyId]: {
                ...src,
                id: copyId,
                world: { ...src.world, x: rd(src.world.x + dx), y: rd(src.world.y + dy) }
              }
            },
            updatedAt: now
          };
        } else if (next.nodes[id]) {
          const src = next.nodes[id];
          const b = estimateNodeBounds(src);
          next = {
            ...next,
            revision: next.revision + 1,
            order: [...next.order, copyId],
            nodes: {
              ...next.nodes,
              [copyId]: {
                ...src,
                id: copyId,
                world: { x: rd(b.x + dx), y: rd(b.y + dy), width: b.w, height: b.h }
              }
            },
            updatedAt: now
          };
        }
      }
      return next;
    }
  }
}

/**
 * Pure deterministic reducer for CanvasSceneV2.
 */
export function applyCanvasOp(scene: CanvasSceneV2, op: CanvasOp, now = new Date().toISOString()): CanvasSceneV2 {
  switch (op.op) {
    case "draw":
      return applyDrawOp(scene, op, now);
    case "diagram":
      return applyDiagramOp(scene, op, now);
    case "edit":
      return applyEditOp(scene, op, now);
    case "board":
      if (op.action === "clear") {
        return {
          ...scene,
          title: op.title ?? "白板",
          style: op.style ?? scene.style,
          revision: scene.revision + 1,
          resetEpoch: (scene.resetEpoch ?? 0) + 1,
          order: [],
          frames: {},
          nodes: {},
          edges: {},
          groups: {},
          plots: {},
          emphases: {},
          locks: {},
          userMarks: [],
          updatedAt: now
        };
      }
      return scene;
    case "user_patch":
      return applyUserPatchOp(scene, op, now);
  }
}

/**
 * Compact stroke index summary (index + colors + rounded viewBox bounds) so visual review
 * can pinpoint and delete/replace a single stray stroke with canvas_edit(action="patch_strokes").
 */
export function summarizeLayerStrokes(layer: CanvasLayer): CanvasStrokeIndexEntry[] {
  return layer.strokes.map((s, index) => {
    const parsed = parseInkPath(s.d, -100000, 100000);
    const rawBounds = parsed ? inkPathBounds(parsed) : undefined;
    const bounds = rawBounds
      ? ([Math.round(rawBounds[0]), Math.round(rawBounds[1]), Math.round(rawBounds[2]), Math.round(rawBounds[3])] as [
          number,
          number,
          number,
          number
        ])
      : undefined;
    return {
      index,
      ...(s.id ? { id: s.id } : {}),
      ...(s.stroke && s.stroke !== "none" ? { stroke: s.stroke } : {}),
      ...(s.fill && s.fill !== "none" ? { fill: s.fill } : {}),
      ...(bounds ? { bounds } : {})
    };
  });
}

/**
 * Generate a compact, exact, authoritative SceneManifest for AI context injection,
 * replacing the lossy frontend `inkContext` stringifier.
 */
export function buildSceneManifest(
  scene: CanvasSceneV2,
  opts: { selectedIds?: string[]; pendingMarks?: CanvasUserMark[] } = {}
): CanvasSceneManifest {
  const frames = scene.order
    .map((id) => scene.frames[id])
    .filter((f): f is CanvasFrame => Boolean(f))
    .map((frame) => {
      const box = frameWorldBounds(frame);
      return {
        id: frame.id,
        ...(frame.title ? { title: frame.title } : {}),
        viewBox: frame.viewBox,
        worldBox: [Math.round(box.x), Math.round(box.y), Math.round(box.w), Math.round(box.h)] as [
          number,
          number,
          number,
          number
        ],
        ...(scene.locks[frame.id] ? { locked: true } : {}),
        layers: frame.layerOrder
          .map((lid) => frame.layers[lid])
          .filter((l): l is CanvasLayer => Boolean(l))
          .map((layer) => ({
            id: layer.id,
            strokes: layer.strokes.length,
            labels: layer.labels.length,
            revision: layer.revision
          }))
      };
    });

  const nodes = Object.values(scene.nodes).map((n) => ({
    id: n.id,
    kind: n.kind,
    label: n.label,
    ...(n.detail ? { detail: n.detail } : {}),
    ...(n.parentId ? { parentId: n.parentId } : {}),
    ...(scene.locks[n.id] ? { locked: true } : {})
  }));

  const edges = Object.values(scene.edges).map((e) => ({
    id: e.id,
    from: e.from,
    to: e.to,
    ...(e.label ? { label: e.label } : {})
  }));

  const groups = Object.values(scene.groups).map((g) => ({
    id: g.id,
    label: g.label,
    members: g.members
  }));

  const plots = Object.values(scene.plots).map((p) => ({
    id: p.id,
    fn: p.fn,
    ...(p.fns?.length ? { fns: p.fns } : {}),
    ...(p.domain ? { domain: p.domain } : {}),
    ...(scene.locks[p.id] ? { locked: true } : {})
  }));

  const marks = opts.pendingMarks ?? scene.userMarks.filter((m) => m.reference && !m.sent);

  return {
    version: 2,
    pageId: scene.id,
    title: scene.title,
    revision: scene.revision,
    style: scene.style,
    frames,
    nodes,
    edges,
    groups,
    plots,
    lockedIds: Object.keys(scene.locks),
    ...(opts.selectedIds?.length ? { selectedIds: opts.selectedIds } : {}),
    ...(marks.length
      ? {
          userMarks: marks.map((m) => ({
            id: m.id,
            gesture: m.gesture,
            at: m.at,
            targetIds: m.targetIds,
            ...(m.color ? { color: m.color } : {})
          }))
        }
      : {})
  };
}
