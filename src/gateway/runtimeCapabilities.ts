import { resolve } from "node:path";
import {
  inkVoiceRuntimeCapabilities,
  type DiscoveredModelThinkingCapabilities
} from "../shared/runtimeModels.js";
import type { ConversationRuntimeMode, RuntimeCapabilities } from "../shared/types.js";
import {
  getLearnedModelCapabilities,
  mergeDiscoveredCapabilities,
  onLearnedModelCapabilitiesChange,
  probeProviderModelCapabilities
} from "./modelCapabilities.js";
import type { InkVoiceStore } from "./store.js";

type ExternalRuntime = Exclude<ConversationRuntimeMode, "inkvoice">;
export type RuntimeCatalog = Pick<RuntimeCapabilities, "models" | "defaultModelId" | "defaultThinkingValue" | "extraOptions">;

const INKVOICE_PROVIDER_PROBE_TTL_MS = 10 * 60_000;

export class RuntimeCapabilitiesService {
  private readonly entries = new Map<string, { expiresAt: number; promise: Promise<RuntimeCapabilities> }>();
  private readonly providerProbes = new Map<
    string,
    { expiresAt: number; promise: Promise<Map<string, DiscoveredModelThinkingCapabilities>> }
  >();

  constructor(private readonly store: InkVoiceStore, private readonly probes: Record<ExternalRuntime, (cwd: string) => Promise<RuntimeCatalog>>) {
    onLearnedModelCapabilitiesChange(() => {
      this.invalidate("inkvoice");
    });
  }

  async get(mode: ConversationRuntimeMode, options: { cwd?: string; refresh?: boolean } = {}): Promise<RuntimeCapabilities> {
    if (mode === "inkvoice") {
      return this.getInkVoiceCapabilities(options);
    }
    const cwd = resolve(options.cwd || process.cwd());
    const key = mode === "codex" ? mode : `${mode}:${cwd}`;
    const cached = this.entries.get(key);
    if (cached && (cached.expiresAt === Infinity || (!options.refresh && cached.expiresAt > Date.now()))) return cached.promise;
    const entry = {
      expiresAt: Infinity,
      promise: this.probe(mode, cwd).finally(() => {
        entry.expiresAt = Date.now() + 60_000;
        for (const [storedKey, stored] of this.entries) {
          if (stored.expiresAt <= Date.now()) this.entries.delete(storedKey);
        }
      })
    };
    this.entries.set(key, entry);
    return entry.promise;
  }

  invalidate(mode?: ConversationRuntimeMode) {
    for (const key of this.entries.keys()) {
      if (!mode || key === mode || key.startsWith(`${mode}:`)) this.entries.delete(key);
    }
    if (!mode || mode === "inkvoice") {
      this.providerProbes.clear();
    }
  }

  private async getInkVoiceCapabilities(options: { refresh?: boolean } = {}): Promise<RuntimeCapabilities> {
    const { models } = this.store.getInternalModelConfig();
    const skipRemoteProbe = Boolean(process.env.VITEST) && !options.refresh;
    const probedByProvider = new Map<string, Map<string, DiscoveredModelThinkingCapabilities>>();

    if (!skipRemoteProbe) {
      await Promise.all(
        models.providers.map(async (provider) => {
          const baseUrl = provider.baseUrl?.trim();
          if (!baseUrl) return;
          const cacheKey = `${provider.id}::${baseUrl}::${provider.proxyMode ?? ""}::${provider.proxyUrl ?? ""}`;
          const cached = this.providerProbes.get(cacheKey);
          if (cached && !options.refresh && cached.expiresAt > Date.now()) {
            probedByProvider.set(provider.id, await cached.promise);
            return;
          }
          const entry = {
            expiresAt: Date.now() + INKVOICE_PROVIDER_PROBE_TTL_MS,
            promise: probeProviderModelCapabilities({
              id: provider.id,
              baseUrl,
              apiKey: provider.apiKey,
              proxyMode: provider.proxyMode ?? null,
              proxyUrl: provider.proxyUrl ?? null
            })
          };
          this.providerProbes.set(cacheKey, entry);
          probedByProvider.set(provider.id, await entry.promise);
        })
      );
    }

    const discoveredByModelId = new Map<string, DiscoveredModelThinkingCapabilities>();
    const flatModels = models.providers.flatMap((provider) => provider.models);
    for (const model of flatModels) {
      const probed = probedByProvider.get(model.provider)?.get(model.model.trim().toLowerCase()) ?? null;
      const learned = getLearnedModelCapabilities(model.provider, model.model);
      const merged = mergeDiscoveredCapabilities(probed, learned);
      if (merged) {
        discoveredByModelId.set(model.id, merged);
      }
    }

    return inkVoiceRuntimeCapabilities(flatModels, models.defaultModelId, discoveredByModelId);
  }

  private async probe(mode: ExternalRuntime, cwd: string): Promise<RuntimeCapabilities> {
    const base = { runtimeMode: mode, supportsAgentSelection: false };
    try {
      const catalog = await this.probes[mode](cwd);
      return { ...base, ...catalog, available: true, error: null, fetchedAt: new Date().toISOString() };
    } catch (error) {
      return {
        ...base, available: false, error: error instanceof Error ? error.message : String(error), fetchedAt: new Date().toISOString(),
        models: [], defaultModelId: null, defaultThinkingValue: null, extraOptions: []
      };
    }
  }
}
