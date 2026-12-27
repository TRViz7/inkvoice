import { strokeBounds } from './inkGeometry.js';
import { boardLabel, type SketchStroke, type VoiceInkStep } from './voiceInk.js';

export const MAX_INK_CONTEXT_CHARS = 1_000_000;
// The AGY voice runtime does not currently expose window metadata.
export const AGY_VOICE_WINDOW = 1_000_000;

// Geometry-heavy JSON is token dense. Budget roughly half a window at two
// characters/token, leaving room for the conversation, tools and generated ink.
export function inkContextBudget(contextWindow?: number | null) {
  return Math.min(MAX_INK_CONTEXT_CHARS, Math.max(1024, Math.floor(contextWindow || 512_000)));
}

export function referenceFrame(steps: VoiceInkStep[], target?: string) {
  if (!target) return;
  const child = steps.find(s => s.id === target && !s.hidden && (s.op === 'write' || s.op === 'add'));
  return steps.find(s => !s.hidden && s.op === 'sketch' && s.viewBox && s.strokes?.length &&
    (s.id === (child?.to ?? target) || s.strokes.some(stroke => stroke.id === target)));
}

export function designBounds(stroke: SketchStroke): [number, number, number, number] {
  // Normalized paths already store their bounds; avoid reparsing the whole board.
  if (stroke.path && stroke.points.length === 4) return stroke.points as [number, number, number, number];
  const {left, top, right, bottom} = strokeBounds([stroke]);
  return [left, top, right, bottom];
}

// A full-width header and two tall, aligned panels identify a complete app screen.
export function screenLayout(frame: VoiceInkStep) {
  if (!frame.viewBox || !frame.strokes) return;
  const [w, h] = frame.viewBox;
  const boxes = frame.strokes.map(designBounds);
  const panel = ([, y,, bottom]: number[]) => y > 0 && y < h * .25 && bottom > h * .85;
  const body = boxes.find(b => panel(b) && b[0] > w * .12 && b[0] < w * .45 && b[2] > w * .9);
  if (!body) return;
  const [left, top] = body;
  if (!boxes.some(b => panel(b) && Math.abs(b[1] - top) < h * .03 && b[0] < w * .1 && b[2] <= left && b[2] > left * .75) ||
      !boxes.some(([x,,x2,bottom]) => x < w * .1 && x2 > w * .9 && bottom <= top)) return;
  return {body, boxes};
}

const uiRequest = /界面|原型|页面|整页|线框|工作区目录|导航栏|布局|设计稿|(?:设置|登录|详情|首页|个人中心)页|\b(?:ui|screens?|wireframes?|mockups?|pages?|prototype)\b/iu;
const continuity = /沿用|照着|参照|参考|同款|同一套|同样|之前|原来|刚才|上次|上一[张幅个页]|上[张幅]|系列|保持.{0,8}(?:一致|风格)|\b(?:same|previous|match|consistent|reference|series)\b/iu;
const optOut = /(?:换|更换|改变|不同|全新|另[一种]).{0,5}(?:画风|风格|样式|布局)|(?:不要|不用|别).{0,6}(?:沿用|参考|照着|原来|之前)|从零(?:开始)?(?:画|设计)|\b(?:from scratch|(?:different|new) (?:style|layout))\b/iu;
const drawing = /画|补|继续|做|设计|生成|改|沿用|绘|\b(?:draw|make|create|add|design|continue|use)\b/iu;
const discussion = /^(?:为什么|为啥|解释)|不要画|别画|只(?:解释|讨论|聊|说)|怎么回事|什么原因|\b(?:explain|why|do not draw)\b/iu;

// A frame and its local labels are one reference, even when the label was
// added hundreds of operations after the frame itself.
export function needsDesign(message: string) {
  return !optOut.test(message) && !discussion.test(message) && drawing.test(message) &&
    (uiRequest.test(message) || /画风|风格|样式|那[张个幅]图|上一张|之前那张|这张图|原图|参考图|design|style/iu.test(message)) &&
    /原来|之前|上次|刚才|原图|那张|选中|同款|同一套|同样的风格|上一[幅张个页]|上张|沿用|(?:照着?|参照|参考|按照|按).{0,12}(?:原型|参考图|这张|那张|设计稿)|保持.{0,8}一致|\b(?:same|previous|earlier|match|reference|selected)\b/iu.test(message);
}

export function chooseDesign(steps: VoiceInkStep[], selected: string[], message: string) {
  if (!message || optOut.test(message) || discussion.test(message) || !drawing.test(message)) return;
  const ui = uiRequest.test(message) || /(?:补齐|补完|继续画|接着画).{0,8}(?:剩下|其他|其余|下一页)|(?:剩下|其他|其余).{0,8}(?:画完|补上|补齐)/u.test(message);
  const required = needsDesign(message);
  const follow = continuity.test(message) || required;
  if (!ui && !follow && !selected.length) return;
  if (!follow && !selected.length && /新建白板|新画布|新建画布|全新|从零|new (?:canvas|board)/iu.test(message)) return;
  const selectedFrames = new Set(selected.map(id => referenceFrame(steps, id)).filter(Boolean));
  if (selectedFrames.size > 1) return;
  const selectedFrame = selectedFrames.size === 1 ? [...selectedFrames][0] : undefined;
  const compact = (s: string) => s.toLowerCase().replace(/\s+/g, '');
  const query = compact(message);
  const named = message.match(/(?:照着?|参考|沿用|按(?:照)?|之前的?)\s*[“「《"]([^”」》"]+)[”」》"]|(?:照着?|参考|沿用|按(?:照)?|之前的?)\s*([a-z][\w-]{2,})\s*的?(?:原型|界面|风格|样式|设计稿)/iu);
  const name = compact(named?.[1] ?? named?.[2] ?? '');
  const latest = /上一[幅张个页]|上张|刚才|latest|last one/iu.test(message);
  const byFrame = new Map<string, string[]>();
  for (const s of steps) {
    if (s.hidden || s.op !== 'write' || !s.to || !s.at) continue;
    const labels = byFrame.get(s.to) ?? [];
    labels.push(boardLabel(s));
    byFrame.set(s.to, labels);
  }
  let best: { id: string; score: number; shell: boolean; family: string } | undefined;
  let tied = false;
  for (const frame of steps) {
    if (frame.hidden || frame.op !== 'sketch' || !frame.viewBox || !frame.strokes?.length) continue;
    const labels = byFrame.get(frame.id) ?? [];
    const terms = [...new Set([frame.id, boardLabel(frame), ...labels])];
    if (name && !selectedFrame && !terms.some(t => compact(t).includes(name))) continue;
    const overlap = terms.reduce((n, label) => {
      const text = compact(label);
      if (text.length >= 2 && query.includes(text)) return n + Math.min(12, text.length);
      return n + (label.match(/[a-z]{4,}/gi)?.some(word => query.includes(word.toLowerCase())) ? 5 : 0);
    }, 0);
    const layout = labels.length >= 2 && screenLayout(frame);
    const isUi = !!layout || labels.length >= 3 && /目录|工作区|画廊|对话|通知|登录|设置|导航|菜单|侧栏|搜索|首页|\b(?:menu|chat|workspace|settings|dashboard|files|search|home)\b/iu.test(labels.join(' '));
    const chosen = frame === selectedFrame;
    if (!chosen && !overlap && !(ui && isUi) && !(follow && !ui && (required || /画|风格|系列|\b(?:draw|style|series)\b/iu.test(message)))) continue;
    const rounded = frame.strokes.filter(s => /[QC]/i.test(s.path ?? '')).length;
    const score = chosen ? 10_000 : latest ? 1 : Math.min(50, overlap) * 10 + (layout ? 25 : 0) +
      (isUi ? 10 + Math.min(rounded, 8) + (/^(?:整页|原型)\s*\d/.test(labels[0]) ? 0 : 4) : 0);
    const family = isUi ? JSON.stringify([frame.viewBox, labels.slice(0, 3), frame.strokes.slice(0, 3).map(s => s.path ?? s.points)]) : frame.id;
    if (!best || score > best.score || latest && score === best.score) {
      tied = false;
      best = { id: frame.id, score, shell: !!layout && (ui || chosen || required), family };
    } else if (score === best.score && family !== best.family) {
      tied = true;
    }
  }
  if (tied) return;
  if (best) return { id: best.id, shell: best.shell };
}
