import { describe, expect, it } from "vitest";
import { updateConversationSessionSchema } from "../../shared/contracts.js";
import { normalizeInk } from "../../shared/voiceInk.js";
import { createFolioPreviewStream } from "../../gateway/voiceFolioPreview.js";
import {
  mergeUpdatedFolio,
  normalizeVoiceFolioPayload,
  voiceFolioArguments
} from "../../shared/voiceFolio.js";
import { segmentCaptionTokens } from "../components/VoiceSubtitle.js";
import { stripTrailingFinishPhrases, stripVoicePhrases } from "../useConversationSpeech.js";

describe("voiceFolio helpers", () => {
  it("accepts whiteboard and clear payloads while ignoring legacy briefing card kinds", () => {
    const whiteboard = normalizeVoiceFolioPayload({
      kind: "whiteboard",
      title: "架构草图",
      ink: { steps: [{ id: "n1", op: "box", label: "Gateway" }] }
    });
    expect(whiteboard.mode).toBe("push");
    expect(whiteboard.folio?.kind).toBe("whiteboard");
    expect(whiteboard.folio?.ink?.steps).toHaveLength(1);

    for (const kind of ["dossier", "compare", "manuscript", "chronicle", "decision"]) {
      const ignored = normalizeVoiceFolioPayload({
        kind,
        title: "旧简报卡片",
        findings: [{ title: "要点", body: "内容" }]
      });
      expect(ignored.folio).toBeNull();
    }

    const cleared = normalizeVoiceFolioPayload({ mode: "clear" });
    expect(cleared).toEqual({ mode: "clear", folio: null });
  });

  it("segments Chinese captions into smooth ink tokens without artificial spaces", () => {
    const tokens = segmentCaptionTokens("已经把调研资料铺在案头上了。");
    expect(tokens.length).toBeGreaterThan(3);
    expect(tokens.join("")).toBe("已经把调研资料铺在案头上了。");

    const mixed = segmentCaptionTokens("Hello world，你好世界");
    expect(mixed.join("")).toBe("Hello world，你好世界");
  });

  it("accepts partial runtimePreferences in updateConversationSessionSchema without ZodError", () => {
    expect(() => updateConversationSessionSchema.parse({ runtimePreferences: {} })).not.toThrow();
    const parsed = updateConversationSessionSchema.parse({
      runtimeMode: "inkvoice",
      preferredModelId: "deepseek:deepseek-v4-flash",
      thinkingEffort: "medium",
      runtimePreferences: {
        inkvoice: { modelId: "deepseek:deepseek-v4-flash", thinkingEffort: "medium" }
      }
    });
    expect(parsed.runtimePreferences?.inkvoice?.modelId).toBe("deepseek:deepseek-v4-flash");
  });

  it("preserves #RRGGBB hex colors on transform steps, flattens nested point pairs, and folds outer steps into ink", () => {
    const hexInk = normalizeInk({
      operation: "append",
      steps: [
        { id: "orangeMain", op: "transform", to: "mainRoute", color: "#F57412" },
        { id: "shortHex", op: "transform", to: "westRoute", color: "#f80" },
        {
          id: "dining",
          op: "add",
          to: "square",
          strokes: [
            { kind: "rect", points: [[121, 105], [157, 105], [157, 127], [121, 127]], color: "#2b8a3e" },
            { kind: "line", points: [[10, 20], [40, 20], [40, 60]] }
          ]
        }
      ]
    });
    expect(hexInk?.steps[0]?.color).toBe("#F57412");
    expect(hexInk?.steps[1]?.color).toBe("#ff8800");
    expect(hexInk?.steps[2]?.strokes?.[0]?.points).toEqual([121, 105, 157, 127]);
    expect(hexInk?.steps[2]?.strokes?.[1]?.points).toEqual([10, 20, 40, 20, 40, 60]);

    const folded = voiceFolioArguments({
      kind: "whiteboard",
      mode: "update",
      ink: { style: "sketch", delivery: "stream" },
      operation: "append",
      steps: [{ id: "n1", op: "write", label: "餐厅" }]
    });
    expect(normalizeInk(folded.ink)?.operation).toBe("append");
    expect(normalizeInk(folded.ink)?.steps[0]?.label).toBe("餐厅");
  });

  it("streams completed framed strokes immediately while holding unclosed brush strokes to avoid flicker", () => {
    const previews: Array<{ steps: number; strokeCount: number; firstPath?: string }> = [];
    const stream = createFolioPreviewStream((folio) => {
      previews.push({
        steps: folio.ink?.steps.length ?? 0,
        strokeCount: folio.ink?.steps[0]?.strokes?.length ?? 0,
        firstPath: folio.ink?.steps[0]?.strokes?.[0]?.path
      });
    });
    const oneClosedOneOpen = `{"kind":"whiteboard","title":"流式测试","ink":{"style":"precision","operation":"replace","steps":[{"id":"phone","op":"sketch","viewBox":[440,860],"strokes":[["M98 34 L342 34 L394 86",1.8],["M120 120 L280 120 L280 400",1.6`;
    stream.append(0, "folio_present", oneClosedOneOpen);
    stream.close();
    expect(previews.length).toBeGreaterThan(0);
    // Completed stroke 0 streams immediately; unclosed stroke 1 waits until closed so brush outlines never flicker
    expect(previews.at(-1)?.strokeCount).toBe(1);
    expect(previews.at(-1)?.firstPath).toContain("L394 86");

    const unclosedOnly: number[] = [];
    const fillStream = createFolioPreviewStream((folio) => {
      unclosedOnly.push(folio.ink?.steps[0]?.strokes?.length ?? 0);
    });
    const partialFill = `{"kind":"whiteboard","title":"色块测试","ink":{"style":"precision","operation":"replace","steps":[{"id":"phone","op":"sketch","viewBox":[440,860],"strokes":[["M88 34 L352 34 L394 86",0,0.8`;
    fillStream.append(0, "folio_present", partialFill);
    fillStream.close();
    expect(unclosedOnly).toHaveLength(0);
  });

  it("strips repeated finish words cleanly without mangling mid-sentence mentions", () => {
    expect(stripVoicePhrases("帮我改开放式厨房，说完了说完了", ["说完了", "我说完了"])).toEqual({
      matched: true,
      text: "帮我改开放式厨房"
    });
    expect(stripTrailingFinishPhrases("全部改用纯色的说完了", ["我说完了"])).toBe("全部改用纯色的");
    expect(stripTrailingFinishPhrases("厨房改开放式，说完了说完了。", ["我说完了"])).toBe("厨房改开放式");
    expect(stripTrailingFinishPhrases("说完了这个方案再看另一个", ["我说完了"])).toBe("说完了这个方案再看另一个");
  });

  it("accepts 4-number SVG viewBox [0,0,w,h] and defaults omitted add.to to the prior sketch frame", () => {
    const raw = {
      operation: "replace",
      steps: [
        {
          id: "hero",
          op: "sketch",
          viewBox: [0, 0, 620, 520],
          strokes: [{ kind: "path", d: "M100 100 L500 400", color: "#2B6CB0" }]
        },
        {
          id: "detail",
          op: "add",
          strokes: [{ kind: "path", d: "M150 150 L250 250", color: "#E8853A" }]
        }
      ]
    };
    const normalized = normalizeInk(raw);
    expect(normalized?.steps[0]?.viewBox).toEqual([620, 520]);
    expect(normalized?.steps[1]?.to).toBe("hero");
    expect(normalized?.steps[1]?.strokes).toHaveLength(1);
  });

  it("attaches unframed sketch detail passes to their own sketch ID instead of a neighbor in mergeUpdatedFolio", () => {
    const base = normalizeVoiceFolioPayload({
      mode: "push",
      kind: "whiteboard",
      title: "多图",
      ink: {
        operation: "replace",
        steps: [
          { id: "isoPhone", op: "sketch", viewBox: [546, 354], strokes: [["M50 50 L200 150", 1.5, 1, null, "#171717", "body"]] },
          { id: "inkSelf", op: "sketch", to: "isoPhone", side: "right", viewBox: [400, 440], strokes: [["M100 100 L300 300", 1.5, 1, null, "#54B9AC", "halo"]] }
        ]
      }
    }).folio!;

    // Model refines inkSelf by copying {op:"sketch", id:"inkSelf", to:"isoPhone"} without viewBox
    const detailCall = normalizeVoiceFolioPayload({
      mode: "update",
      kind: "whiteboard",
      ink: {
        operation: "append",
        steps: [
          { id: "inkSelf", op: "sketch", to: "isoPhone", strokes: [["M119 341 L143 348", 1.5, 1, null, "#F3A535", "handSelf"]] }
        ]
      }
    }).folio!;

    const merged = mergeUpdatedFolio(base, detailCall);
    const added = merged.ink?.steps.at(-1);
    expect(added?.op).toBe("add");
    expect(added?.to).toBe("inkSelf");

    // Meanwhile a brand-new id ("furniture") targeting "isoPhone" without viewBox attaches to "isoPhone"
    const childCall = normalizeVoiceFolioPayload({
      mode: "update",
      kind: "whiteboard",
      ink: {
        operation: "append",
        steps: [
          { id: "extraPart", op: "sketch", to: "isoPhone", strokes: [["M100 200 L450 250", 1.2, 1, null, "#333333", "part"]] }
        ]
      }
    }).folio!;
    const mergedChild = mergeUpdatedFolio(merged, childCall);
    const addedChild = mergedChild.ink?.steps.at(-1);
    expect(addedChild?.op).toBe("add");
    expect(addedChild?.to).toBe("isoPhone");
  });
});
