import { z } from 'zod';
import { normalizeVoiceFolioPayload, type VoiceFolio } from '../../shared/voiceFolio.js';
import { isCanvasSceneV2 } from '../../shared/canvasV2/index.js';
import { INK_COLORS, MAX_INK_PAGE_STEPS, inkStyles, normalizeInk } from '../../shared/voiceInk.js';
import { penStroke } from './inkEditing.js';
import type { InkCursor, UserInkMark } from './InkBoard.js';
import type { InkMaterial } from './inkMaterialPalette.js';

export type InkPage = VoiceFolio & { inkCallId?:string; marks?:UserInkMark[]; material?:InkMaterial };
export type DeskPage = InkPage & { pen?:InkCursor; past?:DeskPage[]; future?:DeskPage[] };
const coord=z.number().min(-100000).max(100000);
const pair=z.tuple([coord,coord]);
const id=z.string().min(1).max(180);
const markSchema=z.object({
  id, gesture:z.enum(['point','circle','arrow','stroke','delete']),at:pair,fromAt:pair.optional(),
  fromId:id.optional(),toId:id.optional(),targetIds:z.array(id).max(1024),
  sent:z.boolean().optional(),ribbon:z.boolean().optional(),trace:z.array(pair).max(768).optional(),
  path:z.string().max(120000).regex(/^[MLQZmlqz\d.,\s+-]+$/).optional(),
  points:z.array(z.object({x:coord,y:coord,pressure:z.number().min(0).max(1).optional()})).min(1).max(768).optional(),
  size:z.number().min(1).max(40).optional(), highlighter:z.boolean().optional(), reference:z.boolean().optional(),
  color:z.union([z.enum(INK_COLORS), z.string().regex(/^#[0-9a-f]{6}$/i).transform(c => c as `#${string}`)]).optional()
});
const materialSchema=z.object({custom:z.boolean().optional(),paper:z.enum(['plain','grid','white','board','ruled']),pen:z.enum(['hb','soft','chalk','marker','fountain']),
  color:z.enum(['auto','blue','brown','green']),pressure:z.number().min(0.6).max(1.8),grain:z.number().min(0).max(100)});
const archiveSchema=z.object({
  ink:z.object({style:z.enum(inkStyles).optional(),steps:z.array(z.unknown()).max(MAX_INK_PAGE_STEPS),overrides:z.record(z.string().min(1).max(64),z.object({
    dx:coord,dy:coord,locked:z.boolean().optional()
  })).optional()}),
  marks:z.array(markSchema).max(4096).default([]),material:materialSchema.optional(),inkCallId:id.optional(),
  pen:z.object({step:z.number().int().nonnegative(),mark:z.number().int().nonnegative(),fraction:z.number().min(0).max(1),restMs:z.number().min(0).max(4000).optional(),interrupted:z.boolean().optional()}).optional()
});

export function readPage(raw:unknown, local=false):DeskPage {
  if (raw && typeof raw === 'object' && 'sceneV2' in raw && isCanvasSceneV2((raw as { sceneV2?: unknown }).sceneV2)) {
    const obj = raw as Record<string, unknown>;
    const sceneV2 = obj.sceneV2 as import('../../shared/canvasV2/types.js').CanvasSceneV2;
    const rawMarks = Array.isArray(obj.marks) ? obj.marks : sceneV2.userMarks ?? [];
    const parsedMarks = z.array(markSchema).max(4096).parse(rawMarks);
    const marks = parsedMarks.map(m => {
      if (m.points) return { ...penStroke(m.points, m.color ?? 'ink', m.size ?? 3, !!m.highlighter, m.id, m.ribbon), reference: m.reference, sent: m.sent };
      if (!m.path) throw new Error('Invalid annotation');
      return { ...m, path: m.path };
    });
    const material = obj.material ? materialSchema.parse(obj.material) : undefined;
    return {
      id: sceneV2.id,
      folioNumber: typeof obj.folioNumber === 'number' ? obj.folioNumber : 1,
      kind: 'whiteboard',
      kicker: 'WHITEBOARD',
      title: sceneV2.title || '白板',
      version: Math.max(1, sceneV2.revision),
      updatedAt: sceneV2.updatedAt,
      sceneV2: { ...sceneV2, userMarks: marks },
      marks,
      material,
      inkCallId: local && typeof obj.inkCallId === 'string' ? obj.inkCallId : undefined
    };
  }
  const saved=archiveSchema.parse(raw);
  const page=normalizeVoiceFolioPayload({...raw as object,kind:'whiteboard',mode:'push'}).folio!;
  // An archive spans many tool calls. Apply the per-call limits to each chunk.
  const steps=[];
  for(let i=0;i<saved.ink.steps.length;i+=48){
    const slice=saved.ink.steps.slice(i,i+48);
    const normalized=normalizeInk({steps:slice,operation:'append'});
    if (!normalized || normalized.steps.length!==slice.length) throw new Error('Invalid drawing');
    steps.push(...normalized.steps);
  }
  const marks=saved.marks.map(m=>{
    if(m.points) return { ...penStroke(m.points,m.color??'ink',m.size??3,!!m.highlighter,m.id,m.ribbon), reference:m.reference, sent:m.sent };
    if(!m.path) throw new Error('Invalid annotation');
    return {...m,path:m.path};
  });
  return {...page,diagram:undefined,ink:{operation:'replace',style:saved.ink.style,steps,overrides:saved.ink.overrides},
    marks,material:saved.material,
    inkCallId:local?saved.inkCallId:undefined,
    pen:local && saved.pen?.interrupted ? {...saved.pen,step:Math.min(steps.length,saved.pen.step),stopped:true,key:0}:undefined};
}

export function archivePage(page:DeskPage) {
  const {past,future,pen,marks,...rest}=page;
  return {...rest,
    pen:pen?.interrupted?{step:pen.step,mark:pen.mark,fraction:pen.fraction,restMs:pen.restMs,interrupted:true}:undefined,
    marks:marks?.map(m=>m.points?{...m,path:undefined,trace:undefined}:m)};
}

export function sourceFile(page:DeskPage,material:InkMaterial){
  const filename=page.title.replace(/[\\/:*?"<>|]+/g,'-').slice(0,80)||'whiteboard';
  return new File([JSON.stringify({...archivePage(page),material,inkCallId:undefined})],`${filename}.inkvoice.json`,{type:'application/json'});
}
