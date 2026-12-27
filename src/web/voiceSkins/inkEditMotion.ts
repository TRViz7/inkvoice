import type { VoiceInkStep } from '../../shared/voiceInk.js';
import type { inkScene, Mark } from './inkScene.js';

type Scene = ReturnType<typeof inkScene>;
const ns = 'http://www.w3.org/2000/svg';

// Only touch the marks belonging to the edited object. The underlying scene
// already contains the committed result, so cancellation always lands there.
export function animateInkEdit(svg: SVGSVGElement, before: Scene, after: Scene, edits: VoiceInkStep[]) {
  const rows = svg.querySelectorAll<SVGGElement>('g[data-action]');
  const frames: ((t: number) => void)[] = [];
  const ghost = document.createElementNS(ns, 'g');
  ghost.setAttribute('aria-hidden', 'true');
  const targets = new Set(edits.flatMap(e => (e.op === 'transform' || e.op === 'erase') && e.to ? [e.to] : []));
  for (const id of targets) {
    const a = before.anchors.get(id), b = after.anchors.get(id);
    if (!a) continue;
    const redraw = !b || edits.some(e => e.to === id && (e.op === 'erase' || !!e.strokes?.length));
    const matches = (groupId: string, m: Mark) => !m.pointer && (groupId === id || m.partId === id);
    if (redraw) {
      for (const group of before.groups) for (const m of group.marks) {
        if (!matches(group.objectId, m) || !m.path) continue;
        const path = document.createElementNS(ns, 'path');
        path.setAttribute('d', m.brush?.outline() ?? m.path);
        path.setAttribute('transform', `translate(${m.x} ${m.y}) rotate(${m.slant ?? 0}) scale(${m.scale})`);
        if (m.color.startsWith('#')) path.style.color = m.color;
        else path.classList.add(`pen-${m.color}`);
        path.style.strokeWidth = String(m.brush ? 0 : m.width);
        if (m.fill || m.brush) path.style.fill = 'currentColor';
        path.style.opacity = String((m.opacity ?? 1) * (m.fillOpacity ?? 1));
        ghost.append(path);
      }
    }
    if (!b) continue;
    const parts: {mark: Mark; el: SVGElement}[] = [];
    after.groups.forEach((group, i) => group.marks.forEach((mark, j) => {
      const el = rows[i]?.children[j] as SVGElement | undefined;
      if (el && matches(group.objectId, mark)) parts.push({mark, el});
    }));
    parts.forEach(({mark, el}, index) => {
      const transform = el.getAttribute('transform') ?? '';
      const opacity = el.style.opacity;
      const length = redraw && mark.path && !mark.brush ? (el as SVGPathElement).getTotalLength?.() : 0;
      frames.push(t => {
        if (!redraw) {
          const u = Math.max(0, 1 - t * 1.65);
          const offset = u * u * (3 - 2 * u);
          const dx = a.x - b.x + (a.w - b.w) / 2, dy = a.y - b.y + (a.h - b.h) / 2;
          el.setAttribute('transform', offset ? `translate(${dx * offset} ${dy * offset}) ${transform}` : transform);
          return;
        }
        const p = Math.max(0, Math.min(1, (t - 0.23) / 0.77 * parts.length - index));
        if (mark.brush) el.setAttribute('d', mark.brush.outline(p));
        else if (length && !mark.fill) el.style.strokeDasharray = p === 1 ? '' : `${p * length} ${length + 1}`;
        else el.style.opacity = p === 1 ? opacity : String(p * (mark.opacity ?? 1));
      });
    });
  }
  if (!frames.length && !ghost.childElementCount) return;
  svg.append(ghost);
  const start = performance.now();
  let frame = 0;
  const tick = (now: number) => {
    const t = Math.min(1, (now - start) / 850);
    ghost.style.opacity = String(Math.max(0, 1 - t / 0.23));
    for (const apply of frames) apply(t);
    if (t < 1) frame = requestAnimationFrame(tick);
    else ghost.remove();
  };
  tick(start);
  return () => {
    cancelAnimationFrame(frame);
    ghost.remove();
    for (const apply of frames) apply(1);
  };
}
