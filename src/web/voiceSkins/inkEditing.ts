import type { VoiceInk, VoiceInkStep, SketchStroke, VoiceInkOverrides } from '../../shared/voiceInk.js';
import { frameScale, resolveInkEdits } from '../../shared/inkGeometry.js';
import { freehandRibbonPath } from './inkSketch.js';
import type { UserInkMark } from './InkBoard.js';
import type { Bounds } from './inkScene.js';

export type PenPoint = { x: number; y: number; pressure?: number };
export type HandColor = NonNullable<SketchStroke['color']>;
export type ShapeTool = 'rect' | 'ellipse' | 'line' | 'arrow' | 'diamond';
export type DrawingTool = 'select' | 'pan' | 'pen' | 'highlight' | 'red' | 'erase' | 'text' | ShapeTool;
export function isShape(tool: string): tool is ShapeTool {
  return ['rect', 'ellipse', 'line', 'arrow', 'diamond'].includes(tool);
}

// A shape is one editable mark. Keep the same world points for hit testing, export and undo.
export function shapePoints(tool: ShapeTool, a: PenPoint, end: PenPoint, size: number, constrain = false): PenPoint[] {
  let b = end;
  if (constrain) {
    const x = end.x - a.x, y = end.y - a.y;
    if (tool === 'arrow' || tool === 'line') {
      const step = Math.PI / 4;
      const angle = Math.round(Math.atan2(y, x) / step) * step;
      const length = Math.hypot(x, y);
      b = { x: a.x + length * Math.cos(angle), y: a.y + length * Math.sin(angle) };
    } else {
      const side = Math.max(Math.abs(x), Math.abs(y));
      b = { x: a.x + (x < 0 ? -side : side), y: a.y + (y < 0 ? -side : side) };
    }
  }
  const dx = b.x - a.x, dy = b.y - a.y;
  const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
  switch (tool) {
    case 'line': return [a, b];
    case 'rect': return [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }, a];
    case 'diamond': return [{ x: cx, y: a.y }, { x: b.x, y: cy }, { x: cx, y: b.y }, { x: a.x, y: cy }, { x: cx, y: a.y }];
    case 'ellipse': return Array.from({ length: 65 }, (_, i) => ({
      x: cx + dx / 2 * Math.cos(i * Math.PI / 32), y: cy + dy / 2 * Math.sin(i * Math.PI / 32)
    }));
    case 'arrow': {
      const angle = Math.atan2(dy, dx);
      const length = Math.min(Math.hypot(dx, dy) * 0.4, 10 + size * 2);
      const wing = (r: number) => ({ x: b.x - length * Math.cos(angle + r), y: b.y - length * Math.sin(angle + r) });
      return [a, b, wing(0.5), b, wing(-0.5)];
    }
  }
}

export function shapePath(points: PenPoint[]) {
  return points.map(({ x, y }, i) => `${i ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(2)}`).join(' ');
}
export type EditAction = 'move' | 'grow' | 'shrink' | 'rotate' | 'clone' | 'lock' | 'delete';
export type Edit = { action: EditAction; ids: string[]; dx?: number; dy?: number }
  | { action: 'map'; step: VoiceInkStep };
export const objectId = () => `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,8)}`;

export function penStroke(points: PenPoint[], color: HandColor, size:number, highlighter:boolean, id = objectId(), ribbon = true): UserInkMark {
  const trace = points.map(p => [Math.round(p.x), Math.round(p.y)] as [number,number]);
  return { id, gesture:'stroke', path:ribbon ? freehandRibbonPath(points,size) : shapePath(points), points, color, size, highlighter,
    trace, ribbon, targetIds:[], at:trace[trace.length-1] };
}

export function markBox(mark:UserInkMark): Bounds {
  const pad = (mark.size ?? 8) / 2 + 2;
  const coords = mark.points?.map(p => [p.x,p.y]) ?? mark.path.match(/-?\d+(?:\.\d+)?/g)?.reduce<number[][]>((pairs, n, i) => {
    if (i % 2 === 0) pairs.push([Number(n)]); else pairs[pairs.length-1].push(Number(n));
    return pairs;
  },[]) ?? [mark.at];
  let l=Infinity,r=-Infinity,t=Infinity,b=-Infinity;
  for (const [x,y] of coords) { l=Math.min(l,x); r=Math.max(r,x); t=Math.min(t,y); b=Math.max(b,y); }
  return { x:l-pad, y:t-pad, w:r-l+2*pad, h:b-t+2*pad };
}

export function handAnchors(marks: UserInkMark[]) {
  return new Map(marks.filter(m => m.points).map(m => [m.id,markBox(m)]));
}

export function hitsPen(points: PenPoint[], x: number, y: number, radius: number) {
  return points.some((b, i) => {
    const a = points[i - 1] ?? b;
    const dx = b.x - a.x, dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((x-a.x)*dx + (y-a.y)*dy) / (dx*dx + dy*dy || 1)));
    return Math.hypot(a.x + dx*t - x, a.y + dy*t - y) <= radius;
  });
}

// A selection containing a whole sketch must not move its individual strokes twice.
export function rootSelection(steps: VoiceInkStep[], ids: string[]) {
  const roots = new Set(ids);
  for (const s of steps) {
    if (!roots.has(s.id)) continue;
    for (const part of s.strokes ?? []) if (part.id && part.id !== s.id) roots.delete(part.id);
  }
  return [...roots];
}

export function lockedTargets(ink: VoiceInk) {
  const locked = new Set(Object.keys(ink.overrides ?? {}).filter(id => ink.overrides?.[id]?.locked));
  if (!locked.size) return locked;
  for (const step of ink.steps) {
    const parentLocked = locked.has(step.id);
    if (parentLocked && (step.label || step.text)) locked.add((step.label || step.text)!);
    for (const part of step.strokes ?? []) {
      if (!parentLocked && !(part.id && locked.has(part.id))) continue;
      if (part.id) locked.add(part.id);
      if (part.name) locked.add(part.name);
      locked.add(step.id);
    }
  }
  return locked;
}

export function withMargins<T extends Bounds>(box:T, marks:UserInkMark[]) {
  let x=box.w ? box.x : Infinity, y=box.h ? box.y : Infinity;
  let r=box.w ? box.x+box.w : -Infinity, b=box.h ? box.y+box.h : -Infinity;
  for (const m of marks) {
    const a=markBox(m);
    x=Math.min(x,a.x-22); y=Math.min(y,a.y-22); r=Math.max(r,a.x+a.w+22); b=Math.max(b,a.y+a.h+22);
  }
  return Number.isFinite(x) ? {minX:x,minY:y,width:r-x,height:b-y} : {minX:0,minY:0,width:0,height:0};
}

export function transformPen(mark:UserInkMark, edit:Pick<VoiceInkStep,'angle'|'scale'|'color'|'dx'|'dy'>, id=mark.id) {
  if (!mark.points) return mark;
  const box=markBox(mark), cx=box.x+box.w/2, cy=box.y+box.h/2;
  const theta=(edit.angle ?? 0)*Math.PI/180, c=Math.cos(theta), s=Math.sin(theta), scale=edit.scale ?? 1;
  const points=mark.points.map(p => ({...p,
    x: cx+(edit.dx ?? 0)+scale*((p.x-cx)*c-(p.y-cy)*s),
    y: cy+(edit.dy ?? 0)+scale*((p.x-cx)*s+(p.y-cy)*c)
  }));
  const stroke = penStroke(points,edit.color ?? mark.color ?? 'ink',mark.size ?? 3,!!mark.highlighter,id,mark.ribbon);
  return mark.reference ? { ...stroke, reference: true } : stroke;
}

export function applyPenEdits(marks:UserInkMark[], steps:VoiceInkStep[], overrides?:VoiceInkOverrides) {
  for (const step of steps) {
    if (!step.to || overrides?.[step.to]?.locked) continue;
    if (step.op==='erase') marks=marks.filter(m => m.id!==step.to);
    if (step.op==='transform') {
      const factor = step.units === 'world' ? 1 : frameScale();
      marks=marks.map(m => m.id===step.to ? transformPen(m,{...step,dx:(step.dx??0)*factor,dy:(step.dy??0)*factor}) : m);
    }
  }
  return marks;
}

export function editObjects(ink:VoiceInk, marks:UserInkMark[], edit:Edit) {
  const overrides={...ink.overrides};
  const steps=ink.steps.slice();
  const resolved=resolveInkEdits(steps);
  const {action}=edit;
  const protectedIds = lockedTargets(ink);
  if (action === 'map') {
    const { step } = edit;
    const visible = new Set(resolved.filter(s => !s.hidden).map(s => s.id));
    if ((step.from && !visible.has(step.from)) || (step.to && !visible.has(step.to)) ||
        (step.op === 'transform' && step.to && protectedIds.has(step.to))) return { ink, marks };
    steps.push(step);
    return { ink: { ...ink, steps }, marks };
  }
  const ids = rootSelection(resolved, edit.ids);
  const transform = {angle:action==='rotate'?15:undefined,scale:action==='grow'?1.15:action==='shrink'?1/1.15:undefined,
    dx:action==='clone'?24:edit.dx,dy:action==='clone'?24:edit.dy};
  const lock=ids.some(id=>!overrides[id]?.locked);
  for (const id of ids) {
    const offset=overrides[id] ?? {dx:0,dy:0};
    if (action==='lock') { overrides[id]={...offset,locked:lock}; continue; }
    if (protectedIds.has(id)) continue;
    const hand=marks.find(m=>m.id===id);
    if (hand) {
      if (action==='delete') marks=marks.filter(m=>m.id!==id);
      else if (action==='clone') marks=[...marks,transformPen(hand,transform,objectId())];
      else marks=marks.map(m=>m===hand?transformPen(m,transform):m);
      continue;
    }
    if (action==='move') {
      overrides[id]={dx:offset.dx+(edit.dx??0),dy:offset.dy+(edit.dy??0)};
    } else if (action==='clone') {
      const source=resolved.find(s=>s.id===id || s.strokes?.some(p=>p.id===id));
      if (!source || source.hidden) continue;
      const copy=objectId();
      const strokes=source.strokes?.filter(p=>source.id===id || p.id===id).map(p=>({...p,id:undefined}));
      steps.push({...source,id:copy,strokes});
      overrides[copy]={dx:offset.dx+24,dy:offset.dy+24};
    } else {
      if (action==='delete') marks=marks.filter(m=>m.id!==id);
      steps.push({id:objectId(),op:action==='delete'?'erase':'transform',to:id,...transform});
    }
  }
  return {ink:{...ink,overrides,steps}, marks};
}
