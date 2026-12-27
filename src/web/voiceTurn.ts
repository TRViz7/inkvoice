import type { ConversationMessage } from '../shared/types.js';
import { getInkVoiceApi, type InkVoiceSpeechApi } from './sdkApi.js';
import { speakableTextFromMessage } from './speechText.js';

export type TurnPace = 'quick' | 'natural' | 'thoughtful';
export type TurnPolicy = { modelId: string; pace: TurnPace };
const delays = {
  quick:      { end: 620, unsure: 1250, wait: 2600, fallback: 1150 },
  natural:    { end: 880, unsure: 3000, wait: 3600, fallback: 1900 },
  thoughtful: { end: 1500, unsure: 4500, wait: 4000, fallback: 2800 }
};

export type DraftMode = 'thinking' | 'listening' | 'explicit';
const handoff = /(?:你觉得呢|你怎么看|你觉得.{0,20}(?:怎么|如何|好不好|吗|呢)|你有什么建议|该怎么办|怎么(?:设计|做|实现|处理|改|办)(?:比较好)?|可以开始了|开始吧|就这样|说完了|可以回答了|你说吧|what do you think|go ahead|that's all|i'm done)[\s，。！？,.!?]*$/i;
export const draftDiscard = /^(?:算了[，,\s]*)?(?:刚才(?:说的|那段|这些)不算|取消草稿|清空草稿|不要发了|重新说|discard (?:the )?draft|start over)[\s，。！,.!]*$/i;
export const draftFinish = /^(?:就这样|开始吧|可以开始了|发出去吧|发送草稿|我说完了|go ahead|that's all|i'm done)[\s，。！,.!]*$/i;

export function draftDecision(text: string, mode?: DraftMode, verdict?: string): DraftMode | undefined {
  if (draftFinish.test(text) || handoff.test(text)) return;
  if (verdict === 'wait') return mode === 'explicit' ? mode : 'listening';
  if (mode && (/(?:你能不能|能否帮我|请你|你帮我|帮我(?:设计|画|写|实现|查|分析|总结|整理)|你认为|你建议|你觉得|请问|what do you|can you|please )/i.test(text) || /(?:[吗呢]|画出来|开始做吧|发出去|交给你了|你来回答)[?？。!！]*$/.test(text))) return;
  if (mode === 'explicit') return mode;
  if (verdict === 'end') return;
  if (verdict === 'thinking') return 'thinking';
  if (verdict === 'fallback' && /(?:如果|比如|我觉得|然后|还有就是|的话|但是|关于|那个|因为|\b(?:and|because|if|but))[\s，。…,.]*$/i.test(text)) return 'listening';
  if (mode && (verdict === 'unsure' || verdict === 'fallback')) return mode;
  if (/^(?:我(?:现在)?(?:想|打算|准备)(?:做|开发|设计|搭建|聊聊|说一下)|我有(?:个|一个)想法|i(?:'m thinking of| want to build)\b)/i.test(text) && !/[?？]|帮我|请你|能不能|怎么|如何|吗[。！]?$/i.test(text)) return 'thinking';
}

export function readTurnPolicy(): TurnPolicy {
  try {
    const value = JSON.parse(localStorage.getItem('inkvoice:voice-turn') ?? 'null');
    if (typeof value?.modelId === 'string' && Object.hasOwn(delays, value.pace)) return value;
  } catch { /* Browser storage is optional. */ }
  return { modelId: 'auto', pace: 'natural' };
}

export function joinVoiceSegments(current: string, next: string) {
  const left = current.trim(), right = next.trim();
  const space = /[\p{Script=Latin}\p{Number}]$/u.test(left) && /^[\p{Script=Latin}\p{Number}]/u.test(right);
  return left + (space ? ' ' : '') + right;
}

function wait(ms: number, signal: AbortSignal) {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = globalThis.setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

// A turn can contain several independently decodable recordings. A new onset
// invalidates only the decision, never the transcription of the previous words.
export class VoiceTurn {
  readonly lifetime = new AbortController();
  hold?: DraftMode;
  private decision = new AbortController();
  private accumulated = Promise.resolve('');
  private candidateUntil = 0;
  private failed: unknown;
  private gestureUntil = 0;

  hearing(value: boolean) { this.candidateUntil = value ? performance.now() + 300 : 0; }
  continued() { this.decision.abort(); }
  gesture(active: boolean) { this.gestureUntil = active ? performance.now() + 12_000 : performance.now() + 320; }
  cancel() { this.continued(); this.lifetime.abort(); }

  async segment(audio: Blob, lastSound: number, policy: TurnPolicy, messages: ConversationMessage[],
    recognize: InkVoiceSpeechApi['transcribeAudio'], immediate: (text: string) => boolean,
    onTranscript?: (text: string, sttDoneAt: number) => void, draft?: { mode: DraftMode; text: string }) {
    this.continued();
    const check = this.decision = new AbortController();
    const signal = check.signal;
    const recognition = new AbortController();
    const stop = () => recognition.abort();
    this.lifetime.signal.addEventListener('abort', stop, { once: true });
    const timeout = globalThis.setTimeout(stop, 12000);
    const part = (audio.size ? recognize(audio, recognition.signal).then(r => r.text.trim()) : Promise.resolve('')).catch(error => {
      this.failed = error;
      return '';
    }).finally(() => {
      clearTimeout(timeout);
      this.lifetime.signal.removeEventListener('abort', stop);
    });
    this.accumulated = Promise.all([this.accumulated, part]).then(([a,b]) => joinVoiceSegments(a,b));
    const text = await this.accumulated;
    if (signal.aborted) return;
    if (this.failed) throw this.failed;
    onTranscript?.(text, performance.now());
    const elapsed = () => Math.max(0, Math.round(performance.now() - lastSound));
    this.hold = undefined;
    if (text && !immediate(text)) {
      let verdict: keyof typeof delays.natural | 'thinking' = 'fallback';
      if (policy.modelId) {
        const history = messages.filter(m => m.role === 'assistant' || m.role === 'user').slice(-4)
          .map(m => ({ role: m.role, text: speakableTextFromMessage(m).slice(-180) }));
        const request = new AbortController();
        const abort = () => request.abort();
        signal.addEventListener('abort', abort, { once: true });
        const timer = globalThis.setTimeout(abort, 980);
        try {
          const result = await getInkVoiceApi().checkVoiceTurn({ modelId: policy.modelId, text: joinVoiceSegments(draft?.text ?? '', text).slice(-1200), history,
            silenceMs: Math.min(120000, elapsed()) }, request.signal);
          if (result.decision === 'thinking' || Object.hasOwn(delays.natural, result.decision)) verdict = result.decision;
        } catch { /* Fall back to local silence timing. */ }
        finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
      }
      if (policy.pace !== 'quick' || draft) this.hold = draftDecision(text, draft?.mode, verdict);
      const timing = verdict === 'thinking' ? 'wait' : verdict;
      if (!this.hold) await wait(delays[policy.pace][timing] - elapsed(), signal);
    }
    // Allow onset detection to finish before committing on a timer boundary.
    while ((performance.now() < this.candidateUntil || performance.now() < this.gestureUntil) && !signal.aborted) {
      await wait(40, signal);
      if (performance.now() > this.gestureUntil + 900) this.gestureUntil = 0;
    }
    return signal.aborted ? undefined : text;
  }
}
