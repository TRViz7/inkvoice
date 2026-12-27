import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStore, type InkVoiceStore } from "../store.js";
import { executeToolRequest } from "../tools.js";
import { applyBoardUserCanvasPatch, readBoardCanvasState } from "../canvasStore.js";
import {
  CanvasInk2Stream,
  countCompleteArrayItems,
  parseCanvasPreviewText
} from "../canvasStreamPreview.js";
import { createFolioPreviewStream } from "../voiceFolioPreview.js";
import { createEmptySceneV2 } from "../../shared/canvasV2/index.js";

const stores: InkVoiceStore[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const s of stores) s.close();
  stores.length = 0;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "inkvoice-canvas-v2-"));
  dirs.push(dir);
  const store = createStore(join(dir, "test.db"));
  stores.push(store);
  const board = store.getBoard()!;
  const voice = store.getOrCreateGlobalVoiceSession({ boardId: board.id })!;
  const turn = store.createTurn({
    sessionId: voice.session.id,
    boardId: board.id,
    agentId: voice.session.agentId,
    userMessageId: "user-msg-1",
    inputMessage: "draw"
  })!;
  store.transitionTurn(turn.id, "running");
  return { store, board, session: voice.session, turn };
}

describe("Canvas V2 gateway tools, server store, and unified streaming preview", () => {
  it("persists authoritative CanvasSceneV2 across canvas.draw / edit / diagram / board and enforces locks", async () => {
    const { store, board, turn } = setup();
    const emit = () => {};
    const append = (ev: Parameters<InkVoiceStore["appendTranscriptEvent"]>[0]) => store.appendTranscriptEvent(ev);
    const ctx = { turnId: turn.id, agentId: turn.agentId, alreadyApproved: true };

    // 1. Create frame "astronaut"
    const draw1 = await executeToolRequest(
      store,
      {
        name: "canvas.draw",
        input: {
          frameId: "astronaut",
          layerId: "base",
          viewBox: [0, 0, 480, 640],
          title: "Astronaut",
          strokes: [{ d: "M120 120 L360 120 L360 520 L120 520 Z", stroke: "#1a1a1a", strokeWidth: 2 }]
        }
      },
      ctx,
      emit,
      append
    );
    expect(draw1.toolCall.status).toBe("success");
    expect((draw1.output?.acceptedStrokes as number)).toBe(1);

    // 2. Reject detail targeting unknown frameId without viewBox
    const badDraw = await executeToolRequest(
      store,
      {
        name: "canvas.draw",
        input: {
          frameId: "unknown_hand",
          layerId: "details",
          strokes: [{ d: "M10 10 L50 50", stroke: "red", strokeWidth: 2 }]
        }
      },
      ctx,
      emit,
      append
    );
    expect(badDraw.toolCall.status).toBe("failed");
    expect(badDraw.toolCall.error).toContain("astronaut");

    // 3. Idempotent replace on same (frameId, layerId)
    await executeToolRequest(
      store,
      {
        name: "canvas.draw",
        input: {
          frameId: "astronaut",
          layerId: "red_flow",
          strokes: [{ d: "M140 200 L340 200", stroke: "red", strokeWidth: 3 }]
        }
      },
      ctx,
      emit,
      append
    );
    await executeToolRequest(
      store,
      {
        name: "canvas.draw",
        input: {
          frameId: "astronaut",
          layerId: "red_flow",
          strokes: [{ d: "M140 200 L340 200", stroke: "#dc2626", strokeWidth: 4 }]
        }
      },
      ctx,
      emit,
      append
    );

    const state = readBoardCanvasState(store, board.id);
    expect(state.activeScene.frames.astronaut.layerOrder).toEqual(["base", "red_flow"]);
    expect(state.activeScene.frames.astronaut.layers.red_flow.strokes).toHaveLength(1);
    expect(state.activeScene.frames.astronaut.layers.red_flow.strokes[0].stroke).toBe("#dc2626");

    // 4. User locks astronaut via server patch -> AI edit rejected
    applyBoardUserCanvasPatch(store, board.id, {
      patch: { kind: "lock", ids: ["astronaut"], locked: true }
    });
    const blockedEdit = await executeToolRequest(
      store,
      {
        name: "canvas.edit",
        input: { action: "delete", targetFrameId: "astronaut" }
      },
      ctx,
      emit,
      append
    );
    expect(blockedEdit.toolCall.status).toBe("failed");
    expect(blockedEdit.toolCall.error).toContain("locked");

    // 5. Inspect + Clear via canvas.board
    const inspected = await executeToolRequest(store, { name: "canvas.board", input: { action: "inspect" } }, ctx, emit, append);
    expect(inspected.toolCall.status).toBe("success");
    expect((inspected.output?.manifest as { frames: unknown[] }).frames).toHaveLength(1);

    const cleared = await executeToolRequest(store, { name: "canvas.board", input: { action: "clear", title: "Clean" } }, ctx, emit, append);
    expect(cleared.toolCall.status).toBe("success");
    expect(Object.keys(readBoardCanvasState(store, board.id).activeScene.frames)).toHaveLength(0);
  });

  it("releases ONLY complete closed strokes during JSON prefix streaming (zero mid-stroke flicker)", () => {
    const base = createEmptySceneV2({ id: "p1" });
    const partialWithHalfSecondStroke =
      '{"frameId":"main","layerId":"base","viewBox":[0,0,400,400],"strokes":[{"d":"M10 10 L100 10","stroke":"#111","strokeWidth":2},{"d":"M10 40 L10';

    expect(countCompleteArrayItems(partialWithHalfSecondStroke, "strokes")).toBe(1);
    const preview = parseCanvasPreviewText("draw", base, partialWithHalfSecondStroke);
    expect(preview).not.toBeNull();
    expect(preview!.scene.frames.main.layers.base.strokes).toHaveLength(1);
    expect(preview!.scene.frames.main.layers.base.strokes[0].d).toBe("M10 10 L100 10");

    // Through createFolioPreviewStream end-to-end
    const emitted: number[] = [];
    const stream = createFolioPreviewStream(() => {}, {
      getBaseScene: () => base,
      emitCanvas: (p) => emitted.push(p.scene.frames.main?.layers.base?.strokes.length ?? 0)
    });
    stream.append(0, "mcp__inkvoice__canvas_draw", partialWithHalfSecondStroke);
    expect(emitted).toEqual([1]);
    stream.finish(
      0,
      "mcp__inkvoice__canvas_draw",
      `${partialWithHalfSecondStroke}0 40","stroke":"#222","strokeWidth":2}]}`
    );
    expect(emitted).toEqual([1, 2]);
  });

  it("parses multi-layer INK/2 NDJSON streams into native canvas_draw inputs with live previews", () => {
    const base = createEmptySceneV2({ id: "p1" });
    const previews: string[] = [];
    const ink2 = new CanvasInk2Stream(
      () => base,
      (p) => previews.push(`${p.activeFrameId}:${p.activeLayerId}:${p.scene.frames[p.activeFrameId!]?.layers[p.activeLayerId!]?.strokes.length}`)
    );

    ink2.feed('INK/2 {"frameId":"house","viewBox":[0,0,400,300],"style":"precision","title":"House"}\n');
    ink2.feed('{"layer":"walls","say":"先画墙体"}\n');
    ink2.feed('{"d":"M50 120 L350 120 L350 280 L50 280 Z","stroke":"#1a1a1a","strokeWidth":2}\n');
    ink2.feed('{"layer":"roof","say":"再画屋顶"}\n');
    ink2.feed('{"d":"M30 120 L200 30 L370 120 Z","fill":"#d97706","stroke":"#1a1a1a","strokeWidth":2}\n');
    ink2.feed('{"done":true}\n');

    const toolInputs = ink2.finish();
    expect(toolInputs).toHaveLength(2);
    expect(toolInputs![0]).toMatchObject({ frameId: "house", layerId: "walls", more: true, say: "先画墙体" });
    expect(toolInputs![1]).toMatchObject({ frameId: "house", layerId: "roof", more: false, say: "再画屋顶" });
    expect(previews.length).toBeGreaterThanOrEqual(1);
  });

  it("supports surgical patch_strokes, returns layerStrokes receipt & frameLayerStrokes inspect, and keeps deterministic empty-board pageId", async () => {
    const { store, board, turn } = setup();
    const emit = () => {};
    const append = (ev: Parameters<InkVoiceStore["appendTranscriptEvent"]>[0]) => store.appendTranscriptEvent(ev);
    const ctx = { turnId: turn.id, agentId: turn.agentId, alreadyApproved: true };
    const expectedPageId = `page-${turn.id}`;

    // Empty board preview read uses the exact same deterministic pageId that commit will persist
    const previewBase = readBoardCanvasState(store, board.id, expectedPageId);
    expect(previewBase.hasActivePage).toBe(false);
    expect(previewBase.activeScene.id).toBe(expectedPageId);

    const drawRes = await executeToolRequest(
      store,
      {
        name: "canvas.draw",
        input: {
          frameId: "phone-render",
          layerId: "render",
          viewBox: [0, 0, 760, 540],
          title: "3D Phone",
          strokes: [
            { id: "shadow", d: "M120 420 L620 420 L620 460 L120 460 Z", fill: "#d4d4d8" },
            { id: "body", d: "M160 120 L580 120 L580 390 L160 390 Z", fill: "#18181b", stroke: "#09090b", strokeWidth: 2 },
            { id: "screen", d: "M180 140 L560 140 L560 370 L180 370 Z", fill: "#0ea5e9" },
            { id: "stray-bar", d: "M96 290 L664 290 L664 314 L96 314 Z", fill: "#111111" },
            { id: "glare", d: "M210 160 L290 160 L230 350 L190 350 Z", fill: "#ffffff", opacity: 0.2 }
          ]
        }
      },
      ctx,
      emit,
      append
    );
    expect(drawRes.toolCall.status).toBe("success");
    const committedScene = drawRes.output?.scene as { id: string };
    expect(committedScene.id).toBe(expectedPageId);

    // Compact layerStrokes receipt exposes exact index & bounds of the stray bar
    const layerStrokes = drawRes.output?.layerStrokes as Array<{ index: number; id?: string; bounds?: number[] }>;
    expect(layerStrokes).toHaveLength(5);
    expect(layerStrokes[3]).toMatchObject({ index: 3, id: "stray-bar", bounds: [96, 290, 664, 314] });

    // Inspect specific frame returns frameLayerStrokes
    const inspectFrame = await executeToolRequest(
      store,
      { name: "canvas.board", input: { action: "inspect", frameId: "phone-render" } },
      ctx,
      emit,
      append
    );
    expect(inspectFrame.toolCall.status).toBe("success");
    const frameLayerStrokes = inspectFrame.output?.frameLayerStrokes as Record<string, Array<{ i: number; id?: string }>>;
    expect(frameLayerStrokes.render).toHaveLength(5);
    expect(frameLayerStrokes.render[3].id).toBe("stray-bar");

    // Surgical patch_strokes deletes stroke #3 without rewriting or repainting strokes 0..2, 4
    const patchRes = await executeToolRequest(
      store,
      {
        name: "canvas.edit",
        input: {
          action: "patch_strokes",
          targetFrameId: "phone-render",
          targetLayerId: "render",
          removeStrokeIndices: [3]
        }
      },
      ctx,
      emit,
      append
    );
    expect(patchRes.toolCall.status).toBe("success");

    const updated = readBoardCanvasState(store, board.id).activeScene;
    expect(updated.id).toBe(expectedPageId);
    const remainingIds = updated.frames["phone-render"].layers.render.strokes.map((s) => s.id);
    expect(remainingIds).toEqual(["shadow", "body", "screen", "glare"]);
  });

  it("ignores empty no-op user patches and prunes inactive empty pages instead of spamming blank whiteboards", () => {
    const { store, board } = setup();

    // 1. No-op empty set_marks on a blank board MUST NOT persist a blank page or bump revision
    const noopRes = applyBoardUserCanvasPatch(store, board.id, {
      pageId: "blank-draft-1",
      patch: { kind: "set_marks", userMarks: [] }
    });
    expect(noopRes.deskRevision).toBe(0);
    expect(noopRes.desk.pageOrder).toHaveLength(0);

    // 2. Repeated setActivePageId: null on already-null board is a true no-op (zero writes)
    const detachNoop = applyBoardUserCanvasPatch(store, board.id, { setActivePageId: null });
    expect(detachNoop.deskRevision).toBe(0);

    // 3. Explicit createPage creates an active empty page, and detaching from it prunes it automatically
    const created = applyBoardUserCanvasPatch(store, board.id, { createPage: { title: "白板" } });
    expect(created.desk.pageOrder).toHaveLength(1);
    const detached = applyBoardUserCanvasPatch(store, board.id, { setActivePageId: null });
    expect(detached.desk.activePageId).toBeNull();
    expect(detached.desk.pageOrder).toHaveLength(0);

    // 4. Adding a real user stroke persists the page cleanly
    const drawn = applyBoardUserCanvasPatch(store, board.id, {
      pageId: "blank-drawn-1",
      patch: {
        kind: "set_marks",
        userMarks: [
          { id: "m1", gesture: "stroke", at: [40, 40], targetIds: [], path: "M10 10 L40 40" }
        ]
      }
    });
    expect(drawn.desk.pageOrder).toEqual(["blank-drawn-1"]);
    expect(drawn.desk.activePageId).toBe("blank-drawn-1");
    const revAfterDraw = drawn.deskRevision;

    // 5. Identical set_marks again is a no-op (does not churn revision)
    const repeatDraw = applyBoardUserCanvasPatch(store, board.id, {
      pageId: "blank-drawn-1",
      patch: {
        kind: "set_marks",
        userMarks: [
          { id: "m1", gesture: "stroke", at: [40, 40], targetIds: [], path: "M10 10 L40 40" }
        ]
      }
    });
    expect(repeatDraw.deskRevision).toBe(revAfterDraw);
  });
});
