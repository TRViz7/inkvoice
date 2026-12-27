import { describe, expect, it, vi } from "vitest";
import { parseAgyWebSearchOutput, runAgyWebSearch } from "../agyResearch.js";

describe("agyResearch", () => {
  it("parses structured JSON from an AGY print envelope with warning lines", () => {
    const stdout = [
      "warning: benign diagnostic line",
      JSON.stringify({
        conversation_id: "conv-1",
        status: "SUCCESS",
        duration_seconds: 8.42,
        response: [
          "```json",
          JSON.stringify({
            summary: "浏览器端 Silero VAD 可通过 ONNX Runtime Web 稳定运行。",
            findings: [
              {
                title: "模型体积极小",
                body: "量化版 ONNX 权重约 2MB，首屏加载很快。",
                badge: "性能"
              },
              {
                title: "需要 AudioWorklet",
                body: "建议在 HTTPS 环境下启用 AudioWorklet 处理 16kHz 音频帧。"
              }
            ],
            sources: [
              {
                title: "Silero VAD GitHub",
                url: "https://github.com/snakers4/silero-vad",
                site: "github.com"
              },
              {
                title: "Duplicate link",
                url: "https://github.com/snakers4/silero-vad"
              }
            ]
          }),
          "```"
        ].join("\n")
      })
    ].join("\n");

    const parsed = parseAgyWebSearchOutput("Silero VAD 浏览器端方案", stdout);
    expect(parsed.summary).toContain("Silero VAD");
    expect(parsed.findings).toHaveLength(2);
    expect(parsed.findings[0]).toMatchObject({ title: "模型体积极小", badge: "性能" });
    expect(parsed.sources).toHaveLength(1);
    expect(parsed.sources[0]).toMatchObject({
      title: "Silero VAD GitHub",
      url: "https://github.com/snakers4/silero-vad",
      site: "github.com"
    });
    expect(parsed.durationSeconds).toBe(8.42);
  });

  it("falls back cleanly when AGY responds in prose instead of JSON", () => {
    const stdout = JSON.stringify({
      status: "SUCCESS",
      response: "最新结论见 https://example.com/report 。"
    });

    const parsed = parseAgyWebSearchOutput("test query", stdout);
    expect(parsed.summary).toContain("最新结论");
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.sources).toEqual([
      expect.objectContaining({ url: "https://example.com/report", site: "example.com" })
    ]);
  });

  it("invokes AGY in non-interactive JSON print mode with low effort", async () => {
    const runner = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({
        status: "SUCCESS",
        response: JSON.stringify({
          summary: "已找到 2 个热门选题角度。",
          findings: [{ title: "角度一", body: "聚焦人文体验与语音协作。" }],
          sources: [{ title: "Example", url: "https://example.org/post" }]
        })
      }),
      stderr: "",
      exitCode: 0
    });

    const result = await runAgyWebSearch({ query: "AI 语音助理 选题", focus: "自媒体切入点", maxSources: 3 }, runner);
    expect(runner).toHaveBeenCalledTimes(1);
    const [, args] = runner.mock.calls[0];
    expect(args).toContain("--output-format");
    expect(args).toContain("json");
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("-p");
    expect(result.findings[0]?.title).toBe("角度一");
    expect(result.sources[0]?.url).toBe("https://example.org/post");
  });
});
