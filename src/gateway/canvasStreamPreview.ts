import {
  applyCanvasOp,
  CANVAS_STYLES,
  validateDiagramOp,
  validateDrawOp,
  type CanvasSceneV2,
  type CanvasStyle
} from "../shared/canvasV2/index.js";
import { repairJsonPrefix } from "./voiceFolioPreview.js";

export interface CanvasStreamPreviewPayload {
  scene: CanvasSceneV2;
  activeFrameId?: string;
  activeLayerId?: string;
}

function normalizeToolName(name?: string | null): string {
  return name ? name.trim().toLowerCase().replace(/^mcp tool\s+/, "") : "";
}

export function isCanvasDrawToolName(name?: string | null): boolean {
  const n = normalizeToolName(name);
  return (
    n === "canvas_draw" ||
    n === "canvas.draw" ||
    n.endsWith(":canvas_draw") ||
    n.endsWith("/canvas_draw") ||
    n.endsWith("__canvas_draw")
  );
}

export function isCanvasDiagramToolName(name?: string | null): boolean {
  const n = normalizeToolName(name);
  return (
    n === "canvas_diagram" ||
    n.endsWith(":canvas_diagram") ||
    n.endsWith("/canvas_diagram") ||
    n.endsWith("__canvas_diagram") ||
    n === "canvas.diagram"
  );
}

export function isCanvasPreviewToolName(name?: string | null): boolean {
  return isCanvasDrawToolName(name) || isCanvasDiagramToolName(name);
}

export function agyCanvasArguments(
  title: string,
  input: unknown
): { kind: "draw" | "diagram"; args: unknown } | undefined {
  let toolName = title;
  let args = input;
  if (input && typeof input === "object" && "Arguments" in input) {
    const rec = input as { ToolName?: unknown; Arguments?: unknown };
    if (typeof rec.ToolName === "string") toolName = rec.ToolName;
    args = rec.Arguments;
  }
  if (isCanvasDrawToolName(toolName)) return { kind: "draw", args };
  if (isCanvasDiagramToolName(toolName)) return { kind: "diagram", args };
  return undefined;
}

/**
 * Count ONLY completely closed top-level elements inside a named JSON array field
 * (e.g. `"strokes": [ {...}, {...}, {partial...`). Never releases a half-streamed
 * object, tuple, or string at the tail so variable-width brushes never flicker mid-stroke.
 */
export function countCompleteArrayItems(text: string, fieldName: string): number {
  let arrayStart = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      const start = i + 1;
      i++;
      while (i < text.length) {
        const sc = text[i];
        if (escaped) escaped = false;
        else if (sc === "\\") escaped = true;
        else if (sc === '"') break;
        i++;
      }
      if (depth === 1 && text.slice(start, i) === fieldName) {
        let j = i + 1;
        while (/\s/.test(text[j] ?? "")) j++;
        if (text[j] === ":") {
          j++;
          while (/\s/.test(text[j] ?? "")) j++;
          if (text[j] === "[") {
            arrayStart = j;
            break;
          }
        }
      }
      continue;
    }
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth = Math.max(0, depth - 1);
  }

  if (arrayStart < 0) return 0;

  let count = 0;
  let elemDepth = 0;
  let quoted = false;
  let esc = false;
  let inPrimitive = false;

  for (let i = arrayStart + 1; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') {
        quoted = false;
        if (elemDepth === 0) count++;
      }
      continue;
    }
    if (c === '"') {
      quoted = true;
      continue;
    }
    if (c === "{" || c === "[") {
      elemDepth++;
      inPrimitive = false;
      continue;
    }
    if (c === "}" || c === "]") {
      if (elemDepth === 0) {
        if (inPrimitive) count++;
        break;
      }
      elemDepth--;
      if (elemDepth === 0) count++;
      continue;
    }
    if (elemDepth === 0) {
      if (c === ",") {
        if (inPrimitive) {
          count++;
          inPrimitive = false;
        }
      } else if (!/\s/.test(c)) {
        inPrimitive = true;
      }
    }
  }
  return count;
}

export function buildCanvasDrawPreview(
  baseScene: CanvasSceneV2,
  rawArgs: unknown,
  rawText?: string
): CanvasStreamPreviewPayload | null {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return null;
  const candidate = { ...(rawArgs as Record<string, unknown>) };

  if (rawText !== undefined) {
    if (Array.isArray(candidate.strokes)) {
      const complete = countCompleteArrayItems(rawText, "strokes");
      candidate.strokes = candidate.strokes.slice(0, complete);
    }
    if (Array.isArray(candidate.labels)) {
      const complete = countCompleteArrayItems(rawText, "labels");
      candidate.labels = candidate.labels.slice(0, complete);
    }
  }

  const validated = validateDrawOp(baseScene, candidate);
  if (!validated.ok) return null;
  const scene = applyCanvasOp(baseScene, validated.value);
  return {
    scene,
    activeFrameId: validated.value.frameId,
    activeLayerId: validated.value.layerId
  };
}

export function buildCanvasDiagramPreview(
  baseScene: CanvasSceneV2,
  rawArgs: unknown,
  rawText?: string
): CanvasStreamPreviewPayload | null {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return null;
  const candidate = { ...(rawArgs as Record<string, unknown>) };

  if (rawText !== undefined) {
    for (const key of ["nodes", "edges", "groups", "plots", "emphases"] as const) {
      if (Array.isArray(candidate[key])) {
        const complete = countCompleteArrayItems(rawText, key);
        candidate[key] = (candidate[key] as unknown[]).slice(0, complete);
      }
    }
  }

  const validated = validateDiagramOp(baseScene, candidate);
  if (!validated.ok) return null;
  const scene = applyCanvasOp(baseScene, validated.value);
  return { scene };
}

export function parseCanvasPreviewText(
  kind: "draw" | "diagram",
  baseScene: CanvasSceneV2,
  rawText: string
): CanvasStreamPreviewPayload | null {
  try {
    const parsed = JSON.parse(rawText);
    return kind === "draw"
      ? buildCanvasDrawPreview(baseScene, parsed)
      : buildCanvasDiagramPreview(baseScene, parsed);
  } catch {
    const repaired = repairJsonPrefix(rawText);
    if (!repaired) return null;
    return kind === "draw"
      ? buildCanvasDrawPreview(baseScene, repaired, rawText)
      : buildCanvasDiagramPreview(baseScene, repaired, rawText);
  }
}

// ---------------------------------------------------------------------------
// INK/2 NDJSON Streaming Fast Path (compiles 1:1 into CanvasSceneV2 draw ops)
// ---------------------------------------------------------------------------

export const liveDrawingV2Prompt = `Live whiteboard drawing (Canvas V2). Choose the visual style and brushes yourself to best match the subject and the user's request without adding unrequested aesthetics.
Output plain newline-delimited JSON records only (no markdown, prose, or tool calls); the gateway renders them live and commits them to the whiteboard.
Line 1: INK/2 {"frameId":"main","viewBox":[0,0,width,height],"style":"ink|sketch|wash|precision","title":"short title"} (dimensions 24..4096, origin top-left, y down).
Optional layer header: {"layer":"layerId","say":"optional brief narration cue"}.
One stroke per line: {"d":"M...","stroke":"#1a1a1a","strokeWidth":2,"fill":"none","opacity":1,"pressure":[0.2,1,0.3],"brush":"pen","id":"partId","clip":"M...Z"} (omit defaults; keep fill and stroke explicit and separate; compact tuple ["M...",stroke,strokeWidth,fill,opacity,pressure,brush,id,clip] is also valid).
For ink wash / Chinese ink painting (水墨画, style:"wash"): compose mainly with overlapping soft translucent brush:"wash" fills (stroke:"none", fillOpacity 0.12..0.65) and wide tapered brush:"wash" strokes instead of hard outlines, keep generous negative space, and use pure neutral monochrome ink grays (#181818..#b8b8b8) plus optional subtle cinnabar seal unless color is explicitly requested.
Optional local label per line: {"label":"text","x":100,"y":60,"size":14,"color":"ink"}.
Finish with: {"done":true,"title":"short title"}.`;

interface Ink2LayerBucket {
  layerId: string;
  say?: string;
  strokes: unknown[];
  labels: unknown[];
}

/**
 * Unified INK/2 NDJSON stream parser. Validates every completed stroke through
 * the EXACT same `validateDrawOp` + `applyCanvasOp` pipeline as `canvas_draw`.
 */
export class CanvasInk2Stream {
  private buffer = "";
  private size = 0;
  private state: "start" | "drawing" | "prose" | "sealed" = "start";
  private fenced = false;
  private error?: Error;
  private lastPreview = -Infinity;

  private frameId = "main";
  private viewBox?: [number, number, number, number];
  private style: CanvasStyle = "ink";
  private title = "";
  private placeBeside?: string;
  private side?: string;
  private layers: Ink2LayerBucket[] = [];

  constructor(
    private readonly getBaseScene: () => CanvasSceneV2,
    private readonly onPreview: (payload: CanvasStreamPreviewPayload) => void
  ) {}

  feed(chunk: string): string {
    if (this.state === "prose") return chunk;
    if (this.error) return "";
    this.size += chunk.length;
    this.buffer += chunk;

    if (this.state === "start") {
      let head = this.buffer.trimStart();
      if ("```".startsWith(head) && head && this.size < 128) return "";
      if (head.startsWith("```")) {
        const end = head.indexOf("\n");
        if (end < 0 && this.size < 128) return "";
        head = head.slice(end + 1).trimStart();
        this.fenced = true;
      }
      if ("INK/2".startsWith(head) && head.length < 5 && this.size < 128) return "";
      if (!head.startsWith("INK/2")) {
        this.state = "prose";
        return this.buffer;
      }
      this.buffer = head.slice(5);
      this.state = "drawing";
    }

    try {
      if (this.size > 768 * 1024) throw new Error("INK/2 stream too large");
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop()!;
      let changed = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || (this.fenced && this.state === "sealed" && trimmed === "```")) continue;
        this.record(JSON.parse(trimmed));
        changed = true;
      }

      const now = performance.now();
      const hasMarks = this.layers.some((l) => l.strokes.length > 0 || l.labels.length > 0);
      if (changed && hasMarks && (now - this.lastPreview >= 50 || this.state === "sealed")) {
        const preview = this.buildPreviewScene();
        if (preview) {
          this.onPreview(preview);
          this.lastPreview = now;
        }
      }
    } catch (err) {
      this.error = err instanceof Error ? err : new Error("Invalid INK/2 stream");
    }
    return "";
  }

  private ensureCurrentLayer(): Ink2LayerBucket {
    if (this.layers.length === 0) {
      this.layers.push({ layerId: "base", strokes: [], labels: [] });
    }
    return this.layers[this.layers.length - 1];
  }

  private record(value: unknown) {
    if (this.state === "sealed") throw new Error("Unexpected data after INK/2 done record");
    if (!this.viewBox) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Invalid INK/2 header object");
      }
      const hdr = value as Record<string, unknown>;
      if (typeof hdr.frameId === "string" && hdr.frameId.trim()) this.frameId = hdr.frameId.trim();
      if (typeof hdr.title === "string" && hdr.title.trim()) this.title = hdr.title.trim();
      if (typeof hdr.style === "string" && (CANVAS_STYLES as readonly string[]).includes(hdr.style)) {
        this.style = hdr.style as CanvasStyle;
      }
      if (typeof hdr.placeBeside === "string" && hdr.placeBeside.trim()) this.placeBeside = hdr.placeBeside.trim();
      if (typeof hdr.side === "string" && hdr.side.trim()) this.side = hdr.side.trim();

      const rawVb = hdr.viewBox;
      if (Array.isArray(rawVb) && rawVb.length === 2 && rawVb.every((n) => typeof n === "number")) {
        this.viewBox = [0, 0, rawVb[0], rawVb[1]];
      } else if (Array.isArray(rawVb) && rawVb.length === 4 && rawVb.every((n) => typeof n === "number")) {
        this.viewBox = rawVb as [number, number, number, number];
      } else {
        throw new Error("INK/2 header requires viewBox [0,0,w,h] or [w,h]");
      }
      return;
    }

    if (Array.isArray(value)) {
      this.ensureCurrentLayer().strokes.push(value);
      return;
    }
    if (!value || typeof value !== "object") throw new Error("Invalid INK/2 record");
    const rec = value as Record<string, unknown>;

    if (rec.done === true) {
      if (typeof rec.title === "string" && rec.title.trim()) this.title = rec.title.trim();
      this.state = "sealed";
      return;
    }

    if (typeof rec.layer === "string" && rec.layer.trim()) {
      this.layers.push({
        layerId: rec.layer.trim(),
        ...(typeof rec.say === "string" && rec.say.trim() ? { say: rec.say.trim() } : {}),
        strokes: [],
        labels: []
      });
      return;
    }

    if ((typeof rec.label === "string" || typeof rec.text === "string") && !("d" in rec) && !("path" in rec)) {
      this.ensureCurrentLayer().labels.push(rec);
      return;
    }

    this.ensureCurrentLayer().strokes.push(rec);
  }

  private toToolInputs(): Array<Record<string, unknown>> {
    const nonEmpty = this.layers.filter((l) => l.strokes.length > 0 || l.labels.length > 0);
    return nonEmpty.map((layer, idx) => ({
      frameId: this.frameId,
      layerId: layer.layerId,
      ...(idx === 0 && this.viewBox ? { viewBox: this.viewBox } : {}),
      ...(idx === 0 && this.title ? { title: this.title } : {}),
      ...(idx === 0 ? { style: this.style } : {}),
      ...(idx === 0 && this.placeBeside ? { placeBeside: this.placeBeside } : {}),
      ...(idx === 0 && this.side ? { side: this.side } : {}),
      ...(layer.say ? { say: layer.say } : {}),
      more: idx < nonEmpty.length - 1,
      strokes: layer.strokes,
      labels: layer.labels
    }));
  }

  private buildPreviewScene(): CanvasStreamPreviewPayload | null {
    let scene = this.getBaseScene();
    let activeLayerId: string | undefined;
    const inputs = this.toToolInputs();
    for (const input of inputs) {
      const res = validateDrawOp(scene, input);
      if (!res.ok) continue;
      scene = applyCanvasOp(scene, res.value);
      activeLayerId = res.value.layerId;
    }
    if (!activeLayerId) return null;
    return { scene, activeFrameId: this.frameId, activeLayerId };
  }

  finish(): Array<Record<string, unknown>> | null {
    if (this.state === "prose" || this.state === "start") return null;
    this.feed("\n");
    if (this.error) throw this.error;
    if (this.state !== "sealed") throw new Error("Incomplete INK/2 stream");
    const inputs = this.toToolInputs();
    if (!inputs.length) throw new Error("Empty INK/2 stream");
    return inputs;
  }
}
