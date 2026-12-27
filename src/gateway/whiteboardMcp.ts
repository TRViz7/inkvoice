import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { nanoid } from "nanoid";
import {
  buildSceneManifest,
  CANVAS_BOARD_PROPERTIES,
  CANVAS_DIAGRAM_PROPERTIES,
  CANVAS_DRAW_PROPERTIES,
  CANVAS_EDIT_PROPERTIES,
  summarizeLayerStrokes,
  validateBoardOp,
  validateDiagramOp,
  validateDrawOp,
  validateEditOp,
  type CanvasColor,
  type CanvasFrame,
  type CanvasSceneManifest,
  type CanvasSceneV2,
  type CanvasUserMark
} from "../shared/canvasV2/index.js";
import type { InkVoiceStore } from "./store.js";
import { applyBoardUserCanvasPatch, canvasToolReceipt, commitCanvasToolOp, readBoardCanvasState } from "./canvasStore.js";
import { publishCanvasCommit } from "./transcriptBus.js";

export interface BrowserSnapshotPayload {
  requestId: string;
  boardId: string;
  pageId?: string;
  pngDataUrl?: string;
  svg?: string;
  selectedIds?: string[];
  userMarks?: CanvasUserMark[];
}

export interface PendingHandoffRequest {
  requestId: string;
  boardId: string;
  prompt: string;
  createdAt: string;
  expiresAt: string;
}

export interface HandoffSubmissionPayload {
  status: "submitted" | "cancelled";
  note?: string;
  pngDataUrl?: string;
  svg?: string;
  selectedIds?: string[];
  userMarks?: CanvasUserMark[];
}

export interface WhiteboardMcpHost {
  store: InkVoiceStore;
  publicBaseUrl: string;
  broadcast: (event: { type: string; payload: unknown }) => void;
  hasLiveBrowserClients?: () => boolean;
}

type JsonRpcId = string | number | null;
type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string; data?: unknown } };

const SEMANTIC_HEX: Record<string, string> = {
  ink: "#1c1917",
  blue: "#2563eb",
  red: "#dc2626",
  green: "#16a34a",
  amber: "#d97706",
  muted: "#78716c"
};

function resolveHex(color: CanvasColor | "none" | undefined, fallback: string): string {
  if (!color) return fallback;
  if (color === "none") return "none";
  if (color.startsWith("#")) return color;
  return SEMANTIC_HEX[color] ?? fallback;
}

function computeFrameWorldBox(frame: CanvasFrame): [number, number, number, number] {
  const vw = Math.max(1, frame.viewBox[2]);
  const vh = Math.max(1, frame.viewBox[3]);
  const width = frame.world.width;
  const height = width * (vh / vw);
  return [frame.world.x, frame.world.y, width, height];
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Pure Node.js standalone SVG serializer for CanvasSceneV2.
 * Used as a fast zero-browser fallback so external CLI/Desktop agents
 * always receive a valid vector rendering even if no browser tab is open.
 */
export function renderSceneV2Svg(scene: CanvasSceneV2): string {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const expand = (x: number, y: number, w = 0, h = 0) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + Math.max(0, w));
    maxY = Math.max(maxY, y + Math.max(0, h));
  };

  const defs: string[] = [];
  const elements: string[] = [];
  let hasWashFilter = false;
  const ensureWashFilters = () => {
    if (hasWashFilter) return;
    hasWashFilter = true;
    defs.push(
      `<filter id="iv-wash-soft" x="-12%" y="-12%" width="124%" height="124%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="0.032" numOctaves="3" seed="7" result="noise"/><feDisplacementMap in="SourceGraphic" in2="noise" scale="2.2" xChannelSelector="R" yChannelSelector="G" result="bleed"/><feGaussianBlur in="bleed" stdDeviation="0.85"/></filter>`,
      `<filter id="iv-wash-stroke" x="-10%" y="-10%" width="120%" height="120%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="0.045" numOctaves="2" seed="11" result="noise"/><feDisplacementMap in="SourceGraphic" in2="noise" scale="1.4" xChannelSelector="R" yChannelSelector="G" result="bleed"/><feGaussianBlur in="bleed" stdDeviation="0.5"/></filter>`
    );
  };

  // 1. Frames
  for (const frame of Object.values(scene.frames)) {
    const [wx, wy, ww, wh] = computeFrameWorldBox(frame);
    expand(wx, wy, ww, wh);
    const [vx, vy, vw, vh] = frame.viewBox;
    const scaleX = vw > 0 ? ww / vw : 1;
    const scaleY = vh > 0 ? wh / vh : 1;
    const cx = wx + ww / 2;
    const cy = wy + wh / 2;
    const rot = frame.world.rotation ? ` rotate(${frame.world.rotation} ${cx} ${cy})` : "";
    const transform = `${rot} translate(${wx - vx * scaleX} ${wy - vy * scaleY}) scale(${scaleX} ${scaleY})`.trim();
    const frameStyle = scene.style;

    const layerSvg: string[] = [];
    for (const layerId of frame.layerOrder) {
      const layer = frame.layers[layerId];
      if (!layer) continue;
      const parts: string[] = [];
      for (const stroke of layer.strokes) {
        const strokeColor = resolveHex(stroke.stroke, "#1c1917");
        const fillColor = stroke.fill ? resolveHex(stroke.fill, "none") : "none";
        const sw = stroke.strokeWidth ?? (strokeColor === "none" ? 0 : 2);
        const opacity = stroke.opacity ?? 1;
        const fillOpacity = stroke.fillOpacity ?? 1;
        const isWash = (stroke.brush ?? (frameStyle === "wash" ? "wash" : undefined)) === "wash";
        const hasFill = fillColor !== "none";
        const effectiveFillOpacity = fillOpacity * opacity;
        const applyWashFilter = isWash && (frameStyle === "wash" || !hasFill || effectiveFillOpacity <= 0.72);
        let filterAttr = "";
        if (applyWashFilter) {
          ensureWashFilters();
          filterAttr = ` filter="url(#${hasFill ? "iv-wash-soft" : "iv-wash-stroke"})"`;
        }
        let clipAttr = "";
        if (stroke.clip) {
          const clipId = `iv-clip-${defs.length}`;
          defs.push(`<clipPath id="${clipId}"><path d="${escapeXml(stroke.clip)}"/></clipPath>`);
          clipAttr = ` clip-path="url(#${clipId})"`;
        }
        parts.push(
          `<path d="${escapeXml(stroke.d)}"${clipAttr}${filterAttr} fill="${escapeXml(fillColor)}" fill-opacity="${fillOpacity}" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" opacity="${opacity}"/>`
        );
      }
      for (const label of layer.labels) {
        const color = resolveHex(label.color, "#1c1917");
        const size = label.size ?? 16;
        const anchor = label.align === "center" ? "middle" : label.align === "right" ? "end" : "start";
        parts.push(
          `<text x="${label.x}" y="${label.y}" font-size="${size}" font-family="system-ui, -apple-system, sans-serif" text-anchor="${anchor}" fill="${escapeXml(color)}">${escapeXml(label.text)}</text>`
        );
      }
      if (parts.length) {
        layerSvg.push(`<g data-layer-id="${escapeXml(layer.id)}">${parts.join("")}</g>`);
      }
    }
    if (layerSvg.length) {
      elements.push(`<g data-frame-id="${escapeXml(frame.id)}" transform="${transform}">${layerSvg.join("")}</g>`);
    }
  }

  // 2. Diagram nodes (compute boxes first so boundary groups render cleanly underneath)
  const nodeBoxes = new Map<string, { x: number; y: number; w: number; h: number }>();
  const nodeElements: string[] = [];
  const nodeList = Object.values(scene.nodes);
  nodeList.forEach((node, idx) => {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    const x = node.world?.x ?? (60 + col * 240);
    const y = node.world?.y ?? (60 + row * 130);
    const w = node.world?.width ?? Math.max(140, Math.min(260, node.label.length * 14 + 36));
    const h = node.world?.height ?? (node.detail ? 82 : 54);
    nodeBoxes.set(node.id, { x, y, w, h });
    expand(x, y, w, h);
    const color = resolveHex(node.color, "#1c1917");
    if (node.kind === "text") {
      nodeElements.push(
        `<g data-node-id="${escapeXml(node.id)}"><text x="${x}" y="${y + 24}" font-size="18" font-family="system-ui, sans-serif" fill="${escapeXml(color)}">${escapeXml(node.label)}</text></g>`
      );
    } else {
      const detailSvg = node.detail
        ? `<text x="${x + w / 2}" y="${y + h / 2 + 16}" font-size="12" font-family="system-ui, sans-serif" text-anchor="middle" fill="#57534e">${escapeXml(node.detail.slice(0, 60))}</text>`
        : "";
      nodeElements.push(
        `<g data-node-id="${escapeXml(node.id)}">` +
          `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="#ffffff" stroke="${escapeXml(color)}" stroke-width="2"/>` +
          `<text x="${x + w / 2}" y="${y + (node.detail ? h / 2 - 4 : h / 2 + 5)}" font-size="15" font-weight="600" font-family="system-ui, sans-serif" text-anchor="middle" fill="${escapeXml(color)}">${escapeXml(node.label)}</text>` +
          detailSvg +
        `</g>`
      );
    }
  });

  // 2b. Boundary groups (dashed outlines enclosing member nodes)
  for (const grp of Object.values(scene.groups)) {
    const boxes = grp.members
      .map((m) => nodeBoxes.get(m))
      .filter((b): b is { x: number; y: number; w: number; h: number } => Boolean(b));
    if (!boxes.length) continue;
    const gx1 = Math.min(...boxes.map((b) => b.x)) - 24;
    const gy1 = Math.min(...boxes.map((b) => b.y)) - 40;
    const gx2 = Math.max(...boxes.map((b) => b.x + b.w)) + 24;
    const gy2 = Math.max(...boxes.map((b) => b.y + b.h)) + 22;
    const gw = gx2 - gx1;
    const gh = gy2 - gy1;
    expand(gx1, gy1, gw, gh);
    const color = resolveHex(grp.color, "#78716c");
    const labelSvg = grp.label
      ? `<text x="${gx1 + 12}" y="${gy1 + 22}" font-size="13" font-weight="600" font-family="system-ui, sans-serif" fill="${escapeXml(color)}">${escapeXml(grp.label)}</text>`
      : "";
    elements.push(
      `<g data-group-id="${escapeXml(grp.id)}">` +
        `<rect x="${gx1}" y="${gy1}" width="${gw}" height="${gh}" rx="12" fill="none" stroke="${escapeXml(color)}" stroke-width="1.5" stroke-dasharray="8 6" opacity="0.72"/>` +
        labelSvg +
      `</g>`
    );
  }
  elements.push(...nodeElements);

  // 3. Diagram edges
  const targetBox = (id: string) => {
    const nb = nodeBoxes.get(id);
    if (nb) return nb;
    const frame = scene.frames[id];
    if (frame) {
      const [x, y, w, h] = computeFrameWorldBox(frame);
      return { x, y, w, h };
    }
    return null;
  };
  defs.push(
    `<marker id="iv-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#44403c"/></marker>`
  );
  for (const edge of Object.values(scene.edges)) {
    const a = targetBox(edge.from);
    const b = targetBox(edge.to);
    if (!a || !b) continue;
    const x1 = a.x + a.w / 2;
    const y1 = a.y + a.h / 2;
    const x2 = b.x + b.w / 2;
    const y2 = b.y + b.h / 2;
    const color = resolveHex(edge.color, "#44403c");
    const dash = edge.dashed ? ' stroke-dasharray="6 4"' : "";
    const labelSvg = edge.label
      ? `<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 6}" font-size="12" font-family="system-ui, sans-serif" text-anchor="middle" fill="${escapeXml(color)}">${escapeXml(edge.label)}</text>`
      : "";
    elements.push(
      `<g data-edge-id="${escapeXml(edge.id)}"><line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${escapeXml(color)}" stroke-width="2"${dash} marker-end="url(#iv-arrow)"/>${labelSvg}</g>`
    );
  }

  // 4. User marks
  if (scene.userMarks.length > 0) {
    const marks: string[] = [];
    for (const um of scene.userMarks) {
      expand(um.at[0], um.at[1], 40, 40);
      const color = resolveHex(um.color ?? "red", "#dc2626");
      const opacity = um.highlighter ? 0.38 : 0.92;
      marks.push(
        um.ribbon
          ? `<path d="${escapeXml(um.path)}" fill="${escapeXml(color)}" opacity="${opacity}"/>`
          : `<path d="${escapeXml(um.path)}" fill="none" stroke="${escapeXml(color)}" stroke-width="${um.size ?? 2.6}" stroke-linecap="round" stroke-linejoin="round" opacity="${opacity}"/>`
      );
    }
    elements.push(`<g data-layer="user-marks">${marks.join("")}</g>`);
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 800;
    maxY = 500;
  }
  const pad = 32;
  const vbX = Math.floor(minX - pad);
  const vbY = Math.floor(minY - pad);
  const vbW = Math.max(120, Math.ceil(maxX - minX + pad * 2));
  const vbH = Math.max(80, Math.ceil(maxY - minY + pad * 2));

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${vbW}" height="${vbH}" viewBox="${vbX} ${vbY} ${vbW} ${vbH}">`,
    defs.length ? `<defs>${defs.join("")}</defs>` : "",
    `<rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="#fcfbf7"/>`,
    ...elements,
    `</svg>`
  ]
    .filter(Boolean)
    .join("\n");
}

function decodePngBase64(pngDataUrl: string | undefined): string | null {
  if (!pngDataUrl) return null;
  const match = /^data:image\/png;base64,([A-Za-z0-9+/]+=*)$/.exec(pngDataUrl.trim());
  return match?.[1] ?? null;
}

function safeFileSlug(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "whiteboard";
}

export class WhiteboardMcpBridge {
  private readonly pendingSnapshots = new Map<string, (payload?: BrowserSnapshotPayload) => void>();
  private readonly pendingHandoffs = new Map<
    string,
    {
      meta: PendingHandoffRequest;
      resolve: (submission: HandoffSubmissionPayload) => void;
    }
  >();

  constructor(private readonly host: WhiteboardMcpHost) {}

  resolveBoardId(requestedBoardId?: string | null): string {
    const trimmed = requestedBoardId?.trim();
    if (trimmed) {
      const board = this.host.store.getBoard(trimmed);
      if (!board) throw new Error(`Workspace not found: ${trimmed}`);
      return board.id;
    }
    const board = this.host.store.getBoard();
    if (!board) throw new Error("No InkVoice workspace exists.");
    return board.id;
  }

  receiveBrowserSnapshot(payload: BrowserSnapshotPayload): boolean {
    const resolver = this.pendingSnapshots.get(payload.requestId);
    if (!resolver) return false;
    this.pendingSnapshots.delete(payload.requestId);
    resolver(payload);
    return true;
  }

  getPendingHandoff(boardId?: string | null): PendingHandoffRequest | null {
    const targetBoard = boardId?.trim();
    for (const entry of this.pendingHandoffs.values()) {
      if (!targetBoard || entry.meta.boardId === targetBoard) {
        return entry.meta;
      }
    }
    return null;
  }

  resolveHandoff(requestId: string, submission: HandoffSubmissionPayload): boolean {
    const entry = this.pendingHandoffs.get(requestId);
    if (!entry) return false;
    this.pendingHandoffs.delete(requestId);
    this.host.broadcast({
      type: "canvas.handoff.resolved",
      payload: { requestId, boardId: entry.meta.boardId, status: submission.status }
    });
    entry.resolve(submission);
    return true;
  }

  async requestBrowserSnapshot(
    boardId: string,
    pageId: string,
    timeoutMs = 2_200
  ): Promise<BrowserSnapshotPayload | undefined> {
    if (this.host.hasLiveBrowserClients && !this.host.hasLiveBrowserClients()) {
      return undefined;
    }
    const requestId = `snap-${nanoid(12)}`;
    return new Promise<BrowserSnapshotPayload | undefined>((resolvePromise) => {
      let settled = false;
      const finish = (payload?: BrowserSnapshotPayload) => {
        if (settled) return;
        settled = true;
        this.pendingSnapshots.delete(requestId);
        clearTimeout(timer);
        resolvePromise(payload);
      };
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      timer.unref?.();
      this.pendingSnapshots.set(requestId, finish);
      this.host.broadcast({
        type: "canvas.snapshot.request",
        payload: { requestId, boardId, pageId }
      });
    });
  }

  async waitForUserHandoff(
    boardId: string,
    prompt: string,
    timeoutSeconds = 300
  ): Promise<{ timedOut: boolean; submission?: HandoffSubmissionPayload }> {
    const clampedMs = Math.max(5, Math.min(600, Math.round(timeoutSeconds))) * 1000;
    const requestId = `handoff-${nanoid(12)}`;
    const now = Date.now();
    const meta: PendingHandoffRequest = {
      requestId,
      boardId,
      prompt: prompt.trim() || "请在白板上完成修改或批注，然后点击「完成并交给 Agent」。",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + clampedMs).toISOString()
    };

    return new Promise((resolvePromise) => {
      let settled = false;
      const finish = (result: { timedOut: boolean; submission?: HandoffSubmissionPayload }) => {
        if (settled) return;
        settled = true;
        this.pendingHandoffs.delete(requestId);
        clearTimeout(timer);
        resolvePromise(result);
      };
      const timer = setTimeout(() => {
        this.host.broadcast({
          type: "canvas.handoff.resolved",
          payload: { requestId, boardId, status: "timeout" }
        });
        finish({ timedOut: true });
      }, clampedMs);
      timer.unref?.();
      this.pendingHandoffs.set(requestId, {
        meta,
        resolve: (submission) => finish({ timedOut: false, submission })
      });
      this.host.broadcast({
        type: "canvas.handoff.requested",
        payload: meta
      });
    });
  }

  saveSnapshotFiles(
    scene: CanvasSceneV2,
    pngBase64: string | null,
    svgText: string
  ): { pngPath?: string; svgPath: string } {
    const exportDir = resolve(this.host.store.getDataDir(), "exports");
    mkdirSync(exportDir, { recursive: true });
    const baseName = `${safeFileSlug(scene.title)}-${scene.id.slice(-8)}-r${scene.revision}`;
    const svgPath = join(exportDir, `${baseName}.svg`);
    writeFileSync(svgPath, svgText, "utf8");
    if (pngBase64) {
      const pngPath = join(exportDir, `${baseName}.png`);
      writeFileSync(pngPath, Buffer.from(pngBase64, "base64"));
      return { pngPath, svgPath };
    }
    return { svgPath };
  }

  private buildMcpContent(payload: Record<string, unknown>, pngBase64: string | null) {
    return {
      content: [
        { type: "text", text: JSON.stringify(payload, null, 2) },
        ...(pngBase64 ? [{ type: "image", mimeType: "image/png", data: pngBase64 }] : [])
      ],
      structuredContent: payload,
      isError: false
    };
  }

  async captureSnapshot(
    boardId: string,
    options: {
      includeImage?: boolean;
      includeSvg?: boolean;
      saveFiles?: boolean;
      timeoutMs?: number;
      overrideBrowser?: {
        pngDataUrl?: string;
        svg?: string;
        selectedIds?: string[];
        userMarks?: CanvasUserMark[];
      };
    } = {}
  ): Promise<{
    payload: Record<string, unknown>;
    pngBase64: string | null;
    manifest: CanvasSceneManifest;
  }> {
    let state = readBoardCanvasState(this.host.store, boardId);
    const includeImage = options.includeImage !== false;

    const browserSnap =
      options.overrideBrowser ??
      (includeImage
        ? await this.requestBrowserSnapshot(boardId, state.activeScene.id, options.timeoutMs ?? 2_200)
        : undefined);

    if (browserSnap?.userMarks && browserSnap.userMarks.length > 0) {
      const updated = applyBoardUserCanvasPatch(this.host.store, boardId, {
        pageId: state.activeScene.id,
        patch: { kind: "set_marks", userMarks: browserSnap.userMarks }
      });
      if (updated.scene) {
        state = { ...state, desk: updated.desk, activeScene: updated.scene, revision: updated.deskRevision };
      }
    }

    const scene = state.activeScene;
    const manifest = buildSceneManifest(scene, {
      selectedIds: browserSnap?.selectedIds,
      pendingMarks: browserSnap?.userMarks
    });
    const pngBase64 = includeImage ? decodePngBase64(browserSnap?.pngDataUrl) : null;
    const svgText = browserSnap?.svg?.trim() || renderSceneV2Svg(scene);
    const savedFiles = options.saveFiles ? this.saveSnapshotFiles(scene, pngBase64, svgText) : undefined;

    const payload: Record<string, unknown> = {
      boardId,
      whiteboardUrl: this.host.publicBaseUrl,
      pageId: scene.id,
      title: scene.title,
      revision: scene.revision,
      deskRevision: state.revision,
      pageCount: state.desk.pageOrder.length,
      browserConnected: Boolean(pngBase64),
      manifest,
      ...(browserSnap?.selectedIds?.length ? { selectedIds: browserSnap.selectedIds } : {}),
      ...(scene.userMarks.length ? { userMarksCount: scene.userMarks.length } : {}),
      ...(savedFiles ? { savedFiles } : {}),
      ...(options.includeSvg ? { svg: svgText } : {})
    };

    return { payload, pngBase64, manifest };
  }

  listTools() {
    const boardIdProp = {
      boardId: {
        type: "string",
        description: "Optional InkVoice workspace ID. Omit to use the default active workspace."
      }
    };
    const imageProp = {
      includeImage: {
        type: "boolean",
        description: "Set true (default) to capture and return a rendered PNG image from any open InkVoice browser whiteboard."
      }
    };
    return [
      {
        name: "canvas_draw",
        description:
          "Draw or update strokes and labels on a named whiteboard frame and idempotent semantic layer in InkVoice. Renders live in the browser whiteboard and returns the updated manifest + rendered PNG image when a browser tab is open.",
        inputSchema: {
          type: "object",
          properties: { ...boardIdProp, ...imageProp, ...CANVAS_DRAW_PROPERTIES },
          required: ["frameId", "layerId"]
        }
      },
      {
        name: "canvas_diagram",
        description:
          "Declaratively upsert flowchart, system architecture, mind map nodes/edges/groups, math plots, and emphasis marks on the InkVoice whiteboard. Renders live in the browser and returns the manifest + PNG image.",
        inputSchema: {
          type: "object",
          properties: { ...boardIdProp, ...imageProp, ...CANVAS_DIAGRAM_PROPERTIES }
        }
      },
      {
        name: "canvas_edit",
        description:
          "Transform (move/scale/rotate/rename/recolor), delete, or surgically patch_strokes on an existing whiteboard frame, layer, or diagram object while respecting user locks.",
        inputSchema: {
          type: "object",
          properties: { ...boardIdProp, ...imageProp, ...CANVAS_EDIT_PROPERTIES },
          required: ["action"]
        }
      },
      {
        name: "canvas_board",
        description:
          "Manage whiteboard pages: clear active page, create new_page, inspect current authoritative manifest (with optional frameId stroke index summary), list_pages, or select_page.",
        inputSchema: {
          type: "object",
          properties: {
            ...boardIdProp,
            action: {
              type: "string",
              enum: ["clear", "new_page", "inspect", "list_pages", "select_page"],
              description: "Page action to execute."
            },
            pageId: { type: "string", description: "Target pageId when action='select_page'." },
            frameId: CANVAS_BOARD_PROPERTIES.frameId,
            title: CANVAS_BOARD_PROPERTIES.title,
            style: CANVAS_BOARD_PROPERTIES.style
          },
          required: ["action"]
        }
      },
      {
        name: "canvas_snapshot",
        description:
          "Capture the current InkVoice whiteboard result — including any user edits, moved boxes, selections, and hand-drawn annotations (userMarks). Returns the authoritative JSON manifest, a live rendered PNG image (when a browser whiteboard is open), and saved PNG/SVG file paths on disk.",
        inputSchema: {
          type: "object",
          properties: {
            ...boardIdProp,
            includeImage: { type: "boolean", description: "Include rendered PNG image in MCP tool result (default true)." },
            includeSvg: { type: "boolean", description: "Include raw SVG XML string in text response (default false)." },
            saveFiles: { type: "boolean", description: "Write PNG/SVG export files under InkVoice data exports/ directory and return their paths (default true)." }
          }
        }
      },
      {
        name: "canvas_wait_for_user",
        description:
          "Show an interactive prompt banner on the InkVoice whiteboard and wait until the user finishes editing, circling, or annotating and clicks 'Hand Off to Agent'. Immediately returns the user's note, updated JSON manifest, rendered PNG image, and exported file paths.",
        inputSchema: {
          type: "object",
          properties: {
            ...boardIdProp,
            prompt: {
              type: "string",
              description: "Short instruction shown to the user on the whiteboard (e.g. 'Review the architecture and circle any module you want changed')."
            },
            timeoutSeconds: {
              type: "integer",
              description: "How many seconds to wait before timing out (default 300, max 600)."
            },
            saveFiles: {
              type: "boolean",
              description: "Save final PNG/SVG snapshot files to disk (default true)."
            }
          }
        }
      },
      {
        name: "board_list",
        description: "List available InkVoice workspaces and the local whiteboard URL.",
        inputSchema: { type: "object", properties: {} }
      }
    ];
  }

  async callTool(name: string, rawArgs: Record<string, unknown>) {
    const normalizedName = name.replaceAll(".", "_");
    const boardId = normalizedName === "board_list" ? "" : this.resolveBoardId(typeof rawArgs.boardId === "string" ? rawArgs.boardId : undefined);

    if (normalizedName === "board_list") {
      const boards = this.host.store.getBoards().map((b) => ({
        id: b.id,
        name: b.name,
        description: b.description,
        workingDirectory: b.workingDirectory
      }));
      return this.buildMcpContent({ whiteboardUrl: this.host.publicBaseUrl, boards }, null);
    }

    if (normalizedName === "canvas_draw") {
      const state = readBoardCanvasState(this.host.store, boardId);
      const validated = validateDrawOp(state.activeScene, rawArgs);
      if (!validated.ok) throw new Error(validated.error);
      const committed = commitCanvasToolOp(this.host.store, boardId, validated.value);
      publishCanvasCommit({
        boardId,
        deskRevision: committed.deskRevision,
        activePageId: committed.desk.activePageId,
        scene: committed.scene,
        action: "draw"
      });
      const frame = committed.scene.frames[validated.value.frameId];
      const committedLayer = frame?.layers[validated.value.layerId];
      const layerStrokes =
        committedLayer && committedLayer.strokes.length <= 96
          ? summarizeLayerStrokes(committedLayer)
          : undefined;
      const shouldCapture = !validated.value.more && rawArgs.includeImage !== false;
      const snap = shouldCapture
        ? await this.requestBrowserSnapshot(boardId, committed.scene.id, 2_200)
        : undefined;
      const pngBase64 = decodePngBase64(snap?.pngDataUrl);
      const receipt = canvasToolReceipt({
        summary: `Drew layer "${validated.value.layerId}" on frame "${validated.value.frameId}" (${validated.value.strokes.length} strokes, ${validated.value.labels.length} labels).`,
        whiteboardUrl: this.host.publicBaseUrl,
        boardId,
        pageId: committed.scene.id,
        revision: committed.scene.revision,
        deskRevision: committed.deskRevision,
        frameId: validated.value.frameId,
        layerId: validated.value.layerId,
        acceptedStrokes: validated.value.strokes.length,
        acceptedLabels: validated.value.labels.length,
        warnings: validated.warnings,
        ...(layerStrokes ? { layerStrokes } : {}),
        manifest: committed.manifest,
        browserConnected: Boolean(pngBase64)
      })!;
      return this.buildMcpContent(receipt, pngBase64);
    }

    if (normalizedName === "canvas_diagram") {
      const state = readBoardCanvasState(this.host.store, boardId);
      const validated = validateDiagramOp(state.activeScene, rawArgs);
      if (!validated.ok) throw new Error(validated.error);
      const committed = commitCanvasToolOp(this.host.store, boardId, validated.value);
      publishCanvasCommit({
        boardId,
        deskRevision: committed.deskRevision,
        activePageId: committed.desk.activePageId,
        scene: committed.scene,
        action: "diagram"
      });
      const snap =
        rawArgs.includeImage !== false
          ? await this.requestBrowserSnapshot(boardId, committed.scene.id, 2_200)
          : undefined;
      const pngBase64 = decodePngBase64(snap?.pngDataUrl);
      const receipt = canvasToolReceipt({
        summary: `Updated diagram (${validated.value.nodes.length} nodes, ${validated.value.edges.length} edges, ${validated.value.groups.length} groups, ${validated.value.plots.length} plots).`,
        whiteboardUrl: this.host.publicBaseUrl,
        boardId,
        pageId: committed.scene.id,
        revision: committed.scene.revision,
        deskRevision: committed.deskRevision,
        warnings: validated.warnings,
        manifest: committed.manifest,
        browserConnected: Boolean(pngBase64)
      })!;
      return this.buildMcpContent(receipt, pngBase64);
    }

    if (normalizedName === "canvas_edit") {
      const state = readBoardCanvasState(this.host.store, boardId);
      const validated = validateEditOp(state.activeScene, rawArgs);
      if (!validated.ok) throw new Error(validated.error);
      const committed = commitCanvasToolOp(this.host.store, boardId, validated.value);
      publishCanvasCommit({
        boardId,
        deskRevision: committed.deskRevision,
        activePageId: committed.desk.activePageId,
        scene: committed.scene,
        action: "edit"
      });
      const snap =
        rawArgs.includeImage !== false
          ? await this.requestBrowserSnapshot(boardId, committed.scene.id, 2_200)
          : undefined;
      const pngBase64 = decodePngBase64(snap?.pngDataUrl);
      const receipt = canvasToolReceipt({
        summary: `Applied canvas edit (${validated.value.action}).`,
        whiteboardUrl: this.host.publicBaseUrl,
        boardId,
        pageId: committed.scene.id,
        revision: committed.scene.revision,
        deskRevision: committed.deskRevision,
        warnings: validated.warnings,
        manifest: committed.manifest,
        browserConnected: Boolean(pngBase64)
      })!;
      return this.buildMcpContent(receipt, pngBase64);
    }

    if (normalizedName === "canvas_board") {
      const action = typeof rawArgs.action === "string" ? rawArgs.action.trim() : "";
      if (action === "list_pages") {
        const state = readBoardCanvasState(this.host.store, boardId);
        const pages = state.desk.pageOrder
          .map((id) => state.desk.pages[id])
          .filter((p): p is CanvasSceneV2 => Boolean(p))
          .map((p) => ({
            pageId: p.id,
            title: p.title,
            revision: p.revision,
            style: p.style,
            active: p.id === state.desk.activePageId,
            frameCount: Object.keys(p.frames).length,
            nodeCount: Object.keys(p.nodes).length,
            updatedAt: p.updatedAt
          }));
        return this.buildMcpContent(
          { boardId, whiteboardUrl: this.host.publicBaseUrl, activePageId: state.desk.activePageId, pages },
          null
        );
      }
      if (action === "select_page") {
        const pageId = typeof rawArgs.pageId === "string" ? rawArgs.pageId.trim() : "";
        if (!pageId) throw new Error("pageId is required when action='select_page'.");
        const current = readBoardCanvasState(this.host.store, boardId);
        if (!current.desk.pages[pageId]) throw new Error(`Page not found: ${pageId}`);
        const updated = applyBoardUserCanvasPatch(this.host.store, boardId, { setActivePageId: pageId });
        publishCanvasCommit({
          boardId,
          deskRevision: updated.deskRevision,
          activePageId: updated.desk.activePageId,
          scene: updated.scene,
          action: "select_page"
        });
        return this.buildMcpContent(
          {
            summary: `Selected page "${updated.scene?.title ?? pageId}".`,
            boardId,
            pageId,
            deskRevision: updated.deskRevision,
            manifest: updated.scene ? buildSceneManifest(updated.scene) : null
          },
          null
        );
      }

      const validated = validateBoardOp(rawArgs);
      if (!validated.ok) throw new Error(validated.error);
      const committed = commitCanvasToolOp(this.host.store, boardId, validated.value);
      if (validated.value.action !== "inspect") {
        publishCanvasCommit({
          boardId,
          deskRevision: committed.deskRevision,
          activePageId: committed.desk.activePageId,
          scene: committed.scene,
          action: validated.value.action
        });
      }
      let frameLayers: Record<string, ReturnType<typeof summarizeLayerStrokes>> | undefined;
      if (validated.value.action === "inspect" && validated.value.frameId) {
        const targetFrame = committed.scene.frames[validated.value.frameId];
        if (targetFrame) {
          frameLayers = {};
          for (const lid of targetFrame.layerOrder) {
            const layer = targetFrame.layers[lid];
            if (layer) frameLayers[lid] = summarizeLayerStrokes(layer);
          }
        }
      }
      return this.buildMcpContent(
        {
          summary: `Board action "${validated.value.action}" completed.`,
          boardId,
          whiteboardUrl: this.host.publicBaseUrl,
          pageId: committed.scene.id,
          revision: committed.scene.revision,
          deskRevision: committed.deskRevision,
          manifest: committed.manifest,
          ...(frameLayers ? { frameLayers } : {})
        },
        null
      );
    }

    if (normalizedName === "canvas_snapshot") {
      const { payload, pngBase64 } = await this.captureSnapshot(boardId, {
        includeImage: rawArgs.includeImage !== false,
        includeSvg: rawArgs.includeSvg === true,
        saveFiles: rawArgs.saveFiles !== false
      });
      return this.buildMcpContent(payload, pngBase64);
    }

    if (normalizedName === "canvas_wait_for_user") {
      const prompt = typeof rawArgs.prompt === "string" ? rawArgs.prompt : "";
      const timeoutSeconds =
        typeof rawArgs.timeoutSeconds === "number" && Number.isFinite(rawArgs.timeoutSeconds)
          ? rawArgs.timeoutSeconds
          : 300;
      const waitResult = await this.waitForUserHandoff(boardId, prompt, timeoutSeconds);
      if (waitResult.timedOut) {
        const { payload, pngBase64 } = await this.captureSnapshot(boardId, {
          includeImage: true,
          saveFiles: rawArgs.saveFiles !== false
        });
        return this.buildMcpContent(
          {
            status: "timeout",
            message: "Timed out waiting for user confirmation; returning current whiteboard snapshot.",
            ...payload
          },
          pngBase64
        );
      }
      const submission = waitResult.submission!;
      const { payload, pngBase64 } = await this.captureSnapshot(boardId, {
        includeImage: true,
        saveFiles: rawArgs.saveFiles !== false,
        overrideBrowser: submission.pngDataUrl || submission.svg || submission.userMarks || submission.selectedIds
          ? {
              pngDataUrl: submission.pngDataUrl,
              svg: submission.svg,
              selectedIds: submission.selectedIds,
              userMarks: submission.userMarks
            }
          : undefined
      });
      return this.buildMcpContent(
        {
          status: submission.status,
          ...(submission.note?.trim() ? { userNote: submission.note.trim() } : {}),
          ...payload
        },
        pngBase64
      );
    }

    throw new Error(`Unknown InkVoice whiteboard MCP tool: ${name}`);
  }

  async handleJsonRpc(message: unknown, defaultBoardId?: string): Promise<JsonRpcResponse | undefined> {
    if (!isRecord(message)) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC message." } };
    }
    const id = (message.id ?? null) as JsonRpcId;
    const method = typeof message.method === "string" ? message.method : "";
    if (!method) {
      return { jsonrpc: "2.0", id, error: { code: -32600, message: "JSON-RPC method is required." } };
    }

    try {
      switch (method) {
        case "initialize": {
          const params = isRecord(message.params) ? message.params : {};
          const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
          const protocolVersion =
            requested === "2025-03-26" || requested === "2024-11-05" ? requested : "2025-03-26";
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: { tools: {}, resources: {} },
              serverInfo: { name: "inkvoice-whiteboard", version: "0.3.0" },
              instructions:
                "InkVoice is a live voice-first whiteboard. Draw with canvas_draw / canvas_diagram / canvas_edit, inspect the latest user-modified board and rendered PNG via canvas_snapshot, or pause for user annotation/confirmation with canvas_wait_for_user."
            }
          };
        }
        case "notifications/initialized":
        case "notifications/cancelled":
          return undefined;
        case "ping":
          return { jsonrpc: "2.0", id, result: {} };
        case "tools/list":
          return { jsonrpc: "2.0", id, result: { tools: this.listTools() } };
        case "tools/call": {
          const params = isRecord(message.params) ? message.params : {};
          const name = typeof params.name === "string" ? params.name : "";
          const rawArgs = isRecord(params.arguments) ? params.arguments : {};
          const args =
            defaultBoardId && rawArgs.boardId === undefined ? { ...rawArgs, boardId: defaultBoardId } : rawArgs;
          const result = await this.callTool(name, args);
          return { jsonrpc: "2.0", id, result };
        }
        case "resources/list":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              resources: [
                {
                  uri: "inkvoice://whiteboard/active",
                  name: "Active InkVoice Whiteboard Manifest",
                  description: "Authoritative JSON manifest of the current InkVoice whiteboard page (frames, layers, diagram nodes/edges, user marks).",
                  mimeType: "application/json"
                },
                {
                  uri: "inkvoice://whiteboard/active.svg",
                  name: "Active InkVoice Whiteboard SVG",
                  description: "Standalone SVG vector rendering of the current InkVoice whiteboard page.",
                  mimeType: "image/svg+xml"
                }
              ]
            }
          };
        case "resources/read": {
          const params = isRecord(message.params) ? message.params : {};
          const uri = typeof params.uri === "string" ? params.uri : "";
          const boardId = this.resolveBoardId(defaultBoardId);
          const state = readBoardCanvasState(this.host.store, boardId);
          if (uri === "inkvoice://whiteboard/active") {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                contents: [
                  {
                    uri,
                    mimeType: "application/json",
                    text: JSON.stringify(buildSceneManifest(state.activeScene), null, 2)
                  }
                ]
              }
            };
          }
          if (uri === "inkvoice://whiteboard/active.svg") {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                contents: [
                  {
                    uri,
                    mimeType: "image/svg+xml",
                    text: renderSceneV2Svg(state.activeScene)
                  }
                ]
              }
            };
          }
          return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown resource URI: ${uri}` } };
        }
        default:
          return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown MCP method: ${method}` } };
      }
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : "Whiteboard MCP request failed."
        }
      };
    }
  }
}
