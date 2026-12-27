import { describe, expect, it } from "vitest";
import type { ConversationMessage } from "../../shared/types.js";
import { speakableTextFromMessage, spokenBrief, splitSpeechText, takeCompletedSpeechText, wantsFullSpeech } from "../speechText.js";

it('speaks the takeaway without reading a board report by default', () => {
  const opening = '单张图直接在对话里改。要对比版本，再放到白板上。';
  expect(spokenBrief(opening + '下面列出版本字段和节点坐标。')).toBe(opening);
  expect(wantsFullSpeech('详细讲一下这几种方法')).toBe(true);
  expect(wantsFullSpeech('你推荐哪一种？')).toBe(false);
});

describe("speakableTextFromMessage", () => {
  it("reads assistant text while excluding code and non-text message parts", () => {
    const message: ConversationMessage = {
      id: "message-1",
      sessionId: "session-1",
      turnId: "turn-1",
      boardId: "board-1",
      agentId: "agent-1",
      role: "assistant",
      status: "complete",
      createdAt: "2026-08-02T00:00:00.000Z",
      updatedAt: "2026-08-02T00:00:01.000Z",
      parts: [
        { type: "reasoning_summary", text: "private reasoning" },
        { type: "text", text: "## 结果\n\n已完成 **配置**，详情见 [任务页面](https://example.com)。\n\n```ts\nconst secret = true;\n```" },
        { type: "error", message: "internal error" }
      ]
    };

    expect(speakableTextFromMessage(message)).toBe("结果。已完成 配置，详情见 任务页面。");
    message.parts = [{ type: 'text', text: '拖图提示已经加好了，调整如下：\n\n### 新增与更新的交互节点\n- 触发时机\n- 引用对象' }];
    expect(speakableTextFromMessage(message, true)).toBe('拖图提示已经加好了。');
    expect(speakableTextFromMessage(message)).toContain('触发时机');
  });
});

describe("splitSpeechText", () => {
  it("keeps sentence order and bounds synthesis request length", () => {
    const text = `第一句。${"这是一段较长的中文内容，".repeat(16)}最后一句。`;
    const chunks = splitSpeechText(text, 60);

    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((chunk) => chunk.length <= 60)).toBe(true);
    expect(chunks.join("")).toBe(text);
  });
});

describe("takeCompletedSpeechText", () => {
  it("releases complete sentences while a reply is streaming", () => {
    const first = takeCompletedSpeechText("第一句。第二", 0, false);
    const second = takeCompletedSpeechText("第一句。第二句！第三", first.consumedLength, false);

    expect(first).toEqual({ segments: ["第一句。"], consumedLength: 4 });
    expect(second).toEqual({ segments: ["第二句！"], consumedLength: 8 });
  });

  it("releases the unfinished tail when the reply completes", () => {
    const result = takeCompletedSpeechText("第一句。最后一段", 4, true);

    expect(result).toEqual({ segments: ["最后一段"], consumedLength: 8 });
  });

  it("does not release an unfinished streaming sentence", () => {
    expect(takeCompletedSpeechText("还在生成", 0, false)).toEqual({ segments: [], consumedLength: 0 });
  });

  it("releases the first clause early on a comma once long enough to cut initial TTS latency", () => {
    const fast = takeCompletedSpeechText("好的，我已经收到你的请求，正在核对", 0, false);
    expect(fast).toEqual({
      segments: ["好的，我已经收到你的请求，"],
      consumedLength: 13
    });
  });
});
