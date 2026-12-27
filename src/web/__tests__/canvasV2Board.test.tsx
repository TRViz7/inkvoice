// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyCanvasOp,
  createEmptySceneV2,
  validateDiagramOp,
  validateDrawOp,
  validateEditOp,
  type CanvasSceneV2
} from "../../shared/canvasV2/index.js";
import type { VoiceFolio } from "../../shared/voiceFolio.js";
import { compileSceneV2 } from "../voiceSkins/canvasSceneV2.js";
import { InkBoard, InkDrawingTools, newCursor, type InkCursor, type UserInkMark } from "../voiceSkins/InkBoard.js";
import { InkMaterialContext, DEFAULT_INK_MATERIAL } from "../voiceSkins/InkMaterials.js";
import type { VoiceFolioDesk } from "../voiceSkins/types.js";
import type { Edit } from "../voiceSkins/inkEditing.js";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

function makeDesk(
  cursor: InkCursor,
  streaming: boolean,
  overrides: Partial<VoiceFolioDesk> = {}
): VoiceFolioDesk {
  return {
    folios: [],
    inkCursor: cursor,
    canvasStreaming: streaming,
    visible: true,
    onToggleDesk: () => {},
    activeFolio: null,
    whisper: null,
    canUndo: false,
    canRedo: false,
    onRevision: () => {},
    onSelectFolio: () => {},
    onDismissFolio: () => {},
    onDiscuss: () => {},
    textInput: {
      open: false,
      busy: false,
      draftStore: {
        getDraft: () => "",
        setDraft: () => {},
        appendSnippet: () => {},
        clearDraft: () => {},
        subscribe: () => () => {}
      },
      onToggle: () => {},
      onSubmit: () => {}
    },
    ...overrides
  };
}

function sceneToFolio(scene: CanvasSceneV2): VoiceFolio {
  return {
    id: scene.id,
    folioNumber: 1,
    kind: "whiteboard",
    kicker: "WHITEBOARD",
    title: scene.title,
    version: scene.revision,
    updatedAt: scene.updatedAt,
    sceneV2: scene
  };
}

describe("Canvas V2 InkBoard real DOM zero-redraw / zero-remount playback", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let rafQueue: Array<FrameRequestCallback>;
  let origRaf: typeof window.requestAnimationFrame;
  let origCaf: typeof window.cancelAnimationFrame;
  let origGetTotalLength: unknown;
  let origGetPointAtLength: unknown;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    rafQueue = [];
    origRaf = window.requestAnimationFrame;
    origCaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    window.cancelAnimationFrame = vi.fn();

    // Polyfill SVGPathElement geometry methods for jsdom
    const proto = SVGElement.prototype as unknown as Record<string, unknown>;
    origGetTotalLength = proto.getTotalLength;
    origGetPointAtLength = proto.getPointAtLength;
    proto.getTotalLength = function () {
      return 120;
    };
    proto.getPointAtLength = function (len: number) {
      return { x: len, y: 20 };
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCaf;
    const proto = SVGElement.prototype as unknown as Record<string, unknown>;
    if (origGetTotalLength === undefined) delete proto.getTotalLength;
    else proto.getTotalLength = origGetTotalLength;
    if (origGetPointAtLength === undefined) delete proto.getPointAtLength;
    else proto.getPointAtLength = origGetPointAtLength;
  });

  function renderBoard(
    scene: CanvasSceneV2,
    cursor: InkCursor,
    preview: boolean,
    deskOverrides: Partial<VoiceFolioDesk> = {}
  ) {
    const folio = sceneToFolio(scene);
    const desk = makeDesk(cursor, preview, deskOverrides);
    return createElement(
      InkMaterialContext.Provider,
      { value: { material: DEFAULT_INK_MATERIAL, dark: false } },
      createElement(
        InkDrawingTools,
        null,
        createElement(InkBoard, {
          key: `v2:${folio.id}`,
          page: folio,
          desk,
          zh: true,
          preview,
          drawing: true,
          children: null
        })
      )
    );
  }

  it("never remounts <svg> or hides/replays completed paths across stream -> commit -> Layer 2 -> patch_strokes deletion", async () => {
    const cursor = newCursor(0);
    const playback = cursor.v2Playback!;

    // 1. Initial streamed preview with 4 strokes on frame "phone", layer "base"
    let scene = createEmptySceneV2({ id: "page-turn-dom-1", title: "Phone", style: "precision" });
    const draw1 = validateDrawOp(scene, {
      frameId: "phone",
      layerId: "base",
      viewBox: [0, 0, 400, 300],
      strokes: [
        { id: "s0", d: "M20 20 L380 20", stroke: "#111", strokeWidth: 2 },
        { id: "s1", d: "M20 80 L380 80", stroke: "#222", strokeWidth: 2 },
        { id: "s2", d: "M20 140 L380 140", stroke: "#333", strokeWidth: 2 },
        { id: "s3", d: "M20 200 L380 200", stroke: "#444", strokeWidth: 2 }
      ]
    });
    expect(draw1.ok).toBe(true);
    if (!draw1.ok) return;
    scene = applyCanvasOp(scene, draw1.value);

    await act(async () => {
      root.render(renderBoard(scene, cursor, true));
    });

    const svgBefore = container.querySelector("svg[role='img']");
    expect(svgBefore).not.toBeNull();
    const initialPaths = [...svgBefore!.querySelectorAll("g[data-action='0'] path")];
    expect(initialPaths).toHaveLength(4);

    // Drive the REAL paintV2 requestAnimationFrame loop until s0 & s1 complete and s2 is mid-stroke!
    const s0Key = playback.activeKey!;
    expect(s0Key).toContain("id:s0:");

    let clock = performance.now();
    let ticks = 0;
    while (ticks < 120 && !(playback.completedKeys.size >= 2 && playback.activeKey?.includes("id:s2:") && playback.activeFraction > 0.2)) {
      const cb = rafQueue.shift();
      if (!cb) break;
      clock += 35;
      act(() => {
        cb(clock);
      });
      ticks++;
    }

    expect(playback.completedKeys.has(s0Key)).toBe(true);
    const s1Key = [...playback.completedKeys].find((k) => k.includes("id:s1:"))!;
    expect(s1Key).toBeTruthy();
    const s2Key = playback.activeKey!;
    expect(s2Key).toContain("id:s2:");
    const s2FracBefore = playback.activeFraction;
    expect(s2FracBefore).toBeGreaterThan(0.2);
    expect(s2FracBefore).toBeLessThan(1);

    const pathS1Before = svgBefore!.querySelectorAll("g[data-action='0'] path")[1];
    expect(pathS1Before.getAttribute("visibility")).toBeNull(); // visible & completed

    // 2. Preview -> Commit + Layer 2 appended (Call 2 arrives mid-draw!)
    const draw2 = validateDrawOp(scene, {
      frameId: "phone",
      layerId: "details",
      strokes: [
        { id: "d0", d: "M100 240 L300 240", stroke: "#dc2626", strokeWidth: 3 },
        { id: "d1", d: "M100 270 L300 270", stroke: "#dc2626", strokeWidth: 3 }
      ]
    });
    expect(draw2.ok).toBe(true);
    if (!draw2.ok) return;
    scene = applyCanvasOp(scene, draw2.value);

    await act(async () => {
      root.render(renderBoard(scene, cursor, false));
    });

    const svgAfterLayer2 = container.querySelector("svg[role='img']");
    expect(svgAfterLayer2).toBe(svgBefore); // ZERO remount!
    const layer0Paths = [...svgAfterLayer2!.querySelectorAll("g[data-action='0'] path")];
    const layer1Paths = [...svgAfterLayer2!.querySelectorAll("g[data-action='1'] path")];
    expect(layer0Paths).toHaveLength(4);
    expect(layer1Paths).toHaveLength(2);
    // Completed strokes s0 & s1 stay visible and NEVER reverted to hidden!
    expect(layer0Paths[0].getAttribute("visibility")).toBeNull();
    expect(layer0Paths[1].getAttribute("visibility")).toBeNull();
    expect(layer0Paths[1]).toBe(pathS1Before); // Exact same DOM node!
    // Active stroke s2 keeps its progress (not reset to 0!)
    expect(playback.activeKey).toBe(s2Key);
    expect(playback.activeFraction).toBeGreaterThanOrEqual(s2FracBefore);
    // Newly appended Layer 2 strokes are queued (hidden until pen reaches them)
    expect(layer1Paths[0].getAttribute("visibility")).toBe("hidden");
    expect(layer1Paths[1].getAttribute("visibility")).toBe("hidden");

    // 3. Surgical patch_strokes deletes stroke #0 ("s0") from layer "base" -> shifts indices!
    const patch = validateEditOp(scene, {
      action: "patch_strokes",
      targetFrameId: "phone",
      targetLayerId: "base",
      removeStrokeIndices: [0]
    });
    expect(patch.ok).toBe(true);
    if (!patch.ok) return;
    scene = applyCanvasOp(scene, patch.value);

    await act(async () => {
      root.render(renderBoard(scene, cursor, false));
    });

    const svgAfterPatch = container.querySelector("svg[role='img']");
    expect(svgAfterPatch).toBe(svgBefore); // STILL zero remount!
    const patchedLayer0Paths = [...svgAfterPatch!.querySelectorAll("g[data-action='0'] path")];
    expect(patchedLayer0Paths).toHaveLength(3); // s1, s2, s3
    // Former index 1 (s1) is now index 0 — exact same DOM node, STILL visible, NEVER re-animated!
    expect(patchedLayer0Paths[0]).toBe(pathS1Before);
    expect(patchedLayer0Paths[0].getAttribute("visibility")).toBeNull();
    expect(playback.completedKeys.has(s1Key)).toBe(true);
    // Former index 2 (s2) stays the active stroke with progress intact!
    expect(playback.activeKey).toBe(s2Key);
    expect(playback.activeFraction).toBeGreaterThanOrEqual(s2FracBefore);
  });

  it("commits node drags without re-queueing playback (no snap-back), preserves dashed strokes, and classifies closed red-pen circles on Coder", async () => {
    let scene = createEmptySceneV2({ id: "page-t6-dom", title: "多 Agent 协作网关架构图", style: "ink" });
    const diag = validateDiagramOp(scene, {
      nodes: [
        { id: "user", kind: "box", label: "User", detail: "用户入口 / Client Entry" },
        { id: "gateway", kind: "box", label: "Gateway", detail: "协作网关 / API Router", color: "blue" },
        { id: "planner", kind: "box", label: "Planner", detail: "任务规划 / Task Orchestrator", color: "blue" },
        { id: "coder", kind: "box", label: "Coder", detail: "代码实现 / Code Generator", color: "blue" },
        { id: "reviewer", kind: "box", label: "Reviewer", detail: "代码审查 / Quality Gate", color: "amber" }
      ],
      edges: [
        { from: "user", to: "gateway", label: "请求输入" },
        { from: "gateway", to: "planner", label: "路由调度" },
        { from: "planner", to: "coder", label: "分配开发" },
        { from: "planner", to: "reviewer", label: "分配审查" },
        { from: "reviewer", to: "planner", label: "打回重做", color: "red", dashed: true }
      ],
      groups: [{ id: "execution-pool", label: "Execution Pool", members: ["coder", "reviewer"], color: "blue" }]
    });
    expect(diag.ok).toBe(true);
    if (!diag.ok) return;
    scene = applyCanvasOp(scene, diag.value);

    const cursor = newCursor(0);
    cursor.camera = { mode: "manual", x: 1200, y: 600, zoom: 1 };
    const edits: Edit[] = [];
    let marks: UserInkMark[] = [];
    const onEditObjects = vi.fn((edit: Edit) => {
      edits.push(edit);
      if (edit.action === "move") {
        scene = applyCanvasOp(scene, {
          op: "user_patch",
          patch: { kind: "move", ids: edit.ids, dx: edit.dx ?? 0, dy: edit.dy ?? 0 }
        });
      }
    });
    const onUserAnnotationsChange = vi.fn((next: UserInkMark[]) => {
      marks = next;
    });

    const origClientW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const origClientH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 2400 });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 1200 });

    const makePointerEvent = (type: string, x: number, y: number) => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }) as unknown as PointerEvent;
      Object.defineProperty(ev, "pointerId", { value: 1 });
      Object.defineProperty(ev, "pointerType", { value: "mouse" });
      return ev;
    };

    try {
      await act(async () => {
        root.render(renderBoard(scene, cursor, false, { onEditObjects, onUserAnnotationsChange, userAnnotations: marks }));
      });

      // Run rAF until initial diagram playback finishes completely
      let clock = performance.now();
      for (let i = 0; i < 400 && cursor.v2Playback?.activeKey != null; i++) {
        const cb = rafQueue.shift();
        if (!cb) break;
        clock += 100;
        act(() => cb(clock));
      }
      expect(cursor.v2Playback?.activeKey).toBeNull();

      // Verify dashed edge and dashed boundary group keep stroke-dasharray="8 6" after playback finishes
      const svg = container.querySelector("svg[role='img']")!;
      const dashedPaths = [...svg.querySelectorAll("path")].filter((p) => p.getAttribute("stroke-dasharray") === "8 6");
      expect(dashedPaths.length).toBeGreaterThanOrEqual(2);

      // Setup viewport rect & pointer capture so screenToWorld is 1:1 with world coordinates
      const viewport = container.querySelector<HTMLElement>(".ink-viewport")!;
      viewport.getBoundingClientRect = () =>
        ({ left: 0, top: 0, right: 2400, bottom: 1200, width: 2400, height: 1200, x: 0, y: 0, toJSON: () => {} }) as DOMRect;
      viewport.setPointerCapture = vi.fn();
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });

      const userBefore = scene.nodes.user.world!;
      const startX = userBefore.x + userBefore.width! / 2;
      const startY = userBefore.y + userBefore.height! / 2;

      // Drag User downward by 85px and flush preview rAF mid-drag
      act(() => {
        viewport.dispatchEvent(makePointerEvent("pointerdown", startX, startY));
        viewport.dispatchEvent(makePointerEvent("pointermove", startX, startY + 85));
      });
      while (rafQueue.length) {
        const cb = rafQueue.shift()!;
        act(() => cb(performance.now()));
      }
      // Mid-drag re-routing of user->gateway MUST NOT reactivate V2 playback!
      expect(cursor.v2Playback?.activeKey).toBeNull();

      act(() => {
        viewport.dispatchEvent(makePointerEvent("pointerup", startX, startY + 85));
      });

      expect(onEditObjects).toHaveBeenCalledTimes(1);
      expect(edits[0].action).toBe("move");
      if (edits[0].action === "move") {
        expect(edits[0].ids).toEqual(["user"]);
        expect(edits[0].dy).toBeCloseTo(85, 0);
      }
      expect(scene.nodes.user.world!.y).toBeCloseTo(userBefore.y + 85, 0);

      // Re-render with updated scene and verify User stays permanently at moved Y (no snap-back)
      await act(async () => {
        root.render(renderBoard(scene, cursor, false, { onEditObjects, onUserAnnotationsChange, userAnnotations: marks }));
      });
      expect(cursor.v2Playback?.activeKey).toBeNull();
      expect(scene.nodes.user.world!.y).toBeCloseTo(userBefore.y + 85, 0);

      // Now switch to Red Pen (红笔) and draw a closed red ellipse completely enclosing Coder
      const redPenBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="红笔"]');
      expect(redPenBtn).not.toBeNull();
      act(() => {
        redPenBtn!.click();
      });

      const coder = scene.nodes.coder.world!;
      const cx = coder.x + coder.width! / 2;
      const cy = coder.y + coder.height! / 2;
      const rx = coder.width! / 2 + 28;
      const ry = coder.height! / 2 + 26;
      const steps = 24;
      act(() => {
        viewport.dispatchEvent(makePointerEvent("pointerdown", cx + rx, cy));
        for (let i = 1; i <= steps; i++) {
          const theta = (i / steps) * Math.PI * 2;
          viewport.dispatchEvent(makePointerEvent("pointermove", cx + Math.cos(theta) * rx, cy + Math.sin(theta) * ry));
        }
        viewport.dispatchEvent(makePointerEvent("pointerup", cx + rx, cy + 4));
      });

      expect(onUserAnnotationsChange).toHaveBeenCalledTimes(1);
      expect(marks).toHaveLength(1);
      expect(marks[0].reference).toBe(true);
      expect(marks[0].gesture).toBe("circle");
      expect(marks[0].targetIds).toEqual(["coder"]);
      expect(Math.abs(marks[0].at[0] - cx)).toBeLessThan(30);
      expect(Math.abs(marks[0].at[1] - cy)).toBeLessThan(30);
    } finally {
      if (origClientW) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientW);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      if (origClientH) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientH);
      else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
  });

  it("emits single-M continuous stroked paths for diagrams & relative-m strokes, animates diagram reset re-layouts, and keeps fill-opacity out of inline styles", async () => {
    // 1. Verify single-M invariant on diagram boxes, separators, multi-segment arrows, arrowheads, groups, emphases, and relative-m strokes
    let scene = createEmptySceneV2({ id: "page-single-m", title: "Auth Flow", style: "precision" });
    const d1 = validateDiagramOp(scene, {
      title: "Auth Flow",
      style: "precision",
      nodes: [
        { id: "login", label: "Login", detail: "Email + password", color: "blue" },
        { id: "verify", label: "Verify", detail: "Check credentials", placeBeside: "login", side: "right", color: "amber" },
        { id: "retry", label: "Retry", placeBeside: "verify", side: "below", color: "red" },
        { id: "home", label: "Home", placeBeside: "verify", side: "right", color: "green" }
      ],
      edges: [
        { id: "e1", from: "login", to: "verify", label: "Submit" },
        { id: "e2", from: "verify", to: "home", label: "OK" },
        { id: "e3", from: "verify", to: "retry", label: "Fail", dashed: true },
        { id: "e4", from: "retry", to: "login", label: "Again" }
      ],
      groups: [{ id: "g1", label: "Auth Core", members: ["verify", "retry"] }],
      emphases: [{ id: "emp1", kind: "circle", targetId: "verify" }]
    });
    expect(d1.ok).toBe(true);
    if (!d1.ok) return;
    scene = applyCanvasOp(scene, d1.value);

    const relDraw = validateDrawOp(scene, {
      frameId: "trees",
      layerId: "base",
      viewBox: [0, 0, 200, 120],
      strokes: [
        { id: "fill-box", d: "M10 10 L90 10 L90 50 L10 50 Z", stroke: "none", fill: "#a9bbc4", fillOpacity: 0.75, brush: "flat" },
        { id: "rel-lines", d: "M10 80 l12 -10 m20 10 l12 -10 m20 10 l12 -10", stroke: "#222", strokeWidth: 2, brush: "flat" }
      ]
    });
    expect(relDraw.ok).toBe(true);
    if (!relDraw.ok) return;
    scene = applyCanvasOp(scene, relDraw.value);

    const compiled = compileSceneV2(scene);
    const strokedMarks = compiled.groups.flatMap((g) => g.marks).filter((m) => m.path && !m.fill && !m.wash);
    expect(strokedMarks.length).toBeGreaterThan(10);
    for (const m of strokedMarks) {
      const mCount = (m.path!.match(/[Mm]/g) ?? []).length;
      expect(mCount, `Expected single-M stroked path for ${m.key}, got ${mCount}: ${m.path}`).toBe(1);
    }
    // Relative-m stroke must be split into 3 separate single-M stroke marks
    const relMarks = strokedMarks.filter((m) => m.partId === "rel-lines");
    expect(relMarks).toHaveLength(3);

    // 2. Render in InkBoard, complete Turn 1 playback, and verify fill-opacity is NOT locked in inline style
    const cursor = newCursor(0);
    await act(async () => {
      root.render(renderBoard(scene, cursor, false));
    });
    let clock = 1000;
    for (let i = 0; i < 400 && rafQueue.length > 0; i++) {
      const cb = rafQueue.shift();
      if (!cb) break;
      clock += 120;
      act(() => cb(clock));
    }
    expect(cursor.v2Playback?.activeKey).toBeNull();
    const fillPath = [...container.querySelectorAll("svg[role='img'] path")].find(
      (p) => p.getAttribute("fill-opacity") === "0.75"
    ) as SVGPathElement | undefined;
    expect(fillPath).toBeDefined();
    expect(fillPath?.style.fillOpacity).toBe("");

    // 3. Re-layout the diagram via reset: true reusing the SAME node & edge IDs at new positions
    const d2 = validateDiagramOp(scene, {
      reset: true,
      title: "Auth Flow",
      style: "precision",
      nodes: [
        { id: "retry", label: "Retry", color: "red" },
        { id: "verify", label: "Verify", detail: "Check credentials", placeBeside: "retry", side: "right", color: "amber" },
        { id: "login", label: "Login", detail: "Email + password", placeBeside: "verify", side: "above", color: "blue" },
        { id: "home", label: "Home", placeBeside: "verify", side: "right", color: "green" }
      ],
      edges: [
        { id: "e1", from: "login", to: "verify", label: "Submit" },
        { id: "e2", from: "verify", to: "home", label: "OK" },
        { id: "e3", from: "verify", to: "retry", label: "Fail", dashed: true },
        { id: "e4", from: "retry", to: "login", label: "Again" }
      ]
    });
    expect(d2.ok).toBe(true);
    if (!d2.ok) return;
    const relaidScene = applyCanvasOp(scene, d2.value);

    await act(async () => {
      root.render(renderBoard(relaidScene, cursor, false));
    });
    // Moved boxes & re-routed edges must enter the active queue rather than snapping via stale completedKeys
    expect(cursor.v2Playback?.activeKey).not.toBeNull();
  });
});
