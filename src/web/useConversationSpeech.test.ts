import { describe, expect, it, vi } from "vitest";
import { classifyLocalVoiceTurn, draftDecision, draftDiscard, VoiceTurn } from './voiceTurn.js';
import {
  thinkingTrigger,
  cleanupScheduledAudioResources,
  matchesVoicePhrase,
  scheduleSpeechStreamOnTimeline,
  SPEECH_STREAM_CONFIG,
  stripVoicePhrases
} from "./useConversationSpeech.js";

const SAMPLE_RATE = 24_000;

describe('spoken drafts', () => {
  it('keeps a thought across long pauses, then releases it for a direct question', async () => {
    const turn = new VoiceTurn();
    const text = '我想做一个管理系统';
    await turn.segment(new Blob(['audio']), performance.now() - 60000, { pace: 'natural', modelId: '' }, [],
      async () => ({ text }), () => false);
    expect(turn.hold).toBe('thinking');
    expect(draftDecision('主要是管理员工', turn.hold, 'thinking')).toBe('thinking');
    expect(draftDecision('主要是管理员工', 'explicit', 'end')).toBe('explicit');
    expect(draftDecision('按这个方向继续完善。', turn.hold, 'end')).toBeUndefined();
    expect(draftDecision('你怎么看？', 'explicit', 'end')).toBeUndefined();
    expect(draftDecision('然后请你帮我', 'explicit', 'wait')).toBe('explicit');
    expect(draftDecision('你觉得怎么设计比较好？', turn.hold, 'end')).toBeUndefined();
    expect(draftDecision('开始吧', turn.hold)).toBeUndefined();
    expect(draftDiscard.test('算了，刚才说的不算。')).toBe(true);
  });

  it('distinguishes thinking aloud from a request for help', () => {
    expect(thinkingTrigger('我想想', []).matched).toBe(true);
    expect(thinkingTrigger('帮我想想怎么做', []).matched).toBe(false);
    expect(thinkingTrigger('先别回答，我还有一个要求', []).text).toBe('我还有一个要求');
    expect(draftDecision('如果', undefined, 'wait')).toBe('listening');
    expect(draftDecision('应该怎么做？', 'listening', 'end')).toBeUndefined();
  });

  it('classifies end-of-turn locally without an API key (e.g. Codex CLI mode)', async () => {
    expect(classifyLocalVoiceTurn('帮我画一个架构图')).toBe('end');
    expect(classifyLocalVoiceTurn('这个方案你觉得怎么样？')).toBe('end');
    expect(classifyLocalVoiceTurn('帮我把左边改成蓝色。')).toBe('end');
    expect(classifyLocalVoiceTurn('帮我画一个')).toBe('wait');
    expect(classifyLocalVoiceTurn('我觉得然后。')).toBe('wait');
    expect(classifyLocalVoiceTurn('先听我说，')).toBe('wait');
    expect(classifyLocalVoiceTurn('我想做一个管理系统')).toBe('thinking');
    expect(classifyLocalVoiceTurn('主要是管理员工。', 'thinking')).toBe('thinking');
    expect(classifyLocalVoiceTurn('你帮我设计一下吧。', 'thinking')).toBe('end');

    const waitTurn = new VoiceTurn();
    await waitTurn.segment(new Blob(['audio']), performance.now() - 60000, { pace: 'natural', modelId: 'local' }, [],
      async () => ({ text: '帮我画一个' }), () => false);
    expect(waitTurn.hold).toBe('listening');

    const endTurn = new VoiceTurn();
    const out = await endTurn.segment(new Blob(['audio']), performance.now() - 60000, { pace: 'natural', modelId: 'local' }, [],
      async () => ({ text: '帮我画一个登录流程图。' }), () => false);
    expect(endTurn.hold).toBeUndefined();
    expect(out).toBe('帮我画一个登录流程图。');
  });
});

function makePcm16Chunk(durationSec: number, amplitude = 0.5, sampleRate = SAMPLE_RATE): Uint8Array {
  const sampleCount = Math.round(sampleRate * durationSec);
  const bytes = new Uint8Array(sampleCount * 2);
  const view = new DataView(bytes.buffer);
  const int16 = Math.max(-32768, Math.min(32767, Math.round(amplitude * 32767)));
  for (let i = 0; i < sampleCount; i += 1) {
    view.setInt16(i * 2, int16, true);
  }
  return bytes;
}

interface FakeAudioBuffer {
  numberOfChannels: number;
  length: number;
  sampleRate: number;
  duration: number;
  data: Float32Array;
  getChannelData: (channel: number) => Float32Array;
}

interface FakeBufferSource {
  buffer: FakeAudioBuffer | null;
  startedAt: number | null;
  stopped: boolean;
  disconnected: boolean;
  connectedTo: unknown;
  onended: (() => void) | null;
  connect: (destination: unknown) => void;
  disconnect: () => void;
  start: (when?: number) => void;
  stop: () => void;
}

interface GainAutomationEvent {
  type: "set" | "linear" | "cancel";
  value?: number;
  time: number;
}

interface FakeGainNode {
  disconnected: boolean;
  connectedTo: unknown;
  events: GainAutomationEvent[];
  gain: {
    value: number;
    setValueAtTime: (value: number, time: number) => void;
    linearRampToValueAtTime: (value: number, time: number) => void;
    cancelScheduledValues: (time: number) => void;
  };
  connect: (destination: unknown) => void;
  disconnect: () => void;
}

function createFakeAudioContext(initialTime = 0) {
  let currentTime = initialTime;
  const scheduledSources: FakeBufferSource[] = [];
  const createdGains: FakeGainNode[] = [];
  const destination = { kind: "destination" };

  const context = {
    get currentTime() {
      return currentTime;
    },
    set currentTime(value: number) {
      currentTime = value;
    },
    destination,
    createBuffer(channels: number, length: number, sampleRate: number): FakeAudioBuffer {
      const data = new Float32Array(length);
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        data,
        getChannelData: () => data
      };
    },
    createBufferSource(): FakeBufferSource {
      const source: FakeBufferSource = {
        buffer: null,
        startedAt: null,
        stopped: false,
        disconnected: false,
        connectedTo: null,
        onended: null,
        connect(dest: unknown) {
          this.connectedTo = dest;
        },
        disconnect() {
          this.disconnected = true;
        },
        start(when = 0) {
          this.startedAt = when;
        },
        stop() {
          this.stopped = true;
        }
      };
      scheduledSources.push(source);
      return source;
    },
    createGain(): FakeGainNode {
      const events: GainAutomationEvent[] = [];
      const gainNode: FakeGainNode = {
        disconnected: false,
        connectedTo: null,
        events,
        gain: {
          value: 1,
          setValueAtTime(value: number, time: number) {
            this.value = value;
            events.push({ type: "set", value, time });
          },
          linearRampToValueAtTime(value: number, time: number) {
            this.value = value;
            events.push({ type: "linear", value, time });
          },
          cancelScheduledValues(time: number) {
            events.push({ type: "cancel", time });
          }
        },
        connect(dest: unknown) {
          this.connectedTo = dest;
        },
        disconnect() {
          this.disconnected = true;
        }
      };
      createdGains.push(gainNode);
      return gainNode;
    }
  };

  return {
    context: context as unknown as AudioContext,
    setTime(time: number) {
      currentTime = time;
    },
    scheduledSources,
    createdGains
  };
}

function createControlledStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    cancel() {
      cancelled = true;
    }
  });
  return {
    body,
    push(chunk: Uint8Array) {
      controller.enqueue(chunk);
    },
    close() {
      controller.close();
    },
    isCancelled: () => cancelled
  };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe("live voice end phrases", () => {
  it("matches configured phrases while ignoring whitespace and punctuation", () => {
    expect(matchesVoicePhrase("结束 对话。", ["结束对话", "退出语音"])).toBe(true);
    expect(matchesVoicePhrase("退出语音!", ["结束对话", "退出语音"])).toBe(true);
  });

  it("does not end a conversation when the phrase is only part of a message", () => {
    expect(matchesVoicePhrase("结束对话以后帮我总结", ["结束对话"])).toBe(false);
  });
});

describe("live voice long response phrases", () => {
  it("finds and removes a trigger phrase inside a longer transcript", () => {
    expect(stripVoicePhrases("让我想一下，我要说明三个问题。", ["让我想一下"])).toEqual({
      matched: true,
      text: "我要说明三个问题"
    });
  });

  it("ignores spacing and punctuation inside a configured phrase", () => {
    expect(stripVoicePhrases("先 别，提交；我继续说", ["先别提交"])).toEqual({
      matched: true,
      text: "我继续说"
    });
  });

  it("leaves ordinary speech unchanged", () => {
    expect(stripVoicePhrases("这是普通的一句话。", ["让我想一下"])).toEqual({
      matched: false,
      text: "这是普通的一句话"
    });
  });
});

describe("scheduleSpeechStreamOnTimeline", () => {
  it("buffers initial active audio to the jitter threshold before scheduling and ignores leading silence", async () => {
    const fake = createFakeAudioContext(1.0);
    const controlled = createControlledStream();
    const activeSources = new Set<AudioBufferSourceNode>();
    const activeGains = new Set<GainNode>();
    const timelineRef = { current: 1.0 };
    const onFirstScheduled = vi.fn();
    const abort = new AbortController();

    const task = scheduleSpeechStreamOnTimeline(
      {
        synthesizeSpeechStream: async () => ({ body: controlled.body, sampleRate: SAMPLE_RATE })
      },
      "测试防抖预缓冲",
      fake.context,
      null,
      abort.signal,
      activeSources,
      timelineRef,
      onFirstScheduled,
      activeGains
    );

    // 1. Pure digital silence chunks must be trimmed and never count toward the initial jitter buffer.
    controlled.push(makePcm16Chunk(0.1, 0));
    controlled.push(makePcm16Chunk(0.1, 0));
    await flushMicrotasks();
    expect(fake.scheduledSources).toHaveLength(0);
    expect(onFirstScheduled).not.toHaveBeenCalled();

    // 2. Active audio below initialBufferSec (160ms): 7 x 20ms = 140ms should still stay buffered.
    for (let i = 0; i < 7; i += 1) {
      controlled.push(makePcm16Chunk(0.02, 0.5));
    }
    await flushMicrotasks();
    expect(fake.scheduledSources).toHaveLength(0);
    expect(onFirstScheduled).not.toHaveBeenCalled();

    // 3. The 8th 20ms active chunk reaches 160ms -> schedules 2 coalesced 80ms buffers immediately.
    controlled.push(makePcm16Chunk(0.02, 0.5));
    await flushMicrotasks();
    expect(fake.scheduledSources).toHaveLength(2);
    expect(onFirstScheduled).toHaveBeenCalledTimes(1);
    const expectedStart = 1.0 + SPEECH_STREAM_CONFIG.scheduleLeadSec;
    expect(onFirstScheduled).toHaveBeenCalledWith(expectedStart);
    expect(fake.scheduledSources[0].startedAt).toBeCloseTo(expectedStart, 6);
    expect(fake.scheduledSources[0].buffer?.duration).toBeCloseTo(SPEECH_STREAM_CONFIG.chunkDurationSec, 6);
    expect(fake.scheduledSources[1].startedAt).toBeCloseTo(expectedStart + SPEECH_STREAM_CONFIG.chunkDurationSec, 6);
    expect(fake.scheduledSources[1].buffer?.duration).toBeCloseTo(SPEECH_STREAM_CONFIG.chunkDurationSec, 6);
    // First chunk has smooth cosine onset fade-in (starts at 0 and ramps up).
    const firstSamples = fake.scheduledSources[0].buffer!.data;
    expect(firstSamples[0]).toBe(0);
    expect(firstSamples[Math.round(SAMPLE_RATE * SPEECH_STREAM_CONFIG.fadeInSec)]).toBeGreaterThan(0.45);
    // Second contiguous chunk starts at full amplitude without artificial dip.
    expect(fake.scheduledSources[1].buffer!.data[0]).toBeGreaterThan(0.45);

    controlled.close();
    const result = await task;
    expect(result).toBe(true);
  });

  it("coalesces fragmented and odd-byte HTTP chunks into fixed 80ms timeline nodes with seamless transitions", async () => {
    const fake = createFakeAudioContext(0);
    const activeSources = new Set<AudioBufferSourceNode>();
    const activeGains = new Set<GainNode>();
    const timelineRef = { current: 0 };
    const abort = new AbortController();

    // Build 400ms of PCM16 (19,200 bytes) and slice into odd-byte fragmented chunks (~10ms each, 40+ chunks).
    const fullPcm = makePcm16Chunk(0.4, 0.5);
    const fragments: Uint8Array[] = [];
    for (let offset = 0; offset < fullPcm.byteLength; ) {
      const size = Math.min(481, fullPcm.byteLength - offset);
      fragments.push(fullPcm.subarray(offset, offset + size));
      offset += size;
    }
    expect(fragments.length).toBeGreaterThan(30);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const fragment of fragments) controller.enqueue(fragment);
        controller.close();
      }
    });

    const scheduled = await scheduleSpeechStreamOnTimeline(
      { synthesizeSpeechStream: async () => ({ body: stream, sampleRate: SAMPLE_RATE }) },
      "测试分包合并",
      fake.context,
      null,
      abort.signal,
      activeSources,
      timelineRef,
      undefined,
      activeGains
    );

    expect(scheduled).toBe(true);
    // 400ms coalesced into exactly 5 x 80ms AudioBufferSourceNodes instead of 40 fragmented nodes.
    expect(fake.scheduledSources).toHaveLength(5);
    let expectedCursor = SPEECH_STREAM_CONFIG.scheduleLeadSec;
    for (const source of fake.scheduledSources) {
      expect(source.startedAt).toBeCloseTo(expectedCursor, 6);
      expect(source.buffer?.length).toBe(Math.round(SAMPLE_RATE * SPEECH_STREAM_CONFIG.chunkDurationSec));
      expectedCursor += source.buffer!.duration;
    }
    expect(timelineRef.current).toBeCloseTo(expectedCursor, 6);

    // Preventive fade-outs from intermediate batches were cancelled when subsequent chunks arrived in time.
    expect(fake.createdGains).toHaveLength(1);
    expect(fake.createdGains[0].events.some((event) => event.type === "cancel")).toBe(true);

    // Final chunk has tail fade-out (ends cleanly at 0) when flushed on stream completion, or armed fade-out on gain.
    const lastGainEvent = fake.createdGains[0].events[fake.createdGains[0].events.length - 1];
    expect(lastGainEvent.type).toBe("linear");
    expect(lastGainEvent.value).toBe(0);
  });

  it("flushes short streams under the initial buffer threshold on completion with head fade-in and tail fade-out", async () => {
    const fake = createFakeAudioContext(2.0);
    const activeSources = new Set<AudioBufferSourceNode>();
    const timelineRef = { current: 2.0 };
    const onFirstScheduled = vi.fn();

    const shortChunk = makePcm16Chunk(0.06, 0.5);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(shortChunk);
        controller.close();
      }
    });

    const scheduled = await scheduleSpeechStreamOnTimeline(
      { synthesizeSpeechStream: async () => ({ body: stream, sampleRate: SAMPLE_RATE }) },
      "好。",
      fake.context,
      null,
      new AbortController().signal,
      activeSources,
      timelineRef,
      onFirstScheduled
    );

    expect(scheduled).toBe(true);
    expect(fake.scheduledSources).toHaveLength(1);
    expect(onFirstScheduled).toHaveBeenCalledTimes(1);
    const samples = fake.scheduledSources[0].buffer!.data;
    expect(samples[0]).toBe(0);
    expect(samples[Math.floor(samples.length / 2)]).toBeGreaterThan(0.45);
    expect(samples[samples.length - 1]).toBe(0);
  });

  it("appends seamlessly onto an already-buffered timeline without waiting for a full cold-start buffer", async () => {
    const fake = createFakeAudioContext(1.0);
    const controlled = createControlledStream();
    const activeSources = new Set<AudioBufferSourceNode>();
    // Previous sentence still has 250ms buffered ahead on the hardware clock.
    const timelineRef = { current: 1.25 };
    const onFirstScheduled = vi.fn();

    const task = scheduleSpeechStreamOnTimeline(
      { synthesizeSpeechStream: async () => ({ body: controlled.body, sampleRate: SAMPLE_RATE }) },
      "紧接上一句",
      fake.context,
      null,
      new AbortController().signal,
      activeSources,
      timelineRef,
      onFirstScheduled
    );

    // One 80ms chunk is enough because 250ms + 80ms >= 160ms.
    controlled.push(makePcm16Chunk(0.08, 0.5));
    await flushMicrotasks();

    expect(fake.scheduledSources).toHaveLength(1);
    expect(fake.scheduledSources[0].startedAt).toBeCloseTo(1.25, 6);
    expect(onFirstScheduled).toHaveBeenCalledWith(1.25);

    controlled.close();
    await task;
  });

  it("accumulates recovery buffer after an underrun and applies smooth fade-out and recovery fade-in", async () => {
    const fake = createFakeAudioContext(0);
    const controlled = createControlledStream();
    const activeSources = new Set<AudioBufferSourceNode>();
    const activeGains = new Set<GainNode>();
    const timelineRef = { current: 0 };

    const task = scheduleSpeechStreamOnTimeline(
      { synthesizeSpeechStream: async () => ({ body: controlled.body, sampleRate: SAMPLE_RATE }) },
      "模拟欠载恢复",
      fake.context,
      null,
      new AbortController().signal,
      activeSources,
      timelineRef,
      undefined,
      activeGains
    );

    // Initial 160ms -> schedules 2 x 80ms chunks up to 0.015 + 0.16 = 0.175s.
    controlled.push(makePcm16Chunk(0.16, 0.5));
    await flushMicrotasks();
    expect(fake.scheduledSources).toHaveLength(2);
    const preUnderrunEnd = timelineRef.current;
    expect(preUnderrunEnd).toBeCloseTo(0.175, 6);

    // Preventive fade-out is armed at the tail of the second chunk to prevent a click on underrun.
    const gain = fake.createdGains[0];
    const fadeRamp = gain.events.find((event) => event.type === "linear" && event.value === 0);
    expect(fadeRamp).toBeDefined();
    expect(fadeRamp!.time).toBeCloseTo(preUnderrunEnd, 6);

    // Simulate network stall: hardware clock advances past preUnderrunEnd -> underrun occurred!
    fake.setTime(0.4);

    // Arrival of a single 80ms chunk must NOT schedule immediately; it waits for recoveryBufferSec (160ms).
    controlled.push(makePcm16Chunk(0.08, 0.5));
    await flushMicrotasks();
    expect(fake.scheduledSources).toHaveLength(2);

    // Arrival of another 80ms chunk reaches 160ms recovery buffer -> schedules 2 x 80ms chunks.
    controlled.push(makePcm16Chunk(0.08, 0.5));
    await flushMicrotasks();
    expect(fake.scheduledSources).toHaveLength(4);

    const resumedSource = fake.scheduledSources[2];
    const expectedResumeAt = 0.4 + SPEECH_STREAM_CONFIG.scheduleLeadSec;
    expect(resumedSource.startedAt).toBeCloseTo(expectedResumeAt, 6);
    expect(fake.scheduledSources[3].startedAt).toBeCloseTo(expectedResumeAt + SPEECH_STREAM_CONFIG.chunkDurationSec, 6);

    // Gain resets back to 1 at resumeAt without cancelling the earlier underrun tail fade-out.
    expect(gain.events.some((event) => event.type === "set" && event.value === 1 && Math.abs(event.time - expectedResumeAt) < 1e-6)).toBe(true);

    // Recovery head chunk has smooth cosine fade-in from 0 to eliminate click/pop on resume.
    const resumedSamples = resumedSource.buffer!.data;
    const recoveryFadeSamples = Math.round(SAMPLE_RATE * SPEECH_STREAM_CONFIG.recoveryFadeInSec);
    expect(resumedSamples[0]).toBe(0);
    expect(resumedSamples[Math.floor(recoveryFadeSamples / 2)]).toBeGreaterThan(0.15);
    expect(resumedSamples[Math.floor(recoveryFadeSamples / 2)]).toBeLessThan(0.35);
    expect(resumedSamples[recoveryFadeSamples]).toBeGreaterThan(0.45);

    // Stream tail flush adds smooth fade-out on final partial chunk.
    controlled.push(makePcm16Chunk(0.03, 0.5));
    controlled.close();
    await task;
    expect(fake.scheduledSources).toHaveLength(5);
    const tailSamples = fake.scheduledSources[4].buffer!.data;
    expect(tailSamples[tailSamples.length - 1]).toBe(0);
  });

  it("cancels in-flight stream reading and cleans up all scheduled sources, gains, and caption timers on abort/stop", async () => {
    const fake = createFakeAudioContext(0);
    const controlled = createControlledStream();
    const activeSources = new Set<AudioBufferSourceNode>();
    const activeGains = new Set<GainNode>();
    const captionTimers = new Set<number>([101, 202]);
    const clearedTimers: number[] = [];
    const timelineRef = { current: 0 };
    const abort = new AbortController();

    const task = scheduleSpeechStreamOnTimeline(
      { synthesizeSpeechStream: async () => ({ body: controlled.body, sampleRate: SAMPLE_RATE }) },
      "测试打断清理",
      fake.context,
      null,
      abort.signal,
      activeSources,
      timelineRef,
      undefined,
      activeGains
    );

    // Schedule initial 160ms, then stall waiting for next chunk (with 40ms pending in buffer).
    controlled.push(makePcm16Chunk(0.2, 0.5));
    await flushMicrotasks();
    expect(activeSources.size).toBe(2);
    expect(activeGains.size).toBe(1);

    // Simulate stopSpeaking / barge-in interruption.
    abort.abort();
    cleanupScheduledAudioResources(activeSources, activeGains, captionTimers, (timer) => {
      clearedTimers.push(timer);
    });

    await expect(task).rejects.toMatchObject({ name: "AbortError" });
    expect(controlled.isCancelled()).toBe(true);
    expect(activeSources.size).toBe(0);
    expect(activeGains.size).toBe(0);
    expect(captionTimers.size).toBe(0);
    expect(clearedTimers).toEqual([101, 202]);

    for (const source of fake.scheduledSources) {
      expect(source.stopped).toBe(true);
      expect(source.disconnected).toBe(true);
      expect(source.onended).toBeNull();
    }
    for (const gain of fake.createdGains) {
      expect(gain.disconnected).toBe(true);
      expect(gain.events.some((event) => event.type === "cancel" && event.time === 0)).toBe(true);
    }
  });

  it("flushes short post-underrun tail on stream completion with both recovery fade-in and tail fade-out", async () => {
    const fake = createFakeAudioContext(0);
    const controlled = createControlledStream();
    const activeSources = new Set<AudioBufferSourceNode>();
    const activeGains = new Set<GainNode>();
    const timelineRef = { current: 0 };

    const task = scheduleSpeechStreamOnTimeline(
      { synthesizeSpeechStream: async () => ({ body: controlled.body, sampleRate: SAMPLE_RATE }) },
      "欠载后短尾",
      fake.context,
      null,
      new AbortController().signal,
      activeSources,
      timelineRef,
      undefined,
      activeGains
    );

    controlled.push(makePcm16Chunk(0.16, 0.5));
    await flushMicrotasks();
    expect(fake.scheduledSources).toHaveLength(2);

    // Advance past timeline to trigger underrun, then send only 50ms (< 160ms) and close stream.
    fake.setTime(0.5);
    controlled.push(makePcm16Chunk(0.05, 0.5));
    await flushMicrotasks();
    expect(fake.scheduledSources).toHaveLength(2);

    controlled.close();
    const scheduled = await task;
    expect(scheduled).toBe(true);
    expect(fake.scheduledSources).toHaveLength(3);

    const tailChunk = fake.scheduledSources[2].buffer!.data;
    expect(tailChunk[0]).toBe(0);
    expect(tailChunk[Math.floor(tailChunk.length / 2)]).toBeGreaterThan(0.45);
    expect(tailChunk[tailChunk.length - 1]).toBe(0);

    // Once every scheduled source completes naturally, the stream gain node disconnects and unregisters.
    for (const source of fake.scheduledSources) {
      source.onended?.();
    }
    expect(activeSources.size).toBe(0);
    expect(activeGains.size).toBe(0);
    expect(fake.createdGains[0].disconnected).toBe(true);
  });

  it("returns false without scheduling nodes or leaking gains when stream contains only silence", async () => {
    const fake = createFakeAudioContext(0);
    const activeSources = new Set<AudioBufferSourceNode>();
    const activeGains = new Set<GainNode>();
    const timelineRef = { current: 0 };
    const onFirstScheduled = vi.fn();

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(makePcm16Chunk(0.24, 0));
        controller.close();
      }
    });

    const scheduled = await scheduleSpeechStreamOnTimeline(
      { synthesizeSpeechStream: async () => ({ body: stream, sampleRate: SAMPLE_RATE }) },
      "...",
      fake.context,
      null,
      new AbortController().signal,
      activeSources,
      timelineRef,
      onFirstScheduled,
      activeGains
    );

    expect(scheduled).toBe(false);
    expect(fake.scheduledSources).toHaveLength(0);
    expect(fake.createdGains).toHaveLength(0);
    expect(activeSources.size).toBe(0);
    expect(activeGains.size).toBe(0);
    expect(onFirstScheduled).not.toHaveBeenCalled();
  });
});
