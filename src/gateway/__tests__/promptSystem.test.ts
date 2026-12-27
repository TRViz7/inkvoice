import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStore } from "../store.js";
import {
  getPromptStyle,
  isBuiltinDefaultMainAgentPrompt,
  listPromptStyles,
  registerPromptStyle,
  type PromptStylePack
} from "../prompts/index.js";
import { executeToolRequest, formatToolApprovalBody } from "../tools.js";
import { formatQuestionAsCardComment, parseStructuredQuestion } from "../../shared/userQuestions.js";

const tempDirs: string[] = [];

function createTempStore() {
  const dir = mkdtempSync(join(tmpdir(), "inkvoice-prompt-system-"));
  tempDirs.push(dir);
  return createStore(join(dir, "inkvoice.sqlite"));
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("prompt system & structured ask_user", () => {
  it("persists prompt language mode, uiLocale, styleId, and customInstructions", () => {
    const store = createTempStore();
    const initial = store.getPromptSettings();
    expect(initial.languageMode).toBe("follow_ui");
    expect(initial.uiLocale).toBe("zh");
    expect(initial.effectiveLocale).toBe("zh");
    expect(initial.styleId).toBe("concise");

    const switchedUi = store.updatePromptSettings({ uiLocale: "en" });
    expect(switchedUi.effectiveLocale).toBe("en");

    const pinnedZh = store.updatePromptSettings({
      languageMode: "zh",
      customInstructions: "回答尽量控制在三点以内"
    });
    expect(pinnedZh.languageMode).toBe("zh");
    expect(pinnedZh.effectiveLocale).toBe("zh");
    expect(pinnedZh.customInstructions).toBe("回答尽量控制在三点以内");

    expect(() => store.updatePromptSettings({ styleId: "nonexistent-style" })).toThrow(/Unknown prompt style/);
  });

  it("supports pluggable style packs via registerPromptStyle", () => {
    const base = getPromptStyle("concise");
    const customPack: PromptStylePack = {
      ...base,
      meta: {
        id: "test_custom_pack",
        name: { zh: "测试自定义风格", en: "Test Custom Style" },
        tagline: { zh: "测试", en: "Test" },
        description: { zh: "验证扩展性", en: "Verify extensibility" },
        badges: { zh: ["测试"], en: ["Test"] }
      }
    };
    registerPromptStyle(customPack);
    expect(listPromptStyles().some((style) => style.id === "test_custom_pack")).toBe(true);
    expect(getPromptStyle("test_custom_pack").meta.id).toBe("test_custom_pack");
  });

  it("renders clean whiteboard-focused bilingual main prompts without legacy Kanban/memory instructions", () => {
    const style = getPromptStyle("concise");
    const zhPrompt = style.buildMainAgentSystemPrompt({
      locale: "zh",
      isDefaultProductMain: true,
      customGlobalInstructions: "重要改动先确认"
    });
    expect(zhPrompt).toContain("简体中文");
    expect(zhPrompt).toContain("canvas_draw");
    expect(zhPrompt).toContain("重要改动先确认");
    expect(zhPrompt).not.toContain("memory_write");
    expect(zhPrompt).not.toContain("worker_start");

    const enPrompt = style.buildMainAgentSystemPrompt({
      locale: "en",
      isDefaultProductMain: true,
      customGlobalInstructions: "Keep answers under 3 bullets"
    });
    expect(enPrompt).toContain("Respond in English");
    expect(enPrompt).toContain("canvas_draw");
    expect(enPrompt).toContain("Keep answers under 3 bullets");
    expect(enPrompt).not.toContain("memory_write");
  });

  it("detects legacy built-in main agent prompt vs user-customized prompts", () => {
    expect(isBuiltinDefaultMainAgentPrompt("")).toBe(true);
    expect(
      isBuiltinDefaultMainAgentPrompt(
        "You are InkVoice's main agent.\nUse tools to inspect and update workspace state.\nDo not invent workspace state."
      )
    ).toBe(true);
    expect(isBuiltinDefaultMainAgentPrompt("You are a custom security auditor.")).toBe(false);
  });

  it("stores structured context and options for agent.ask_user and localizes approval bodies", async () => {
    const store = createTempStore();
    const board = store.createBoard("Demo Board", "", true, process.cwd())!;
    const mainAgent = store.getProductMainAgent()!;
    const session = store.createSession({ boardId: board.id, agentId: mainAgent.id, title: "Main" })!;
    const turn = store.transitionTurn(
      store.createTurn({ sessionId: session.id, boardId: board.id, agentId: mainAgent.id, userMessageId: "u1" })!.id,
      "running"
    )!;

    store.updatePromptSettings({ languageMode: "zh" });
    const res = await executeToolRequest(
      store,
      {
        name: "agent.ask_user",
        input: {
          question: "合并前是否保留旧配置兼容层？",
          context: "需要确认白板结构演进方案。",
          options: [
            { label: "保留兼容层", description: "零破坏自动迁移", recommended: true },
            { label: "直接切新结构", description: "代码最干净" }
          ]
        }
      },
      { turnId: turn.id, agentId: mainAgent.id, alreadyApproved: true },
      () => {},
      () => {}
    );

    expect(res.toolCall.status).toBe("success");
    const awaiting = store.getAwaitingUserEvents(board.id);
    expect(awaiting).toHaveLength(1);
    const parsed = parseStructuredQuestion(awaiting[0]!);
    expect(parsed.question).toBe("合并前是否保留旧配置兼容层？");
    expect(parsed.context).toBe("需要确认白板结构演进方案。");
    expect(parsed.options).toEqual([
      { label: "保留兼容层", description: "零破坏自动迁移", recommended: true },
      { label: "直接切新结构", description: "代码最干净" }
    ]);

    const commentText = formatQuestionAsCardComment(parsed, "zh");
    expect(commentText).toContain("保留兼容层（推荐）");

    const zhApproval = formatToolApprovalBody(store, "canvas.draw", { title: "架构图" });
    expect(zhApproval).toContain("需要你的审批");

    store.updatePromptSettings({ languageMode: "en" });
    const enApproval = formatToolApprovalBody(store, "canvas.draw", { title: "Architecture" });
    expect(enApproval).toContain("requested permission");
  });
});
