import { afterEach, describe, expect, it, vi } from "vitest";
import { inkVoiceRuntimeCapabilities, inkVoiceRuntimeModel } from "../../shared/runtimeModels.js";
import type { ConfiguredModel } from "../../shared/types.js";
import {
  clearLearnedModelCapabilities,
  extractModelThinkingCapabilitiesFromMetadata,
  getLearnedModelCapabilities,
  mergeDiscoveredCapabilities,
  parseUnsupportedReasoningEffortError,
  probeProviderModelCapabilities,
  recordLearnedModelCapabilities
} from "../modelCapabilities.js";

const sampleModel: ConfiguredModel = {
  id: "openai-compat:gpt-6.3-astra",
  label: "GPT-6.3 Astra",
  provider: "openai-compat",
  providerLabel: "OpenAI Compatible",
  model: "gpt-6.3-astra",
  apiStyle: "responses",
  contextWindow: 128000,
  thinking: { effort: "medium", summary: "auto" },
  fallbackModels: []
};

afterEach(() => {
  clearLearnedModelCapabilities();
  vi.restoreAllMocks();
});

describe("dynamic model thinking capabilities", () => {
  it("extracts exact supported levels from DeepSeek-style /v1/models metadata", () => {
    const caps = extractModelThinkingCapabilitiesFromMetadata({
      id: "deepseek-flash",
      effort: {
        supported_levels: ["low", "high", "max"],
        default_level: "high"
      }
    });
    expect(caps).toEqual({
      supportsThinking: true,
      supportedEfforts: ["low", "high", "max"],
      defaultEffort: "high"
    });
  });

  it("probes provider /v1/models and ignores models without capability metadata", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            { id: "deepseek-flash", effort: { supported_levels: ["low", "high", "max"], default_level: "high" } },
            { id: "plain-chat", reasoning: false },
            { id: "opaque-model" }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const map = await probeProviderModelCapabilities(
      { id: "deepseek", baseUrl: "https://api.deepseek.com", apiKey: "sk-test" },
      { fetchFn: fetchMock as unknown as typeof fetch }
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.deepseek.com/v1/models",
      expect.objectContaining({ headers: { Authorization: "Bearer sk-test" } })
    );
    expect(map.get("deepseek-flash")?.supportedEfforts).toEqual(["low", "high", "max"]);
    expect(map.get("plain-chat")).toEqual({ supportsThinking: false, supportedEfforts: [] });
    expect(map.has("opaque-model")).toBe(false);
  });

  it("parses upstream 400 errors into exact supported effort lists or non-reasoning status", () => {
    expect(
      parseUnsupportedReasoningEffortError(
        '400 gpt-6.3-astra does not support reasoning effort "minimal"; use low, medium, high, xhigh or max'
      )
    ).toEqual({
      supportsThinking: true,
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      rejectedEfforts: ["minimal"]
    });

    expect(
      parseUnsupportedReasoningEffortError(
        JSON.stringify({
          error: {
            message: "Unsupported value: 'minimal' is not supported with the 'o3' model. Supported values are: 'low', 'medium', and 'high'."
          }
        })
      )
    ).toEqual({
      supportsThinking: true,
      supportedEfforts: ["low", "medium", "high"],
      rejectedEfforts: ["minimal"]
    });

    expect(
      parseUnsupportedReasoningEffortError(
        JSON.stringify({
          error: {
            message: "Unsupported parameter: 'reasoning' is not supported with this model."
          }
        })
      )
    ).toEqual({
      supportsThinking: false,
      supportedEfforts: []
    });
  });

  it("does not hardcode minimal/none/xhigh/max when capabilities are unknown and uses real discovered levels when present", () => {
    // Unknown provider metadata -> conservative universal baseline (low / medium / high), no bogus minimal
    const unprobed = inkVoiceRuntimeModel(sampleModel);
    expect(unprobed.supportsThinking).toBe(true);
    expect(unprobed.thinkingOptions.map((o) => o.value)).toEqual(["low", "medium", "high"]);

    // Model with no thinking config -> hides thinking controls
    const plain = inkVoiceRuntimeModel({ ...sampleModel, thinking: null });
    expect(plain.supportsThinking).toBe(false);
    expect(plain.thinkingOptions).toEqual([]);

    // Runtime-learned capabilities override defaults with exact supported list
    recordLearnedModelCapabilities("openai-compat", "gpt-6.3-astra", {
      supportsThinking: true,
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      rejectedEfforts: ["minimal"]
    });
    const learned = getLearnedModelCapabilities("openai-compat", "gpt-6.3-astra");
    const discoveredMap = new Map([[sampleModel.id, mergeDiscoveredCapabilities(null, learned)!]]);
    const caps = inkVoiceRuntimeCapabilities([sampleModel], sampleModel.id, discoveredMap);
    expect(caps.models[0].thinkingOptions.map((o) => o.value)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(caps.models[0].thinkingOptions.some((o) => o.value === "minimal")).toBe(false);
  });
});
