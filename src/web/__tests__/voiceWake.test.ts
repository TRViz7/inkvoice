import { describe, expect, it } from "vitest";
import { matchesWakeWord } from "../useVoiceWake.js";

describe("matchesWakeWord", () => {
  it("accepts the configured wake word and common FunASR transcriptions", () => {
    expect(matchesWakeWord("你好，InkVoice！")).toBe(true);
    expect(matchesWakeWord("你好墨声。有什么事？")).toBe(true);
    expect(matchesWakeWord("Hey InkVoice")).toBe(true);
  });

  it("does not wake for unrelated speech", () => {
    expect(matchesWakeWord("你好，今天怎么样？")).toBe(false);
  });

  it("uses a custom wake phrase without retaining the default aliases", () => {
    expect(matchesWakeWord("小墨小墨，打开对话", "小墨小墨")).toBe(true);
    expect(matchesWakeWord("你好 InkVoice", "小墨小墨")).toBe(false);
  });

  it("accepts any configured wake phrase", () => {
    expect(matchesWakeWord("小墨小墨，开始工作", ["你好 InkVoice", "小墨小墨"])).toBe(true);
    expect(matchesWakeWord("小助手，请听我说", ["你好 InkVoice", "小助手"])).toBe(true);
    expect(matchesWakeWord("今天的天气如何", ["你好 InkVoice", "小助手"])).toBe(false);
  });
});
