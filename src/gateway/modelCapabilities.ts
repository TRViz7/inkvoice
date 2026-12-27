import {
  INKVOICE_THINKING_EFFORTS,
  type DiscoveredModelThinkingCapabilities
} from "../shared/runtimeModels.js";
import type { ModelProviderProxyMode, ModelThinkingEffort } from "../shared/types.js";
import { createOutboundFetch } from "./envProxy.js";

const VALID_EFFORT_SET = new Set<string>(INKVOICE_THINKING_EFFORTS);
const PROVIDER_PROBE_TIMEOUT_MS = 4_000;

const learnedByModelKey = new Map<string, DiscoveredModelThinkingCapabilities>();
const changeListeners = new Set<() => void>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function modelCapabilityKey(providerId: string, rawModelId: string): string {
  return `${providerId.trim().toLowerCase()}::${rawModelId.trim().toLowerCase()}`;
}

function normalizeEffortToken(value: unknown): ModelThinkingEffort | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return VALID_EFFORT_SET.has(normalized) ? (normalized as ModelThinkingEffort) : null;
}

function normalizeEffortList(value: unknown): ModelThinkingEffort[] | null {
  if (!Array.isArray(value)) return null;
  const unique = new Set<ModelThinkingEffort>();
  for (const item of value) {
    const normalized = normalizeEffortToken(item);
    if (normalized) unique.add(normalized);
  }
  return INKVOICE_THINKING_EFFORTS.filter((effort) => unique.has(effort));
}

function resolveModelsEndpoint(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, "");
  if (/\/models$/i.test(trimmed)) return trimmed;
  if (/\/v\d+$/i.test(trimmed)) return `${trimmed}/models`;
  return `${trimmed}/v1/models`;
}

/**
 * Extracts real thinking/reasoning effort capabilities from a single item
 * returned by an OpenAI-compatible `GET /v1/models` endpoint.
 */
export function extractModelThinkingCapabilitiesFromMetadata(
  item: unknown
): DiscoveredModelThinkingCapabilities | null {
  if (!isRecord(item)) return null;

  // DeepSeek / OpenAI-compatible `effort: { supported_levels: [...], default_level: "..." }`
  if (isRecord(item.effort)) {
    const levels = normalizeEffortList(item.effort.supported_levels ?? item.effort.supportedLevels ?? item.effort.levels);
    const defaultEffort = normalizeEffortToken(item.effort.default_level ?? item.effort.defaultLevel ?? item.effort.default);
    if (levels) {
      return {
        supportsThinking: levels.length > 0,
        supportedEfforts: levels,
        ...(defaultEffort ? { defaultEffort } : {})
      };
    }
  }

  // Alternative provider capability fields
  const reasoningObj = isRecord(item.reasoning) ? item.reasoning : null;
  const thinkingObj = isRecord(item.thinking) ? item.thinking : null;
  const capabilitiesObj = isRecord(item.capabilities) ? item.capabilities : null;

  const explicitList =
    normalizeEffortList(item.supported_reasoning_efforts) ??
    normalizeEffortList(item.reasoning_efforts) ??
    normalizeEffortList(reasoningObj?.supported_efforts) ??
    normalizeEffortList(reasoningObj?.supported_levels) ??
    normalizeEffortList(thinkingObj?.supported_efforts) ??
    normalizeEffortList(capabilitiesObj?.reasoning_efforts) ??
    normalizeEffortList(capabilitiesObj?.supported_reasoning_efforts);

  if (explicitList) {
    const defaultEffort =
      normalizeEffortToken(reasoningObj?.default_effort ?? thinkingObj?.default_effort ?? capabilitiesObj?.default_reasoning_effort) ??
      undefined;
    return {
      supportsThinking: explicitList.length > 0,
      supportedEfforts: explicitList,
      ...(defaultEffort ? { defaultEffort } : {})
    };
  }

  if (
    item.reasoning === false ||
    item.supports_reasoning === false ||
    item.supports_thinking === false ||
    capabilitiesObj?.reasoning === false ||
    capabilitiesObj?.thinking === false
  ) {
    return { supportsThinking: false, supportedEfforts: [] };
  }

  return null;
}

/**
 * Queries a provider's `/v1/models` endpoint to discover actual published model capabilities.
 * Fails softly (returns empty map) when a provider does not expose `/models` or times out.
 */
export async function probeProviderModelCapabilities(
  provider: {
    id: string;
    baseUrl: string | null;
    apiKey: string | null;
    proxyMode?: ModelProviderProxyMode | null;
    proxyUrl?: string | null;
  },
  options: { fetchFn?: typeof fetch; timeoutMs?: number } = {}
): Promise<Map<string, DiscoveredModelThinkingCapabilities>> {
  const result = new Map<string, DiscoveredModelThinkingCapabilities>();
  const baseUrl = provider.baseUrl?.trim();
  if (!baseUrl) return result;

  const endpoint = resolveModelsEndpoint(baseUrl);
  const headers: Record<string, string> = {};
  if (provider.apiKey?.trim()) {
    headers.Authorization = `Bearer ${provider.apiKey.trim()}`;
  }

  try {
    const fetchFn = options.fetchFn ?? createOutboundFetch({
      proxyMode: provider.proxyMode ?? null,
      proxyUrl: provider.proxyUrl ?? null
    });
    const response = await fetchFn(endpoint, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? PROVIDER_PROBE_TIMEOUT_MS)
    });
    if (!response.ok) return result;
    const payload = (await response.json().catch(() => null)) as unknown;
    const list = Array.isArray(payload)
      ? payload
      : isRecord(payload) && Array.isArray(payload.data)
        ? payload.data
        : isRecord(payload) && Array.isArray(payload.models)
          ? payload.models
          : [];
    for (const item of list) {
      if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
      const caps = extractModelThinkingCapabilitiesFromMetadata(item);
      if (caps) {
        result.set(item.id.trim().toLowerCase(), caps);
      }
    }
  } catch {
    // Provider may not implement /models or may be temporarily unreachable.
  }
  return result;
}

/**
 * Parses upstream 400/422 error messages about unsupported reasoning effort or reasoning parameters
 * into actual discovered model capabilities.
 */
export function parseUnsupportedReasoningEffortError(
  rawText: string
): DiscoveredModelThinkingCapabilities | null {
  const text = rawText.trim();
  if (!text) return null;

  // Unwrap JSON error envelope if present
  let message = text;
  let param = "";
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed)) {
      if (typeof parsed.error === "string") message = parsed.error;
      else if (isRecord(parsed.error)) {
        if (typeof parsed.error.message === "string") message = parsed.error.message;
        if (typeof parsed.error.param === "string") param = parsed.error.param;
      } else if (typeof parsed.message === "string") {
        message = parsed.message;
      }
    }
  } catch {
    // Plain text error message
  }

  // Case 1: Model explicitly does not support reasoning / reasoning.effort parameter at all.
  if (
    /unsupported parameter[:\s]+['"`]?reasoning(?:\.effort|_effort)?['"`]?/i.test(message) ||
    /unrecognized request argument[^.]*['"`]?reasoning(?:\.effort|_effort)?['"`]?/i.test(message) ||
    /does not support (?:the )?['"`]?reasoning(?:_effort|\.effort)?['"`]? parameter/i.test(message) ||
    /['"`]?reasoning(?:_effort|\.effort)?['"`]?\s+is not supported/i.test(message)
  ) {
    return { supportsThinking: false, supportedEfforts: [] };
  }

  const mentionsReasoning = /(?:reasoning|effort|thinking)/i.test(message) || /(?:reasoning|effort|thinking)/i.test(param);

  // Extract rejected effort value if stated (e.g. `effort "minimal"` or `Unsupported value: 'minimal'`)
  const rejectedMatch =
    /(?:reasoning[\s_.]*effort|effort|unsupported value)[:\s]+['"`]?([a-z]+)['"`]?/i.exec(message) ??
    /['"`]([a-z]+)['"`]\s+is not supported/i.exec(message);
  const rejectedEffort = rejectedMatch ? normalizeEffortToken(rejectedMatch[1]) : null;

  // Case 2: Error message lists exact allowed values, e.g.:
  // - `use low, medium, high, xhigh or max`
  // - `Supported values are: 'low', 'medium', and 'high'.`
  // - `allowed values: low, medium, high`
  // - `must be one of: low, medium, high`
  const listClauseMatch =
    /(?:;\s*use|supported values(?: are)?|allowed values(?: are)?|valid values(?: are)?|must be one of|expected one of|available levels(?: are)?)\s*[:\-]?\s*([^\n.;!?]+)/i.exec(
      message
    );
  if (listClauseMatch && (mentionsReasoning || rejectedEffort !== null)) {
    const tokens = listClauseMatch[1].match(/[a-z]+/gi) ?? [];
    const allowed = new Set<ModelThinkingEffort>();
    for (const token of tokens) {
      const normalized = normalizeEffortToken(token);
      if (normalized) allowed.add(normalized);
    }
    if (allowed.size > 0 && (mentionsReasoning || allowed.size >= 2)) {
      const supportedEfforts = INKVOICE_THINKING_EFFORTS.filter((effort) => allowed.has(effort));
      return {
        supportsThinking: true,
        supportedEfforts,
        ...(rejectedEffort && !allowed.has(rejectedEffort) ? { rejectedEfforts: [rejectedEffort] } : {})
      };
    }
  }

  if (!mentionsReasoning) {
    return null;
  }

  // Case 3: Specific effort rejected without listing alternatives
  if (rejectedEffort && /(?:does not support|not supported|invalid|unsupported)/i.test(message)) {
    return { rejectedEfforts: [rejectedEffort] };
  }

  return null;
}

export function mergeDiscoveredCapabilities(
  base: DiscoveredModelThinkingCapabilities | null | undefined,
  override: DiscoveredModelThinkingCapabilities | null | undefined
): DiscoveredModelThinkingCapabilities | null {
  if (!base && !override) return null;
  if (!base) return { ...override };
  if (!override) return { ...base };

  const rejected = new Set<ModelThinkingEffort>([
    ...(base.rejectedEfforts ?? []),
    ...(override.rejectedEfforts ?? [])
  ]);

  if (override.supportsThinking === false) {
    return { supportsThinking: false, supportedEfforts: [] };
  }

  const supportedEfforts = override.supportedEfforts
    ? override.supportedEfforts.filter((effort) => !rejected.has(effort))
    : base.supportedEfforts
      ? base.supportedEfforts.filter((effort) => !rejected.has(effort))
      : undefined;

  return {
    supportsThinking:
      override.supportsThinking ??
      (supportedEfforts ? supportedEfforts.length > 0 : base.supportsThinking),
    ...(supportedEfforts ? { supportedEfforts } : {}),
    ...(rejected.size > 0 ? { rejectedEfforts: [...rejected] } : {}),
    ...(override.defaultEffort !== undefined
      ? { defaultEffort: override.defaultEffort }
      : base.defaultEffort !== undefined
        ? { defaultEffort: base.defaultEffort }
        : {})
  };
}

export function recordLearnedModelCapabilities(
  providerId: string,
  rawModelId: string,
  capability: DiscoveredModelThinkingCapabilities
): DiscoveredModelThinkingCapabilities {
  const key = modelCapabilityKey(providerId, rawModelId);
  const merged = mergeDiscoveredCapabilities(learnedByModelKey.get(key), capability) ?? capability;
  learnedByModelKey.set(key, merged);
  for (const listener of changeListeners) {
    try {
      listener();
    } catch {
      // Ignore listener errors
    }
  }
  return merged;
}

export function getLearnedModelCapabilities(
  providerId: string,
  rawModelId: string
): DiscoveredModelThinkingCapabilities | null {
  return learnedByModelKey.get(modelCapabilityKey(providerId, rawModelId)) ?? null;
}

export function clearLearnedModelCapabilities() {
  learnedByModelKey.clear();
}

export function onLearnedModelCapabilitiesChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}
