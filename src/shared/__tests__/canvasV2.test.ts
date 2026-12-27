import { describe, expect, it } from "vitest";
import {
  applyCanvasOp,
  buildSceneManifest,
  createEmptySceneV2,
  frameWorldHeight,
  migrateDeskPayloadToV2,
  summarizeLayerStrokes,
  v1FolioToSceneV2,
  validateBoardOp,
  validateDiagramOp,
  validateDrawOp,
  validateEditOp
} from "../canvasV2/index.js";
import type { VoiceFolio } from "../voiceFolio.js";

describe("CanvasSceneV2 core engine", () => {
  it("locks aspect ratio from 4-element or 2-element viewBox and supports large CAD coordinates without 350px cap", () => {
    const empty = createEmptySceneV2({ id: "p1", title: "Floorplan" });
    const res = validateDrawOp(empty, {
      frameId: "floorplan",
      layerId: "walls",
      viewBox: [0, 0, 1200, 800],
      strokes: [
        { d: "M40 40 L1160 40 L1160 760 L40 760 Z", stroke: "#1a1a1a", strokeWidth: 3 },
        { d: "M600 40 L600 760", stroke: "#1a1a1a", strokeWidth: 2 }
      ],
      labels: [{ id: "l1", text: "Living Room", x: 180, y: 120 }]
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.warnings).toEqual([]);

    const scene = applyCanvasOp(empty, res.value);
    const frame = scene.frames.floorplan;
    expect(frame.viewBox).toEqual([0, 0, 1200, 800]);
    const h = frameWorldHeight(frame);
    expect(frame.world.width / h).toBeCloseTo(1200 / 800, 2);
    expect(frame.layers.walls.strokes).toHaveLength(2);
    expect(frame.layers.walls.labels).toHaveLength(1);
  });

  it("prevents detail misplacement onto wrong frame when frameId is unknown and viewBox is omitted", () => {
    let scene = createEmptySceneV2({ id: "p1" });
    const f1 = validateDrawOp(scene, {
      frameId: "astronaut",
      layerId: "base",
      viewBox: [0, 0, 480, 640],
      strokes: [{ d: "M100 100 L380 100 L380 540 L100 540 Z", stroke: "#222", strokeWidth: 2 }]
    });
    expect(f1.ok).toBe(true);
    if (!f1.ok) return;
    scene = applyCanvasOp(scene, f1.value);

    const f2 = validateDrawOp(scene, {
      frameId: "isoPhone",
      layerId: "base",
      viewBox: [0, 0, 320, 480],
      placeBeside: "astronaut",
      side: "right",
      strokes: [{ d: "M20 20 L300 20 L300 460 L20 460 Z", stroke: "#222", strokeWidth: 2 }]
    });
    expect(f2.ok).toBe(true);
    if (!f2.ok) return;
    scene = applyCanvasOp(scene, f2.value);

    // Model forgets the existing frameId and passes a layer-like name without viewBox
    const bad = validateDrawOp(scene, {
      frameId: "hand_details",
      layerId: "hand",
      strokes: [{ d: "M200 300 L240 340", stroke: "#222", strokeWidth: 2 }]
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.code).toBe("FRAME_NOT_FOUND");
    expect(bad.error).toContain("astronaut");
    expect(bad.error).toContain("isoPhone");

    // Correctly targeting astronaut adds the layer inside astronaut without touching isoPhone
    const good = validateDrawOp(scene, {
      frameId: "astronaut",
      layerId: "hand_details",
      strokes: [{ d: "M200 300 L240 340", stroke: "#222", strokeWidth: 2 }]
    });
    expect(good.ok).toBe(true);
    if (!good.ok) return;
    scene = applyCanvasOp(scene, good.value);
    expect(scene.frames.astronaut.layerOrder).toEqual(["base", "hand_details"]);
    expect(scene.frames.isoPhone.layerOrder).toEqual(["base"]);
  });

  it("replaces layer idempotently on repeated (frameId, layerId) calls so strokes never double-draw", () => {
    let scene = createEmptySceneV2({ id: "p1" });
    const base = validateDrawOp(scene, {
      frameId: "diagram",
      layerId: "base",
      viewBox: [0, 0, 400, 300],
      strokes: [{ d: "M20 20 L380 280", stroke: "ink", strokeWidth: 2 }]
    });
    expect(base.ok).toBe(true);
    if (!base.ok) return;
    scene = applyCanvasOp(scene, base.value);

    const flow1 = validateDrawOp(scene, {
      frameId: "diagram",
      layerId: "red_flow",
      strokes: [
        { d: "M40 150 L200 150", stroke: "red", strokeWidth: 3 },
        { d: "M200 150 L360 150", stroke: "red", strokeWidth: 3 }
      ]
    });
    expect(flow1.ok).toBe(true);
    if (!flow1.ok) return;
    scene = applyCanvasOp(scene, flow1.value);
    expect(scene.frames.diagram.layers.red_flow.revision).toBe(1);
    expect(scene.frames.diagram.layers.red_flow.strokes).toHaveLength(2);

    // Model retries / restyles the same layer — replaces in place instead of appending duplicates
    const flow2 = validateDrawOp(scene, {
      frameId: "diagram",
      layerId: "red_flow",
      strokes: [
        { d: "M40 150 L200 150", stroke: "#dc2626", strokeWidth: 4 },
        { d: "M200 150 L360 150", stroke: "#dc2626", strokeWidth: 4 }
      ]
    });
    expect(flow2.ok).toBe(true);
    if (!flow2.ok) return;
    scene = applyCanvasOp(scene, flow2.value);
    expect(scene.frames.diagram.layerOrder).toEqual(["base", "red_flow"]);
    expect(scene.frames.diagram.layers.red_flow.revision).toBe(2);
    expect(scene.frames.diagram.layers.red_flow.strokes).toHaveLength(2);
    expect(scene.frames.diagram.layers.red_flow.strokes[0].stroke).toBe("#dc2626");
  });

  it("validates strokes non-destructively so 1 malformed path yields a warning instead of wiping valid strokes", () => {
    const empty = createEmptySceneV2({ id: "p1" });
    const res = validateDrawOp(empty, {
      frameId: "sketch1",
      layerId: "base",
      viewBox: [0, 0, 400, 400],
      strokes: [
        { d: "M20 20 L380 20", stroke: "#111", strokeWidth: 2 },
        { d: "NOT_AN_SVG_PATH <script>", stroke: "#111", strokeWidth: 2 },
        { d: "M20 380 L380 380", fill: "#38bdf8" }
      ]
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.strokes).toHaveLength(2);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain("stroke[1]");
    // Pure fill keeps stroke='none' and strokeWidth=0
    expect(res.value.strokes[1].fill).toBe("#38bdf8");
    expect(res.value.strokes[1].stroke).toBe("none");
    expect(res.value.strokes[1].strokeWidth).toBe(0);
  });

  it("enforces server-side locks on canvas_draw and canvas_edit", () => {
    let scene = createEmptySceneV2({ id: "p1" });
    const init = validateDrawOp(scene, {
      frameId: "hero",
      layerId: "base",
      viewBox: [0, 0, 300, 300],
      strokes: [{ d: "M10 10 L290 290", stroke: "ink", strokeWidth: 2 }]
    });
    expect(init.ok).toBe(true);
    if (!init.ok) return;
    scene = applyCanvasOp(scene, init.value);
    scene = applyCanvasOp(scene, { op: "user_patch", patch: { kind: "lock", ids: ["hero"], locked: true } });

    const blockedDraw = validateDrawOp(scene, {
      frameId: "hero",
      layerId: "extra",
      strokes: [{ d: "M10 290 L290 10", stroke: "red", strokeWidth: 2 }]
    });
    expect(blockedDraw.ok).toBe(false);
    if (!blockedDraw.ok) expect(blockedDraw.code).toBe("TARGET_LOCKED");

    const blockedDelete = validateEditOp(scene, { action: "delete", targetFrameId: "hero" });
    expect(blockedDelete.ok).toBe(false);
    if (!blockedDelete.ok) expect(blockedDelete.code).toBe("TARGET_LOCKED");
  });

  it("handles declarative diagram upserts, cascade delete, clear, and scene manifest", () => {
    let scene = createEmptySceneV2({ id: "p-diag" });
    const diag = validateDiagramOp(scene, {
      title: "Architecture",
      nodes: [
        { id: "client", kind: "box", label: "Web Client" },
        { id: "gw", kind: "box", label: "Gateway", parentId: "client" }
      ],
      edges: [{ id: "e1", from: "client", to: "gw", label: "WS" }],
      groups: [{ id: "g1", label: "Core", members: ["client", "gw"] }],
      plots: [{ id: "p1", fn: "sin(x)", domain: [-6.28, 6.28] }]
    });
    expect(diag.ok).toBe(true);
    if (!diag.ok) return;
    scene = applyCanvasOp(scene, diag.value);

    const manifest = buildSceneManifest(scene);
    expect(manifest.nodes).toHaveLength(2);
    expect(manifest.edges).toHaveLength(1);
    expect(manifest.plots).toHaveLength(1);

    const del = validateEditOp(scene, { action: "delete", targetNodeId: "gw" });
    expect(del.ok).toBe(true);
    if (!del.ok) return;
    scene = applyCanvasOp(scene, del.value);
    expect(scene.nodes.gw).toBeUndefined();
    expect(scene.edges.e1).toBeUndefined();
    expect(scene.groups.g1.members).toEqual(["client"]);

    const clr = validateBoardOp({ action: "clear", title: "Fresh" });
    expect(clr.ok).toBe(true);
    if (!clr.ok) return;
    scene = applyCanvasOp(scene, clr.value);
    expect(scene.order).toEqual([]);
    expect(Object.keys(scene.nodes)).toHaveLength(0);
    expect(scene.title).toBe("Fresh");
  });

  it("migrates legacy V1 VoiceFolio and desk JSON payloads losslessly into CanvasSceneV2", () => {
    const legacyFolio: VoiceFolio = {
      id: "folio-legacy-1",
      folioNumber: 1,
      kicker: "WHITEBOARD",
      version: 1,
      kind: "whiteboard",
      title: "Legacy Robot",
      updatedAt: "2026-12-23T12:00:00.000Z",
      ink: {
        operation: "replace",
        style: "precision",
        overrides: { robot: { dx: 12, dy: -8, locked: true } },
        steps: [
          {
            id: "robot",
            op: "sketch",
            viewBox: [400, 400],
            strokes: [
              { kind: "path", path: "M50 50 L350 50 L350 350 L50 350 Z", points: [50, 50, 350, 350], color: "#112233", width: 2 },
              { kind: "path", path: "M100 100 L300 100 L300 300 L100 300 Z", points: [100, 100, 300, 300], color: "#ffcc00", fill: true, width: 0 }
            ]
          },
          {
            id: "antenna",
            op: "add",
            to: "robot",
            strokes: [
              { kind: "line", points: [200, 50, 200, 10], color: "red", width: 2 }
            ]
          },
          {
            id: "lbl-head",
            op: "write",
            to: "robot",
            at: [160, 20],
            label: "Head"
          }
        ]
      }
    };

    const scene = v1FolioToSceneV2(legacyFolio);
    expect(scene.version).toBe(2);
    expect(scene.style).toBe("precision");
    expect(scene.locks.robot).toBe(true);
    expect(scene.frames.robot.viewBox).toEqual([0, 0, 400, 400]);
    expect(scene.frames.robot.layerOrder).toEqual(["base", "antenna", "labels"]);
    expect(scene.frames.robot.layers.base.strokes[1].fill).toBe("#ffcc00");
    expect(scene.frames.robot.layers.antenna.strokes[0].d).toBe("M200 50 L200 10");
    expect(scene.frames.robot.layers.labels.labels[0].text).toBe("Head");

    const desk = migrateDeskPayloadToV2({ active: "folio-legacy-1", pages: [legacyFolio] });
    expect(desk.version).toBe(2);
    expect(desk.activePageId).toBe("folio-legacy-1");
    expect(desk.pages["folio-legacy-1"].frames.robot.layerOrder).toEqual(["base", "antenna", "labels"]);
  });

  it("supports surgical patch_strokes (removeStrokeIndices, removeStrokeIds, replaceStrokes, locks) and summarizeLayerStrokes", () => {
    let scene = createEmptySceneV2({ id: "p-phone" });
    const init = validateDrawOp(scene, {
      frameId: "phone-render",
      layerId: "render",
      viewBox: [0, 0, 760, 540],
      strokes: [
        { id: "shadow", d: "M120 420 L620 420 L620 460 L120 460 Z", fill: "#d4d4d8" },
        { id: "body", d: "M160 120 L580 120 L580 390 L160 390 Z", fill: "#18181b" },
        { id: "screen", d: "M180 140 L560 140 L560 370 L180 370 Z", fill: "#0ea5e9" },
        { d: "M96 290 L664 290 L664 314 L96 314 Z", fill: "#111111" },
        { id: "extra-mark", d: "M200 200 L260 220", stroke: "#dc2626", strokeWidth: 3 },
        { id: "glare", d: "M210 160 L290 160 L230 350 L190 350 Z", fill: "#ffffff", opacity: 0.2 }
      ]
    });
    expect(init.ok).toBe(true);
    if (!init.ok) return;
    scene = applyCanvasOp(scene, init.value);

    const summary = summarizeLayerStrokes(scene.frames["phone-render"].layers.render);
    expect(summary).toHaveLength(6);
    expect(summary[3]).toEqual({ index: 3, fill: "#111111", bounds: [96, 290, 664, 314] });

    // Replace stroke #1 AND delete stray stroke #3 + id "extra-mark" in one atomic patch_strokes op
    const patch = validateEditOp(scene, {
      action: "patch_strokes",
      targetFrameId: "phone-render",
      targetLayerId: "render",
      removeStrokeIndices: [3, 99],
      removeStrokeIds: ["extra-mark"],
      replaceStrokes: [
        { index: 1, stroke: { id: "body", d: "M160 120 L580 120 L580 390 L160 390 Z", fill: "#27272a" } }
      ]
    });
    expect(patch.ok).toBe(true);
    if (!patch.ok) return;
    expect(patch.warnings.some((w) => w.includes("99"))).toBe(true);

    scene = applyCanvasOp(scene, patch.value);
    const updatedLayer = scene.frames["phone-render"].layers.render;
    expect(updatedLayer.revision).toBe(2);
    expect(updatedLayer.strokes).toHaveLength(4);
    expect(updatedLayer.strokes.map((s) => s.id)).toEqual(["shadow", "body", "screen", "glare"]);
    expect(updatedLayer.strokes[1].fill).toBe("#27272a");

    // Lock protection on frame blocks patch_strokes
    scene = applyCanvasOp(scene, { op: "user_patch", patch: { kind: "lock", ids: ["phone-render"], locked: true } });
    const blocked = validateEditOp(scene, {
      action: "patch_strokes",
      targetFrameId: "phone-render",
      targetLayerId: "render",
      removeStrokeIndices: [0]
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("TARGET_LOCKED");
  });

  it("auto-lays out multi-node cyclic and branching diagrams with CJK/English labels without overlapping boxes", () => {
    let scene = createEmptySceneV2({ id: "p-layout" });
    const diag = validateDiagramOp(scene, {
      title: "InkVoice MCP 实时协作链路",
      nodes: [
        { id: "agent", kind: "box", label: "AI Coding Agent", detail: "Codex / Claude / Cursor", color: "blue" },
        { id: "mcp", kind: "box", label: "InkVoice MCP", detail: "stdio / HTTP JSON-RPC", color: "amber" },
        { id: "scene", kind: "box", label: "Canvas V2 引擎", detail: "图层 / 校验 / 持久化", color: "ink" },
        { id: "board", kind: "box", label: "浏览器实时白板", detail: "逐笔动画 + 圈注修改", color: "green" },
        { id: "handoff", kind: "box", label: "审阅交回闭环", detail: "PNG 快照 + 用户标注", color: "red" }
      ],
      edges: [
        { from: "agent", to: "mcp", label: "调用 canvas_*" },
        { from: "mcp", to: "scene", label: "应用图层变更" },
        { from: "scene", to: "board", label: "SSE 实时推送" },
        { from: "board", to: "handoff", label: "完成并交回" },
        { from: "handoff", to: "agent", label: "返回多模态截图" }
      ],
      groups: [{ id: "g-server", label: "InkVoice Gateway", members: ["mcp", "scene"] }]
    });
    expect(diag.ok).toBe(true);
    if (!diag.ok) return;
    scene = applyCanvasOp(scene, diag.value);

    const boxes = Object.values(scene.nodes).map((n) => ({
      id: n.id,
      x: n.world!.x,
      y: n.world!.y,
      w: n.world!.width!,
      h: n.world!.height!
    }));
    expect(boxes).toHaveLength(5);

    // Every pair of nodes must have generous non-overlapping spacing (at least 40px clearance)
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i];
        const b = boxes[j];
        const overlap =
          a.x < b.x + b.w + 40 &&
          a.x + a.w + 40 > b.x &&
          a.y < b.y + b.h + 40 &&
          a.y + a.h + 40 > b.y;
        expect(overlap, `${a.id} overlaps ${b.id}`).toBe(false);
      }
    }

    // Ranks progress strictly left-to-right along the main chain
    expect(scene.nodes.agent.world!.x).toBeLessThan(scene.nodes.mcp.world!.x);
    expect(scene.nodes.mcp.world!.x).toBeLessThan(scene.nodes.scene.world!.x);
    expect(scene.nodes.scene.world!.x).toBeLessThan(scene.nodes.board.world!.x);
    expect(scene.nodes.board.world!.x).toBeLessThan(scene.nodes.handoff.world!.x);
  });

  it("reuses the vacant column slot inside an existing group/corridor when replacing a deleted node incrementally", () => {
    let scene = createEmptySceneV2({ id: "p-t6-reuse", title: "多 Agent 协作网关架构图", style: "ink" });
    const initial = validateDiagramOp(scene, {
      nodes: [
        { id: "user", kind: "box", label: "User", detail: "用户入口 / Client Entry" },
        { id: "gateway", kind: "box", label: "Gateway", detail: "协作网关 / API Router", color: "blue" },
        { id: "planner", kind: "box", label: "Planner", detail: "任务规划 / Task Orchestrator", color: "blue" },
        { id: "coder", kind: "box", label: "Coder", detail: "代码实现 / Code Generator", color: "blue" },
        { id: "reviewer", kind: "box", label: "Reviewer", detail: "代码审查 / Quality Gate", color: "amber" },
        { id: "memory", kind: "box", label: "Vector + SQLite Memory", detail: "长期记忆 / Context Store", color: "green" }
      ],
      edges: [
        { from: "user", to: "gateway", label: "请求输入" },
        { from: "gateway", to: "planner", label: "路由调度" },
        { from: "planner", to: "coder", label: "分配开发" },
        { from: "planner", to: "reviewer", label: "分配审查" },
        { from: "coder", to: "memory", label: "写入产出" },
        { from: "reviewer", to: "memory", label: "归档结论" },
        { from: "reviewer", to: "planner", label: "打回重做", color: "red", dashed: true }
      ],
      groups: [{ id: "execution-pool", label: "Execution Pool", members: ["coder", "reviewer"], color: "blue" }]
    });
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;
    scene = applyCanvasOp(scene, initial.value);

    // Delete Coder, leaving Reviewer alone inside execution-pool between Planner and Memory
    const delOp = validateEditOp(scene, { action: "delete", targetNodeId: "coder" });
    expect(delOp.ok).toBe(true);
    if (!delOp.ok) return;
    scene = applyCanvasOp(scene, delOp.value);
    expect(scene.nodes.coder).toBeUndefined();

    // Incrementally add Frontend + Backend without explicit world coordinates
    const splitOp = validateDiagramOp(scene, {
      nodes: [
        { id: "frontend", kind: "box", label: "Frontend Agent", detail: "前端界面 / UI 实现", color: "blue" },
        { id: "backend", kind: "box", label: "Backend Agent", detail: "后端接口 / 数据服务", color: "blue" }
      ],
      edges: [
        { from: "planner", to: "frontend", label: "前端编码" },
        { from: "planner", to: "backend", label: "后端编码" },
        { from: "frontend", to: "memory", label: "写入产出" },
        { from: "backend", to: "memory", label: "写入产出" }
      ],
      groups: [
        { id: "execution-pool", label: "Execution Pool", members: ["frontend", "backend", "reviewer"], color: "blue" }
      ]
    });
    expect(splitOp.ok).toBe(true);
    if (!splitOp.ok) return;
    scene = applyCanvasOp(scene, splitOp.value);

    const planner = scene.nodes.planner.world!;
    const memory = scene.nodes.memory.world!;
    const frontend = scene.nodes.frontend.world!;
    const backend = scene.nodes.backend.world!;
    const reviewer = scene.nodes.reviewer.world!;

    // Both new nodes must sit strictly inside the Planner -> Memory corridor (NOT appended past Memory)
    for (const placed of [frontend, backend]) {
      expect(placed.x).toBeGreaterThan(planner.x + planner.width! + 20);
      expect(placed.x + placed.width!).toBeLessThan(memory.x - 20);
    }

    // Execution Pool horizontal envelope must stay clear of both Planner and Memory
    const poolMinX = Math.min(frontend.x, backend.x, reviewer.x) - 24;
    const poolMaxX = Math.max(frontend.x + frontend.width!, backend.x + backend.width!, reviewer.x + reviewer.width!) + 24;
    expect(poolMinX).toBeGreaterThan(planner.x + planner.width!);
    expect(poolMaxX).toBeLessThan(memory.x);

    // Zero pairwise overlaps across all 7 nodes
    const allBoxes = Object.values(scene.nodes).map((n) => ({
      id: n.id,
      x: n.world!.x,
      y: n.world!.y,
      w: n.world!.width!,
      h: n.world!.height!
    }));
    expect(allBoxes).toHaveLength(7);
    for (let i = 0; i < allBoxes.length; i++) {
      for (let j = i + 1; j < allBoxes.length; j++) {
        const a = allBoxes[i];
        const b = allBoxes[j];
        const overlap =
          a.x < b.x + b.w + 12 &&
          a.x + a.w + 12 > b.x &&
          a.y < b.y + b.h + 12 &&
          a.y + a.h + 12 > b.y;
        expect(overlap, `${a.id} overlaps ${b.id}`).toBe(false);
      }
    }

    // Moving a group via user_patch moves all its members cleanly without double-moving
    const movedGroup = applyCanvasOp(scene, {
      op: "user_patch",
      patch: { kind: "move", ids: ["execution-pool", "reviewer"], dx: 0, dy: 50 }
    });
    expect(movedGroup.nodes.frontend.world!.y).toBeCloseTo(frontend.y + 50, 2);
    expect(movedGroup.nodes.backend.world!.y).toBeCloseTo(backend.y + 50, 2);
    expect(movedGroup.nodes.reviewer.world!.y).toBeCloseTo(reviewer.y + 50, 2);
  });
});
