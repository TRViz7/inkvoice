import { parseInkPathPrefix, serializeInkPath } from "../shared/inkPath.js";
import { inkCoordRange, normalizeInk } from "../shared/voiceInk.js";
import { normalizeVoiceFolioPayload, resolveFolioEdit, voiceFolioArguments, type VoiceFolio } from "../shared/voiceFolio.js";
import type { CanvasSceneV2 } from "../shared/canvasV2/types.js";
import {
  buildCanvasDiagramPreview,
  buildCanvasDrawPreview,
  isCanvasDiagramToolName,
  isCanvasDrawToolName,
  parseCanvasPreviewText,
  type CanvasStreamPreviewPayload
} from "./canvasStreamPreview.js";

/**
 * Resilient streaming JSON prefix repair — ONLY for live preview rendering.
 * Never pass a repaired prefix to the authoritative tool executor.
 *
 * Handles arbitrary mid-token truncation: unclosed strings, trailing escape characters,
 * dangling object keys (`{"op":` or `{"a":1,"b`), dangling numbers (`-`, `12.`, `1e`),
 * incomplete keywords (`tr`, `fa`, `nu`), and trailing commas.
 */
export function repairJsonPrefix(rawText: string): unknown {
  let text = rawText.trimStart();
  if (!text || text[0] !== "{") return null;

  const stack: ("{" | "[")[] = [];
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
    if (c === '"') inString = true;
    else if (c === "{" || c === "[") {
      stack.push(c);
      if (stack.length > 24) return null;
    } else if (c === "}" || c === "]") {
      stack.pop();
    }
  }

  let prefix = text;
  if (inString) {
    // Strip trailing odd backslashes so closing quote doesn't get escaped.
    if (escaped) prefix = prefix.slice(0, -1);
    prefix += '"';
  } else {
    // Strip incomplete trailing non-string tokens (partial booleans/null, trailing sign/decimal/exponent).
    prefix = prefix.trimEnd();
    prefix = prefix.replace(/(?:[-+]|(?:\d+\.)|(?:\d+(?:\.\d+)?[eE][-+]?)|t|tr|tru|f|fa|fal|fals|n|nu|nul)$/, "").trimEnd();
  }

  // Iteratively strip dangling commas, dangling colons (`"key":`), and dangling object keys (`{"a":1,"k"`).
  for (let guard = 0; guard < 8; guard++) {
    const before = prefix;
    prefix = prefix.trimEnd();
    if (prefix.endsWith(",")) {
      prefix = prefix.slice(0, -1).trimEnd();
    }
    // Dangling `"key":` with no value yet
    prefix = prefix.replace(/,?\s*"(?:\\.|[^"\\])*"\s*:\s*$/, "").trimEnd();
    // Dangling `"key"` directly inside an object (`{ "key"` or `, "key"`) without `:`
    const top = stack[stack.length - 1];
    if (top === "{") {
      const danglingKey = /([,{]\s*)"(?:\\.|[^"\\])*"\s*$/.exec(prefix);
      if (danglingKey) {
        prefix = prefix.slice(0, danglingKey.index) + (danglingKey[1].trimStart().startsWith("{") ? "{" : "");
      }
    }
    if (prefix === before) break;
  }

  const closing = stack
    .slice()
    .reverse()
    .map(ch => (ch === "{" ? "}" : "]"))
    .join("");
  return JSON.parse(prefix + closing);
}

function previewBoundary(text: string) {
  let keyStart = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"') continue;
    const start = ++i;
    let escaped = false;
    while (i < text.length) {
      const c = text[i];
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') break;
      i++;
    }
    if (text.slice(start, i) !== "steps") continue;
    let j = i + 1;
    while (/\s/.test(text[j] ?? "")) j++;
    if (text[j++] !== ":") continue;
    while (/\s/.test(text[j] ?? "")) j++;
    if (text[j] === "[") {
      keyStart = j;
      break;
    }
  }
  if (keyStart < 0) return { complete: 0, closedStroke: false };
  let objects = 0, objectDepth = 0, arrayDepth = 1, quoted = false, escaped = false;
  for (let i = keyStart + 1; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "{") objectDepth++;
    else if (c === "}") {
      objectDepth--;
      if (objectDepth === 0 && arrayDepth === 1) objects++;
    } else if (c === "[") arrayDepth++;
    else if (c === "]") {
      arrayDepth--;
      if (arrayDepth === 0) break;
    }
  }
  // At depth 2 we're between strokes. A pressure array or points array
  // inside a still-open stroke is deeper and must not release that stroke.
  const closedStroke = !quoted && objectDepth === 1 && arrayDepth <= 2 && /[\]}"],?\s*$/.test(text.trimEnd());
  return { complete: objects, closedStroke };
}

function parsePreviewArguments(text: string) {
  try {
    return buildPreviewFolio(JSON.parse(text));
  } catch {
    const parsed = repairJsonPrefix(text);
    return parsed ? buildPreviewFolio(parsed, text) : null;
  }
}

/**
 * Sanitize an in-progress stroke at the streaming tail so a SINGLE long path or polyline/curve
 * draws progressively as coordinates stream in, rather than waiting for the whole stroke to finish.
 */
function sanitizeStreamingStroke(raw: unknown, extending: boolean, framed: boolean): Record<string, unknown> | null {
  if (!raw || (typeof raw !== "object" && typeof raw !== "string")) return null;
  if (Array.isArray(raw)) {
    // Support compact tuple strokes `["M...", width, opacity, profile, color, id, clip, brush]`
    if (!raw.length || typeof raw[0] !== "string") return null;
    // Defer pure-fill silhouettes (width === 0) until closed so partial polygons do not flicker.
    if (raw[1] === 0) return null;
    const [minCoord, maxCoord] = inkCoordRange(extending, framed);
    const cmds = parseInkPathPrefix(raw[0], minCoord, maxCoord);
    if (!cmds) return null;
    const serialized = serializeInkPath(cmds);
    return {
      kind: "path",
      path: serialized,
      d: serialized,
      ...(typeof raw[1] === "number" && raw[1] > 0 ? { width: raw[1] } : {}),
      ...(typeof raw[2] === "number" ? { opacity: raw[2] } : {}),
      ...(Array.isArray(raw[3]) ? { pressureProfile: raw[3] } : {}),
      ...(typeof raw[4] === "string" ? { color: raw[4] } : {}),
      ...(typeof raw[5] === "string" ? { id: raw[5] } : {}),
      ...(typeof raw[6] === "string" ? { clip: raw[6] } : {}),
      ...(typeof raw[7] === "string" ? { brush: raw[7] } : {})
    };
  }
  const rec: Record<string, unknown> = typeof raw === "string" ? { d: raw } : { ...(raw as Record<string, unknown>) };
  // Defer filled silhouettes / translucent washes until closed so partial shapes do not flash.
  if (rec.fill === true || rec.width === 0 || rec.layer === "wash" || rec.kind === "fill") return null;
  const [minCoord, maxCoord] = inkCoordRange(extending, framed);
  const rawPath = rec.path ?? rec.d;

  if (typeof rawPath === "string" && rawPath.trim()) {
    const cmds = parseInkPathPrefix(rawPath, minCoord, maxCoord);
    if (!cmds) return null;
    const serialized = serializeInkPath(cmds);
    return { ...rec, kind: "path", path: serialized, d: serialized };
  }

  if (Array.isArray(rec.points)) {
    const flatRaw = rec.points.every(pt => Array.isArray(pt) && pt.length === 2)
      ? (rec.points as unknown[][]).flat()
      : rec.points;
    const validNums = flatRaw.filter((n): n is number => typeof n === "number" && Number.isFinite(n));
    const evenLen = validNums.length - (validNums.length % 2);
    if (evenLen < 4) return null;
    const trimmed = validNums.slice(0, evenLen);
    if (rec.kind === "curve" && trimmed.length < 6) return null;
    if ((rec.kind === "oval" || rec.kind === "rect" || rec.kind === "arrow" || rec.kind === "dash" || rec.kind === "hatch" || rec.kind === "stamp") && trimmed.length !== 4) {
      return null;
    }
    return { ...rec, points: trimmed };
  }
  return null;
}

function buildPreviewFolio(rawArgs: unknown, rawText?: string): VoiceFolio | null {
  const data = voiceFolioArguments(rawArgs);
  const ink = data.ink && typeof data.ink === "object" ? (data.ink as Record<string, unknown>) : null;
  const isWhiteboard = data.kind === "whiteboard" || Boolean(ink);
  if (!isWhiteboard) return null;

  if (typeof data.title !== "string" || !data.title.trim()) {
    data.title = "手写白板";
  }

  if (Array.isArray(ink?.steps)) {
    if (ink.delivery === 'review' && ink.style !== 'sketch') return null;
    // A replacement is atomic. Never erase the old part for an incomplete redraw.
    if (ink.steps.some(step => ['transform','move','redraw','erase','delete','update'].includes(step?.op))) return null;
    const { complete, closedStroke } = rawText !== undefined ? previewBoundary(rawText) : { complete: ink.steps.length, closedStroke: true };
    const steps = ink.steps.slice(0, complete);
    const tail = ink.steps[complete] as Record<string, unknown> | undefined;
    if (tail && typeof tail === "object") {
      const rawStrokes = tail.strokes ?? tail.paths;
      if ((tail.op === "sketch" || tail.op === "add") && Array.isArray(rawStrokes) && rawStrokes.length) {
        const extending = tail.op === "add" || ink.operation === "append";
        const hasValidViewBox = Array.isArray(tail.viewBox) && (
          (tail.viewBox.length === 2 && tail.viewBox.every(n => typeof n === "number" && Number.isFinite(n) && n >= 40)) ||
          (tail.viewBox.length === 4 && tail.viewBox.every(n => typeof n === "number" && Number.isFinite(n)) && tail.viewBox[2] >= 40 && tail.viewBox[3] >= 40)
        );
        const framed = hasValidViewBox || tail.op === "add" || Boolean(tail.to && ink.operation === "append");
        const finalizedStrokes = closedStroke ? rawStrokes : rawStrokes.slice(0, -1);
        // Only emit complete closed strokes for framed/brush styles so variable-width pen/pencil
        // outlines never flash or re-trace mid-stroke while JSON tokens stream in.
        const tailStroke = closedStroke || framed || ink.style === "precision" || ink.style === "sketch" || ink.style === "wash"
          ? null
          : sanitizeStreamingStroke(rawStrokes[rawStrokes.length - 1], extending, false);
        const strokes = tailStroke ? [...finalizedStrokes, tailStroke] : finalizedStrokes;
        if (strokes.length) {
          steps.push({ ...tail, label: undefined, text: undefined, strokes, paths: undefined });
        }
      } else if (tail.op === "plot" && typeof tail.fn === "string" && tail.fn.trim().length > 0 && rawText?.includes(`"${tail.fn}"`)) {
        steps.push(tail);
      }
    }
    if (!steps.length) return null;
    data.ink = { ...ink, steps };
  } else {
    return null;
  }

  delete data.arguments;
  delete data.diagram;
  const payload = normalizeVoiceFolioPayload(data, { fallbackId: "preview" });
  const folio = payload.folio ? resolveFolioEdit(payload.folio, payload.mode) : null;
  if (!folio || !normalizeInk(folio.ink)) return null;
  return folio;
}

type ToolFragment = { index?: number; function?: { name?: string; arguments?: string } };
type StreamFrame = {
  type?: string;
  output_index?: number;
  item?: { type?: string; name?: string; arguments?: string };
  delta?: string;
  arguments?: string;
  choices?: { delta?: { tool_calls?: ToolFragment[] } }[];
};

const PREVIEW_THROTTLE_MS = 90;

export function isFolioPresentToolName(name?: string | null): boolean {
  if (!name) return false;
  const normalized = name.trim().toLowerCase().replace(/^mcp tool\s+/, '');
  return (
    normalized === "folio_present" ||
    normalized === "folio.present" ||
    normalized.endsWith(":folio_present") ||
    normalized.endsWith("/folio_present") ||
    normalized.endsWith("__folio_present")
  );
}

export function agyFolioArguments(title: string, input: unknown) {
  if (!input || typeof input !== 'object' || !('Arguments' in input)) {
    return isFolioPresentToolName(title) ? input : undefined;
  }
  const name = 'ToolName' in input && typeof input.ToolName === 'string' ? input.ToolName : title;
  return isFolioPresentToolName(name) ? input.Arguments : undefined;
}

export function createFolioPreviewStream(
  emit: (folio: VoiceFolio) => void,
  canvasOptions?: {
    getBaseScene: () => CanvasSceneV2;
    emitCanvas: (preview: CanvasStreamPreviewPayload) => void;
  }
) {
  const calls = new Map<
    number,
    { kind: "folio" | "canvas_draw" | "canvas_diagram"; text: string; last: number; lastEmittedSig: string; timer?: ReturnType<typeof setTimeout> }
  >();
  let lastObjectSig = "";
  let lastCanvasObjectSig = "";

  function emitIfChanged(folio: VoiceFolio | null, call?: { lastEmittedSig: string }) {
    if (!folio) return;
    const sig = JSON.stringify({ ...folio, updatedAt: undefined });
    if (call) {
      if (sig === call.lastEmittedSig) return;
      call.lastEmittedSig = sig;
    } else {
      if (sig === lastObjectSig) return;
      lastObjectSig = sig;
    }
    emit(folio);
  }

  function emitCanvasIfChanged(preview: CanvasStreamPreviewPayload | null, call?: { lastEmittedSig: string }) {
    if (!preview || !canvasOptions) return;
    const sig = JSON.stringify({ ...preview.scene, updatedAt: undefined });
    if (call) {
      if (sig === call.lastEmittedSig) return;
      call.lastEmittedSig = sig;
    } else {
      if (sig === lastCanvasObjectSig) return;
      lastCanvasObjectSig = sig;
    }
    canvasOptions.emitCanvas(preview);
  }

  function flush(index: number) {
    const call = calls.get(index);
    if (!call) return;
    const wait = call.last ? PREVIEW_THROTTLE_MS - (Date.now() - call.last) : 0;
    if (wait > 0) {
      if (!call.timer) {
        call.timer = setTimeout(() => {
          call.timer = undefined;
          flush(index);
        }, wait);
      }
      return;
    }
    if (call.timer) clearTimeout(call.timer);
    call.timer = undefined;
    call.last = Date.now();
    try {
      if (call.kind === "canvas_draw" && canvasOptions) {
        emitCanvasIfChanged(parseCanvasPreviewText("draw", canvasOptions.getBaseScene(), call.text), call);
      } else if (call.kind === "canvas_diagram" && canvasOptions) {
        emitCanvasIfChanged(parseCanvasPreviewText("diagram", canvasOptions.getBaseScene(), call.text), call);
      } else {
        emitIfChanged(parsePreviewArguments(call.text), call);
      }
    } catch {
      // A malformed prefix or disconnected preview never interrupts model streaming.
    }
  }

  function append(index: number, name?: string, delta?: string) {
    if (!calls.has(index)) {
      if (isFolioPresentToolName(name)) {
        calls.set(index, { kind: "folio", text: "", last: 0, lastEmittedSig: "" });
      } else if (canvasOptions && isCanvasDrawToolName(name)) {
        calls.set(index, { kind: "canvas_draw", text: "", last: 0, lastEmittedSig: "" });
      } else if (canvasOptions && isCanvasDiagramToolName(name)) {
        calls.set(index, { kind: "canvas_diagram", text: "", last: 0, lastEmittedSig: "" });
      }
    }
    const call = calls.get(index);
    if (!call || typeof delta !== "string" || !delta) return;
    if (call.text.length + delta.length > 196608) {
      if (call.timer) clearTimeout(call.timer);
      calls.delete(index);
      return;
    }
    call.text += delta;
    flush(index);
  }

  function finish(index: number, name: string | undefined, argumentsText: string | undefined) {
    if (!calls.has(index)) {
      if (isFolioPresentToolName(name)) {
        calls.set(index, { kind: "folio", text: "", last: 0, lastEmittedSig: "" });
      } else if (canvasOptions && isCanvasDrawToolName(name)) {
        calls.set(index, { kind: "canvas_draw", text: "", last: 0, lastEmittedSig: "" });
      } else if (canvasOptions && isCanvasDiagramToolName(name)) {
        calls.set(index, { kind: "canvas_diagram", text: "", last: 0, lastEmittedSig: "" });
      }
    }
    const call = calls.get(index);
    if (!call || typeof argumentsText !== "string") return;
    if (call.timer) clearTimeout(call.timer);
    call.timer = undefined;
    call.text = argumentsText;
    call.last = 0;
    flush(index);
    calls.delete(index);
  }

  function feedObject(rawObject: unknown) {
    try {
      if (typeof rawObject === "string") {
        emitIfChanged(parsePreviewArguments(rawObject));
        return;
      }
      if (rawObject && typeof rawObject === "object") {
        emitIfChanged(buildPreviewFolio(rawObject));
      }
    } catch {
      // Never interrupt CLI runtime stream.
    }
  }

  function feedCanvasObject(kind: "draw" | "diagram", rawObject: unknown) {
    if (!canvasOptions) return;
    try {
      const base = canvasOptions.getBaseScene();
      if (typeof rawObject === "string") {
        emitCanvasIfChanged(parseCanvasPreviewText(kind, base, rawObject));
        return;
      }
      if (rawObject && typeof rawObject === "object") {
        emitCanvasIfChanged(
          kind === "draw"
            ? buildCanvasDrawPreview(base, rawObject)
            : buildCanvasDiagramPreview(base, rawObject)
        );
      }
    } catch {
      // Never interrupt CLI runtime stream.
    }
  }

  const handler = (raw: unknown) => {
    try {
      const frame = raw as StreamFrame;
      if (frame.type === "response.output_item.added" && frame.item?.type === "function_call") {
        const pending = calls.get(frame.output_index ?? 0);
        if (pending?.timer) clearTimeout(pending.timer);
        calls.delete(frame.output_index ?? 0);
        append(frame.output_index ?? 0, frame.item.name, frame.item.arguments);
      } else if (frame.type === "response.function_call_arguments.delta") {
        append(frame.output_index ?? 0, undefined, frame.delta);
      } else if (frame.type === "response.function_call_arguments.done") {
        finish(frame.output_index ?? 0, undefined, frame.arguments);
      } else if (frame.type === "response.output_item.done" && frame.item?.type === "function_call" && calls.has(frame.output_index ?? 0)) {
        finish(frame.output_index ?? 0, frame.item.name, frame.item.arguments);
      } else {
        for (const tool of frame.choices?.[0]?.delta?.tool_calls ?? []) {
          append(tool.index ?? 0, tool.function?.name, tool.function?.arguments);
        }
      }
    } catch {
      // A malformed partial frame or disconnected preview must never interrupt the SDK stream.
    }
  };

  function close() {
    for (const call of calls.values()) if (call.timer) clearTimeout(call.timer);
    calls.clear();
  }
  return Object.assign(handler, { append, finish, feedObject, feedCanvasObject, close });
}
