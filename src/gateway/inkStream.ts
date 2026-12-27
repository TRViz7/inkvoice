import { assertCompleteInk, inkArtDirection, inkStyles, normalizeInk, type VoiceInk } from '../shared/voiceInk.js';
import type { SubmitSessionMessageInput } from '../shared/types.js';
import { needsSketchAgent, type InkMap } from './inkMap.js';

// Keep edits, references, research and explicit draft reviews on the tool path.
export function wantsLiveDrawing(input: SubmitSessionMessageInput) {
  if (needsSketchAgent(input)) return false;
  const text = input.message.trim();
  if (input.inkContext) {
    try {
      const ctx = JSON.parse(input.inkContext);
      if (ctx.selectedIds?.length || ctx.userMarks?.length || ctx.hand?.length) return false;
    } catch { return false; }
  }
  if (input.references?.length || /\/api\/uploads\/|https?:|参考|照着|临摹|旁边|上面|下面|左边|右边|继续|补画|添加|改成|重画|上一|刚才|这张|这幅|原图|画布上|草稿审核|审稿|确认后|先别|不要画|代码|搜索|调研|\b(?:review|edit|beside|reference|existing|search|code|previous|above|below|next to)\b/iu.test(text)) return false;
  return /^(?:(?:请|帮我|给我|你|现在|再|直接|在白板上|用.{1,12}风格)[，,\s]*){0,6}(?:画(?:一|个|幅|张|出|下)|绘制|速写|创作一幅)|^(?:please\s+)?(?:draw|sketch|paint|illustrate)\b/iu.test(text);
}

export const liveDrawingPrompt = `Live whiteboard drawing. ${inkArtDirection}
This response only: output the drawing as plain newline-delimited JSON records, no markdown, tools or narration. The gateway presents your output and returns a review.
First line: INK/1 followed by a space and [style,width,height] where style is one of ${inkStyles.join(', ')}, dimensions are the local viewBox (40..2048; prefer 320..640 on the long side for a detailed illustration, origin top left, y down). Next line: first stroke. One stroke per line: ["M...",width,opacity,pressureProfile,color,id,clip,brush]. Omit trailing defaults, null skips an option. Real SVG paths, width 0.1..16 or 0 for filled silhouettes, opacity 0..1, pressureProfile 2-12 numbers 0..1, #RRGGBB, optional closed clip path. Reuse part IDs. Full stroke objects with kind and path or points, brush, layer, pressureProfile, duration, pauseAfter etc are also valid. First sketch ID is sheet. For a new group write an op:add step with id, to:"sheet", strokes:[] and optional color then continue stroke lines. Other complete Ink steps like write with to and at are valid. Up to 48 steps, 96 strokes per step. Finish with a line containing only {"title":"your title"}.`;

type Step = Record<string, unknown> & { strokes?: unknown[] };

export function liveInkTiming(turnId: string, startedAt: string, runtime: 'agy' | 'codex' | 'claude') {
  const start = Date.parse(startedAt);
  const marks: Record<string, number> = {};
  return (stage: 'submitted' | 'output' | 'preview' | 'sealed' | 'recovery' | 'native' | 'end') => {
    if (marks[stage] != null) return;
    marks[stage] = Date.now() - start;
    if (stage === 'preview' || stage === 'end') {
      console.info('[voice-latency] ink-generation', JSON.stringify({ turnId, runtime, stage, elapsedMs: marks }));
    }
  };
}

// CLI streams may split a record across chunks or coalesce several records.
// Only complete records enter the preview. An explicit trailer seals the drawing.
export class InkStream {
  private buffer = '';
  private size = 0;
  private state: 'start' | 'drawing' | 'prose' | 'sealed' = 'start';
  private style?: VoiceInk['style'];
  private title = '';
  private steps: Step[] = [];
  private error?: Error;
  private lastPreview = -Infinity;
  private fenced = false;
  private mapping = false;
  takeaway = '';

  constructor(private readonly preview: (input: Record<string, unknown>) => void, private readonly map?: InkMap) {}

  private payload() {
    const append = this.mapping && this.map?.append;
    return { kind: 'whiteboard', mode: append ? 'update' : 'push', title: this.title,
      ink: { operation: append ? 'append' : 'replace', style: this.style, steps: this.steps.slice() } };
  }

  feed(chunk: string): string {
    if (this.state === 'prose') return chunk;
    if (this.error) return '';
    this.size += chunk.length;
    this.buffer += chunk;
    if (this.state === 'start') {
      let head = this.buffer.trimStart();
      if ('```'.startsWith(head) && head && this.size < 128) return '';
      if (head.startsWith('```')) {
        const end = head.indexOf('\n');
        if (end < 0 && this.size < 128) return '';
        head = head.slice(end + 1).trimStart();
        this.fenced = true;
      }
      if ('INK/1'.startsWith(head) && head.length < 5 && this.size < 128) return '';
      if (!head.startsWith('INK/1')) {
        this.state = 'prose';
        return this.buffer;
      }
      this.buffer = head.slice(5);
      this.state = 'drawing';
    }
    try {
      if (this.size > 512 * 1024) throw new Error('Ink stream too large');
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop()!;
      let changed = false;
      for (const line of lines) {
        if (!line.trim() || (this.fenced && this.state === 'sealed' && line.trim() === '```')) continue;
        this.record(JSON.parse(line));
        changed = true;
      }
      // Send the first mark immediately. Later snapshots subsume any skipped
      // records, and the sealed snapshot always flushes the complete drawing.
      const now = performance.now();
      const visible = this.mapping ? this.steps.length : this.steps[0]?.strokes?.length && this.steps.at(-1)?.strokes?.length !== 0;
      if (changed && visible && (now - this.lastPreview >= (this.mapping ? 16 : 40) || this.state === 'sealed')) {
        const input = this.payload();
        assertCompleteInk(input.ink, normalizeInk(input.ink));
        this.preview(input);
        this.lastPreview = now;
      }
    } catch (error) {
      this.error = error instanceof Error ? error : new Error('Invalid Ink stream');
    }
    return '';
  }

  private record(value: unknown) {
    if (this.state === 'sealed') throw new Error('Unexpected data after drawing');
    if (!this.style) {
      if (this.map && Array.isArray(value) && value[0] === 'map') {
        this.map.start(value);
        this.mapping = true;
        this.style = 'sketch';
        return;
      }
      if (!Array.isArray(value) || value.length !== 3 || !inkStyles.includes(value[0])) throw new Error('Invalid Ink header');
      this.style = value[0];
      this.steps.push({ op: 'sketch', id: 'sheet', viewBox: value.slice(1), strokes: [] });
      return;
    }
    if (!value || typeof value !== 'object') throw new Error('Invalid Ink record');
    if (this.mapping && this.map && Array.isArray(value)) {
      if (this.steps.length >= 48) throw new Error('Map too large');
      this.steps.push(this.map.step(value));
    } else if ('title' in value && typeof value.title === 'string' && !('op' in value)) {
      this.title = value.title;
      if (this.map && 'say' in value && typeof value.say === 'string') this.takeaway = value.say.trim().slice(0, 180);
      this.state = 'sealed';
    } else if (this.mapping) {
      throw new Error('Expected map record');
    } else if ('op' in value) {
      this.steps.push(value as Step);
    } else {
      const step = this.steps.at(-1)!;
      if (step.op !== 'add' && step.op !== 'sketch') throw new Error('Missing stroke group');
      if (step.strokes?.length === 96) {
        this.steps.push({ op: 'add', to: step.op === 'sketch' ? step.id : step.to, color: step.color, strokes: [value] });
      } else (step.strokes ??= []).push(value);
    }
  }

  finish() {
    if (this.state === 'prose' || this.state === 'start') return null;
    this.feed('\n');
    if (this.error) throw this.error;
    if (this.state !== 'sealed') throw new Error('Incomplete Ink stream');
    const input = this.payload();
    assertCompleteInk(input.ink, normalizeInk(input.ink));
    return input;
  }
}
