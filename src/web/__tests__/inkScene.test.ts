import { describe, expect, it } from "vitest";
import { drawingSteps, existingInkIds, mergeUpdatedFolio, normalizeVoiceFolioPayload, resolveFolioEdit, sketchNavigation, type VoiceFolio } from "../../shared/voiceFolio.js";
import { resolveInkEdits } from "../../shared/inkGeometry.js";
import { parseInkPath, parseInkPathPrefix, serializeInkPath } from "../../shared/inkPath.js";
import { catmullRomToCubicPath, plotCurvePaths } from "../../shared/inkCurve.js";
import { requestedSide } from "../../shared/inkPlacement.js";
import { boxesOverlap, drawMapLinks, mapConnectorRouter } from '../../shared/inkLayout.js';
import { boardSpeechMatcher, revealedClauseText } from '../../shared/spokenCue.js';
import { agyFolioArguments, createFolioPreviewStream } from "../../gateway/voiceFolioPreview.js";
import { InkStream, wantsLiveDrawing } from '../../gateway/inkStream.js';
import { requestsNewCanvas, sketchContinuation, sketchMapFor } from '../../gateway/inkMap.js';
import { inkPreview, inkToolInput, inkTurnContext, turnDesign } from '../../gateway/inkTurn.js';
import { chooseDesign, inkContextBudget, needsDesign } from '../../shared/inkDesign.js';
import { inkScene } from "../voiceSkins/inkScene.js";
import { freehandRibbonPath, roughWorldBox, strokePath } from "../voiceSkins/inkSketch.js";
import { hasStrokeData, INK_FONT_FAMILY, letter, registerHanGlyphs } from "../voiceSkins/inkLetters.js";
import { resolveInkMaterialPalette, screenPigment } from "../voiceSkins/inkMaterialPalette.js";
import { exportInkSvg } from "../voiceSkins/inkReview.js";
import { resolveInkFontAsset } from "../../../scripts/inkData.js";
import { compilePlotFn } from "../voiceSkins/inkMath.js";
import { VoiceTurn } from "../voiceTurn.js";
import { classifyUserGesture, collectHitTargets, inkContext } from "../voiceSkins/InkBoard.js";
import { archivePage, readPage } from '../voiceSkins/inkArchive.js';
import { applyPenEdits, editObjects, handAnchors, hitsPen, penStroke, rootSelection, shapePoints } from '../voiceSkins/inkEditing.js';
import { clampInkSpeed, composedSpeechAlign, formatInkSpeed, inkCatchUp, inkTimeline, strokeTime, tempoScale } from '../voiceSkins/inkTempo.js';
import { inspectDrawing, inspectLayout } from '../../shared/inkDiagnostics.js';
import { assertCompleteInk, normalizeInk, withInkBrushes } from '../../shared/voiceInk.js';

describe('Sketch maps', () => {
  const request = { inkMode: 'sketch' as const, message: '我想加一个定时任务功能' };
  const base = normalizeVoiceFolioPayload({ kind:'whiteboard', title:'调度', ink: {style:'sketch', steps:[
    {op:'box', id:'a', label:'定时任务'}, {op:'box', id:'b', label:'执行', from:'a', detail:'异步执行'}
  ]}}).folio!;

  it('follows the spoken option, not a later item in the same audio segment', () => {
    const match = boardSpeechMatcher([
      {id:'old',index:0,label:'位置1：旧方案'},
      {id:'one',index:1,label:'位置1：对话区吸顶叠图胶囊(推)'},
      {id:'two',index:2,label:'位置2：输入框上方折叠托盘'},
      {id:'tab',index:3,label:'上传'}
    ], 1);
    const sentence = '位置一，在对话区顶部展示，位置二，在输入框上方展示';
    expect(match(revealedClauseText(sentence,0.32),4)).toBe('one');
    expect(match(sentence,4)).toBe('two');
    expect(match('第二个位置',3)).toBe('two');
    expect(match('二，在输入框上方',3,'位置一说完了，位置')).toBe('two');
    expect(match('我们接着看',3,'位置一')).toBeUndefined();
    expect(match('位置二',2)).toBeUndefined();
    expect(match('上传',4)).toBeUndefined();
  });

  it('uses a placement reference without a connector for independent notes', () => {
    const input = {...request, message:'旁边单独写备注，不要连线', inkContext:inkContext(base,[],['b'])};
    const raw = {ink:{steps:[{id:'c',op:'write',label:'截止日期',from:'b'},
      {id:'edge',op:'arrow',from:'b',to:'c'}, {id:'n',op:'callout',text:'待确认',to:'c'}]}};
    const next = normalizeVoiceFolioPayload(inkToolInput(raw, {mode:'sketch', continuation:sketchContinuation(input)})).folio!;
    const page = readPage(archivePage(mergeUpdatedFolio(base,next)));
    expect(page.ink!.steps.slice(2)).toMatchObject([
      {id:'c',op:'write',relativeTo:'b',layout:'compact'}, {id:'n',op:'write',relativeTo:'c'}]);
    const scene = inkScene(page.ink!.steps,undefined,undefined,1,'sketch');
    expect(scene.groups.slice(2).flatMap(g=>g.marks).some(m=>m.role==='curve')).toBe(false);
    expect(scene.anchors.get('c')!.x).toBeGreaterThan(scene.anchors.get('b')!.x);
  });

  it('places siblings in the nearest column without shifting an archived drag', () => {
    const offsets = {a:{dx:45,dy:75}};
    const original = inkScene(base.ink!.steps,offsets,undefined,1,'sketch');
    const children = ['c','d'].map(id=>({id,op:'box' as const,label:id,from:'a',layout:'compact' as const}));
    const {anchors} = inkScene([...base.ink!.steps,...children],offsets,undefined,1,'sketch');
    expect(anchors.get('b')).toEqual(original.anchors.get('b'));
    const [b,c,d] = ['b','c','d'].map(id=>anchors.get(id)!);
    expect([c.x,d.x]).toEqual([b.x,b.x]);
    expect(boxesOverlap(b,c) || boxesOverlap(b,d) || boxesOverlap(c,d)).toBe(false);
  });

  it('orders branch ports spatially and detours around intervening nodes', () => {
    const a = {x:0,y:0,w:140,h:80}, above = {...a,x:260,y:-130}, below = {...a,x:260,y:130};
    const starts: number[] = [];
    drawMapLinks([below,above].map(b=>({a,b,explicit:false,draw:route=>starts.push(route.start[1])})),[a,above,below]);
    expect(starts[0]).toBeGreaterThan(starts[1]);
    const mid = {...a,x:250}, end = {...a,x:500};
    const route = mapConnectorRouter([a,mid,end])(a,end,0,0);
    expect(route.svgPath).toContain('Q');
    expect(route.mid[1] < 0 || route.mid[1] > mid.h).toBe(true);
  });

  it('keeps unrelated turns and mixed execution requests on the native route', () => {
    expect(sketchMapFor(request)).toBeDefined();
    for (const message of ['你好', '不要画架构图', '画一个流程图然后创建卡片', '帮我实现这个功能']) {
      expect(sketchMapFor({...request, message})).toBeUndefined();
      expect(wantsLiveDrawing({...request, message})).toBe(false);
    }
    expect(sketchMapFor({...request, inkMode:'precision'})).toBeUndefined();
  });

  it('keeps a spoken product discussion on the fast route, but not canvas positioning commands', () => {
    for (const message of ['我们来聊聊当前我这个项目的。快捷创作的一个功能的添加上吧。',
      '我现在想搞这个agent也加进去，你觉得适合什么样的方法？',
      '如果是改成三态切换的话，那下面本来只是一个很小的输入框，那怎么看这个聊天记录呢？',
      '比如你把那个聊天窗口放在右侧。那你的结果是在中间，这样的话操控起来方便吗？']) {
      expect(sketchMapFor({...request, message, inkContext:inkContext(base)})).toBeDefined();
    }
    expect(sketchMapFor({...request, message:'把方案节点移到右侧', inkContext:inkContext(base)})).toBeUndefined();
  });

  it('links streamed wireframes to their options and preserves the same map through save and comparison', () => {
    const original = normalizeVoiceFolioPayload({kind:'whiteboard', title:'快捷创作', ink:{style:'sketch',steps:[
      {op:'box',id:'root',label:'Agent'}, {op:'box',id:'one',label:'解法1 中间主区同轴流(推)',from:'root'},
      {op:'box',id:'two',label:'解法2 自动收左树',from:'root'}, {op:'arrow',id:'link',from:'one',to:'root'}
    ],overrides:{one:{dx:80,dy:35}}}}).folio!;
    const sceneFor = (p: VoiceFolio) => inkScene(p.ink!.steps,p.ink!.overrides,undefined,1,p.ink!.style);
    const expand = (page: VoiceFolio, message: string) => {
      const input = {...request, message, inkContext:inkContext(page, [], [], message)};
      const policy = {mode:input.inkMode, continuation:sketchContinuation(input)};
      const frames: VoiceFolio[] = [];
      const map = sketchMapFor(input)!;
      expect(map.prompt()).toContain('INK/1 ["sketch"');
      const stream = new InkStream(createFolioPreviewStream(p => frames.push(inkPreview(p,policy))).feedObject, map);
      stream.feed('INK/1 ["sketch",320,200]\n["M4 4 H316 V196 H4 Z",1]\n');
      expect(frames[0].ink?.operation).toBe('append');
      stream.feed('{"op":"write","to":"sheet","at":[30,40],"label":"画廊"}\n{"title":"UI","say":"主区切换"}');
      const result = normalizeVoiceFolioPayload(inkToolInput(stream.finish()!,policy));
      expect(stream.takeaway).toBe('主区切换');
      expect(result.mode).toBe('update');
      expect(result.folio!.ink!.steps[0].from).toBe(frames[0].ink!.steps[0].from);
      const saved = readPage(archivePage(mergeUpdatedFolio(page,result.folio!,message)));
      expect(saved.title).toBe('快捷创作');
      expect(saved.ink!.overrides).toEqual(original.ink!.overrides);
      expect(sceneFor(saved).anchors.get('one')).toEqual(sceneFor(original).anchors.get('one'));
      return saved;
    };
    const first = expand(original,'嗯，按你的推荐一的去深化一下，给我看一下大概UI是什么样子。');
    expect(first.ink!.steps[4]).toMatchObject({from:'one',id:'sheet'});
    const second = expand(first,'再看看方案二');
    const frame = second.ink!.steps[6];
    expect(frame).toMatchObject({from:'two', relativeTo:'sheet', side:'right'});
    expect(frame.id).not.toBe('sheet');
    expect(second.ink!.steps[7].to).toBe(frame.id);
    const { anchors } = sceneFor(second);
    expect(anchors.get(frame.id)!.x).toBeGreaterThan(anchors.get('sheet')!.x + anchors.get('sheet')!.w);
  });

  it('keeps native replacements on the selected sketch unless a fresh board was requested', () => {
    expect(sketchNavigation('新建一张白板。')).toBe('new');
    expect(sketchNavigation('查看全图')).toBe('fit');
    expect(sketchNavigation('新建一张白板并画出流程')).toBeUndefined();
    expect(sketchNavigation('不要新建白板')).toBeUndefined();
    const input = {...request, message:'不要新建白板，继续深化', inkContext:inkContext(base,[],['a'])};
    const raw = {mode:'push',ink:{operation:'replace',steps:[{id:'ui',op:'sketch',viewBox:[200,120],strokes:[['M0 0 L40 40',1]]}]}};
    const policy = {mode:input.inkMode,continuation:sketchContinuation(input)};
    expect(inkToolInput(raw,policy)).toMatchObject({mode:'update',ink:{operation:'append',steps:[{from:'a'}]}});
    expect(inkToolInput({mode:'clear'},policy)).toEqual({mode:'clear'});
    for (const message of ['另开一张白板', '新建画布', '另起一页', 'use a fresh canvas']) {
      expect(requestsNewCanvas(message)).toBe(true);
      expect(sketchContinuation({...input,message})).toBeUndefined();
    }
    expect(sketchContinuation({...input,inkMode:'wash'})).toBeUndefined();
    expect(sketchContinuation({...input,inkContext:undefined})).toBeUndefined();
  });

  it('streams a branch with a multiline note, preserves existing objects and restores manual edits', () => {
    const message = '再加个失败重试';
    const context = inkContext(base, [], ['b'], message)!;
    expect(JSON.parse(context).steps[0].box).toBeUndefined();
    expect(JSON.parse(inkContext(base, [], [], '把执行放到右侧')!).steps[0].box).toHaveLength(4);
    const map = sketchMapFor({...request, message, inkContext:context})!;
    expect(map.prompt()).toContain('"selectedIds":["b"]');
    const frames: VoiceFolio[] = [];
    const stream = new InkStream(createFolioPreviewStream(p => frames.push(p)).feedObject, map);
    stream.feed('IN');
    stream.feed('K/1 ["map","append"]\n["box","r","重试","b","上限');
    expect(frames).toHaveLength(0);
    stream.feed('三次\\n指数退避"]\n');
    expect(frames[0].ink).toMatchObject({operation:'append',steps:[{id:'r',from:'b'}]});
    stream.feed('["circle","r"]\n{"title":"调度"}');
    const page = mergeUpdatedFolio(base, normalizeVoiceFolioPayload(stream.finish()).folio!);
    const scene = inkScene(page.ink!.steps, undefined, undefined, 1, 'sketch');
    expect(scene.anchors.get('b')).toEqual(inkScene(base.ink!.steps, undefined, undefined, 1, 'sketch').anchors.get('b'));
    expect(scene.groups[2].marks.flatMap(m => m.text ? [m.text] : [])).toEqual(['重试','上限三次','指数退避']);
    const edited = editObjects(page.ink!, [], {action:'map', step:{id:'e',op:'transform',to:'r',label:'补偿', detail:''}});
    const restored = readPage(archivePage({...page,...edited}));
    expect(resolveInkEdits(restored.ink!.steps)[2]).toMatchObject({label:'补偿',detail:'',from:'b'});
  });

  it('rejects invalid references, duplicate IDs and locked edits before commit', () => {
    const ink = editObjects(base.ink!, [], {action:'lock',ids:['b']}).ink;
    for (const row of [['box','c','任务','missing'], ['box','a','重复'], ['erase','b'], ['edit','b','修改']]) {
      const map = sketchMapFor({...request, inkContext:inkContext({...base,ink})})!;
      const stream = new InkStream(() => {}, map);
      stream.feed(`INK/1 ["map","append"]\n${JSON.stringify(row)}\n{"title":"任务"}`);
      expect(() => stream.finish()).toThrow();
    }
  });

  it('resolves local references on a new map without attaching to the previous one', () => {
    const map = sketchMapFor({...request, inkContext:inkContext(base)})!;
    const stream = new InkStream(() => {}, map);
    stream.feed('INK/1 ["map","new"]\n["box","a","入口"]\n["box","b","出口","a"]\n{"title":"路径"}');
    const {folio,mode} = normalizeVoiceFolioPayload(stream.finish());
    expect(resolveFolioEdit(folio!,mode,existingInkIds(base)).ink?.operation).toBe('replace');
    expect(folio!.ink!.steps[1].from).toBe(folio!.ink!.steps[0].id);
  });
});

describe('Composed Ink', () => {
  it('continues inside a streamed group after jumping to its received end', () => {
    const groups = [{ marks: [1,2] }, { marks: [] }, { marks: [3,4,5] }];
    const cursor = inkTimeline(groups).position(5, true);
    expect(cursor).toEqual({ step: 2, mark: 3 });
    groups[2].marks.push(6);
    const next = inkTimeline(groups);
    expect(next.index(cursor.step, cursor.mark)).toBe(5);
    expect(next.position(6, false)).toEqual({step: 3, mark: 0});
    expect(next.position(2, true)).toEqual({step: 2, mark: 0});
    expect(inkCatchUp('natural', 95)).toBeLessThan(inkCatchUp('natural', 4));
    expect(inkCatchUp('slow', 95)).toBe(1);
  });

  it('gives closed pen contours pressure while respecting fills, flat lines and authored pressure', () => {
    const d = 'M10 40 Q40 0 70 40 Q40 80 10 40 Z';
    const ink = withInkBrushes(normalizeInk({style:'precision',steps:[{op:'sketch',viewBox:[80,80],strokes:[
      [d,2], [d,0], [d,2,1,null,null,null,null,'flat'], [d,2,1,[0.4,1,0.4]]
    ]}]})!);
    const [pen, fill, flat, authored] = inkScene(ink.steps, undefined, undefined, 1, ink.style).groups[0].marks;
    expect(pen.brush?.outline()).toBeTruthy();
    expect(fill.fill).toBe(true);
    expect(flat.brush).toBeUndefined();
    expect(authored.profile).toEqual([0.4,1,0.4]);
  });

  it('keeps large reference bounds separate from drawable paths and diagnoses a copied box', () => {
    const strokes = Array.from({length:90}, () => ['M2 5 Q20 15 40 32',2,1,[0.2,1,0.3],'#123456','part',null,'flat']);
    const page = normalizeVoiceFolioPayload({kind:'whiteboard',ink:{steps:[{op:'sketch',viewBox:[80,80],strokes}]}}).folio!;
    expect(JSON.parse(inkContext(page)!).steps[0].strokes).toHaveLength(90);
    const ref = JSON.parse(inkContext(page, [], [], undefined, 12_000)!).steps[0];
    expect(ref.strokes).toBeUndefined();
    expect(ref.parts[0]).toMatchObject({id:'part',bounds:[2,5,40,32]});
    const bad = {steps:[{op:'sketch',strokes:[{kind:'path',points:ref.parts[0].bounds}]}]};
    expect(() => assertCompleteInk(bad, normalizeInk(bad))).toThrow(/needs a path string/);
  });

  it('keeps older UI geometry and reuses only the shared shell in preview and tool output', () => {
    const page = normalizeVoiceFolioPayload({kind:'whiteboard',ink:{style:'sketch',steps:[
      {op:'sketch',id:'original',viewBox:[680,440],strokes:[
        ['M10 8 H670 V38 H10 Z',0], ['M12 52 Q12 46 18 46 H150 V430 H12 Z',1],
        ['M162 52 Q162 46 168 46 H670 V430 H162 Z',1], ['M200 180 H300',1]
      ]},
      {op:'write',id:'brand',to:'original',at:[18,14],label:'TapFlow 创作'},
      {op:'write',id:'tree',to:'original',at:[20,56],label:'工作区目录'},
      {op:'write',id:'tab',to:'original',at:[334,56],label:'对话'},
      {op:'sketch',id:'later',viewBox:[680,440],strokes:[['M10 8 H670 V430 H10 Z',1]]},
      {op:'write',id:'later-title',to:'later',at:[18,14],label:'整页1'},
      {op:'write',id:'later-tree',to:'later',at:[20,56],label:'工作区目录'},
      {op:'write',id:'later-tab',to:'later',at:[334,56],label:'对话'}
    ]}}).folio!;
    const steps = page.ink!.steps;
    steps.push(...Array.from({length:200}, (_,i)=>({op:'write' as const,id:`note${i}`,label:'x'.repeat(70)})));
    const message = '按照之前左边是工作区目录右边是对话的原型补齐其他界面';
    expect(chooseDesign(steps, ['later-tab'], message)?.id).toBe('later');
    expect(chooseDesign(steps, [], '按 TapFlow 的原型补画界面')?.id).toBe('original');
    expect(chooseDesign(steps, [], '按 OtherApp 的原型补画界面')).toBeUndefined();
    expect(chooseDesign(steps, [], '换一种风格再画个界面')).toBeUndefined();
    expect(chooseDesign(resolveInkEdits([...steps, {op:'erase',id:'gone',to:'original'}]), [], '按 TapFlow 的原型补画界面')).toBeUndefined();
    expect(inkContextBudget(1_000_000)).toBe(1_000_000);
    const context = inkContext(page, [], [], message)!;
    expect(context.length).toBeGreaterThan(12000);
    expect(JSON.parse(context).steps).toHaveLength(steps.length);
    expect(JSON.parse(context).designReference.id).toBe('original');
    const small = inkContext(page, [], [], message, 12000)!;
    expect(small.length).toBeLessThanOrEqual(12000);
    expect(JSON.parse(small).steps.slice(0,4).map((s: {id:string})=>s.id)).toEqual(['original','brand','tree','tab']);
    const input = {message,inkMode:'sketch' as const,inkContext:context};
    const policy = {mode:input.inkMode,design:turnDesign(input),continuation:sketchContinuation(input)};
    expect(inkTurnContext(input,true)).toContain('[162,46,670,430]');
    const raw = {kind:'whiteboard', ink:{steps:[
      {op:'sketch',id:'new',viewBox:[680,440],strokes:[['M162 46 H670 V430 H162 Z',1],['M200 90 H500',1]]},
      {op:'write',id:'title',to:'new',at:[18,14],label:'整页2'},
      {op:'write',id:'content',to:'new',at:[200,100],label:'设置'}
    ]}};
    const preview = inkPreview(normalizeVoiceFolioPayload(raw).folio!, policy);
    const result = normalizeVoiceFolioPayload(inkToolInput(raw,policy)).folio!;
    for (const ink of [preview.ink!,result.ink!]) {
      expect(ink.operation).toBe('append');
      expect(ink.steps.slice(1).map(s=>s.label)).toEqual(['TapFlow 创作','工作区目录','设置']);
      expect(ink.steps.slice(1).every(s=>s.to==='new')).toBe(true);
      expect(ink.steps[0].strokes?.map(s=>s.path)).toEqual([...steps[0].strokes!.slice(0,3).map(s=>s.path),'M200 90 L500 90']);
    }
    expect(steps[1].to).toBe('original');
    steps.push(...Array.from({length:900}, (_,i)=>({op:'write' as const,id:`more${i}`,label:'continued'})));
    expect(readPage(archivePage(page)).ink?.steps).toHaveLength(steps.length);
    expect(needsDesign('按照之前的风格补个页面')).toBe(true);
    expect(needsDesign('按照需求画个新界面')).toBe(false);
    expect(needsDesign('为什么跟之前画的界面不一样')).toBe(false);
  });

  it('lets AI choose visual style freely without injecting Ink mode=auto and mixes brushes through preview, save and SVG export', async () => {
    const ctx = inkTurnContext({ message: '不要水墨，画一张拼贴画', inkMode: 'auto' });
    expect(ctx).not.toContain('Ink mode=auto');
    expect(ctx).toContain('Choose the visual style and brushes yourself');
    const frames: VoiceFolio[] = [];
    const preview = createFolioPreviewStream(page => frames.push(inkPreview(page, {mode:'auto'})));
    const stream = new InkStream(preview.feedObject);
    stream.feed('INK/1 ["free",160,120]\n["M10 10 L140 10 L140 95",2]\n');
    stream.feed('["M10 50 L140 50",6,0.7,[0.2,1,0],"#126789","sweep",null,"wash"]\n');
    stream.feed('{"kind":"line","points":[12,80,130,85],"brush":"pencil","color":"#cd3423"}\n{"title":"Mixed"}');
    const page = normalizeVoiceFolioPayload(stream.finish()).folio!;
    const saved = readPage(archivePage({ ...page, ink: withInkBrushes(page.ink!) }));
    expect(saved.ink).toEqual(frames.at(-1)?.ink);
    const [flat, wash, pencil] = inkScene(saved.ink!.steps, undefined, undefined, 1, saved.ink!.style).groups[0].marks;
    expect(flat.path).toBe('M10 10 L140 10 L140 95');
    expect(flat.brush).toBeUndefined();
    expect(wash.brush?.pigment).toBeDefined();
    expect(pencil.brush).toBeDefined();
    const svg = await (await exportInkSvg(saved)).text();
    expect(svg).toContain('fill="url(#pigment-');
    expect(svg).toContain('#cd3423');
  });

  it('preserves a legacy sketch while adding colored pencil, hatching and a solid fill', () => {
    const old = normalizeVoiceFolioPayload({ kind: 'whiteboard', ink: { style: 'sketch', steps: [
      { op: 'sketch', id: 'frame', viewBox: [100, 100], strokes: [['M1 1 L10 10', 1, 1, null, '#ff0000']] }
    ] } }).folio!;
    const update = normalizeVoiceFolioPayload({ mode: 'update', ink: { operation: 'append', steps: [
      { op: 'add', to: 'frame', strokes: [
        { kind: 'line', points: [5,10,85,20], layer: 'shade', color: '#3584af', width: 7, duration: 2 },
        { kind: 'hatch', points: [5,35,65,65] },
        ['M20 20 L60 20 L20 60 Z', 0, 0.6, null, '#fea910', 'tile', null, 'flat']
      ] }
    ] } }).folio!;
    const merged = readPage(archivePage(mergeUpdatedFolio(old, inkPreview(update, {mode:'sketch'}))));
    const [base, added] = inkScene(merged.ink!.steps, undefined, undefined, 1, merged.ink!.style).groups;
    expect(base.marks[0].color).toBe('ink');
    expect(added.marks[0]).toMatchObject({ medium: 'pencil', color: '#3584af', width: 7, duration: 2 });
    expect(added.marks.some(mark => mark.hachure)).toBe(true);
    expect(added.marks.at(-1)).toMatchObject({ fill: true, color: '#fea910', opacity: 0.6 });
  });

  it('publishes only complete model strokes before the title and preserves them at commit', () => {
    const frames: VoiceFolio[] = [];
    const preview = createFolioPreviewStream(frame => frames.push(frame));
    const stream = new InkStream(preview.feedObject);
    const start = 'INK/1 ["wash",160,120]\r\n["M5 6 Q18 75 55 40",4,0.6,[0,1,0.1]';
    for (const char of start) expect(stream.feed(char)).toBe('');
    expect(frames).toHaveLength(0);
    stream.feed(',"#245131","lead"]\n');
    expect(frames).toHaveLength(1);
    expect(frames[0].ink?.steps[0].strokes?.[0]).toMatchObject({ id: 'lead', pressureProfile: [0, 1, 0.1] });
    stream.feed('{"op":"add","to":"sheet","id":"detail","strokes":[]}\n["M11 19 L21 34",1]\n{"title":"Study"}');
    const final = normalizeVoiceFolioPayload(stream.finish()).folio!;
    expect(final.ink?.steps).toHaveLength(2);
    expect(frames[0].ink?.steps).toHaveLength(1);
    expect(frames.at(-1)?.ink).toEqual(final.ink);
    expect(final.ink?.steps[0]).toEqual(frames[0].ink?.steps[0]);
  });

  it('does not commit truncated or malformed geometry, or consume ordinary speech', () => {
    const speech = new InkStream(() => {});
    expect(speech.feed('I')).toBe('');
    expect(speech.feed(' need a reference')).toBe('I need a reference');
    expect(speech.finish()).toBeNull();
    for (const tail of ['["M1 2 L3 4",2]', '["M1 2 L",2]\n{"title":"test"}']) {
      const stream = new InkStream(() => {});
      stream.feed('INK/1 ["wash",100,100]\n' + tail);
      expect(() => stream.finish()).toThrow();
    }
    expect(wantsLiveDrawing({message:'画一幅画',inkMode:'auto'})).toBe(true);
    expect(wantsLiveDrawing({message:'画一个图在旁边',inkMode:'wash'})).toBe(false);
    expect(wantsLiveDrawing({message:'draw a line',inkMode:'sketch',inkContext:'{"selectedIds":["a"]}'})).toBe(false);
  });

  it('unwraps AGY and releases a closed tuple without waiting for the next one', () => {
    const frames: VoiceFolio[] = [];
    const stream = createFolioPreviewStream(frame => frames.push(frame));
    const args = '{"ink":{"style":"wash","steps":[{"op":"sketch","viewBox":[80,60],"strokes":[["M1 2 L3 4",2,0.5,[0,1,0]';
    stream.feedObject(agyFolioArguments('MCP Tool folio_present', {ToolName:'folio_present', Arguments: args}));
    expect(frames).toHaveLength(0);
    stream.feedObject(agyFolioArguments('MCP Tool folio_present', {Arguments: args + ']'}));
    expect(frames[0].ink?.steps[0].strokes).toHaveLength(1);
    expect(agyFolioArguments('MCP Tool other', { ToolName:'other', Arguments: args })).toBeUndefined();
  });

  it('sweeps the contours of a legacy compound fill independently and preserves the final shape', () => {
    const path = 'M10 10 Q18 8 40 10 Q26 17 10 10 Z M45 30 Q52 25 62 34 Q50 35 45 30 Z';
    const ink = normalizeInk({steps:[{op:'sketch',viewBox:[80,60],strokes:[['M2 2 L12 12',1],[path,0,0.22]]}]})!;
    const [,fill] = inkScene(ink.steps).groups[0].marks;
    expect(fill).toMatchObject({path,fill:true,opacity:0.22});
    const sweep = fill.sweep!;
    expect(sweep.passes).toHaveLength(2);
    expect(sweep.at(0.1).index).toBe(0);
    expect(sweep.at(0.95).index).toBe(1);
    expect(sweep.at(0.2).edge).not.toBe(sweep.passes[0].complete);
  });

  it('uses the same compact strokes for CLI previews and committed calls', () => {
    const input = {kind:'whiteboard',title:'Wash',ink:{style:'wash',steps:[
      {op:'sketch',id:'frame',viewBox:[80,60],strokes:[
        ['M10 20 Q13 40 50 40',6,0.32,[0.2,1,0.1],'#25463e','shadow','M7 18 H55 V45 H7 Z']
      ]}
    ]}};
    const ink = normalizeInk(input.ink);
    expect(() => assertCompleteInk(input.ink,ink)).not.toThrow();
    const updates: VoiceFolio[] = [];
    createFolioPreviewStream(page => updates.push(page)).feedObject(JSON.stringify(input));
    expect(updates[0].ink).toEqual(ink);
    expect(ink?.steps[0].strokes?.[0]).toMatchObject({id:'shadow',width:6,opacity:0.32,pressureProfile:[0.2,1,0.1],clip:'M7 18 L55 18 L55 45 L7 45 Z'});
  });

  it('keeps a wash gesture deterministic through streaming, archive and vector export', async () => {
    const page = normalizeVoiceFolioPayload({kind:'whiteboard', title:'Study', ink:{style:'wash',steps:[
      {op:'sketch',id:'frame',viewBox:[200,120],strokes:[
        {kind:'path',id:'lead',path:'M10 90 Q80 20 186 38',width:6,pressureProfile:[0.1,1,0.6,0]},
        {kind:'path',id:'echo',path:'M120 90 L150 100 L155 65 Z',layer:'wash'}
      ]}
    ]}}).folio!;
    const addition = normalizeInk({style:'precision',operation:'append',steps:[
      {op:'add',id:'second',to:'frame',strokes:[{kind:'line',points:[68,50,73,52],width:1.2}]}
    ]})!;
    const restored = readPage(archivePage(mergeUpdatedFolio(page,{...page,ink:addition})));
    expect(restored.ink?.style).toBe('wash');
    const render = (p: VoiceFolio) => inkScene(drawingSteps(p),undefined,undefined,1,p.ink?.style).groups;
    const [lead,echo] = render(restored)[0].marks;
    expect(lead.brush!.outline(0.4)).toEqual(render(page)[0].marks[0].brush!.outline(0.4));
    expect(lead.brush!.load!(0.4)).toBeGreaterThan(lead.brush!.load!(0.98));
    expect(lead.brush!.pigment!.stops[2].opacity).toBeGreaterThan(lead.brush!.pigment!.stops[6].opacity);
    expect(lead.duration).toBeGreaterThan(render(restored)[1].marks[0].duration!);
    expect(echo).toMatchObject({wash:true,opacity:0.16});
    const svg = await (await exportInkSvg(restored)).text();
    expect(svg).toContain(lead.brush!.outline());
    expect(svg).toContain('fill="url(#pigment-');
    const fine = {...restored,ink:{...restored.ink!,style:'precision' as const}};
    expect((await (await exportInkSvg(fine)).text())).not.toContain('pigment-');
  });

  it('positions a sketch on a hand reference even with another active frame and a directional hint', () => {
    const hand=penStroke([{x:-320,y:410},{x:-80,y:650}],'ink',4,false,'hand');
    const base=normalizeVoiceFolioPayload({kind:'whiteboard',ink:{steps:[
      {op:'sketch',id:'old',viewBox:[200,120],strokes:[{kind:'line',points:[1,1,2,2]}]}
    ]}}).folio!;
    const incoming=normalizeVoiceFolioPayload({kind:'whiteboard',ink:{operation:'append',steps:[
      {op:'sketch',id:'new',to:'hand',units:'world',at:[-299.5,430.5],viewBox:[50,50],strokes:[{kind:'oval',id:'inside',points:[5,5,45,45]}]}
    ]}}).folio!;
    const page=mergeUpdatedFolio(base,incoming,'左边');
    const scene=inkScene(drawingSteps(page),undefined,handAnchors([hand]));
    const box=scene.anchors.get('inside')!;
    expect(box.x+box.w/2).toBeCloseTo(-200);
    expect(box.y+box.h/2).toBeCloseTo(530);
    expect(inspectDrawing(incoming.ink!)).toEqual([]);
    const context=JSON.parse(inkContext(page,[hand])!);
    expect(context.steps[1]).toMatchObject({frameOrigin:[-299.5,430.5],frameScale:3.98});
    expect(context.hand[0].center).toEqual([-200,530]);
    const move=normalizeInk({steps:[{op:'transform',to:'hand',units:'world',dx:-237,dy:-19}]})!;
    expect(applyPenEdits([hand],move.steps)[0].points![0]).toMatchObject({x:-557,y:391});
  });

  it('translates a wide frame, its parts and later additions in the correct units', () => {
    const ink=normalizeInk({steps:[
      {op:'sketch',id:'wide',viewBox:[955,400],at:[100,200],strokes:[{kind:'line',id:'rule',points:[2,4,8,12]}]},
      {op:'transform',to:'wide',units:'world',dx:-55,dy:77},
      {op:'add',to:'wide',id:'extra',strokes:[{id:'edge',kind:'line',points:[2,4,4,4]}]},
      {op:'transform',to:'edge',units:'world',dx:350,dy:40},
      {op:'sketch',to:'wide',id:'local',at:[2,4],viewBox:[40,40],strokes:[{kind:'line',points:[0,0,2,2]}]},
      {op:'transform',to:'rule',dx:10}
    ]})!;
    const scene=inkScene(ink.steps,{wide:{dx:10,dy:-20}});
    expect(scene.anchors.get('wide')).toMatchObject({x:55,y:257});
    expect(scene.anchors.get('rule')).toMatchObject({x:67,y:261});
    expect(scene.anchors.get('edge')).toMatchObject({x:407,y:301});
    expect(scene.anchors.get('local')).toMatchObject({x:57,y:261});
  });

  it('holds a framed draft offscreen, keeps whitespace and shares coordinates with later beats', () => {
    const input = {kind:'whiteboard', title:'Test', ink:{delivery:'review',steps:[
      {id:'frame', op:'sketch', viewBox:[180,80], strokes:[{kind:'path',path:'M10 40 L150 40'}]},
      {id:'beat', op:'add', to:'frame', strokes:[{id:'edge',kind:'line',points:[150,40,150,50]}]},
      {id:'note', op:'write', to:'frame', at:[150,60], text:'A'}
    ]}};
    const previews: VoiceFolio[] = [];
    const stream = createFolioPreviewStream(page => previews.push(page));
    stream.feedObject(JSON.stringify(input).split(' L150')[0]);
    stream.feedObject(input);
    expect(previews).toHaveLength(0);
    const page = normalizeVoiceFolioPayload(input).folio!;
    expect(resolveFolioEdit(page,'push',new Set(['frame'])).ink?.operation).toBe('replace');
    expect(resolveFolioEdit(page,'update',new Set(['frame'])).ink?.operation).toBe('replace');
    const scene = inkScene(drawingSteps(page));
    const frame = scene.anchors.get('frame')!;
    expect(frame.w/frame.h).toBeCloseTo(180/80);
    expect(scene.groups[0].marks[0].path).toMatch(/^M10 40 Q80 \S+ 150 40$/);
    expect(scene.anchors.get('edge')!.x).toBeCloseTo(frame.x + frame.w * 150/180);
    expect(scene.anchors.get('note')!.x).toBeCloseTo(scene.anchors.get('edge')!.x);
    expect(inspectDrawing(page.ink!)).toEqual([]);
  });

  it('streams complete framed strokes while the next is arriving, without previewing a partial replacement', () => {
    const pages: VoiceFolio[] = [];
    const stream = createFolioPreviewStream(page => pages.push(page));
    stream.feedObject('{"kind":"whiteboard","ink":{"style":"sketch","steps":[{"op":"sketch","id":"a","viewBox":[240,160],"strokes":[{"id":"p","kind":"line","points":[12,25,230,25]},{"kind":"line","points":[22,');
    expect(pages[0].ink?.steps[0].strokes).toHaveLength(1);
    expect(pages[0].ink?.steps[0].viewBox).toEqual([240,160]);
    stream.feedObject({kind:'whiteboard', mode:'update', ink:{operation:'append', steps:[{op:'transform', to:'p', dx:8}]}});
    expect(pages).toHaveLength(1);
  });

  it('preserves pencil pressure, typography and object identity across batches and archive restores', () => {
    const base = normalizeVoiceFolioPayload({kind:'whiteboard', ink:{style:'sketch', steps:[
      {id:'frame',op:'sketch',viewBox:[200,120],strokes:[
        {kind:'line',id:'a',points:[0,1,5,1],pressureProfile:[1,1]},
        {kind:'rect',id:'b',points:[30,20,50,60],color:'#ff0000',fill:true},
        {kind:'oval',id:'c',points:[90,30,120,60]},
        {kind:'line',layer:'shade',points:[10,10,42,10]}]},
      {id:'note',op:'write',to:'a',text:'A'}]}}).folio!;
    const pencil = () => inkScene(base.ink!.steps, undefined, undefined, 1, 'sketch').groups;
    const marks = pencil()[0].marks;
    expect(marks).toHaveLength(3);
    expect(marks.every(m => m.color === 'ink' && !m.fill && !!m.brush)).toBe(true);
    expect(marks[0].brush!.outline()).toEqual(pencil()[0].marks[0].brush!.outline());
    expect(pencil()[1].marks.some(m => m.text === 'A')).toBe(true);
    const append = (page: VoiceFolio, step: unknown) => mergeUpdatedFolio(page, normalizeVoiceFolioPayload({kind:'whiteboard',ink:{operation:'append',steps:[step]}}).folio!);
    const detailed = append(base, {op:'add',to:'frame',strokes:[{kind:'line',id:'a',points:[1,2,4,2]}]});
    const changed = append(detailed, {op:'transform',to:'a',strokes:[{kind:'oval',id:'new',points:[10,10,25,25]}]});
    const restored = readPage(archivePage(changed));
    expect(restored.ink?.style).toBe('sketch');
    const resolved = resolveInkEdits(restored.ink!.steps);
    expect(resolved[0].strokes?.[0]).toMatchObject({id:'a',kind:'oval'});
    expect(resolved[0].strokes?.[1]).toEqual(base.ink?.steps[0].strokes?.[1]);
    expect(resolved[1].hidden).toBeFalsy();
  });

  it('softens only long open contour segments and keeps authored joins and paths stable', () => {
    const ink = normalizeInk({steps:[{id:'frame',op:'sketch',viewBox:[200,120],strokes:[
      {kind:'path',path:'M10 10 L100 10 Q110 11 120 20 L120 85 M20 20 L110 20 L110 60 Z M10 40 L15 40'},
      {kind:'line',points:[20,50,90,50,90,100]},
      {kind:'line',points:[20,60,90,60],layer:'guide'},
      {kind:'line',points:[20,70,90,70],layer:'detail'},
      {kind:'path',path:'M20 80 L90 80',clip:'M10 70 H100 V90 H10 Z'}
    ]}]})!;
    const paths = () => inkScene(ink.steps).groups[0].marks.map(mark => mark.path!);
    const first = paths();
    expect(first[0]).toMatch(/^M10 10 Q55 \S+ 100 10 Q110 11 120 20 Q\S+ 52.5 120 85$/);
    const [, bow] = parseInkPath(first[0], -1000, 1000)![1].values;
    expect(Math.abs(bow - 10)).toBeGreaterThan(0);
    expect(Math.abs(bow - 10) * 3.98 / 2).toBeLessThan(2);
    expect(first[3]).toMatch(/^M20 50 Q55 \S+ 90 50 Q\S+ 75 90 100$/);
    expect(first.slice(1,3)).toEqual(['M20 20 L110 20 L110 60 Z','M10 40 L15 40']);
    expect(first.slice(4)).toEqual(['M20 60 90 60','M20 70 90 70','M20 80 L90 80']);
    expect(paths()).toEqual(first);
    expect(ink.steps[0].strokes![0].path).toContain('L100 10');
  });

  it('advances along the centerline, preserving pressure, clipping and timing across edits and archive', async () => {
    const page = normalizeVoiceFolioPayload({kind:'whiteboard',title:'Test',ink:{steps:[
      {op:'sketch',id:'frame',viewBox:[140,100],strokes:[
        {kind:'path',id:'p',path:'M10 30 L110 30',width:8,pressureProfile:[0,1,0],color:'#265148',duration:2.5,pauseAfter:0.3},
        {kind:'path',id:'q',path:'M20 40 H80 V70 Z',fill:true,clip:'M20 40 H60 V60 Z',opacity:0.36}
      ]},
      {op:'transform',id:'edit',to:'q',dx:5}
    ]}}).folio!;
    const restored = readPage(JSON.parse(JSON.stringify(archivePage(page))));
    const [p,q] = inkScene(drawingSteps(restored)).groups[0].marks;
    expect(p.brush!.getPointAtLength(50)).toEqual({x:60,y:30});
    expect(p.brush!.outline(0.5)).toContain('60 34');
    expect(p.brush!.outline(0.5)).not.toContain('110 30');
    expect(p.brush!.outline()).toBe(inkScene(drawingSteps(page)).groups[0].marks[0].brush!.outline());
    expect(strokeTime(p,10,1)).toBe(2500);
    expect(p.pauseAfter).toBe(0.3);
    expect(q).toMatchObject({fillOpacity:1,opacity:0.36,clip:'M25 40 L65 40 L65 60 Z'});
    const svg = await (await exportInkSvg(restored)).text();
    expect(svg).toContain('fill="#265148"');
    expect(svg).toContain('clip-path="url(#ink-clip-');
    expect(svg).toContain('fill-opacity="1"');
  });

  it('rejects unsafe paint and clipping data and bounds per-stroke work', () => {
    const ink = normalizeInk({steps:[{op:'sketch',viewBox:[Infinity,1],strokes:[{
      kind:'line',points:[1,1,10,10],width:999,opacity:-2,pressureProfile:[1,NaN],duration:999,
      clip:'<path/>',color:'url(#paint)'
    }]}]})!;
    expect(ink.steps[0].viewBox).toBeUndefined();
    expect(ink.steps[0].strokes![0]).toMatchObject({width:16,opacity:0,duration:8,clip:undefined,color:undefined,pressureProfile:undefined});
  });

  it('preserves large frames, additions, labels and edits after saving and reopening', () => {
    const draft = {steps:[{id:'frame',op:'sketch',viewBox:[920,280],strokes:[
      {id:'wide',kind:'path',path:'M20 40 C240 20 560 100 850 60'},
      {id:'closed',kind:'path',path:'M660 110 Q695 95 730 110 L695 140 Z'},
      {id:'rule',kind:'line',points:[400,100,810,100]}
    ]}]};
    const ink = normalizeInk(draft)!;
    expect(() => assertCompleteInk(draft, ink)).not.toThrow();
    expect(ink.steps[0].strokes).toHaveLength(3);
    const update = {operation:'append',steps:[
      {id:'extra',op:'add',to:'frame',strokes:[{id:'end',kind:'line',points:[850,136,890,146],clip:'M835 115 H900 V160 H835 Z',pauseAfter:0}]},
      {id:'caption',op:'write',to:'frame',at:[850,166],text:'A'},
      {id:'move',op:'transform',to:'wide',dx:11}
    ]};
    const edits = normalizeInk(update)!;
    expect(() => assertCompleteInk(update, edits)).not.toThrow();
    const page = normalizeVoiceFolioPayload({kind:'whiteboard',title:'Wide',ink}).folio!;
    const merged = mergeUpdatedFolio(page, {...page, ink:edits}, '画在右方');
    const reopened = readPage(JSON.parse(JSON.stringify(archivePage(merged))));
    expect(reopened.ink).toEqual(merged.ink);
    const scene = inkScene(drawingSteps(reopened));
    const frame = scene.anchors.get('frame')!;
    const [wide, closed, rule] = scene.groups[0].marks;
    const add = scene.groups[1].marks[0];
    expect(frame.w / frame.h).toBeCloseTo(920/280);
    expect(frame.w).toBeLessThan(1000);
    expect(wide.path).toBe('M31 40 C251 20 571 100 861 60');
    expect(wide.brush?.outline()).toBeTruthy();
    expect(wide.brush!.outline()).toBe(inkScene(drawingSteps(merged)).groups[0].marks[0].brush!.outline());
    expect(wide.brush!.outline(0.4)).not.toBe(wide.brush!.outline());
    expect(closed.brush).toBeUndefined();
    expect(rule.brush).toBeUndefined();
    expect(rule.pauseAfter).toBe(0.32);
    expect(add).toMatchObject({scale:wide.scale,clip:'M835 115 L900 115 L900 160 L835 160 Z',pauseAfter:0});
    expect(scene.anchors.get('end')!.x).toBeCloseTo(scene.anchors.get('caption')!.x);
  });

  it('rejects a finished submission when normalization would drop geometry', () => {
    const usable = {kind:'path',path:'M5 15 L800 30'};
    const draft = {steps:[{id:'frame',op:'sketch',viewBox:[920,280],strokes:[usable,{kind:'path',path:'M1 1 L2 3 C'}]}]};
    expect(() => assertCompleteInk(draft, normalizeInk(draft))).toThrow(/steps\[0\]: accepted 1 of 2 strokes/);
    const invalidFrame = {steps:[{...draft.steps[0],viewBox:[5000,150]}]};
    expect(() => assertCompleteInk(invalidFrame, normalizeInk(invalidFrame))).toThrow(/viewBox/);
    const legacy = {steps:[{op:'sketch',strokes:[usable]}]};
    expect(() => assertCompleteInk(legacy, normalizeInk(legacy))).toThrow(/accepted 0 of 1 strokes/);
  });
});

describe('Ink desk revisions', () => {
  it('keeps long contours readable even during fast speech', () => {
    const mark = { key:'line', color:'ink', x:0, y:0, width:2, scale:1 };
    expect(strokeTime(mark,400,1)).toBeGreaterThan(800);
    expect(strokeTime(mark,200,1.25)).toBeGreaterThan(strokeTime(mark,200,1));
    expect(tempoScale('natural',9000,500)).toBe(0.78);
    expect(tempoScale('slow',1000)).toBeGreaterThan(tempoScale('natural',1000));
    expect(tempoScale('brisk',1000)).toBeLessThan(tempoScale('natural',1000));
  });

  it('preserves sharp corners, stroke color and width when moving and reopening shapes', () => {
    expect(shapePoints('rect', { x: 0, y: 0 }, { x: -50, y: 10 }, 3, true)[2]).toEqual({ x: -50, y: 50 });
    expect(shapePoints('line', { x: 0, y: 0 }, { x: 50, y: 4 }, 3, true)[1].y).toBe(0);
    const points = shapePoints('rect', { x: 110, y: 75 }, { x: 10, y: 15 }, 5);
    const rectangle = penStroke(points, 'green', 5, false, 'rect', false);
    const page = readPage({ title: 'Shapes', ink: { steps: [] }, marks: [rectangle] });
    const edited = editObjects(page.ink!, page.marks!, { action: 'move', ids: ['rect'], dx: 5, dy: 12 });
    const restored = readPage(JSON.parse(JSON.stringify(archivePage({ ...page, ...edited }))));
    const shape = restored.marks![0];
    expect(shape).toMatchObject({ ribbon: false, color: 'green', size: 5 });
    expect(shape.path).toBe('M115.00 87.00 L15.00 87.00 L15.00 27.00 L115.00 27.00 L115.00 87.00');
    expect(hitsPen(shape.points!, 50, 27, 1)).toBe(true);
    expect(hitsPen(shape.points!, 50, 50, 1)).toBe(false);
  });

  it('keeps world text anchored after editing and reloading', () => {
    const page = readPage({ title: 'Text', ink: { steps: [
      { id: 'text', op: 'write', label: '初稿', units: 'world', at: [-238, 1204] },
      { id: 'rename', op: 'transform', to: 'text', label: '修改后' }
    ] } });
    const scene = inkScene(readPage(archivePage(page)).ink!.steps);
    expect(scene.anchors.get('text')).toMatchObject({ x: -238, y: 1204 });
    expect(scene.resolved[0].label).toBe('修改后');
  });

  it('round trips colored markers and editable red references without inferring an arrow', () => {
    const points = [{ x: 40, y: 50 }, { x: 260, y: 50 }];
    const red = { ...penStroke(points, '#eb414b', 4, false, 'red'), reference: true };
    const marker = penStroke(points, '#ff4294', 16, true, 'pink');
    const page = readPage({ title: 'Color', ink: { steps: [{ id: 'box', op: 'box', label: 'A' }] }, marks: [red, marker] });
    const restored = readPage(archivePage(page));
    expect(restored.marks![1]).toMatchObject({ color: '#ff4294', highlighter: true, size: 16 });
    expect(restored.marks![0]).toMatchObject({ gesture: 'stroke', path: red.path, points, reference: true });
    expect(JSON.parse(inkContext(restored, restored.marks)!).userMarks[0].gesture).toBe('stroke');
    const erased = editObjects(restored.ink!, restored.marks!, { action: 'delete', ids: ['red'] });
    expect(erased.marks.map(m => m.id)).toEqual(['pink']);
  });

  it('restores hand-only sheets, pressure and locks without injecting a title stroke', () => {
    const points = [{x:10,y:10,pressure:0.3},{x:100,y:100,pressure:0.7}];
    const mark = penStroke(points,'blue',4,false,'mine');
    const page = readPage({title:'Blank',ink:{steps:[],overrides:{mine:{dx:0,dy:0,locked:true}}},marks:[mark]});
    const restored = readPage(JSON.parse(JSON.stringify(archivePage(page))),true);
    expect(restored.ink?.steps).toEqual([]);
    expect(restored.marks?.[0].points).toEqual(points);
    expect(editObjects(restored.ink!,restored.marks!,{action:'delete',ids:['mine']}).marks).toHaveLength(1);
    expect(hitsPen(points,50,50,5)).toBe(true);
    expect(hitsPen(points,10,95,5)).toBe(false);
  });

  it('restores the interrupted position beyond the single tool-call limit', () => {
    const steps = Array.from({length:60},(_,i)=>({id:`n${i}`,op:'write',text:'abc'}));
    const pen = {step:51,mark:1,fraction:0.3,interrupted:true};
    const restored = readPage({ink:{steps},pen},true);
    expect(restored.ink?.steps).toHaveLength(60);
    expect(restored.pen).toMatchObject({...pen,stopped:true});
    expect(readPage({ink:{steps},pen}).pen).toBeUndefined();
  });

  it('keeps a shared part selectable without reusing mark keys', () => {
    const steps = [{id:'shape',op:'sketch' as const,strokes:[
      {id:'part',kind:'rect' as const,layer:'wash' as const,points:[5,5,65,65]},
      {id:'part',kind:'rect' as const,layer:'contour' as const,points:[5,5,65,65]}
    ]}];
    const marks = inkScene(steps).groups[0].marks;
    expect(marks[0].wash).toBe(true);
    expect(new Set(marks.map(m=>m.key)).size).toBe(marks.length);
    expect(rootSelection(steps,['shape','part'])).toEqual(['shape']);
  });

  it('flags unresolved references and intersecting labels', () => {
    const steps = [{id:'a',op:'box' as const,text:'A'}, {id:'b',op:'box' as const,text:'B',from:'missing'}];
    expect(inspectDrawing({operation:'replace',steps}).join()).toContain('missing');
    const box = {x:10,y:10,w:60,h:40};
    expect(inspectLayout(steps,new Map([['a',box],['b',box]]),new Map()).join()).toContain('overlaps');
  });
});

const sunStrokes = [
  { kind: "oval" as const, id: "sunbody", name: "太阳", points: [80, 38, 96, 54], color: "red" as const },
  { kind: "line" as const, id: "n1", name: "太阳", points: [88, 30, 88, 35], color: "red" as const },
  { kind: "line" as const, id: "n2", name: "太阳", points: [88, 57, 88, 62], color: "red" as const },
  { kind: "line" as const, id: "n3", name: "太阳", points: [72, 46, 77, 46], color: "red" as const },
  { kind: "line" as const, id: "n4", name: "太阳", points: [99, 46, 104, 46], color: "red" as const }
];

describe("model-authored SVG ink paths", () => {
  it('plays the six separate strokes of the running hare in order, preserving the streamed prefix', () => {
    const strokes = [
      'M61 29 C27 18 39 6 66 25 C44 1 66 4 73 25 C91 24 98 48 77 49 C55 52 49 38 61 29 Z',
      'M78 33 L78 36', 'M82 41 Q85 45 89 41',
      'M56 39 Q36 37 35 52 L22 55 Q17 62 28 62 L46 58 Q64 64 70 49',
      'M65 54 Q89 61 86 53 L76 50', 'M45 49 Q54 50 46 58'
    ];
    const scene = (path: string) => inkScene([{ id: 'go', op: 'sketch', strokes: [
      { kind: 'path', id: 'hare', points: [20.5, 8.13, 89.71, 62], path }
    ] }]);
    const full = scene(strokes.join(' '));
    const marks = full.groups[0].marks;
    expect(marks.map(m => m.path)).toEqual(strokes);
    expect(new Set(marks.map(m => m.key)).size).toBe(strokes.length);
    expect(marks.slice(0, 2)).toEqual(scene(strokes.slice(0, 2).join(' ')).groups[0].marks);
    expect(full.anchors.has('hare')).toBe(true);
  });

  it('separates disjoint straight lines and generated outlines but preserves holes in a wash', () => {
    const wash = 'M5 5 L95 5 L95 95 L5 95 Z M20 20 L20 80 L80 80 L80 20 Z';
    const { groups } = inkScene([
      { id: 'win', op: 'sketch', strokes: [
        { kind: 'path', id: 'pole', points: [10, 12, 91, 82], path: 'M64 49 L64 12 M10 82 L91 82' },
        { kind: 'path', id: 'tint', layer: 'wash', points: [5, 5, 95, 95], path: wash }
      ] },
      { id: 'caption', op: 'box', text: 'A', from: 'win' }
    ]);
    expect(groups[0].marks).toHaveLength(3);
    expect(groups[0].marks[2]).toMatchObject({ path: wash, fill: true, wash: true, width: 0 });
    for (const mark of groups.flatMap(g => g.marks)) {
      if (mark.path && !mark.fill) expect(mark.path.match(/M/g)).toHaveLength(1);
    }
  });

  it("accepts only bounded path commands and keeps the drawing editable across follow-up transforms", () => {
    const base = normalizeVoiceFolioPayload({
      kind: "whiteboard", title: "咖啡杯", ink: { steps: [{ id: "cup", op: "sketch", strokes: [
        { kind: "path", id: "cup", name: "杯身", path: "M10 10 Q8 50 18 80 C35 90 65 90 82 80 Q92 50 90 10" },
        { kind: "path", id: "cup", name: "杯口", path: "M10 10 C25 0 75 0 90 10 C75 22 25 22 10 10 Z" },
        { kind: "path", id: "cup", path: "M80 30 C110 20 110 70 82 65" }
      ] }] }
    }).folio!;
    // Exact curve bounds computed via De Casteljau subdivision (tighter than raw control handle hull [8, 10, 92, 90])
    expect(base.ink?.steps[0].strokes?.[0].points).toEqual([9.75, 10, 90.25, 87.5]);
    const rendered = inkScene(drawingSteps(base));
    expect(rendered.groups[0].marks.some(mark => mark.path?.includes("C"))).toBe(true);
    expect(JSON.parse(inkContext(base)!).steps[0].strokes[0].path).toContain("Q8 50");

    const update = normalizeVoiceFolioPayload({
      kind: "whiteboard", mode: "update", title: "杯子右移", ink: { operation: "append", steps: [{ op: "transform", to: "cup", dx: 8 }] }
    }).folio!;
    const revised = mergeUpdatedFolio(base, update);
    expect(resolveInkEdits(drawingSteps(revised))[0].strokes?.[0].path).toContain("M18 10");

    const hostile = normalizeVoiceFolioPayload({
      kind: "whiteboard", title: "拒绝 SVG markup", ink: { steps: [{ id: "bad", op: "sketch", strokes: [
        { kind: "path", path: "<svg onload=alert(1)>" },
        { kind: "path", path: "M0 0 L9999 9999" }
      ] }] }
    }).folio!;
    expect(hostile.ink?.steps[0]).toMatchObject({ op: "write" });
    expect(hostile.ink?.steps[0].strokes).toBeUndefined();
  });
});


describe("cross-scene edits, freehand gestures and voice timing", () => {
  it("renames and moves ordinary text, deletes nodes and dangling arrows, while keeping unrelated branches", () => {
    const steps = [
      { id: "a", op: "box", text: "旧名" },
      { id: "b", op: "write", text: "保留" },
      { id: "c", op: "write", text: "另一端" },
      { id: "link", op: "arrow", from: "a", to: "c" },
      { id: "rename", op: "transform", to: "a", label: "新名", dx: 12 },
      { id: "delete", op: "erase", to: "c" }
    ];
    const resolved = resolveInkEdits(steps as never);
    expect(resolved[0]).toMatchObject({ label: "新名", dx: 12 });
    expect(resolved[2].hidden).toBe(true);
    expect(resolved[3].hidden).toBe(true);
    expect(resolved[1].hidden).toBeUndefined();
  });

  it("targets local parts precisely and classifies an untargeted stroke as freehand", () => {
    const page = normalizeVoiceFolioPayload({ kind: "whiteboard", title: "草图", ink: { steps: [
      { id: "scene", op: "sketch", strokes: [
        { kind: "path", id: "leaf", name: "叶片", d: "M10 10 Q35 5 50 45 Q30 60 10 10" },
        { kind: "path", id: "stem", name: "茎", d: "M20 50 Q35 75 60 90" }
      ] }
    ] } }).folio!;
    const targets = collectHitTargets(drawingSteps(page));
    expect(targets.find(target => target.id === "leaf")!.box).not.toEqual(targets.find(target => target.id === "scene")!.box);
    const stroke = classifyUserGesture([{x: 800,y: 800},{x: 830,y: 805},{x: 860,y: 820}], targets)!;
    expect(stroke.gesture).toBe("stroke");
    expect(stroke.trace?.length).toBeGreaterThan(1);
  });

  it("does not invent a default parabola for unsupported expressions", () => {
    expect(compilePlotFn("sin(x) + bad(x)")).toMatchObject({ unsupported: true, isDefaultParabola: false, label: "y=sin(x) + bad(x)" });
  });

  it("waits for a live pen gesture before committing recognized speech", async () => {
    const turn = new VoiceTurn();
    let settled = false;
    const promise = turn.segment(new Blob(["voice"]), performance.now(), { modelId: "", pace: "quick" }, [],
      async () => ({ text: "继续" } as never), () => true).then(value => { settled = true; return value; });
    turn.gesture(true);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(settled).toBe(false);
    turn.gesture(false);
    expect(await promise).toBe("继续");
  });
});

describe("ink whiteboard anchoring, erase, and placement", () => {
  it("renders add strokes anchored to an arrow even when no prior sketch exists", () => {
    const base = normalizeVoiceFolioPayload({
      kind: "whiteboard",
      title: "箭头",
      ink: {
        steps: [
          { id: "a", op: "write", text: "起点", color: "ink" },
          { id: "b", op: "write", text: "终点", color: "ink" },
          { op: "arrow", from: "a", to: "b", color: "red" }
        ]
      }
    }).folio!;

    const incoming = normalizeVoiceFolioPayload({
      mode: "update",
      kind: "whiteboard",
      title: "箭头",
      ink: {
        operation: "append",
        steps: [
          { id: "sun", op: "add", to: "step-3", side: "above", color: "red", strokes: sunStrokes }
        ]
      }
    });

    const merged = mergeUpdatedFolio(base, resolveFolioEdit(incoming.folio!, incoming.mode), "旁边画一个太阳");
    const scene = inkScene(drawingSteps(merged));

    expect(scene.groups).toHaveLength(4);
    const aBox = scene.groups[0].bounds!;
    const bBox = scene.groups[1].bounds!;
    // Sequential text nodes linked by an arrow now naturally flow left-to-right!
    expect(bBox.x).toBeGreaterThan(aBox.x + aBox.w);
    expect(scene.groups[2].bounds).toBeDefined();
    expect(scene.groups[3].marks.length).toBeGreaterThanOrEqual(sunStrokes.length);
    const sunBox = scene.groups[3].bounds!;
    expect(sunBox.y + sunBox.h).toBeLessThan(aBox.y);
  });

  it("does not hijack add(to: arrow, side: right) into an erased sketch or leave a ghost hole", () => {
    const base = normalizeVoiceFolioPayload({
      kind: "whiteboard",
      title: "箭头与太阳",
      ink: {
        steps: [
          { id: "a", op: "write", text: "起点", color: "ink" },
          { id: "b", op: "write", text: "终点", color: "ink" },
          { id: "arw", op: "arrow", from: "a", to: "b", color: "red" },
          { id: "sunk", op: "sketch", strokes: sunStrokes.map(s => ({ ...s, points: s.points.map(n => Math.min(100, n)) })) }
        ]
      }
    }).folio!;

    const incoming = normalizeVoiceFolioPayload({
      mode: "update",
      kind: "whiteboard",
      title: "箭头与太阳",
      ink: {
        operation: "append",
        steps: [
          { id: "sunk", op: "erase", to: "sunk" },
          { id: "sun2", op: "add", to: "arw", side: "right", color: "red", strokes: sunStrokes }
        ]
      }
    });

    const merged = mergeUpdatedFolio(base, resolveFolioEdit(incoming.folio!, incoming.mode), "你要画在之前的旁边而不是下边");
    const scene = inkScene(drawingSteps(merged));

    const aBox = scene.groups[0].bounds!;
    const bBox = scene.groups[1].bounds!;
    const arwBox = scene.groups[2].bounds!;
    const erasedSketch = scene.groups[3];
    const sun2Group = scene.groups[5];

    expect(erasedSketch.marks).toHaveLength(0);
    expect(erasedSketch.bounds).toBeUndefined();
    expect(sun2Group.marks.length).toBeGreaterThanOrEqual(sunStrokes.length);
    expect(sun2Group.bounds).toBeDefined();

    // Sun should sit cleanly to the right of the arrow & text, vertically aligned with them (not below).
    const sunBox = sun2Group.bounds!;
    expect(sunBox.x).toBeGreaterThan(Math.max(aBox.x + aBox.w, bBox.x + bBox.w, arwBox.x + arwBox.w));
    expect(sunBox.y).toBeLessThan(bBox.y + bBox.h);
    expect(sunBox.y + sunBox.h).toBeGreaterThan(aBox.y);
    // Erased 398x398 sketch must not inflate canvas height.
    expect(scene.height).toBeLessThan(300);

    // inkContext should omit erased/empty steps and report rendered boxes + stroke colors.
    const ctx = JSON.parse(inkContext(merged)!);
    expect(ctx.steps.map((s: { id: string }) => s.id)).toEqual(["a", "b", "arw", "sun2"]);
    expect(ctx.steps[3].box).toEqual([
      Math.round(sunBox.x),
      Math.round(sunBox.y),
      Math.round(sunBox.w),
      Math.round(sunBox.h)
    ]);
    expect(ctx.steps[3].strokes[0].color).toBe("red");
  });

  it("supports directional placement (left, right, above, below) for anchored sketches without overlap", () => {
    const base = normalizeVoiceFolioPayload({
      kind: "whiteboard",
      title: "四向定位",
      ink: {
        steps: [
          { id: "center", op: "box", text: "核心" },
          { id: "leftSun", op: "sketch", to: "center", side: "left", strokes: sunStrokes.map(s => ({ ...s, points: s.points.map(n => Math.min(100, n)) })) },
          { id: "rightSun", op: "sketch", to: "center", side: "right", strokes: sunStrokes.map(s => ({ ...s, points: s.points.map(n => Math.min(100, n)) })) }
        ]
      }
    }).folio!;

    const scene = inkScene(drawingSteps(base));
    const center = scene.groups[0].bounds!;
    const leftSun = scene.groups[1].bounds!;
    const rightSun = scene.groups[2].bounds!;

    expect(leftSun.x + leftSun.w).toBeLessThan(center.x);
    expect(rightSun.x).toBeGreaterThan(center.x + center.w);
  });

  it("preserves sketch-to-sketch part attachment and supports transform/erase fallback by stroke name", () => {
    const base = normalizeVoiceFolioPayload({
      kind: "whiteboard",
      title: "桌面",
      ink: {
        steps: [
          {
            id: "scene",
            op: "sketch",
            strokes: [
              { kind: "rect", id: "cup", name: "杯子", points: [20, 40, 40, 70] },
              { kind: "line", id: "handle", name: "杯子", points: [40, 48, 46, 60] }
            ]
          }
        ]
      }
    }).folio!;

    const added = normalizeVoiceFolioPayload({
      mode: "update",
      kind: "whiteboard",
      title: "桌面",
      ink: {
        operation: "append",
        steps: [
          {
            id: "spoon",
            op: "add",
            to: "cup",
            side: "right",
            strokes: [{ kind: "line", id: "spoon", name: "勺子", points: [50, 45, 55, 70] }]
          }
        ]
      }
    });

    const merged = mergeUpdatedFolio(base, resolveFolioEdit(added.folio!, added.mode), "在杯子右边画个勺子");
    expect(merged.ink?.steps[1]).toMatchObject({ op: "add", to: "scene", side: "right" });

    // Transform by shared stroke name "杯子" should shift both cup and handle.
    const moved = resolveInkEdits([
      ...drawingSteps(merged),
      { id: "mv", op: "transform", to: "杯子", dx: 10, dy: 0 }
    ]);
    expect(moved[0].strokes?.[0].points).toEqual([30, 40, 50, 70]);
    expect(moved[0].strokes?.[1].points).toEqual([50, 48, 56, 60]);
  });

  it("generates Rough.js double-stroke shapes, hachure fills, perfect-freehand ribbons, and serves Excalifont + Xiaolai SC", () => {
    const rectD = strokePath({ kind: "rect", points: [10, 20, 60, 70] });
    // Single continuous organic rectangle subpath (4 organic C sides, deterministic across calls) so stroke-dashoffset tracks the pen tip.
    expect(rectD.split(/ (?=M)/)).toHaveLength(1);
    expect(rectD.match(/\bC/g)?.length).toBeGreaterThanOrEqual(4);
    expect(strokePath({ kind: "rect", points: [10, 20, 60, 70] })).toBe(rectD);

    const worldBox = roughWorldBox(20, 30, 140, 60, 42);
    expect(worldBox.hachure?.length).toBeGreaterThan(50);
    // Clean single continuous organic outline + continuous zig-zag hachure (never restarts dash per side)
    expect(worldBox.outline.split(/ (?=M)/)).toHaveLength(1);
    expect(worldBox.outline.match(/\bC/g)?.length).toBeGreaterThanOrEqual(4);
    expect(worldBox.hachure?.split(/ (?=M)/)).toHaveLength(1);

    const ribbon = freehandRibbonPath([{ x: 0, y: 0 }, { x: 25, y: 12 }, { x: 60, y: 40 }], 4);
    expect(ribbon.startsWith("M ")).toBe(true);
    expect(ribbon.endsWith(" Z")).toBe(true);

    expect(INK_FONT_FAMILY).toContain("Excalifont");
    expect(INK_FONT_FAMILY).toContain("Xiaolai SC");
    expect(letter("A").advance).toBeLessThan(letter("画").advance);

    const cssAsset = resolveInkFontAsset(process.cwd(), "fonts.css");
    expect(cssAsset?.mime).toContain("text/css");
    expect(String(cssAsset?.body)).toContain('font-family: "Excalifont"');
    expect(String(cssAsset?.body)).toContain('font-family:"Xiaolai SC"');
    const excaliWoff2 = resolveInkFontAsset(process.cwd(), "Excalifont-Regular.woff2");
    expect(excaliWoff2?.mime).toBe("font/woff2");
    expect((excaliWoff2?.body as Buffer).byteLength).toBeGreaterThan(30_000);
  });

  it("supports group zones, callout leader notes, obstacle-avoiding arrows, and general math function plotting", () => {
    const fnSin = compilePlotFn("2sin(x)");
    expect(fnSin.isDefaultParabola).toBe(false);
    expect(fnSin.evalAt(Math.PI / 2)).toBeCloseTo(2, 4);
    expect(fnSin.derivativeAt(0)).toBeCloseTo(2, 2);

    const page = normalizeVoiceFolioPayload({
      kind: "whiteboard",
      title: "架构与函数",
      ink: {
        steps: [
          { id: "n1", op: "box", text: "入口" },
          { id: "n2", op: "box", text: "中间层", to: "n1", side: "right" },
          { id: "n3", op: "box", text: "存储", to: "n2", side: "right" },
          { id: "bypass", op: "arrow", from: "n1", to: "n3", label: "直连" },
          { id: "zone", op: "group", members: ["n1", "n2"], label: "接入域" },
          { id: "note", op: "callout", to: "n3", text: "持久化" },
          { id: "curve", op: "plot", fn: "1/x", tangentAt: 1 }
        ]
      }
    }).folio!;

    const scene = inkScene(drawingSteps(page));
    const n1 = scene.groups[0].bounds!;
    const n2 = scene.groups[1].bounds!;
    const n3 = scene.groups[2].bounds!;
    const bypass = scene.groups[3].bounds!;
    const zone = scene.groups[4].bounds!;
    const note = scene.groups[5];
    const plot = scene.groups[6];

    expect(n2.x).toBeGreaterThan(n1.x + n1.w);
    expect(n3.x).toBeGreaterThan(n2.x + n2.w);
    // Bypass arrow detours smoothly above or below n2 instead of cutting flat through n2's center.
    expect(bypass.h).toBeGreaterThan(30);
    // Group box encloses both n1 and n2.
    expect(zone.x).toBeLessThan(n1.x);
    expect(zone.x + zone.w).toBeGreaterThan(n2.x + n2.w);
    expect(note.marks.length).toBeGreaterThan(2);
    // 1/x plot splits across x=0 discontinuity without NaN paths.
    expect(plot.marks.length).toBeGreaterThan(4);
    for (const m of plot.marks) {
      if (m.path) expect(m.path).not.toContain("NaN");
    }
  });

  it("streams live preview deltas for mode=update / operation=append whiteboard edits", () => {
    const emitted: VoiceFolio[] = [];
    const feed = createFolioPreviewStream((folio) => emitted.push(folio));
    const partialJson = `{"kind":"whiteboard","mode":"update","ink":{"operation":"append","steps":[{"id":"c1","op":"circle","to":"a"},{"id":"s2","op":"add","to":"a","side":"right","strokes":[{"kind":"oval","points":[10,10,40,40]},{"kind":"line","points":[50,50`;
    feed({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "folio_present", arguments: partialJson } }] } }]
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].kind).toBe("whiteboard");
    expect(emitted[0].ink?.operation).toBe("append");
    expect(emitted[0].ink?.steps.map(s => s.id)).toEqual(["c1", "s2"]);
    expect(emitted[0].ink?.steps[1].strokes).toHaveLength(1);
  });

  it("classifies user red-pen point, circle, and arrow co-drawing gestures and serializes userMarks into inkContext", () => {
    const folio = normalizeVoiceFolioPayload({
      kind: "whiteboard",
      title: "共绘测试",
      ink: {
        steps: [
          { id: "leftNode", op: "box", text: "网关" },
          { id: "rightNode", op: "box", text: "缓存", to: "leftNode", side: "right" }
        ]
      }
    }).folio!;
    const steps = drawingSteps(folio);
    const targets = collectHitTargets(steps);
    const leftBox = targets.find(t => t.id === "leftNode")!.box;
    const rightBox = targets.find(t => t.id === "rightNode")!.box;

    // 1. Tap on leftNode
    const tap = classifyUserGesture(
      [{ x: leftBox.x + leftBox.w / 2, y: leftBox.y + leftBox.h / 2 }],
      targets
    )!;
    expect(tap.gesture).toBe("point");
    expect(tap.targetIds).toEqual(["leftNode"]);

    // 2. Closed loop circling rightNode
    const cx = rightBox.x + rightBox.w / 2, cy = rightBox.y + rightBox.h / 2;
    const rx = rightBox.w / 2 + 12, ry = rightBox.h / 2 + 12;
    const loopPts = Array.from({ length: 17 }, (_, i) => ({
      x: cx + Math.cos((i / 16) * Math.PI * 2) * rx,
      y: cy + Math.sin((i / 16) * Math.PI * 2) * ry
    }));
    const circle = classifyUserGesture(loopPts, targets)!;
    expect(circle.gesture).toBe("circle");
    expect(circle.targetIds).toContain("rightNode");

    // 3. Directional arrow from leftNode into blank space at (420, 260)
    const dragPts = [
      { x: leftBox.x + leftBox.w / 2, y: leftBox.y + leftBox.h / 2 },
      { x: 240, y: 180 },
      { x: 420, y: 260 }
    ];
    const arrow = classifyUserGesture(dragPts, targets)!;
    expect(arrow.gesture).toBe("arrow");
    expect(arrow.fromId).toBe("leftNode");
    expect(arrow.at).toEqual([420, 260]);

    const ctx = JSON.parse(inkContext(folio, [{ ...arrow, id: "u1" }])!);
    expect(ctx.userMarks).toEqual([
      {
        gesture: "arrow",
        targetIds: ["leftNode"],
        fromId: "leftNode",
        fromAt: arrow.fromAt,
        at: [420, 260]
      }
    ]);
  });
});

describe("Items 1-4 & Versions 4.0-7.0: streaming paths, smooth curves, unified object identity, stroke-by-stroke Hanzi, and export parity", () => {
  it("parses relative commands and elliptical arcs into safe cubic Beziers and streams partial single long paths", () => {
    const parsed = parseInkPath("M10 50 a25 25 0 1 1 50 0 l10 15 h10 v-5 z");
    expect(parsed).toBeDefined();
    const formatted = serializeInkPath(parsed!);
    expect(formatted).toContain("C");
    expect(formatted).toContain("Z");

    // Hostile SVG/script/URL payloads are strictly rejected
    expect(parseInkPath("<script>alert(1)</script>")).toBeUndefined();
    expect(parseInkPath("M0 0 url(https://evil.test)")).toBeUndefined();
    expect(parseInkPath("M0 0 javascript:alert(1)")).toBeUndefined();

    // Streaming prefix recovers all completed segments of a single long path mid-token
    const prefix = parseInkPathPrefix("M10 10 C20 5 40 5 50 20 C60 35 80 35 9");
    expect(prefix).toBeDefined();
    const prefixStr = serializeInkPath(prefix!);
    expect(prefixStr).toContain("M10 10 C20 5 40 5 50 20");
    expect(prefixStr).not.toContain("90");

    // Live preview stream delivers progressive single-stroke growth immediately
    const emitted: VoiceFolio[] = [];
    const feed = createFolioPreviewStream((f) => emitted.push(f));
    feed({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "folio_present", arguments: `{"kind":"whiteboard","title":"长曲线","ink":{"steps":[{"id":"s1","op":"sketch","strokes":[{"kind":"path","path":"M5 50 C20 10 40 10 50 50 C60 90 80` } }] } }]
    });
    expect(emitted.length).toBe(1);
    expect(emitted[0].ink?.steps[0].strokes?.[0].path).toContain("C20 10 40 10 50 50");
  });

  it("generates continuous adaptive cubic Bezier curves for sin(x) and centripetal Catmull-Rom splines", () => {
    const spline = catmullRomToCubicPath([
      { x: 0, y: 0 },
      { x: 30, y: 40 },
      { x: 70, y: 10 },
      { x: 110, y: 50 }
    ]);
    expect(spline).toContain("C");
    expect(spline).not.toContain("NaN");

    const fn = compilePlotFn("sin(x)");
    expect(fn.unsupported).toBeFalsy();
    const xMin = -Math.PI * 2;
    const xMax = Math.PI * 2;
    const mapX = (x: number) => ((x - xMin) / (xMax - xMin)) * 320;
    const mapY = (y: number) => 100 - (y / 1.5) * 90;
    const curves = plotCurvePaths(fn, xMin, xMax, mapX, mapY, 2.5);
    expect(curves.length).toBeGreaterThanOrEqual(1);
    // Curves must be true continuous cubic Beziers, never dense L polylines
    expect(curves[0]).toContain("C");
    expect(curves[0]).not.toMatch(/ L\d/);
  });

  it("applies in-place object edits across arrows, boxes, plots, and rotated ovals while preserving connections and same sheet", () => {
    const base = normalizeVoiceFolioPayload({
      kind: "whiteboard",
      title: "统一对象编辑",
      ink: {
        steps: [
          { id: "src", op: "box", text: "输入" },
          { id: "dst", op: "box", text: "输出", to: "src", side: "right" },
          { id: "arr", op: "arrow", from: "src", to: "dst", label: "传输" },
          { id: "orb", op: "sketch", strokes: [{ kind: "oval", id: "ball", points: [20, 20, 60, 60] }] },
          { id: "wave", op: "plot", fn: "sin(x)" }
        ]
      }
    }).folio!;

    // Even if model accidentally sends mode="push" while referencing existing IDs, resolveFolioEdit keeps it on the SAME sheet!
    const editRaw = normalizeVoiceFolioPayload({
      kind: "whiteboard",
      mode: "push",
      title: "修改原对象",
      ink: {
        steps: [
          { id: "t1", op: "transform", to: "arr", scale: 1.5, color: "red" },
          { id: "t2", op: "transform", to: "src", dx: -30 },
          { id: "t3", op: "transform", to: "ball", angle: 30 },
          { id: "t4", op: "transform", to: "wave", fn: "cos(x)" }
        ]
      }
    }).folio!;
    const resolvedFolio = resolveFolioEdit(editRaw, "push", existingInkIds(base));
    expect(resolvedFolio.ink?.operation).toBe("append");

    const merged = mergeUpdatedFolio(base, resolvedFolio);
    const resolved = resolveInkEdits(drawingSteps(merged));
    expect(resolved[0].dx).toBe(-30);
    expect(resolved[2]).toMatchObject({ from: "src", to: "dst", scale: 1.5, color: "red" });
    // Rotated oval converts to smooth cubic Bezier path, never a 31-point polyline
    expect(resolved[3].strokes?.[0].kind).toBe("path");
    expect(resolved[3].strokes?.[0].path).toContain("C");
    expect(resolved[4].fn).toBe("cos(x)");

    const scene = inkScene(drawingSteps(merged));
    expect(scene.groups[2].marks.some(m => m.color === "red")).toBe(true);
  });

  it("honors relative placement for plots and sketches and never misreads negated direction text", () => {
    expect(requestedSide("画在旁边而不是下边")).toBe("beside");
    expect(requestedSide("不要放下面，放在左边")).toBe("left");

    const page = normalizeVoiceFolioPayload({
      kind: "whiteboard",
      title: "并排布局",
      ink: {
        steps: [
          { id: "box1", op: "box", text: "左侧主题" },
          { id: "plt", op: "plot", fn: "sin(x)", to: "box1", side: "beside" }
        ]
      }
    }).folio!;
    const scene = inkScene(drawingSteps(page));
    const box1 = scene.groups[0].bounds!;
    const plt = scene.groups[1].bounds!;
    // Plot placed 'beside' box1 MUST sit horizontally beside it, never dumped underneath
    expect(plt.x).toBeGreaterThan(box1.x + box1.w);
    expect(plt.y).toBeLessThan(box1.y + box1.h + 40);
  });

  it("writes English, math symbols, and registered Hanzi stroke-by-stroke and exports screen-identical SVG materials", async () => {
    registerHanGlyphs({
      "笔": {
        medians: [
          [[200, 820], [180, 620], [150, 480]],
          [[220, 720], [450, 720]],
          [[520, 200], [520, 800]]
        ]
      }
    });
    expect(hasStrokeData("A")).toBe(true);
    expect(hasStrokeData("²")).toBe(true);
    expect(hasStrokeData("π")).toBe(true);
    expect(hasStrokeData("笔")).toBe(true);
    expect(letter("笔").strokes?.length).toBe(3);
    expect(letter("∫").strokes?.length).toBeGreaterThan(0);
    // Missing character cleanly returns undefined strokes (fallback font reveal) with non-zero advance
    expect(letter("龘").strokes).toBeUndefined();
    expect(letter("龘").advance).toBeGreaterThan(10);

    const material = { paper: "board" as const, pen: "chalk" as const, color: "auto" as const, pressure: 1.2, grain: 35 };
    const palette = resolveInkMaterialPalette(material);
    const page = normalizeVoiceFolioPayload({
      kind: "whiteboard",
      title: "黑板导出一致",
      ink: {
        steps: [
          { id: "t1", op: "write", text: "sin(x)", color: "blue" },
          { id: "p1", op: "plot", fn: "sin(x)", to: "t1", side: "below" }
        ]
      }
    }).folio!;
    const svgFile = await exportInkSvg(page, material);
    const svgText = await svgFile.text();
    expect(svgText).toContain(palette.paperBg);
    expect(svgText).toContain(palette.colors.blue);
    expect(svgText).toContain("<svg");
  });

  it("keeps uniform sketch square scale after rotation and supports live drawing speed & speech wrap alignment", () => {
    const base = inkScene([
      {
        id: "frame",
        op: "sketch",
        viewBox: [200, 200],
        strokes: [{ kind: "rect", points: [20, 20, 180, 180], id: "box" }]
      }
    ]);
    const rotated = inkScene([
      {
        id: "frame",
        op: "sketch",
        viewBox: [200, 200],
        angle: 30,
        strokes: [{ kind: "rect", points: [20, 20, 180, 180], id: "box" }]
      }
    ]);
    expect(rotated.squares.get("frame")?.w).toBeCloseTo(base.squares.get("frame")!.w, 4);

    expect(clampInkSpeed(0.1)).toBe(0.5);
    expect(clampInkSpeed(9)).toBe(3);
    expect(formatInkSpeed(1)).toBe("1x");
    expect(formatInkSpeed(1.5)).toBe("1.5x");
    expect(inkCatchUp("natural", 120, true)).toBeLessThan(inkCatchUp("natural", 120, false));
    expect(composedSpeechAlign(1.0, 20_000, 4_000)).toBeCloseTo(0.35, 3);
    expect(composedSpeechAlign(1.0, 2_000, 5_000)).toBe(1.0);
  });

  it("accepts framed coordinates on unframed sketch appends and deduplicates identical-path add refinements", () => {
    // 1. Model appends furniture to apt(620x510) using op:"sketch" without repeating viewBox
    const appended = normalizeInk({
      operation: "append",
      steps: [
        {
          id: "furniture",
          op: "sketch",
          to: "apt",
          strokes: [
            ["M78 88 H190 V180 H78 Z", 1.2, 1, null, "#6F8585", "kitchen"],
            ["M458 270 H535 V330 H458", 1.1, 1, null, "#52676A", "study"]
          ]
        }
      ]
    });
    expect(appended?.steps[0]?.strokes).toHaveLength(2);

    const baseFrame = normalizeInk({
      operation: "replace",
      steps: [
        {
          id: "apt",
          op: "sketch",
          viewBox: [620, 510],
          strokes: [["M60 70 H560 V450 H60 Z", 1.8, 1, null, "#303A3D", "walls"]]
        }
      ]
    })!.steps;

    // Coerced to op:"add" inside apt frame
    const resolvedAppend = resolveInkEdits([...baseFrame, ...appended!.steps]);
    expect(resolvedAppend[1]?.op).toBe("add");
    expect(resolvedAppend[1]?.to).toBe("apt");

    // 2. Model refines the exact same red flow paths via op:"add" instead of op:"transform"
    const route1 = normalizeInk({
      operation: "append",
      steps: [
        {
          id: "routes",
          op: "add",
          to: "apt",
          color: "#DC2434",
          strokes: [
            ["M285 57 L285 123 L311 281", 3.1, 0.97, null, "#DC2434", "mainflow"],
            ["M286 145 Q303 137 325 139", 2.1, 1, null, "#DC2434", "livingflow"]
          ]
        }
      ]
    })!.steps;
    const route2 = normalizeInk({
      operation: "append",
      steps: [
        {
          id: "routes",
          op: "add",
          to: "apt",
          color: "#C92132",
          strokes: [
            ["M285 57 L285 123 L311 281", 2.35, 0.82, [0.1, 0.8, 0.2], "#C92132", "mainflow"],
            ["M286 145 Q303 137 325 139", 1.7, 0.86, [0.1, 1, 0.25], "#C92132", "livingflow"]
          ]
        }
      ]
    })!.steps;

    const deduped = resolveInkEdits([...baseFrame, ...route1, ...route2]);
    // Style updated in place on route1; duplicate route2 hidden so pen never traces it twice
    expect(deduped[1]?.strokes?.[0]?.width).toBe(2.35);
    expect(deduped[1]?.strokes?.[0]?.color).toBe("#C92132");
    expect(deduped[2]?.hidden).toBe(true);
    expect(deduped[2]?.strokes).toHaveLength(0);

    // Fill + outline on the same closed path are NOT deduplicated
    const fillAndOutline = resolveInkEdits([
      ...baseFrame,
      ...normalizeInk({
        operation: "append",
        steps: [
          { id: "f1", op: "add", to: "apt", strokes: [["M100 100 H200 V200 H100 Z", 0, 0.5, null, "#E8853A", "pad"]] },
          { id: "o1", op: "add", to: "apt", strokes: [["M100 100 H200 V200 H100 Z", 1.6, 1, null, "#303A3D", "pad"]] }
        ]
      })!.steps
    ]);
    expect(fillAndOutline[1]?.hidden).toBeUndefined();
    expect(fillAndOutline[2]?.hidden).toBeUndefined();
  });

  it("uses neutral dark canvas for plain paper, provides Humanistic Tech light/dark palettes, and keeps chromatic colors & fills true in dark mode", () => {
    const plainMaterial = { paper: "plain", pen: "fountain", color: "auto", pressure: 1, grain: 8 } as const;
    const darkPalette = resolveInkMaterialPalette(plainMaterial, true);
    const lightPalette = resolveInkMaterialPalette(plainMaterial, false);
    // Neutral black canvas (R === G === B, zero blue cast)
    expect(darkPalette.paperBg).toBe("#141414");
    // Semantic black ink flips to light; chromatic pens stay identical
    expect(darkPalette.colors.ink).toBe("#f0f0f0");
    expect(darkPalette.colors.red).toBe(lightPalette.colors.red);
    expect(darkPalette.colors.blue).toBe(lightPalette.colors.blue);
    expect(darkPalette.colors.green).toBe(lightPalette.colors.green);

    // Default Humanistic Tech preset provides clean warm stone paper (no dot grid) + curated ink colors
    const humanistLight = resolveInkMaterialPalette(undefined, false);
    const humanistDark = resolveInkMaterialPalette(undefined, true);
    expect(humanistLight.paperBg).toBe("#f4f2ec");
    expect(humanistLight.paperPattern).toBe("none");
    expect(humanistLight.colors.ink).toBe("#1d2731");
    expect(humanistLight.colors.blue).toBe("#235b7c");
    expect(humanistLight.colors.amber).toBe("#c65d2e");
    expect(humanistDark.paperBg).toBe("#171a1e");
    expect(humanistDark.colors.ink).toBe("#ece7de");

    // Explicit hex strokes: black/charcoal lines lift to neutral white/light-grey
    expect(screenPigment("#000000", true)).toBe("rgb(242, 242, 242)");
    expect(screenPigment("#303A3D", true)).toMatch(/^rgb\((\d+), \1, \1\)$/);
    // Explicit chromatic strokes stay 100% unchanged
    expect(screenPigment("#DC2434", true)).toBe("#DC2434");
    expect(screenPigment("#1B3557", true)).toBe("#1B3557");
    expect(screenPigment("#26734D", true)).toBe("#26734D");
    // Dark fills and outlines over painted illustrations stay unchanged
    expect(screenPigment("#191C22", true, { fill: true })).toBe("#191C22");
    expect(screenPigment("#1E1A17", true, { preserveDarkInk: true })).toBe("#1E1A17");
  });
});
