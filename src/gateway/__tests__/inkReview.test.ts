import { describe, expect, it, vi } from 'vitest';
import { receiveInkReview, reviewDrawing } from '../inkReview.js';
import { normalizeInk } from '../../shared/voiceInk.js';

describe('Ink draft review', () => {
  it('returns a composition summary when the browser sends only an image', async () => {
    const ink = normalizeInk({ steps: [
      { id: 'frame', op: 'sketch', viewBox: [200, 100], strokes: [
        { kind: 'rect', id: 'mass', points: [40, 20, 100, 60], fill: true }
      ] },
      { id: 'beat', op: 'add', to: 'frame', strokes: [
        { kind: 'line', id: 'edge', points: [110, 35, 180, 60] }
      ] }
    ] });
    const result = reviewDrawing('composition-fallback', 'call-fallback', {
      mode: 'push', composed: true, reviewDrawing: true, folio: { ink }
    });
    receiveInkReview('call-fallback', { image: 'data:image/png;base64,iVBORw0KGgo=', issues: [] });

    expect((await result)?.output).toMatchObject({ composition: {
      frame: [200, 100], totalGroups: 2,
      groups: [
        { id: 'frame', region: [20, 20, 50, 60], fills: 1, estimatedWeightPercent: 98 },
        { id: 'beat', region: [55, 35, 90, 60], outlines: 1, estimatedWeightPercent: 2 }
      ]
    } });
  });

  it('uses the extended 2400ms wait window for Canvas V2 scene reviews', async () => {
    vi.useFakeTimers();
    try {
      const pending = reviewDrawing('v2-timeout-turn', 'call-v2-timeout', {
        reviewDrawing: true,
        frameId: 'sponge',
        layerId: 'details',
        scene: { version: 2, id: 'page-1', revision: 2 }
      });
      await vi.advanceTimersByTimeAsync(1200);
      receiveInkReview('call-v2-timeout', {
        image: 'data:image/png;base64,iVBORw0KGgo=',
        issues: [],
        thumbnail: ' .:+#'
      });
      const result = await pending;
      expect(result?.image).toBe('data:image/png;base64,iVBORw0KGgo=');
      expect(result?.output).toMatchObject({
        thumbnail: ' .:+#',
        layoutWarnings: []
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
