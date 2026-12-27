import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStore, type InkVoiceStore } from "../store.js";
import { renderSceneV2Svg, WhiteboardMcpBridge } from "../whiteboardMcp.js";
import { readBoardCanvasState } from "../canvasStore.js";

const stores: InkVoiceStore[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const s of stores) s.close();
  stores.length = 0;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function createTestBridge(options: { hasBrowser?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "inkvoice-wb-mcp-"));
  dirs.push(dir);
  const store = createStore(join(dir, "inkvoice.db"));
  stores.push(store);
  const events: Array<{ type: string; payload: unknown }> = [];
  const bridge = new WhiteboardMcpBridge({
    store,
    publicBaseUrl: "http://127.0.0.1:4318",
    broadcast: (event) => events.push(event),
    hasLiveBrowserClients: () => options.hasBrowser ?? false
  });
  return { store, bridge, events, dir };
}

describe("Standalone Whiteboard MCP Server & Agent Handoff", () => {
  it("supports MCP initialize, tools/list, and active whiteboard resources without any turnId", async () => {
    const { bridge } = createTestBridge();

    const init = await bridge.handleJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" }
    });
    expect(init && "result" in init ? (init.result as any).serverInfo.name : "").toBe("inkvoice-whiteboard");

    const listed = await bridge.handleJsonRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const toolNames = ((listed as any).result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "canvas_draw",
        "canvas_diagram",
        "canvas_edit",
        "canvas_board",
        "canvas_snapshot",
        "canvas_wait_for_user",
        "board_list"
      ])
    );

    const resources = await bridge.handleJsonRpc({ jsonrpc: "2.0", id: 3, method: "resources/list" });
    expect(((resources as any).result.resources as Array<{ uri: string }>).map((r) => r.uri)).toEqual([
      "inkvoice://whiteboard/active",
      "inkvoice://whiteboard/active.svg"
    ]);
  });

  it("draws via canvas_draw, renders headless SVG fallback, and saves snapshot files on canvas_snapshot", async () => {
    const { store, bridge } = createTestBridge({ hasBrowser: false });

    const drawRes = (await bridge.handleJsonRpc({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "canvas_draw",
        arguments: {
          frameId: "arch",
          layerId: "boxes",
          viewBox: [0, 0, 600, 400],
          title: "System Architecture",
          strokes: [
            { id: "s1", d: "M40 40 L240 40 L240 160 L40 160 Z", stroke: "blue", strokeWidth: 2 },
            { id: "s2", d: "M240 100 L360 100", stroke: "ink", strokeWidth: 2 }
          ],
          labels: [{ id: "l1", text: "Gateway", x: 140, y: 105, align: "center" }]
        }
      }
    })) as any;

    expect(drawRes.result.isError).toBe(false);
    expect(drawRes.result.structuredContent.acceptedStrokes).toBe(2);
    expect(drawRes.result.structuredContent.manifest.frames).toHaveLength(1);

    // Read SVG resource directly
    const svgRes = (await bridge.handleJsonRpc({
      jsonrpc: "2.0",
      id: 11,
      method: "resources/read",
      params: { uri: "inkvoice://whiteboard/active.svg" }
    })) as any;
    const svgText: string = svgRes.result.contents[0].text;
    expect(svgText).toContain("<svg ");
    expect(svgText).toContain("Gateway");
    expect(svgText).toContain('data-frame-id="arch"');

    // Call canvas_snapshot with file saving
    const snapRes = (await bridge.handleJsonRpc({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "canvas_snapshot",
        arguments: { saveFiles: true }
      }
    })) as any;
    expect(snapRes.result.structuredContent.title).toBe("System Architecture");
    const svgPath = snapRes.result.structuredContent.savedFiles.svgPath as string;
    expect(existsSync(svgPath)).toBe(true);
    expect(readFileSync(svgPath, "utf8")).toContain("Gateway");

    // Verify standalone SVG helper handles diagrams too
    await bridge.callTool("canvas_diagram", {
      nodes: [
        { id: "api", label: "API Server", color: "blue" },
        { id: "db", label: "SQLite", color: "green" }
      ],
      edges: [{ from: "api", to: "db", label: "reads" }]
    });
    const boardId = store.getBoard()!.id;
    const diagramSvg = renderSceneV2Svg(readBoardCanvasState(store, boardId).activeScene);
    expect(diagramSvg).toContain("API Server");
    expect(diagramSvg).toContain("SQLite");
  });

  it("captures live browser PNG images and resolves interactive canvas_wait_for_user handoff", async () => {
    const { bridge, events } = createTestBridge({ hasBrowser: true });

    // Simulate a live browser responding to canvas.snapshot.request
    const snapPromise = bridge.callTool("canvas_draw", {
      frameId: "wireframe",
      layerId: "layout",
      viewBox: [0, 0, 400, 300],
      title: "Login Screen",
      strokes: [{ d: "M20 20 L380 20 L380 280 L20 280 Z", stroke: "ink", strokeWidth: 2 }]
    });

    const snapReq = events.find((e) => e.type === "canvas.snapshot.request") as {
      type: string;
      payload: { requestId: string; boardId: string; pageId: string };
    };
    expect(snapReq).toBeTruthy();
    const delivered = bridge.receiveBrowserSnapshot({
      requestId: snapReq.payload.requestId,
      boardId: snapReq.payload.boardId,
      pageId: snapReq.payload.pageId,
      pngDataUrl: TINY_PNG_DATA_URL,
      selectedIds: ["wireframe"]
    });
    expect(delivered).toBe(true);

    const drawResult = await snapPromise;
    expect(drawResult.structuredContent.browserConnected).toBe(true);
    expect(drawResult.content.some((c: any) => c.type === "image" && c.mimeType === "image/png")).toBe(true);

    // Now test interactive canvas_wait_for_user handoff loop
    const waitPromise = bridge.callTool("canvas_wait_for_user", {
      prompt: "Circle the button you want moved",
      timeoutSeconds: 30,
      saveFiles: true
    });

    const handoffEvent = events.find((e) => e.type === "canvas.handoff.requested") as {
      type: string;
      payload: { requestId: string; boardId: string; prompt: string };
    };
    expect(handoffEvent).toBeTruthy();
    expect(bridge.getPendingHandoff(handoffEvent.payload.boardId)?.requestId).toBe(handoffEvent.payload.requestId);

    const resolved = bridge.resolveHandoff(handoffEvent.payload.requestId, {
      status: "submitted",
      note: "Move the submit button to the bottom right",
      pngDataUrl: TINY_PNG_DATA_URL,
      selectedIds: ["wireframe"],
      userMarks: [
        {
          id: "um-1",
          gesture: "circle",
          at: [180, 220],
          targetIds: ["wireframe"],
          path: "M160 200 A20 20 0 1 0 200 200 Z",
          color: "red"
        }
      ]
    });
    expect(resolved).toBe(true);

    const handoffResult = await waitPromise;
    expect(handoffResult.structuredContent.status).toBe("submitted");
    expect(handoffResult.structuredContent.userNote).toBe("Move the submit button to the bottom right");
    expect(handoffResult.structuredContent.userMarksCount).toBe(1);
    expect(handoffResult.structuredContent.savedFiles.pngPath).toBeTruthy();
    expect(existsSync(handoffResult.structuredContent.savedFiles.pngPath as string)).toBe(true);
    expect(handoffResult.content.some((c: any) => c.type === "image" && c.mimeType === "image/png")).toBe(true);
  });

  it("keeps opaque wash-tagged fills crisp on non-wash boards while preserving wash filters for translucent glows and wash boards", async () => {
    const { bridge } = createTestBridge({ hasBrowser: false });

    await bridge.callTool("canvas_draw", {
      frameId: "portrait",
      layerId: "base",
      viewBox: [0, 0, 500, 500],
      style: "precision",
      strokes: [
        { id: "opaque-fill", d: "M10 10 L200 10 L200 200 L10 200 Z", fill: "#1e293b", fillOpacity: 0.98, stroke: "none", brush: "wash" },
        { id: "soft-halo", d: "M250 100 L350 100 L350 200 L250 200 Z", fill: "#7dd3fc", fillOpacity: 0.25, stroke: "none", brush: "wash" }
      ]
    });

    const svgRes = (await bridge.handleJsonRpc({
      jsonrpc: "2.0",
      id: 30,
      method: "resources/read",
      params: { uri: "inkvoice://whiteboard/active.svg" }
    })) as any;
    const svgText: string = svgRes.result.contents[0].text;
    // Opaque fill (#1e293b) must NOT get iv-wash-soft blur filter on precision board
    expect(svgText).toContain('fill="#1e293b"');
    expect(svgText).not.toMatch(/filter="url\(#iv-wash-soft\)"[^>]*fill="#1e293b"/);
    // Translucent halo (#7dd3fc, fillOpacity 0.25) DOES keep iv-wash-soft
    expect(svgText).toMatch(/filter="url\(#iv-wash-soft\)"[^>]*fill="#7dd3fc"/);
  });
});
