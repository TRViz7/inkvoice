import {
  applyCanvasOp,
  buildSceneManifest,
  createEmptyDeskV2,
  createEmptySceneV2,
  isCanvasSceneEmpty,
  migrateDeskPayloadToV2,
  type CanvasBoardOp,
  type CanvasDeskV2,
  type CanvasDiagramOp,
  type CanvasDrawOp,
  type CanvasEditOp,
  type CanvasSceneManifest,
  type CanvasSceneV2,
  type CanvasUserPatch
} from "../shared/canvasV2/index.js";
export interface CanvasDeskStore {
  getInkDesk(boardId: string): { topic: number; revision: number; payload: string | null };
  saveInkDeskAuthoritative(boardId: string, payload: string): { topic: number; revision: number };
}

export interface BoardCanvasState {
  desk: CanvasDeskV2;
  activeScene: CanvasSceneV2;
  hasActivePage: boolean;
  topic: number;
  revision: number;
}

export function readBoardCanvasState(
  store: CanvasDeskStore,
  boardId: string,
  defaultPageId?: string
): BoardCanvasState {
  const rawDesk = store.getInkDesk(boardId);
  let desk: CanvasDeskV2;
  if (rawDesk.payload) {
    try {
      desk = migrateDeskPayloadToV2(JSON.parse(rawDesk.payload));
    } catch {
      desk = createEmptyDeskV2();
    }
  } else {
    desk = createEmptyDeskV2();
  }

  const active = desk.activePageId ? desk.pages[desk.activePageId] : undefined;
  return {
    desk,
    activeScene: active ?? createEmptySceneV2({ id: defaultPageId ?? `pending-${boardId}`, title: "白板" }),
    hasActivePage: Boolean(active),
    topic: rawDesk.topic,
    revision: rawDesk.revision
  };
}

function pruneInactiveEmptyPages(desk: CanvasDeskV2): { desk: CanvasDeskV2; changed: boolean } {
  let changed = false;
  const pages: Record<string, CanvasSceneV2> = {};
  for (const [id, page] of Object.entries(desk.pages)) {
    if (id !== desk.activePageId && isCanvasSceneEmpty(page)) {
      changed = true;
      continue;
    }
    pages[id] = page;
  }
  const pageOrder = desk.pageOrder.filter((id) => Boolean(pages[id]));
  if (pageOrder.length !== desk.pageOrder.length) changed = true;
  const activePageId = desk.activePageId && pages[desk.activePageId] ? desk.activePageId : null;
  if (activePageId !== desk.activePageId) changed = true;
  return changed
    ? { desk: { version: 2, activePageId, pageOrder, pages }, changed: true }
    : { desk, changed: false };
}

function saveBoardDesk(store: CanvasDeskStore, boardId: string, desk: CanvasDeskV2) {
  const { desk: cleaned } = pruneInactiveEmptyPages(desk);
  return store.saveInkDeskAuthoritative(boardId, JSON.stringify(cleaned));
}

function ensurePageInDesk(desk: CanvasDeskV2, scene: CanvasSceneV2): CanvasDeskV2 {
  const pageOrder = desk.pageOrder.includes(scene.id) ? desk.pageOrder : [...desk.pageOrder, scene.id];
  return {
    version: 2,
    activePageId: scene.id,
    pageOrder,
    pages: { ...desk.pages, [scene.id]: scene }
  };
}

export interface CommitCanvasResult {
  desk: CanvasDeskV2;
  scene: CanvasSceneV2;
  deskRevision: number;
  manifest: CanvasSceneManifest;
  action: "draw" | "diagram" | "edit" | "clear" | "new_page" | "inspect";
}

export function commitCanvasToolOp(
  store: CanvasDeskStore,
  boardId: string,
  op: CanvasDrawOp | CanvasDiagramOp | CanvasEditOp | CanvasBoardOp,
  now = new Date().toISOString(),
  defaultPageId?: string
): CommitCanvasResult {
  const current = readBoardCanvasState(store, boardId, defaultPageId);

  if (op.op === "board") {
    if (op.action === "inspect") {
      return {
        desk: current.desk,
        scene: current.activeScene,
        deskRevision: current.revision,
        manifest: buildSceneManifest(current.activeScene),
        action: "inspect"
      };
    }

    if (op.action === "new_page") {
      const fresh = createEmptySceneV2({
        title: op.title ?? "白板",
        style: op.style ?? "ink",
        now
      });
      const nextDesk = ensurePageInDesk(current.desk, fresh);
      const saved = saveBoardDesk(store, boardId, nextDesk);
      return {
        desk: nextDesk,
        scene: fresh,
        deskRevision: saved.revision,
        manifest: buildSceneManifest(fresh),
        action: "new_page"
      };
    }

    // action === "clear"
    const cleared = applyCanvasOp(current.activeScene, op, now);
    const nextDesk = ensurePageInDesk(current.desk, cleared);
    const saved = saveBoardDesk(store, boardId, nextDesk);
    return {
      desk: nextDesk,
      scene: cleared,
      deskRevision: saved.revision,
      manifest: buildSceneManifest(cleared),
      action: "clear"
    };
  }

  const baseScene = current.hasActivePage
    ? current.activeScene
    : createEmptySceneV2({
        id: defaultPageId,
        title: (op.op === "draw" || op.op === "diagram" ? op.title : undefined) ?? "白板",
        style: (op.op === "draw" || op.op === "diagram" ? op.style : undefined) ?? "ink",
        now
      });

  const nextScene = applyCanvasOp(baseScene, op, now);
  const nextDesk = ensurePageInDesk(current.desk, nextScene);
  const saved = saveBoardDesk(store, boardId, nextDesk);

  return {
    desk: nextDesk,
    scene: nextScene,
    deskRevision: saved.revision,
    manifest: buildSceneManifest(nextScene),
    action: op.op
  };
}

export function applyBoardUserCanvasPatch(
  store: CanvasDeskStore,
  boardId: string,
  input: {
    pageId?: string;
    patch?: CanvasUserPatch;
    setActivePageId?: string | null;
    deletePageId?: string;
    createPage?: { title?: string; style?: CanvasSceneV2["style"] };
    now?: string;
  }
): { desk: CanvasDeskV2; scene: CanvasSceneV2 | null; deskRevision: number } {
  const now = input.now ?? new Date().toISOString();
  const current = readBoardCanvasState(store, boardId);
  let desk = current.desk;
  let mutated = false;

  if (input.createPage) {
    const fresh = createEmptySceneV2({
      title: input.createPage.title ?? "白板",
      style: input.createPage.style ?? current.activeScene.style,
      now
    });
    desk = ensurePageInDesk(desk, fresh);
    mutated = true;
  }

  if (input.deletePageId && desk.pages[input.deletePageId]) {
    const pages = { ...desk.pages };
    delete pages[input.deletePageId];
    const pageOrder = desk.pageOrder.filter((id) => id !== input.deletePageId);
    const activePageId =
      desk.activePageId === input.deletePageId
        ? (pageOrder[pageOrder.length - 1] ?? null)
        : desk.activePageId;
    desk = { version: 2, activePageId, pageOrder, pages };
    mutated = true;
  }

  if (input.setActivePageId !== undefined) {
    const nextActive = input.setActivePageId && desk.pages[input.setActivePageId] ? input.setActivePageId : null;
    if (nextActive !== desk.activePageId) {
      desk = { ...desk, activePageId: nextActive };
      mutated = true;
    }
  }

  if (input.patch) {
    const targetId = input.pageId ?? desk.activePageId;
    const existed = Boolean(targetId && desk.pages[targetId]);
    const baseScene = existed && targetId
      ? desk.pages[targetId]
      : createEmptySceneV2({ id: targetId ?? undefined, title: "手绘草稿", now });
    const nextScene = applyCanvasOp(baseScene, { op: "user_patch", patch: input.patch }, now);
    // Never persist a brand-new blank page if the patch produced zero content (e.g. no-op empty marks).
    if (existed || !isCanvasSceneEmpty(nextScene)) {
      const stripMeta = (s: CanvasSceneV2) => {
        const { revision: _r, updatedAt: _u, ...rest } = s;
        return JSON.stringify(rest);
      };
      if (!existed || stripMeta(baseScene) !== stripMeta(nextScene)) {
        desk = ensurePageInDesk(desk, nextScene);
        mutated = true;
      }
    }
  }

  const pruned = pruneInactiveEmptyPages(desk);
  desk = pruned.desk;
  if (!mutated && !pruned.changed) {
    const activeScene = desk.activePageId ? desk.pages[desk.activePageId] ?? null : null;
    return { desk, scene: activeScene, deskRevision: current.revision };
  }

  const saved = saveBoardDesk(store, boardId, desk);
  const activeScene = desk.activePageId ? desk.pages[desk.activePageId] ?? null : null;
  return { desk, scene: activeScene, deskRevision: saved.revision };
}

/**
 * Strip heavy raw stroke geometry from the model's tool receipt while preserving
 * the exact frame/layer manifest and warnings so follow-up calls never drift.
 */
export function canvasToolReceipt(output: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!output) return output;
  const { scene: _scene, ...rest } = output;
  return rest;
}
