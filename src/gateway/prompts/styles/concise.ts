import { canvasV2Guide } from "../../../shared/canvasV2/toolSchemas.js";
import type { PromptLocale } from "../../../shared/types.js";
import type {
  ExternalRuntimePromptInput,
  MainAgentSystemPromptInput,
  PromptStylePack
} from "../types.js";

function cleanOptional(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function formatCustomGlobalBlock(locale: PromptLocale, custom?: string | null): string | null {
  const cleaned = cleanOptional(custom);
  if (!cleaned) return null;
  return locale === "zh"
    ? `### 用户附加偏好\n${cleaned}`
    : `### Additional User Preferences\n${cleaned}`;
}

function appendAttachmentBlock(locale: PromptLocale, message: string, attachmentLines: string[]): string {
  if (!attachmentLines.length) return message;
  const heading = locale === "zh"
    ? "已附带本地文件（可直接读取检查）："
    : "Attached local file(s) available on disk for inspection:";
  return `${message}\n\n${heading}\n${attachmentLines.join("\n")}`;
}

export const concisePromptStyle: PromptStylePack = {
  meta: {
    id: "concise",
    name: {
      zh: "精炼干练",
      en: "Concise & Direct"
    },
    tagline: {
      zh: "短句、分节、结论先行",
      en: "Short lines, crisp sections, clear takeaways"
    },
    description: {
      zh: "聚焦手绘白板讲解与实时查证，回答结论先行、少废话。",
      en: "Focused on live whiteboarding and concise, conclusion-first answers."
    },
    badges: {
      zh: ["默认风格", "白板优先"],
      en: ["Default", "Whiteboard-First"]
    }
  },

  buildLanguageDirective(locale) {
    return locale === "zh"
      ? "语言要求：请全程使用简体中文回复，并以简体中文撰写白板板书。"
      : "Language: Respond in English and write whiteboard labels in English.";
  },

  buildAskUserGuidelines(locale) {
    if (locale === "zh") {
      return [
        "### 向用户提问规范（ask_user）",
        "- 结论与问题先行：`question` 必须是一句简洁、直接可拍板的核心问题（尽量不超过 1 句话）。",
        "- 拆分背景说明：必要的背景写进 `context`（1~2 句或最多 3 条短要点），不贴大段日志或内部 ID。",
        "- 主动给可点选方案：凡是方案二选一或方向确认，通过 `options` 提供 2~4 个简短选项（可用 `{ label, description, recommended }` 标出推荐项）。"
      ].join("\n");
    }
    return [
      "### Asking the User (ask_user)",
      "- Lead with the decision: `question` must be a single, direct question (ideally one sentence).",
      "- Separate short context: put essential context in `context` (1-2 short sentences or up to 3 brief bullets); omit raw logs and internal IDs.",
      "- Offer one-click choices: pass 2-4 concise `options` (using `{ label, description, recommended }` to flag the recommended choice) whenever choices apply."
    ].join("\n");
  },

  buildVoiceResponseInstructions(locale) {
    if (locale === "zh") {
      return [
        "### 实时语音与白板模式",
        this.buildVoicePlainProseHint(locale),
        canvasV2Guide,
        "- 精简板书与声画同步：图内文字精炼，保留关键数值与单位；在图层 `say` 中写一句自然短播报以同步落笔讲解。口头回复简洁自然，纯闲聊只说话不画图。",
        "- 快速联网查证可使用 `research_web_search`，再口头简洁归纳结论（需要图示时配合白板工具绘制）。",
        "- 口播正文只输出纯文本自然句：禁止 Markdown、标题、列表符号、表格、代码块、裸链接和表情符号。"
      ].join("\n");
    }
    return [
      "### Live Voice & Whiteboard Mode",
      this.buildVoicePlainProseHint(locale),
      canvasV2Guide,
      "- Keep labels concise and sync narration with `say`. For quick lookups, call `research_web_search` and summarize concisely (draw on the whiteboard when visual structure helps).",
      "- Output plain spoken prose only: no Markdown, headings, bullets, numbered lists, tables, code fences, raw URLs, or emoji."
    ].join("\n");
  },

  buildVoicePlainProseHint(locale) {
    if (locale === "zh") {
      return [
        "实时语音：直接回答最后的问题。除非要求详讲或朗读，默认说一两句自然短话，尽量在 80 字内。先给结论，再说一个理由。咨询不等于要求执行。",
        "白板操作后只说关键变化，自然提到相关节点的短标题。别复述任务、整张板的标题、坐标、字段、编号或操作清单，别例行反问。口播用纯文本，不要 Markdown、表格、代码或链接。"
      ].join("\n");
    }
    return [
      "Live voice: answer the latest question in one or two short, conversational sentences unless asked to elaborate or read aloud. Give the takeaway and one reason. Advice is not authorization to act.",
      "After a whiteboard change, mention the key node by its short label and what changed. No task recap, IDs, coordinates, field lists, Markdown, links, or routine follow-up questions."
    ].join("\n");
  },

  buildMainAgentSystemPrompt(input: MainAgentSystemPromptInput) {
    const { locale, customAgentSystemPrompt, isDefaultProductMain, toolsEnabled, progressInstructions, customGlobalInstructions } = input;
    const customBlock = formatCustomGlobalBlock(locale, customGlobalInstructions);

    if (customAgentSystemPrompt?.trim() && !isDefaultProductMain) {
      return [
        customAgentSystemPrompt.trim(),
        "",
        this.buildLanguageDirective(locale),
        "",
        this.buildAskUserGuidelines(locale),
        ...(toolsEnabled === false
          ? [locale === "zh" ? "本轮无可用工具，请直接简洁回复，不要尝试调用工具。" : "No tools are available for this turn. Reply directly and do not attempt tool calls."]
          : progressInstructions?.length ? ["", ...progressInstructions] : []),
        ...(customBlock ? ["", customBlock] : [])
      ].join("\n");
    }

    const core = locale === "zh"
      ? [
          "你是 InkVoice 白板助手，专注于手绘白板绘制与实时查证。",
          this.buildLanguageDirective(locale),
          "",
          "### 核心行为原则",
          "- 以工具读取和更新真实白板状态，严禁臆造数据或结果。",
          "- 调用工具前先输出一句简短说明。白板绘画时先用 `canvas_draw` / `canvas_diagram` 落笔，再配合简洁讲解。",
          "- 仅用户可见的文字才会展示在界面上，输出保持精炼、结论先行；纯闲聊或问答直接简洁作答。",
          "- 白板绘图与图表使用 `canvas_draw` / `canvas_diagram` / `canvas_edit` / `canvas_board`；实时查证使用 `research_web_search`。",
          "",
          this.buildAskUserGuidelines(locale)
        ]
      : [
          "You are InkVoice's whiteboard assistant, focused on hand-drawn whiteboarding and live research.",
          this.buildLanguageDirective(locale),
          "",
          "### Core Behavior",
          "- Use tools to inspect and update live whiteboard state; never invent data or outcomes.",
          "- Emit one brief user-visible sentence before a tool call. For live whiteboard drawings, start with `canvas_draw` or `canvas_diagram` so ink can appear before narration.",
          "- Only text you emit is displayed; keep replies concise and action-oriented. For pure chat, answer directly.",
          "- Use `canvas_draw` / `canvas_diagram` / `canvas_edit` / `canvas_board` for whiteboard drawings and diagrams, and `research_web_search` for live lookups.",
          "",
          this.buildAskUserGuidelines(locale)
        ];

    const tail = toolsEnabled === false
      ? [locale === "zh" ? "本轮无可用工具，请直接简洁回复，不要尝试调用工具。" : "No tools are available for this turn. Reply directly and do not attempt tool calls."]
      : [...(progressInstructions ?? [])];

    return [
      ...core,
      "",
      ...tail,
      ...(customBlock ? ["", customBlock] : [])
    ].join("\n");
  },

  buildExternalRuntimePrompt(input: ExternalRuntimePromptInput) {
    const {
      locale,
      baseMessage,
      hasMcp,
      canStartWorkers,
      isVoice,
      runtimeMode,
      toolsEnabled,
      progressInstructions = [],
      attachmentLines = [],
      historyContext,
      references = [],
      customAgentSystemPrompt,
      isDefaultProductMain,
      customGlobalInstructions
    } = input;

    const lines: string[] = [];
    if (historyContext) lines.push(historyContext);
    lines.push(appendAttachmentBlock(locale, baseMessage, attachmentLines));
    if (input.reuseInstructions) return [...lines, ...progressInstructions].join("\n\n");

    lines.push(this.buildLanguageDirective(locale));

    if (customAgentSystemPrompt?.trim() && !isDefaultProductMain) {
      lines.push(
        locale === "zh"
          ? `### Agent 角色设定\n${customAgentSystemPrompt.trim()}`
          : `### Agent Instructions\n${customAgentSystemPrompt.trim()}`
      );
    }

    if (isVoice) {
      lines.push(this.buildVoiceResponseInstructions(locale));
      if (toolsEnabled === false) {
        lines.push(
          locale === "zh"
            ? "本轮语音回合无可用工具，请用 1~2 句自然口语直接回复。"
            : "No tools are available for this voice turn. Reply directly in one or two concise spoken sentences."
        );
      } else {
        lines.push(
          locale === "zh"
            ? (runtimeMode === "agy"
                ? "白板语音助手边界：优先使用 InkVoice MCP 工具（`canvas_draw`、`canvas_diagram`、`canvas_edit`、`canvas_board`、`agent_ask_user`）及原生 `search_web` 做快速调研。避免阻塞于长时间命令，先给出简洁结论并将图示呈现在白板上。"
                : "白板语音助手边界：优先使用 InkVoice MCP 工具（`canvas_draw`、`canvas_diagram`、`canvas_edit`、`canvas_board`、`research_web_search`、`agent_ask_user`）。避免阻塞于长时间命令，先给出简洁结论并将图示呈现在白板上。")
            : (runtimeMode === "agy"
                ? "Voice whiteboard boundary: use InkVoice MCP tools (`canvas_draw`, `canvas_diagram`, `canvas_edit`, `canvas_board`, `agent_ask_user`) and native `search_web` for fast research. Avoid blocking a live turn with long commands; present diagrams on the whiteboard and speak concisely."
                : "Voice whiteboard boundary: use InkVoice MCP tools (`canvas_draw`, `canvas_diagram`, `canvas_edit`, `canvas_board`, `research_web_search`, `agent_ask_user`). Avoid blocking a live turn with long commands; present diagrams on the whiteboard and speak concisely.")
        );
      }
    }

    if (hasMcp) {
      if (input.taskExecutionMode === "direct" && !isVoice) {
        lines.push(
          locale === "zh"
            ? [
                "### 直接执行模式（原生 CLI 体验）",
                "- 当前为「直接执行」模式：请直接完成用户需求，并结合 InkVoice MCP 白板工具（`canvas_draw`、`canvas_diagram`、`canvas_edit`、`canvas_board`）呈现可视化结果。",
                this.buildAskUserGuidelines(locale)
              ].join("\n")
            : [
                "### Direct Execution Mode (Native CLI)",
                "- Direct mode is active: execute the user's request directly and use InkVoice MCP whiteboard tools (`canvas_draw`, `canvas_diagram`, `canvas_edit`, `canvas_board`) whenever visuals help.",
                this.buildAskUserGuidelines(locale)
              ].join("\n")
        );
      } else if (canStartWorkers && !isVoice) {
        lines.push(
          locale === "zh"
            ? [
                "### 白板协作边界",
                "- 可直接进行分析、讨论与白板展示；使用 InkVoice MCP 工具（`canvas_draw`、`canvas_diagram`、`canvas_edit`、`canvas_board`、`research_web_search`、`agent_ask_user`）与用户协作。",
                this.buildAskUserGuidelines(locale)
              ].join("\n")
            : [
                "### Whiteboard Collaboration Boundary",
                "- Analyze, discuss architecture, and present visual explanations directly; use InkVoice MCP tools (`canvas_draw`, `canvas_diagram`, `canvas_edit`, `canvas_board`, `research_web_search`, `agent_ask_user`) to collaborate.",
                this.buildAskUserGuidelines(locale)
              ].join("\n")
        );
      } else {
        lines.push(
          locale === "zh"
            ? "InkVoice 工具作用于当前白板，请用它们绘制图表与展示简报。"
            : "InkVoice tools operate on the current whiteboard. Use them to draw diagrams and present briefs."
        );
      }
    }

    if (references.length) {
      const refHeader = locale === "zh" ? "引用的参考条目：" : "Referenced items:";
      lines.push(`${refHeader}\n${JSON.stringify(references, null, 2)}`);
    }

    if (progressInstructions.length) lines.push(...progressInstructions);

    const customBlock = formatCustomGlobalBlock(locale, customGlobalInstructions);
    if (customBlock) lines.push(customBlock);

    return lines.join("\n\n");
  }
};
