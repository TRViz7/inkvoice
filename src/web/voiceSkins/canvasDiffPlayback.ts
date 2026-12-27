import type { InkGroup, Mark } from "./inkScene.js";

export type V2MarkStatus = "done" | "active" | "queued";

export interface ReconciledV2Item {
  groupIdx: number;
  markIdx: number;
  mark: Mark;
  group: InkGroup;
  status: V2MarkStatus;
}

export interface ReconciledV2Plan {
  items: ReconciledV2Item[];
  activeIndex: number;
  doneCount: number;
  totalCount: number;
}

/**
 * Pure, stable-key Canvas V2 diff playback state machine.
 *
 * Completely decoupled from V1's `(cursor.step, cursor.mark)` array-index cursor:
 * - Already-completed marks stay `"done"` forever (until explicit `reset()`), even when
 *   streaming appends new strokes, adds new layers, replaces a layer, or `patch_strokes`
 *   deletes an earlier stroke and shifts indices.
 * - The currently animating mark preserves its exact `activeFraction` across scene updates
 *   whenever its key remains present.
 * - Only newly introduced or modified mark keys enter the queue and animate.
 */
export class CanvasV2PlaybackState {
  readonly completedKeys = new Set<string>();
  readonly drawnLengths = new Map<string, number>();
  readonly narratedLayers = new Set<string>();
  activeKey: string | null = null;
  activeFraction = 0;
  restMs = 0;
  replaying = false;

  reset(replay = false): void {
    this.completedKeys.clear();
    this.drawnLengths.clear();
    this.narratedLayers.clear();
    this.activeKey = null;
    this.activeFraction = 0;
    this.restMs = 0;
    this.replaying = replay;
  }

  markAllComplete(groups: InkGroup[]): void {
    for (const g of groups) {
      for (const m of g.marks) {
        this.completedKeys.add(m.key);
      }
    }
    this.activeKey = null;
    this.activeFraction = 0;
    this.restMs = 0;
    this.replaying = false;
  }

  markComplete(key: string, totalLength?: number): void {
    this.completedKeys.add(key);
    if (totalLength !== undefined && totalLength > 0) {
      this.drawnLengths.set(key, totalLength);
    }
    if (this.activeKey === key) {
      this.activeKey = null;
      this.activeFraction = 0;
    }
  }

  hasPending(groups: InkGroup[]): boolean {
    for (const g of groups) {
      for (const m of g.marks) {
        if (!this.completedKeys.has(m.key)) return true;
      }
    }
    return false;
  }

  reconcile(groups: InkGroup[], options: { instant?: boolean } = {}): ReconciledV2Plan {
    if (options.instant && !this.replaying) {
      this.markAllComplete(groups);
    }

    const flat: Array<{ groupIdx: number; markIdx: number; mark: Mark; group: InkGroup }> = [];
    for (let gi = 0; gi < groups.length; gi++) {
      const group = groups[gi];
      for (let mi = 0; mi < group.marks.length; mi++) {
        flat.push({ groupIdx: gi, markIdx: mi, mark: group.marks[mi], group });
      }
    }

    // Check if the currently active mark still exists and isn't already completed.
    let activeIndex = -1;
    if (this.activeKey && !this.completedKeys.has(this.activeKey)) {
      activeIndex = flat.findIndex((entry) => entry.mark.key === this.activeKey);
    }

    // If previous active mark vanished (e.g. deleted by patch_strokes or replaced layer) or none active,
    // pick the first undrawn mark in document order.
    if (activeIndex < 0) {
      this.activeKey = null;
      this.activeFraction = 0;
      activeIndex = flat.findIndex((entry) => !this.completedKeys.has(entry.mark.key));
      if (activeIndex >= 0) {
        this.activeKey = flat[activeIndex].mark.key;
        this.activeFraction = 0;
      }
    }

    let doneCount = 0;
    const items: ReconciledV2Item[] = flat.map((entry, idx) => {
      if (this.completedKeys.has(entry.mark.key)) {
        doneCount++;
        return { ...entry, status: "done" };
      }
      if (idx === activeIndex) {
        return { ...entry, status: "active" };
      }
      return { ...entry, status: "queued" };
    });

    if (activeIndex < 0) {
      this.replaying = false;
    }

    return {
      items,
      activeIndex,
      doneCount,
      totalCount: items.length
    };
  }
}
