import { compilePlotFn } from './inkCurve.js';
import { resolveInkEdits } from './inkGeometry.js';
import { boxesOverlap, segmentHitsBox, type InkBounds } from './inkLayout.js';
import type { VoiceInk, VoiceInkStep } from './voiceInk.js';
import { parseInkPath, sampleInkPath } from './inkPath.js';

export function inspectDrawing(ink:VoiceInk) {
  const issues:string[]=[];
  const ids=new Set<string>();
  const frames = new Map<string, [number, number]>();
  for(const s of ink.steps){
    if(ids.has(s.id)) issues.push(`Duplicate ID ${s.id}`);
    if(ink.operation!=='append') for(const id of [s.from,s.to,s.relativeTo,...s.members??[]]) {
      if(id && !ids.has(id)) issues.push(`${s.id}: missing or forward reference ${id}`);
    }
    if(s.op==='plot' && [s.fn,...s.fns??[]].some(fn=>compilePlotFn(fn).unsupported)) issues.push(`${s.id}: unsupported expression`);
    ids.add(s.id);
    if (s.viewBox) frames.set(s.id, s.viewBox);
    const frame = s.viewBox ?? (s.to ? frames.get(s.to) : undefined);
    if (frame && s.op === 'write' && s.at && (s.at[0] < 0 || s.at[1] < 0 || s.at[0] >= frame[0] || s.at[1] >= frame[1])) {
      issues.push(`${s.id}: label starts outside the composition`);
    }
    for(const part of s.strokes??[]){
      if(part.id) ids.add(part.id);
      if (frame && part.id) frames.set(part.id, frame);
      if (frame && !part.clip && part.points.some((n,i) => n < -1 || n > frame[i % 2] + 1)) {
        issues.push(`${part.id ?? s.id}: geometry extends outside ${frame.join(' x ')} and will expand the frame. For an intentional bleed use clip="M0 0 H${frame[0]} V${frame[1]} H0 Z".`);
      }
      if(part.kind==='line' && part.points.length===4 && part.points[0]===part.points[2] && part.points[1]===part.points[3]) issues.push(`${part.id??s.id}: zero length line`);
    }
  }
  return issues.slice(0,8);
}

export function needsInkReview(ink:VoiceInk){
  return ink.steps.length>1 || ink.steps.some(s=>s.op==='sketch'||s.op==='plot'||s.op==='arrow'||s.op==='add');
}

export function describeInkComposition(ink: VoiceInk) {
  const frame = ink.steps[0];
  if (!frame?.viewBox) return;
  const [width, height] = frame.viewBox;
  const groups = [];
  const steps = resolveInkEdits(ink.steps);
  for (const step of steps) {
    if (step.hidden || (step.id !== frame.id && (step.op !== 'add' || step.to !== frame.id))) continue;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    let outlines = 0, fills = 0, weight = 0;
    const marks = [];
    for (const stroke of step.strokes ?? []) {
      const opacity = stroke.opacity ?? (stroke.layer === 'guide' ? 0.36 : stroke.layer === 'wash' ? 0.24 : 1);
      if (opacity === 0) continue;
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      for (let i = 0; i < stroke.points.length; i += 2) {
        const x = stroke.points[i], y = stroke.points[i + 1];
        x1 = Math.min(x1, x);
        y1 = Math.min(y1, y);
        x2 = Math.max(x2, x);
        y2 = Math.max(y2, y);
      }
      left = Math.min(left, x1);
      top = Math.min(top, y1);
      right = Math.max(right, x2);
      bottom = Math.max(bottom, y2);
      const filled = stroke.fill || stroke.layer === 'wash' || (stroke.brush && stroke.kind === 'fill');
      if (filled) fills++;
      else outlines++;
      const spanX = x2 - x1, spanY = y2 - y1;
      const estimate = opacity * (filled ? spanX * spanY : (spanX + spanY) * (stroke.width ?? 0.55));
      weight += estimate;
      if (stroke.id) marks.push({ id: stroke.id, estimate, filled: !!filled });
    }
    if (!Number.isFinite(left)) continue;
    const region = [left / width, top / height, right / width, bottom / height].map(value => Math.round(value * 100));
    const strongest = marks.sort((a, b) => b.estimate - a.estimate).slice(0, 2).map(({ id, filled }) => ({ id, filled }));
    groups.push({ id: step.id, region, outlines, fills, weight, strongest });
  }
  if (!groups.length) return;
  const total = groups.reduce((sum, group) => sum + group.weight, 0);
  const selected = new Set([...groups].sort((a, b) => b.weight - a.weight).slice(0, 12));
  const labels = steps.filter(step => !step.hidden && step.op === 'write' && step.to === frame.id).length;
  return {
    frame: frame.viewBox,
    labels,
    totalGroups: groups.length,
    groups: groups.filter(group => selected.has(group)).map(({ weight, ...group }) => ({
      ...group,
      estimatedWeightPercent: total ? Math.round(100 * weight / total) : 0
    }))
  };
}

export function inspectLayout(steps:VoiceInkStep[], boxes:Map<string,InkBounds>, shafts:Map<string,string>){
  const issues:string[]=[];
  const nodes=steps.filter(s=>!s.hidden && ['box','write','plot','callout'].includes(s.op) && boxes.has(s.id)).slice(-96);
  for(const [i,a] of nodes.entries()) {
    const b=boxes.get(a.id)!;
    const frame = a.at && a.to ? boxes.get(a.to) : undefined;
    if (frame && (b.x + b.w > frame.x + frame.w || b.y + b.h > frame.y + frame.h)) {
      issues.push(`${a.id}: label overflows ${a.to}`);
    }
    for(const other of nodes.slice(0,i)){
      if(boxesOverlap(b,boxes.get(other.id)!,-3)) issues.push(`${a.id} overlaps ${other.id} near (${Math.round(b.x)},${Math.round(b.y)})`);
      if(issues.length>=8) return issues;
    }
  }
  for (const arrow of steps.filter(s=>s.op==='arrow' && !s.hidden).slice(-48)) {
    const path=shafts.get(arrow.id);
    if(!path){issues.push(`${arrow.id}: disconnected arrow`);continue;}
    const commands=parseInkPath(path,-100000,100000);
    if(!commands) continue;
    for(const line of sampleInkPath(commands,2)){
      for(const node of nodes){
        if(node.id===arrow.from||node.id===arrow.to) continue;
        if(line.some(([x,y],i)=>i>0 && segmentHitsBox(...line[i-1],x,y,boxes.get(node.id)!,-2))) issues.push(`${arrow.id} crosses ${node.id}`);
      }
    }
    if(issues.length>=8) break;
  }
  return issues.slice(0,8);
}
