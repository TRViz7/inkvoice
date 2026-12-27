import { describe, expect, it } from "vitest";
import { Agent, OpenAIProvider, Runner } from "@openai/agents";
import OpenAI from "openai";
import {
  normalizeResponsesPayload,
  normalizeStreamModel
} from "../productAgent.js";

function makeNormalizedFetch(sseText: string): typeof fetch {
  return (async () => {
    const rewritten = sseText
      .split(/\r?\n\r?\n/)
      .map((block) =>
        block
          .split(/\r?\n/)
          .map((line) => {
            if (!line.startsWith("data:")) return line;
            const parsed = JSON.parse(line.slice(5).trimStart()) as unknown;
            return `data: ${JSON.stringify(normalizeResponsesPayload(parsed))}`;
          })
          .join("\n")
      )
      .join("\n\n");
    return new Response(rewritten, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    });
  }) as typeof fetch;
}

describe("productAgent OpenAI Responses API compatibility", () => {
  it("normalizes missing output/content/summary arrays so proxy frames never crash with undefined.map()", () => {
    const failed = normalizeResponsesPayload({
      type: "response.failed",
      response: { id: "r1", status: "failed", error: { code: "server_error", message: "upstream 502" } }
    }) as { response: { output: unknown[] } };
    expect(failed.response.output).toEqual([]);

    const completed = normalizeResponsesPayload({
      type: "response.completed",
      response: {
        id: "r2",
        status: "completed",
        output: [
          { type: "reasoning", id: "rs1" },
          { type: "message", id: "m1", role: "assistant" }
        ]
      }
    }) as { response: { output: Array<{ summary?: unknown[]; content?: unknown[] }> } };
    expect(completed.response.output[0].summary).toEqual([]);
    expect(completed.response.output[1].content).toEqual([]);
  });

  it("surfaces the real upstream error on response.failed (without output) instead of crashing on undefined.map() or looping 10 turns", async () => {
    let calls = 0;
    const baseFetch = makeNormalizedFetch(
      `event: response.failed\ndata: {"type":"response.failed","response":{"id":"r1","status":"failed","error":{"code":"server_error","message":"upstream 502 overloaded"}}}\n\n`
    );
    const client = new OpenAI({
      apiKey: "test",
      baseURL: "https://example.invalid/v1",
      fetch: async (url, init) => {
        calls++;
        return baseFetch(url, init);
      }
    });
    const baseProvider = new OpenAIProvider({ openAIClient: client, useResponses: true });
    const modelProvider = {
      async getModel(name?: string) {
        return normalizeStreamModel(await baseProvider.getModel(name));
      }
    };
    const agent = new Agent({ name: "Test", instructions: "hi", model: "gpt-6.3-astra" });
    const runner = new Runner({ modelProvider, tracingDisabled: true });

    await expect(async () => {
      const stream = await runner.run(agent, "hello", { stream: true });
      for await (const _ev of stream) {
        // drain
      }
    }).rejects.toThrow("Model upstream error (server_error): upstream 502 overloaded");
    expect(calls).toBe(1);
  });

  it("surfaces a clear error on empty response.incomplete instead of looping maxTurns", async () => {
    let calls = 0;
    const baseFetch = makeNormalizedFetch(
      `event: response.incomplete\ndata: {"type":"response.incomplete","response":{"id":"r2","status":"incomplete","incomplete_details":{"reason":"content_filter"}}}\n\n`
    );
    const client = new OpenAI({
      apiKey: "test",
      baseURL: "https://example.invalid/v1",
      fetch: async (url, init) => {
        calls++;
        return baseFetch(url, init);
      }
    });
    const baseProvider = new OpenAIProvider({ openAIClient: client, useResponses: true });
    const modelProvider = {
      async getModel(name?: string) {
        return normalizeStreamModel(await baseProvider.getModel(name));
      }
    };
    const agent = new Agent({ name: "Test", instructions: "hi", model: "gpt-6.3-astra" });
    const runner = new Runner({ modelProvider, tracingDisabled: true });

    await expect(async () => {
      const stream = await runner.run(agent, "hello", { stream: true });
      for await (const _ev of stream) {
        // drain
      }
    }).rejects.toThrow("Model returned an incomplete empty response (content_filter)");
    expect(calls).toBe(1);
  });
});
