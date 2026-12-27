import { describe, expect, it } from "vitest";
import { createVoiceTask, editVoiceTask } from '../../shared/voiceTasks.js';
import { DEFAULT_CONFIG } from '../config.js';
import {
  fallbackVoiceFrontlineDecision,
  parseVoiceFrontlineResponse,
  runVoiceFrontline,
  voiceDiscussionModelId
} from "../voiceFrontline.js";

describe("Voice Frontline router helpers", () => {
  it.each(['现在有在进行吗？', '现在执行到哪一步了？'])('reports live progress instead of queuing %s', async message => {
    const status = '白板已更新 2 次。正在整理工作台…';
    const result = await runVoiceFrontline(DEFAULT_CONFIG, {
      message, locale: 'zh', mainTask: { active: true, status, tasks: [{ id: 'q', parts: ['查资料'] }] }
    }, new AbortController().signal);
    expect(result).toEqual({ action: 'side_chat', reply: status });
    expect(parseVoiceFrontlineResponse('{"action":"enqueue_main"}', message, true).action).toBe('side_chat');
  });

  it('uses the configured voice assistant during CLI work, not the CLI model or stale preference', () => {
    const session = { entrypoint: 'voice', runtimeMode: 'agy', preferredModelId: 'old' };
    expect(voiceDiscussionModelId(DEFAULT_CONFIG, session)).toBe(DEFAULT_CONFIG.models.defaultModelId);
    const config = { ...DEFAULT_CONFIG, auxiliaryModels: { ...DEFAULT_CONFIG.auxiliaryModels, fastModelId: 'fast' } };
    expect(voiceDiscussionModelId(config, { ...session, runtimeMode: 'codex' }, 'cli')).toBe('fast');
    expect(voiceDiscussionModelId(config, { ...session, entrypoint: 'chat' })).toBeUndefined();
    expect(voiceDiscussionModelId(config, { ...session, runtimeMode: 'inkvoice' }, 'different')).toBeUndefined();
    expect(voiceDiscussionModelId(config, { ...session, runtimeMode: 'inkvoice' }, 'old')).toBe('old');
  });

  it('applies queue edits atomically and can undo a correction without losing unrelated details', () => {
    const original = createVoiceTask('画架构图', true);
    const task = editVoiceTask(original, [{ op: 'add', value: 'MySQL' }, { op: 'add', value: '加上 Redis' }])!;
    const result = parseVoiceFrontlineResponse(JSON.stringify({ action: 'edit_queue', taskId: task.id,
      edits: [{ op: 'replace', index: 1, value: 'PostgreSQL' }] }), '数据库换成 PostgreSQL', true);
    const updated = editVoiceTask(task, result.edits!)!;
    expect(updated.parts).toEqual(['画架构图', '数据库换成 PostgreSQL', '加上 Redis']);
    expect(editVoiceTask(updated, [{ op: 'undo' }])?.parts).toEqual(task.parts);
    expect(editVoiceTask(task, [{ op: 'remove', index: 2 }, { op: 'remove', index: 8 }])).toBeNull();
    expect(task.parts).toHaveLength(3);
  });

  it('never steers an idle turn or cancels on ambiguous or negated edits', () => {
    expect(parseVoiceFrontlineResponse('{"action":"steer_main"}', '继续改图', true, false).action).toBe('enqueue_main');
    expect(parseVoiceFrontlineResponse(null, '查一下资料', true, false).mainPrompt).toBe('查一下资料');
    expect(parseVoiceFrontlineResponse('{"action":"interrupt_main"}', '别取消当前任务', true).action).toBe('side_chat');
    expect(parseVoiceFrontlineResponse('{"action":"cancel_queue","taskId":"a"}', '不要取消待办', true).action).toBe('side_chat');
    expect(parseVoiceFrontlineResponse('{"action":"edit_queue","taskId":"a","edits":[{"op":"remove","index":1}]}', '不要删掉这项', true).action).toBe('side_chat');
    expect(parseVoiceFrontlineResponse('{"action":"edit_queue","taskId":"a","edits":[{"op":"remove","index":0}]}', '改一下', true).action).toBe('side_chat');
  });
  it('never turns an advice question into a steering command', () => {
    const text = '继续讨论情绪板，白板该如何表现与创建？';
    expect(parseVoiceFrontlineResponse('{"action":"steer_main","mainPrompt":"画出四种设计"}', text, true))
      .toEqual({ action: 'discuss_main', mainPrompt: text, reply: '' });
    expect(parseVoiceFrontlineResponse('{"action":"discuss_main","reply":"建议增加四种入口"}', text, true, false))
      .toEqual({ action: 'enqueue_main', mainPrompt: text, reply: '' });
  });
  it("discards fast-model advice and invented requirements", () => {
    expect(
      parseVoiceFrontlineResponse(
        '```json\n{"action":"side_chat","reply":"哨兵负责主从故障转移，Cluster 负责分片扩展。"}\n```',
        "Redis 哨兵和集群什么区别",
        true
      )
    ).toEqual({
      action: "discuss_main", mainPrompt: "Redis 哨兵和集群什么区别", reply: ''
    });

    expect(
      parseVoiceFrontlineResponse(
        '{"action":"enqueue_main","reply":"好，画完这步我马上把缓存层加上。","mainPrompt":"在白板上补充缓存层"}',
        "顺便把缓存层加上",
        true
      )
    ).toEqual({
      action: "enqueue_main",
      reply: '',
      mainPrompt: "顺便把缓存层加上"
    });

    expect(
      parseVoiceFrontlineResponse(
        '{"action":"interrupt_main","reply":"好，停下当前图，换画时序图。","mainPrompt":"改画登录流程时序图"}',
        "停一下别画了，换画登录流程时序图",
        true
      )
    ).toEqual({
      action: "interrupt_main",
      reply: '',
      mainPrompt: "换画登录流程时序图"
    });

    expect(
      parseVoiceFrontlineResponse(
        '{"action":"interrupt_main"}',
        "是这个平面布置图要搞成那种手绘风格的，不是这种彩图。线稿图。",
        true
      )
    ).toEqual({
      action: "interrupt_main",
      reply: "",
      mainPrompt: "是这个平面布置图要搞成那种手绘风格的，不是这种彩图。线稿图。"
    });
  });

  it("keeps questions out of the queue when the classifier response is malformed", () => {
    expect(
      parseVoiceFrontlineResponse("这里先画网关是因为所有外部请求都要先经过鉴权。", "为啥先画网关", true)
    ).toEqual({
      action: "discuss_main", mainPrompt: "为啥先画网关", reply: ''
    });
  });

  it("uses conservative fallback routing that only interrupts on explicit stop commands", () => {
    expect(fallbackVoiceFrontlineDecision("停一下别画了", true)).toMatchObject({
      action: "interrupt_main"
    });
    expect(fallbackVoiceFrontlineDecision("别画这个了，换个架构图", true)).toMatchObject({
      action: "interrupt_main",
      mainPrompt: "换个架构图"
    });
    expect(fallbackVoiceFrontlineDecision("顺便把缓存层也画进去", true)).toMatchObject({
      action: "enqueue_main",
      mainPrompt: "顺便把缓存层也画进去"
    });
    expect(fallbackVoiceFrontlineDecision("今天天气怎么样", true)).toMatchObject({
      action: "enqueue_main"
    });
  });
});
