import { describe, expect, it } from "vitest";
import {
  applyCanvasOp,
  createEmptySceneV2,
  validateDiagramOp,
  validateDrawOp,
  validateEditOp
} from "../../shared/canvasV2/index.js";
import { compileSceneV2 } from "../voiceSkins/canvasSceneV2.js";
import { CanvasV2PlaybackState } from "../voiceSkins/canvasDiffPlayback.js";
import { exportInkSvg } from "../voiceSkins/inkReview.js";
import { renderSceneV2Svg } from "../../gateway/whiteboardMcp.js";

describe("compileSceneV2 incremental diff renderer", () => {
  it("reuses unchanged layer marks via O(1) WeakMap cache and keeps stable mark keys across preview -> commit", () => {
    let scene = createEmptySceneV2({ id: "p1", style: "precision" });
    const bgOp = validateDrawOp(scene, {
      frameId: "hero",
      layerId: "bg",
      viewBox: [0, 0, 400, 300],
      strokes: [
        { d: "M0 0 L400 0 L400 300 L0 300 Z", fill: "#f5efe0" },
        { d: "M40 40 L360 40 L360 260 L40 260 Z", fill: "#ffffff", stroke: "#1a1a1a", strokeWidth: 2 }
      ]
    });
    expect(bgOp.ok).toBe(true);
    if (!bgOp.ok) return;
    scene = applyCanvasOp(scene, bgOp.value);

    const compiled1 = compileSceneV2(scene);
    expect(compiled1.groups).toHaveLength(1);
    // 2 bright opaque fills (#f5efe0 and #ffffff) -> paintedFrameIds preserves dark outlines in dark mode
    expect(compiled1.paintedFrameIds.has("hero")).toBe(true);
    // Dual-pass fill + stroke on stroke[1] yields 3 total marks (bg fill + card fill + card outline)
    expect(compiled1.groups[0].marks).toHaveLength(3);

    // Stream a second layer onto the same frame
    const detailOp = validateDrawOp(scene, {
      frameId: "hero",
      layerId: "details",
      strokes: [{ d: "M100 100 L300 200", stroke: "red", strokeWidth: 2 }],
      labels: [{ id: "lbl1", text: "Focal", x: 180, y: 80 }],
      say: "补充细节"
    });
    expect(detailOp.ok).toBe(true);
    if (!detailOp.ok) return;
    const scene2 = applyCanvasOp(scene, detailOp.value);

    const compiled2 = compileSceneV2(scene2);
    expect(compiled2.groups).toHaveLength(2);
    // Layer 0 ("bg") hit cache — exact same Mark array reference!
    expect(compiled2.groups[0].marks).toBe(compiled1.groups[0].marks);
    // Layer 1 ("details") carries narration cue and owns same frameId
    expect(compiled2.groups[1].say).toBe("补充细节");
    expect(compiled2.frameKeyByGroupIndex.get(1)).toBe("hero");
    // Exact same mark keys between preview and identical committed scene
    const compiled2Again = compileSceneV2(scene2);
    expect(compiled2Again.groups[1].marks.map((m) => m.key)).toEqual(compiled2.groups[1].marks.map((m) => m.key));
  });

  it("compiles declarative diagrams (nodes, edges, groups, plots, emphases) with exact anchors", () => {
    let scene = createEmptySceneV2({ id: "p-diag", style: "sketch" });
    const op = validateDiagramOp(scene, {
      title: "Pipeline",
      nodes: [
        { id: "a", kind: "box", label: "Input" },
        { id: "b", kind: "box", label: "Validator", parentId: "a", detail: "Single unified check" }
      ],
      edges: [{ id: "e1", from: "a", to: "b", label: "JSON" }],
      groups: [{ id: "g1", label: "Core", members: ["a", "b"] }],
      plots: [{ id: "p1", fn: "sin(x)", domain: [-3.14, 3.14] }],
      emphases: [{ id: "c1", kind: "circle", targetId: "b" }]
    });
    expect(op.ok).toBe(true);
    if (!op.ok) return;
    scene = applyCanvasOp(scene, op.value);

    const compiled = compileSceneV2(scene);
    expect(compiled.anchors.has("a")).toBe(true);
    expect(compiled.anchors.has("b")).toBe(true);
    expect(compiled.anchors.has("p1")).toBe(true);
    expect(compiled.anchors.has("g1")).toBe(true);
    expect(compiled.width).toBeGreaterThan(200);
    expect(compiled.height).toBeGreaterThan(100);
  });

  it("keeps stroke keys index-independent when patch_strokes deletes an earlier stroke and preserves CanvasV2PlaybackState progress", () => {
    let scene = createEmptySceneV2({ id: "p-stable", style: "precision" });
    const init = validateDrawOp(scene, {
      frameId: "phone",
      layerId: "render",
      viewBox: [0, 0, 760, 540],
      strokes: [
        { d: "M10 10 L100 10", stroke: "#111", strokeWidth: 2 },
        { d: "M10 40 L100 40", stroke: "#222", strokeWidth: 2 },
        { d: "M10 70 L100 70", stroke: "#333", strokeWidth: 2 },
        { d: "M96 290 L664 290 L664 314 L96 314 Z", fill: "#111111" }, // stray bar at index 3
        { d: "M10 100 L100 100", stroke: "#444", strokeWidth: 2 },
        { d: "M10 100 L100 100", stroke: "#444", strokeWidth: 2 } // intentional duplicate gets #1 occurrence key
      ]
    });
    expect(init.ok).toBe(true);
    if (!init.ok) return;
    scene = applyCanvasOp(scene, init.value);

    const before = compileSceneV2(scene);
    const beforeKeys = before.groups[0].marks.map((m) => m.key);
    expect(beforeKeys).toHaveLength(6);
    expect(beforeKeys[4]).not.toBe(beforeKeys[5]); // duplicate strokes get distinct #0 / #1 keys

    // Simulate playback halfway through layer: 0, 1, 2 completed; 4 active at fraction 0.6
    const playback = new CanvasV2PlaybackState();
    playback.markComplete(beforeKeys[0], 90);
    playback.markComplete(beforeKeys[1], 90);
    playback.markComplete(beforeKeys[2], 90);
    playback.activeKey = beforeKeys[4];
    playback.activeFraction = 0.6;

    // 1. Delete stray stroke #3 via patch_strokes (shifts former indices 4 & 5 down to 3 & 4!)
    const patch = validateEditOp(scene, {
      action: "patch_strokes",
      targetFrameId: "phone",
      targetLayerId: "render",
      removeStrokeIndices: [3]
    });
    expect(patch.ok).toBe(true);
    if (!patch.ok) return;
    scene = applyCanvasOp(scene, patch.value);

    const afterPatch = compileSceneV2(scene);
    const afterKeys = afterPatch.groups[0].marks.map((m) => m.key);
    expect(afterKeys).toEqual([beforeKeys[0], beforeKeys[1], beforeKeys[2], beforeKeys[4], beforeKeys[5]]);

    // 2. Append Layer 2 while stroke #4 is still active
    const layer2 = validateDrawOp(scene, {
      frameId: "phone",
      layerId: "annotations",
      strokes: [{ d: "M20 200 L200 200", stroke: "#dc2626", strokeWidth: 3 }]
    });
    expect(layer2.ok).toBe(true);
    if (!layer2.ok) return;
    scene = applyCanvasOp(scene, layer2.value);

    const afterLayer2 = compileSceneV2(scene);
    const plan = playback.reconcile(afterLayer2.groups);

    // Former completed marks stay "done", active mark stays "active" with exact fraction 0.6,
    // and only remaining undrawn + new Layer 2 marks are "queued"!
    expect(plan.items.map((it) => it.status)).toEqual(["done", "done", "done", "active", "queued", "queued"]);
    expect(playback.activeKey).toBe(beforeKeys[4]);
    expect(playback.activeFraction).toBe(0.6);

    // 3. If the currently active mark itself is deleted, playback advances cleanly without re-queuing done marks
    const patchActive = validateEditOp(scene, {
      action: "patch_strokes",
      targetFrameId: "phone",
      targetLayerId: "render",
      removeStrokeIndices: [3] // removes the first of the two identical strokes
    });
    expect(patchActive.ok).toBe(true);
    if (!patchActive.ok) return;
    const afterDeleteActive = compileSceneV2(applyCanvasOp(scene, patchActive.value));
    const plan2 = playback.reconcile(afterDeleteActive.groups);
    expect(plan2.doneCount).toBe(3);
    expect(plan2.items.slice(0, 3).every((it) => it.status === "done")).toBe(true);
    expect(plan2.items[3].status).toBe("active");
  });

  it("keeps forward edge labels inside node gaps and routes cyclic return edges clear of boundary groups", () => {
    let scene = createEmptySceneV2({ id: "p-mcp-chain", style: "ink" });
    const op = validateDiagramOp(scene, {
      title: "InkVoice MCP 实时协作链路",
      nodes: [
        { id: "agent", label: "AI Coding Agent", detail: "Codex / Claude / Cursor", color: "blue" },
        { id: "mcp", label: "InkVoice MCP", detail: "stdio / HTTP JSON-RPC", color: "ink" },
        { id: "scene", label: "Canvas V2 引擎", detail: "图层 / 校验 / 持久化", color: "teal" },
        { id: "board", label: "浏览器实时白板", detail: "逐笔动画 + 圈注修改", color: "green" },
        { id: "handoff", label: "审阅交回闭环", detail: "PNG 快照 + 用户标注", color: "amber" }
      ],
      edges: [
        { from: "agent", to: "mcp", label: "调用 canvas_*", color: "blue" },
        { from: "mcp", to: "scene", label: "应用图层变更", color: "ink" },
        { from: "scene", to: "board", label: "SSE 实时推送", color: "teal" },
        { from: "board", to: "handoff", label: "完成并交回", color: "green" },
        { from: "handoff", to: "agent", label: "返回多模态截图", color: "amber", dashed: true }
      ],
      groups: [{ id: "g-server", label: "InkVoice Gateway", members: ["mcp", "scene"], color: "slate" }]
    });
    expect(op.ok).toBe(true);
    if (!op.ok) return;
    scene = applyCanvasOp(scene, op.value);

    const compiled = compileSceneV2(scene);
    const groupBox = compiled.anchors.get("g-server")!;
    expect(groupBox).toBeDefined();

    // Forward edge labels must fit cleanly inside the horizontal gap between source & target boxes.
    const forwardPairs: Array<[string, string]> = [
      ["agent", "mcp"],
      ["mcp", "scene"],
      ["scene", "board"],
      ["board", "handoff"]
    ];
    for (const [fromId, toId] of forwardPairs) {
      const fromBox = compiled.anchors.get(fromId)!;
      const toBox = compiled.anchors.get(toId)!;
      const edgeGroup = compiled.groups.find((g) => g.objectId === `edge:${fromId}->${toId}`);
      expect(edgeGroup).toBeDefined();
      const halo = edgeGroup!.marks.find((m) => m.halo);
      expect(halo).toBeDefined();
      expect(halo!.x).toBeGreaterThanOrEqual(fromBox.x + fromBox.w + 4);
      expect(halo!.x + (halo!.w ?? 0)).toBeLessThanOrEqual(toBox.x - 4);
    }

    // Cyclic return edge label must completely clear the intervening boundary group (above or below).
    const returnGroup = compiled.groups.find((g) => g.objectId === "edge:handoff->agent");
    expect(returnGroup).toBeDefined();
    const returnHalo = returnGroup!.marks.find((m) => m.halo)!;
    expect(returnHalo).toBeDefined();
    const clearsAbove = returnHalo.y + (returnHalo.h ?? 22) <= groupBox.y - 6;
    const clearsBelow = returnHalo.y >= groupBox.y + groupBox.h + 6;
    expect(clearsAbove || clearsBelow).toBe(true);
  });

  it("emits dash patterns for dashed edges and boundary groups in compileSceneV2, exportInkSvg, and fallback SVG, while keeping edge keys invariant to node drag", async () => {
    let scene = createEmptySceneV2({ id: "p-dash", title: "多 Agent 协作网关架构图", style: "ink" });
    const op = validateDiagramOp(scene, {
      nodes: [
        { id: "user", label: "User", detail: "Client Entry" },
        { id: "planner", label: "Planner", detail: "Task Orchestrator", color: "blue" },
        { id: "coder", label: "Coder", detail: "Code Generator", color: "blue" },
        { id: "reviewer", label: "Reviewer", detail: "Quality Gate", color: "amber" }
      ],
      edges: [
        { from: "user", to: "planner", label: "请求" },
        { from: "planner", to: "coder", label: "开发" },
        { from: "planner", to: "reviewer", label: "审查" },
        { from: "reviewer", to: "planner", label: "打回重做", color: "red", dashed: true }
      ],
      groups: [{ id: "execution-pool", label: "Execution Pool", members: ["coder", "reviewer"], color: "blue" }]
    });
    expect(op.ok).toBe(true);
    if (!op.ok) return;
    scene = applyCanvasOp(scene, op.value);

    const compiled = compileSceneV2(scene);
    const dashedEdge = compiled.groups.find((g) => g.objectId === "edge:reviewer->planner");
    const boundaryGroup = compiled.groups.find((g) => g.objectId === "execution-pool");
    expect(dashedEdge?.marks.find((m) => m.key.endsWith(":shaft"))?.dash).toBe("8 6");
    expect(boundaryGroup?.marks.find((m) => m.key.endsWith(":box"))?.dash).toBe("8 6");

    // Dragging User via overrides must NOT change any edge mark keys (prevents playback re-queueing & snap-back!)
    const compiledDragged = compileSceneV2(scene, { user: { dx: 0, dy: 85 } });
    const keysBefore = compiled.groups.flatMap((g) => g.marks.map((m) => m.key));
    const keysAfter = compiledDragged.groups.flatMap((g) => g.marks.map((m) => m.key));
    expect(keysAfter).toEqual(keysBefore);

    // Exported browser SVG must preserve stroke-dasharray on both the dashed edge and boundary group
    const svgFile = await exportInkSvg({
      id: scene.id,
      folioNumber: 1,
      kind: "whiteboard",
      kicker: "WHITEBOARD",
      title: scene.title,
      version: scene.revision,
      updatedAt: scene.updatedAt,
      sceneV2: scene
    });
    const svgText = await svgFile.text();
    const dashMatches = svgText.match(/stroke-dasharray="8 6"/g) ?? [];
    expect(dashMatches.length).toBeGreaterThanOrEqual(2);

    // Standalone zero-browser fallback SVG must also render dashed edges and dashed boundary groups
    const fallbackSvg = renderSceneV2Svg(scene);
    expect(fallbackSvg).toContain('data-group-id="execution-pool"');
    expect(fallbackSvg).toContain('stroke-dasharray="8 6"');
    expect(fallbackSvg).toContain('stroke-dasharray="6 4"');
  });
});
