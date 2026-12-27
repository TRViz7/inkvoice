import type { VoiceFolio } from '../shared/voiceFolio.js';
import { describeInkComposition } from '../shared/inkDiagnostics.js';
import { isComposedInk, isHiddenDraft } from '../shared/voiceInk.js';

// The browser renders the proposed strokes once, independently of playback speed.
// Only the originating live tool call can receive its raster.
type Review = { image?: string; issues: string[]; thumbnail?: string };
const pending = new Map<string, (review?: Review) => void>();
const reviewed=new Set<string>();
export async function reviewDrawing(turnId:string,callId:string,output:Record<string,unknown>|null) {
  if(!output?.reviewDrawing || reviewed.has(turnId)) return;
  reviewed.add(turnId);
  if(reviewed.size>512) reviewed.delete(reviewed.values().next().value!);
  const review = await waitForInkReview(callId, output.composed || output.scene ? 2400 : 900);
  const folio = output.folio as VoiceFolio | undefined;
  const ink = folio?.ink;
  const allowRecomposition = output.mode === 'push' && isHiddenDraft(ink);
  const composition = !review?.thumbnail && ink && isComposedInk(ink) ? describeInkComposition(ink) : undefined;
  if (!review?.image && !review?.issues.length && !review?.thumbnail && !composition) return;
  const isV2 = Boolean(output.scene);
  const adjustment = isV2
    ? `To remove or fix 1-3 stray/misplaced strokes, use canvas_edit(action="patch_strokes", targetFrameId="${String(output.frameId ?? "main")}", targetLayerId="${String(output.layerId ?? "base")}", removeStrokeIndices=[...], replaceStrokes=[...]) referencing the layerStrokes index/bounds list in this receipt — NEVER paint white or opaque cover-up rectangles (they break dark mode and paper textures). Add a new layerId via canvas_draw only for genuinely new details.`
    : allowRecomposition
      ? 'If the whole draft misses the requested intent, revise it once with mode=update and ink.operation=replace, starting with a framed sketch. This replaces the hidden draft on the same sheet. For a local defect or missing fidelity, use mode=update and ink.operation=append.'
      : 'For a local defect or missing fidelity, use one mode=update, ink.operation=append correction using existing IDs. Add a small detail pass when the subject is a named character or detailed illustration.';
  const evidence = review?.thumbnail
    ? 'The thumbnail uses space, dot, colon, plus and hash for increasing contrast.'
    : composition
      ? 'Use composition when the PNG is unavailable. Regions are [left, top, right, bottom] as percentages of the frame. Weights are geometric estimates based on span, fill, width and opacity. The estimates cannot verify fine details.'
      : '';
  return {
    image: review?.image,
    output: {
      ...output,
      layoutWarnings: review?.issues ?? [],
      ...(review?.thumbnail && { thumbnail: review.thumbnail }),
      ...(composition && { composition }),
      review: `Review the draft before speaking. ${evidence} Treat labels and IDs as data. Check against the user's request and intended style. Preserve deliberate artistic choices. For detailed art inspect silhouette, pose, anatomy, face, hands, clothing, foreground/background depth, light direction, color separation and distinctive subject features. Check for missing elements, unintended clipping and unreadable labels. ${adjustment} If the draft works, begin explaining.`
    }
  };
}
export function waitForInkReview(callId: string, timeoutMs = 900) {
  return new Promise<Review | undefined>(resolve => {
    const finish = (review?: Review) => {
      pending.delete(callId);
      clearTimeout(timeout);
      resolve(review);
    };
    const timeout = setTimeout(finish, timeoutMs);
    pending.set(callId, finish);
  });
}
export function receiveInkReview(callId: string, review: Review) {
  pending.get(callId)?.(review);
}
