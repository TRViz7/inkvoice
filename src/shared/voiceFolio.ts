import { isInkAnchor, normalizeInk, type VoiceInk, type VoiceInkStep } from "./voiceInk.js";
import { attachInk } from "./inkPlacement.js";

export type VoiceFolioKind = "whiteboard";

export type VoiceFolioPresentMode = "push" | "update" | "clear";

export function sketchNavigation(message: string) {
  const text = message.trim().replace(/[。！!？?.]+$/u, "").replace(/^(?:请|麻烦)?(?:帮我|给我)?/, "").replace(/[吧啊呀]$/, "");
  if (/^(?:(?:新建|新开|另开|另起|再开|换)(?:一?[个张块页])?(?:新|空白)?(?:白板|画板|画布)|另起一页|(?:open |create )?(?:a )?(?:fresh|new) (?:canvas|whiteboard))$/iu.test(text)) return "new";
  if (/^(?:(?:回到|返回|查看|看下|看一下|看看|显示|回顾)(?:一下)?(?:全图|整张白板|整个画布|整体布局)|fit all|show (?:the )?(?:whole board|entire canvas))$/iu.test(text)) return "fit";
}

/** Whole navigation requests only. Preserve any additional editing or discussion instructions. */
export function isReopenInkCommand(text: string) {
  const phrase = text.toLowerCase().replace(/[\s\p{P}]/gu, "");
  if (/^(?:please)?(?:open|reopen|show|bringback|gobackto)(?:me)?(?:the|my)?(?:last|previous)?(?:whiteboard|canvas|sketch|drawing)(?:again)?$/.test(phrase)) return true;
  const request = phrase.replace(/^(?:麻烦|请)?你?(?:帮我|给我|让我)?/, "").replace(/(?:给我看看|让我看看|看一下|看看|一下)?[吧啊呀吗]?$/, "");
  const open = /^(?:重新|继续|再|直接)?(?:打开|调出来|调出|切回|回到|展示|显示|恢复|看看|看一下)(?:一下)?/;
  const suffix = /(?:重新|再)?(?:打开|调出来|调出|展示出来|显示出来)$/;
  const target = open.test(request) ? request.replace(open, "")
    : suffix.test(request) ? request.replace(/^把/, "").replace(suffix, "") : "";
  // ASR often transcribes 画 as 话. Require a reference to an earlier picture in that case.
  if (/^(?:之前|刚才|刚刚|前面|上次|上一轮|原来|最近)的?(?:那[个张幅])?话$/.test(target)) return true;
  return /^(?:之前|刚才|刚刚|前面|上次|上一轮|原来|最近)?(?:咱们|我们|你|我)?(?:聊过|聊|讨论过|讨论|画过|画|做)?的?(?:那|这|上一|上)?[个张幅页块]?(?:画布|画板|白板|草图|图画|手绘图|图|画)$/.test(target);
}

export const diagramIcons = ["client", "api", "db", "queue", "storage", "worker", "model", "note", "person", "idea"] as const;
export interface VoiceDiagram {
  title?: string;
  nodes: { id: string; label: string; detail?: string; icon: typeof diagramIcons[number] }[];
  edges: { from: string; to: string; label?: string }[];
}

function diagramSteps(diagram: VoiceDiagram): VoiceInkStep[] {
  const steps: VoiceInkStep[] = [];
  const seen = new Set<string>();
  for (const node of diagram.nodes) {
    steps.push({ id: node.id, op: "box", text: Array.from(node.label).slice(0, 30).join(""), cue: node.label });
    seen.add(node.id);
    for (const edge of diagram.edges) {
      if ((node.id === edge.to || node.id === edge.from) && seen.has(edge.from) && seen.has(edge.to)) {
        steps.push({ id: `edge-${steps.length}`, op: "arrow", from: edge.from, to: edge.to, text: edge.label?.slice(0, 10) });
      }
    }
  }
  return steps;
}

function normalizeDiagram(value: unknown): VoiceDiagram | undefined {
  const input = asRecord(value);
  if (!Array.isArray(input.nodes)) return;
  const ids = new Set<string>();
  const nodes: VoiceDiagram["nodes"] = [];
  for (const raw of input.nodes.slice(0, 12)) {
    const node = asRecord(raw);
    const id = cleanText(node.id);
    const label = cleanText(node.label);
    if (!id || !label || ids.has(id)) continue;
    ids.add(id);
    const icon = diagramIcons.find((name) => name === node.icon) ?? "note";
    nodes.push({ id, label, detail: cleanText(node.detail) || undefined, icon });
  }
  if (!nodes.length) return;
  const edges: VoiceDiagram["edges"] = [];
  if (Array.isArray(input.edges)) {
    for (const raw of input.edges.slice(0, 24)) {
      const edge = asRecord(raw);
      const from = cleanText(edge.from);
      const to = cleanText(edge.to);
      if (from !== to && ids.has(from) && ids.has(to)) edges.push({ from, to, label: cleanText(edge.label) || undefined });
    }
  }
  return { title: cleanText(input.title) || undefined, nodes, edges };
}

export interface VoiceFolio {
  id: string;
  folioNumber: number;
  kind: VoiceFolioKind;
  kicker: string;
  title: string;
  version: number;
  updatedAt: string;
  diagram?: VoiceDiagram;
  ink?: VoiceInk;
  sceneV2?: import("./canvasV2/types.js").CanvasSceneV2;
}

export interface VoiceFolioToolPayload {
  mode: VoiceFolioPresentMode;
  folio: VoiceFolio | null;
}

export interface NormalizeFolioOptions {
  fallbackId?: string;
  folioNumber?: number;
  now?: string;
}

export function voiceFolioArguments(raw: unknown) {
  const input = asRecord(raw);
  const merged = { ...asRecord(input.arguments), ...input };
  const outerSteps = Array.isArray(merged.steps) ? merged.steps : undefined;
  const rawInk = merged.ink && typeof merged.ink === "object" && !Array.isArray(merged.ink)
    ? (merged.ink as Record<string, unknown>)
    : undefined;
  if (outerSteps && (!rawInk || !Array.isArray(rawInk.steps))) {
    merged.ink = {
      ...(merged.style !== undefined && { style: merged.style }),
      ...(merged.delivery !== undefined && { delivery: merged.delivery }),
      ...(merged.more !== undefined && { more: merged.more }),
      ...(merged.operation !== undefined && { operation: merged.operation }),
      ...rawInk,
      steps: outerSteps
    };
  }
  return merged;
}

export function normalizeVoiceFolioPayload(
  rawInput: unknown,
  options: NormalizeFolioOptions = {}
): VoiceFolioToolPayload {
  const input = voiceFolioArguments(rawInput);
  const rawMode = asLower(input.mode ?? input.action);
  const mode: VoiceFolioPresentMode =
    rawMode === "clear" || rawMode === "close" || rawMode === "dismiss"
      ? "clear"
      : rawMode === "update" || rawMode === "revise" || rawMode === "patch"
        ? "update"
        : "push";

  if (mode === "clear") {
    return { mode: "clear", folio: null };
  }

  const now = options.now ?? new Date().toISOString();
  const rawKind = asLower(input.kind ?? input.layout ?? input.template);
  const ink = normalizeInk(input.ink);
  const diagram = ink ? undefined : normalizeDiagram(input.diagram);

  // Pure whiteboard mode: reject non-whiteboard briefing card payloads (dossier/compare/manuscript/chronicle/decision).
  if (!ink && !diagram && rawKind !== "whiteboard") {
    return { mode, folio: null };
  }

  const title = cleanText(input.title ?? input.heading) || "手写白板";
  const kicker = cleanText(input.kicker ?? input.category ?? input.label) || "手写白板";
  const id = cleanText(input.id ?? input.folioId) || options.fallbackId || `folio-${Date.now()}`;
  const versionRaw = Number(input.version);
  const version = Number.isInteger(versionRaw) && versionRaw > 0 ? versionRaw : 1;
  const folioNumberRaw = Number(input.folioNumber ?? options.folioNumber ?? 1);
  const folioNumber = Number.isInteger(folioNumberRaw) && folioNumberRaw > 0 ? folioNumberRaw : 1;

  const folio: VoiceFolio = {
    id,
    folioNumber,
    kind: "whiteboard",
    kicker,
    title,
    version,
    updatedAt: cleanText(input.updatedAt) || now,
    diagram,
    ink: ink ?? (diagram ? undefined : normalizeInk({ steps: [{ op: "write", text: title }] }))
  };

  return { mode, folio };
}

export function drawingSteps(page: VoiceFolio): VoiceInkStep[] {
  return page.ink?.steps ?? (page.diagram ? diagramSteps(page.diagram) : []);
}

// Some tools omit operation on a targeted edit or omit mode='update' while referencing existing IDs.
// Treat in-place edits consistently so corrections never spawn a duplicate blank sheet.
export function resolveFolioEdit(
  page: VoiceFolio,
  mode: VoiceFolioPresentMode,
  existingIds?: ReadonlySet<string>
): VoiceFolio {
  const ink = page.ink;
  if (!ink || ink.operation === "append") return page;
  // A complete composition can reuse IDs and add to its own first step,
  // including an update that replaces an offscreen draft on the same sheet.
  if (ink.steps[0]?.viewBox && !ink.steps[0].at) return page;
  if (mode === "update" && ink.steps[0]?.op === "sketch" && ink.steps[0].at) {
    return { ...page, ink: { ...ink, operation: "append" } };
  }
  const editOps = new Set<VoiceInkStep["op"]>(["transform", "erase", "add", "circle", "underline", "strike", "point", "callout"]);
  const hasEditOp = ink.steps.some(step => editOps.has(step.op));
  const referencesExisting = existingIds?.size
    ? ink.steps.some(step =>
        (step.to && existingIds.has(step.to)) ||
        (step.from && existingIds.has(step.from)) ||
        (step.relativeTo && existingIds.has(step.relativeTo)) ||
        Boolean(step.members?.some(id => existingIds.has(id)))
      )
    : false;
  if (mode === "update" && (hasEditOp || referencesExisting || ink.steps.every(step =>
    !!step.to && (!step.strokes || step.op === "add" || (step.op === "sketch" && step.side !== "separate"))))) {
    return { ...page, ink: { ...ink, operation: "append" } };
  }
  if (referencesExisting && (hasEditOp || ink.steps.every(step => step.side !== "separate"))) {
    return { ...page, ink: { ...ink, operation: "append" } };
  }
  return page;
}

export function existingInkIds(page?: VoiceFolio | null): Set<string> {
  const ids = new Set<string>();
  if (!page || page.kind !== "whiteboard") return ids;
  for (const step of drawingSteps(page)) {
    ids.add(step.id);
    for (const stroke of step.strokes ?? []) {
      if (stroke.id) ids.add(stroke.id);
      if (stroke.name) ids.add(stroke.name);
    }
  }
  return ids;
}

export function mergeUpdatedFolio(previous: VoiceFolio, incoming: VoiceFolio, message = ""): VoiceFolio {
  if (incoming.ink?.operation === "append" && previous.kind === "whiteboard") {
    // An append call has its own step-1, step-2 etc. Preserve the original IDs
    // for later references and resolve local links in drawing order.
    const steps = [...drawingSteps(previous)];
    const existingSketches = new Set(steps.filter(s => s.op === "sketch").map(s => s.id));
    const used = new Set(steps.flatMap(step => [step.id, ...(step.strokes?.flatMap(s => s.id ? [s.id] : []) ?? [])]));
    const local = new Map<string, string>();
    const resolve = (ref?: string) => ref ? local.get(ref) ?? ref : undefined;
    const reserve = (original: string, anchor: boolean) => {
      let id = original;
      let next = steps.length + 1;
      while (used.has(id)) id = `step-${next++}`;
      used.add(id);
      if (anchor) local.set(original, id);
      return id;
    };
    const additions = incoming.ink.steps.map(rawStep => {
      let step = rawStep;
      let coercedToOwnSketch = false;
      if (step.op === "sketch" && !step.viewBox && !step.at && !step.side && step.strokes?.length) {
        const resolvedId = resolve(step.id);
        const resolvedTo = resolve(step.to);
        if (resolvedId && existingSketches.has(resolvedId)) {
          step = { ...step, op: "add", to: resolvedId };
          coercedToOwnSketch = true;
        } else if (resolvedTo && existingSketches.has(resolvedTo)) {
          step = { ...step, op: "add", to: resolvedTo };
        }
      }
      const from = resolve(step.from), to = coercedToOwnSketch ? step.to : resolve(step.to), relativeTo = resolve(step.relativeTo);
      const id = reserve(step.id, !coercedToOwnSketch && (isInkAnchor(step) || step.op === "add" || step.op === "arrow"));
      if (step.op === "sketch") existingSketches.add(id);
      const strokes = step.strokes?.map(stroke => {
        if (!stroke.id || step.op === "transform") return stroke;
        const grouped = local.get(stroke.id) ?? (step.op === "add" && used.has(stroke.id) ? stroke.id : reserve(stroke.id, true));
        return { ...stroke, id: grouped };
      });
      return { ...step, id, from, to, relativeTo, members: step.members?.map(member => resolve(member)!), strokes };
    });
    steps.push(...attachInk(steps, additions, message));
    const mergedOverrides = previous.ink?.overrides || incoming.ink?.overrides
      ? { ...(previous.ink?.overrides ?? {}), ...(incoming.ink?.overrides ?? {}) }
      : undefined;
    return {
      ...previous,
      version: previous.version + 1,
      updatedAt: incoming.updatedAt,
      diagram: undefined,
      ink: {
        operation: "replace",
        steps,
        style: previous.ink?.style,
        ...(incoming.ink.more && { more: true }),
        ...(mergedOverrides ? { overrides: mergedOverrides } : {})
      }
    };
  }

  return {
    ...incoming,
    id: previous.id,
    folioNumber: previous.folioNumber,
    version: Math.max(previous.version + 1, incoming.version),
    diagram: incoming.diagram
  };
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
}

function asLower(value: unknown): string {
  return cleanText(value).toLowerCase();
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
