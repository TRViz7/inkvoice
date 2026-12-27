import { Agent, EnvHttpProxyAgent, fetch as undiciFetch, setGlobalDispatcher, type Dispatcher } from "undici";
import type { ModelProviderProxyMode } from "../shared/types.js";

const LOOPBACK_NO_PROXY = ["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"];
const MAX_CACHED_DISPATCHERS = 32;

export type OutboundProxySource = "none" | "inkvoice_proxy_url" | "env_opt_in";

export interface ResolvedEnvProxyConfig {
  enabled: boolean;
  source: OutboundProxySource;
  httpProxy?: string;
  httpsProxy?: string;
  noProxy: string;
  ignoredShellEnvProxy: boolean;
}

export interface ProviderProxySelection {
  proxyMode?: ModelProviderProxyMode | null;
  proxyUrl?: string | null;
}

export type EffectiveOutboundProxySource =
  | "default_direct"
  | "provider_direct"
  | "provider_env"
  | "provider_custom"
  | "global_proxy_url"
  | "global_env_opt_in";

export interface EffectiveOutboundProxyRoute {
  mode: "direct" | "proxy";
  source: EffectiveOutboundProxySource;
  proxyUrl?: string;
  displayProxyUrl?: string;
  noProxy: string;
  dispatcherKind: "global" | "direct_agent" | "env_agent" | "custom_agent";
}

export interface OutboundTransportFailure {
  url: string;
  elapsedMs: number;
  route: EffectiveOutboundProxyRoute;
  errorName: string;
  errorMessage: string;
  causeCode?: string;
  causeMessage?: string;
}

export interface OutboundProxyStartupSummary {
  mode: "direct" | "proxy";
  source: OutboundProxySource;
  httpProxy?: string;
  httpsProxy?: string;
  noProxy: string;
  ignoredShellEnvProxy: boolean;
  hint?: string;
}

let configuredGlobalState: ResolvedEnvProxyConfig | null = null;
let directDispatcherCache: Agent | null = null;
const proxyDispatcherCache = new Map<string, EnvHttpProxyAgent>();

export function isTruthyEnvFlag(raw: string | undefined): boolean {
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

export function normalizeHttpProxyUrl(raw: string | null | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    // Ignore malformed or non-HTTP proxy URLs (e.g. socks5h://).
  }
  return undefined;
}

export function sanitizeProxyUrlForDisplay(raw: string | null | undefined): string | undefined {
  const normalized = normalizeHttpProxyUrl(raw);
  if (!normalized) return undefined;
  try {
    const parsed = new URL(normalized);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? "***" : "";
      parsed.password = parsed.password ? "***" : "";
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

function buildNoProxyList(env: NodeJS.ProcessEnv): string {
  const entries = [env.INKVOICE_NO_PROXY ?? "", env.NO_PROXY ?? env.no_proxy ?? ""]
    .flatMap((raw) => raw.split(","))
    .map((entry) => entry.trim())
    .filter(Boolean);
  return [...new Set<string>([...entries, ...LOOPBACK_NO_PROXY])].join(",");
}

export function resolveShellEnvProxyConfig(env: NodeJS.ProcessEnv = process.env): {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy: string;
} {
  const httpProxy = normalizeHttpProxyUrl(env.HTTP_PROXY ?? env.http_proxy);
  const httpsProxy = normalizeHttpProxyUrl(env.HTTPS_PROXY ?? env.https_proxy) ?? httpProxy;
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    noProxy: buildNoProxyList(env)
  };
}

/**
 * Resolves InkVoice's global outbound HTTP proxy policy.
 *
 * Open-source default: InkVoice itself connects DIRECTLY and ignores shell-level
 * HTTP_PROXY / HTTPS_PROXY so users behind local proxy tools are never silently
 * hijacked (while child CLI workers like `agy` / `codex` still inherit `process.env`
 * untouched). Users opt in explicitly via:
 *   - `INKVOICE_PROXY_URL=http://127.0.0.1:7890`
 *   - `INKVOICE_USE_ENV_PROXY=1` (opt into shell HTTP_PROXY / HTTPS_PROXY)
 *   - or per-provider proxy settings in `/settings`.
 */
export function resolveEnvProxyConfig(env: NodeJS.ProcessEnv = process.env): ResolvedEnvProxyConfig {
  const noProxy = buildNoProxyList(env);
  const shell = resolveShellEnvProxyConfig(env);
  const hasShellProxy = Boolean(shell.httpProxy || shell.httpsProxy);

  const explicitProxy = normalizeHttpProxyUrl(env.INKVOICE_PROXY_URL ?? env.INKVOICE_HTTP_PROXY);
  if (explicitProxy) {
    return {
      enabled: true,
      source: "inkvoice_proxy_url",
      httpProxy: explicitProxy,
      httpsProxy: explicitProxy,
      noProxy,
      ignoredShellEnvProxy: false
    };
  }

  if (isTruthyEnvFlag(env.INKVOICE_USE_ENV_PROXY)) {
    if (hasShellProxy) {
      return {
        enabled: true,
        source: "env_opt_in",
        ...(shell.httpProxy ? { httpProxy: shell.httpProxy } : {}),
        ...(shell.httpsProxy ? { httpsProxy: shell.httpsProxy } : {}),
        noProxy,
        ignoredShellEnvProxy: false
      };
    }
    return {
      enabled: false,
      source: "none",
      noProxy,
      ignoredShellEnvProxy: false
    };
  }

  return {
    enabled: false,
    source: "none",
    noProxy,
    ignoredShellEnvProxy: hasShellProxy
  };
}

/**
 * Applies InkVoice's global outbound proxy policy to Node's global `fetch` (undici)
 * ONLY when explicitly opted in via `INKVOICE_PROXY_URL` or `INKVOICE_USE_ENV_PROXY=1`.
 * Loopback addresses (FunASR, CosyVoice, Sherpa, etc.) always bypass the proxy.
 */
export function configureEnvHttpProxy(
  env: NodeJS.ProcessEnv = process.env,
  options: { force?: boolean } = {}
): ResolvedEnvProxyConfig {
  const resolved = resolveEnvProxyConfig(env);
  if (!options.force && (env.VITEST || env.NODE_ENV === "test")) {
    return { ...resolved, enabled: false, source: "none" };
  }
  if (configuredGlobalState && !options.force) {
    return configuredGlobalState;
  }
  if (resolved.enabled && (resolved.httpProxy || resolved.httpsProxy)) {
    setGlobalDispatcher(
      new EnvHttpProxyAgent({
        httpProxy: resolved.httpProxy,
        httpsProxy: resolved.httpsProxy,
        noProxy: resolved.noProxy
      })
    );
  } else if (options.force && configuredGlobalState?.enabled) {
    setGlobalDispatcher(new Agent());
  }
  configuredGlobalState = resolved;
  return resolved;
}

export function getActiveOutboundProxyConfig(env: NodeJS.ProcessEnv = process.env): ResolvedEnvProxyConfig {
  if (configuredGlobalState && env === process.env) {
    return configuredGlobalState;
  }
  return resolveEnvProxyConfig(env);
}

export function formatOutboundProxyStartupSummary(config: ResolvedEnvProxyConfig): OutboundProxyStartupSummary {
  if (!config.enabled) {
    return {
      mode: "direct",
      source: config.source,
      noProxy: config.noProxy,
      ignoredShellEnvProxy: config.ignoredShellEnvProxy,
      ...(config.ignoredShellEnvProxy
        ? {
            hint: "Shell HTTP_PROXY/HTTPS_PROXY is ignored by default. Set INKVOICE_PROXY_URL, INKVOICE_USE_ENV_PROXY=1, or configure per-provider proxy in /settings to opt in."
          }
        : {})
    };
  }
  return {
    mode: "proxy",
    source: config.source,
    ...(config.httpProxy ? { httpProxy: sanitizeProxyUrlForDisplay(config.httpProxy) } : {}),
    ...(config.httpsProxy ? { httpsProxy: sanitizeProxyUrlForDisplay(config.httpsProxy) } : {}),
    noProxy: config.noProxy,
    ignoredShellEnvProxy: false
  };
}

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
}

export function shouldBypassNoProxy(targetUrl: string | undefined, noProxy: string): boolean {
  if (!targetUrl || !noProxy.trim()) return false;
  let hostname: string;
  let port: string;
  try {
    const parsed = new URL(targetUrl);
    hostname = normalizeHostname(parsed.hostname);
    port = parsed.port || (parsed.protocol === "https:" ? "443" : parsed.protocol === "http:" ? "80" : "");
  } catch {
    return false;
  }
  if (!hostname) return false;

  for (const rawRule of noProxy.split(",")) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === "*") return true;

    let ruleHost = rule;
    let rulePort = "";
    if (rule.startsWith("[")) {
      const closing = rule.indexOf("]");
      if (closing !== -1) {
        ruleHost = rule.slice(1, closing);
        if (rule[closing + 1] === ":") rulePort = rule.slice(closing + 2);
      }
    } else {
      const colonIdx = rule.lastIndexOf(":");
      if (colonIdx > 0 && !rule.includes("::")) {
        ruleHost = rule.slice(0, colonIdx);
        rulePort = rule.slice(colonIdx + 1);
      }
    }

    if (rulePort && port && rulePort !== port) continue;
    const cleanedRuleHost = ruleHost.replace(/^\.+/, "");
    if (!cleanedRuleHost) continue;
    if (hostname === cleanedRuleHost || hostname.endsWith(`.${cleanedRuleHost}`)) {
      return true;
    }
  }
  return false;
}

function selectProxyForProtocol(
  targetUrl: string | undefined,
  proxies: { httpProxy?: string; httpsProxy?: string }
): string | undefined {
  if (!targetUrl) return proxies.httpsProxy ?? proxies.httpProxy;
  try {
    const { protocol } = new URL(targetUrl);
    if (protocol === "http:") return proxies.httpProxy;
    return proxies.httpsProxy ?? proxies.httpProxy;
  } catch {
    return proxies.httpsProxy ?? proxies.httpProxy;
  }
}

/**
 * Resolves the active global InkVoice outbound proxy URL for a given target URL.
 * Returns `null` when InkVoice is in default direct mode or when the target matches `noProxy`.
 */
export function resolveGlobalOutboundProxyUrl(
  targetUrl?: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const globalCfg = getActiveOutboundProxyConfig(env);
  if (!globalCfg.enabled) return null;
  if (shouldBypassNoProxy(targetUrl, globalCfg.noProxy)) return null;
  return selectProxyForProtocol(targetUrl, globalCfg) ?? null;
}

export function resolveProviderOutboundProxyRoute(
  selection: ProviderProxySelection | null | undefined,
  targetUrl?: string,
  env: NodeJS.ProcessEnv = process.env
): EffectiveOutboundProxyRoute {
  const globalCfg = getActiveOutboundProxyConfig(env);
  const proxyMode = selection?.proxyMode ?? null;

  if (proxyMode === "direct") {
    return {
      mode: "direct",
      source: "provider_direct",
      noProxy: globalCfg.noProxy,
      dispatcherKind: globalCfg.enabled ? "direct_agent" : "global"
    };
  }

  if (proxyMode === "env") {
    const shell = resolveShellEnvProxyConfig(env);
    const chosen = shouldBypassNoProxy(targetUrl, shell.noProxy)
      ? undefined
      : selectProxyForProtocol(targetUrl, shell);
    if (chosen) {
      return {
        mode: "proxy",
        source: "provider_env",
        proxyUrl: chosen,
        displayProxyUrl: sanitizeProxyUrlForDisplay(chosen),
        noProxy: shell.noProxy,
        dispatcherKind: "env_agent"
      };
    }
    return {
      mode: "direct",
      source: "provider_env",
      noProxy: shell.noProxy,
      dispatcherKind: globalCfg.enabled ? "direct_agent" : "global"
    };
  }

  if (proxyMode === "custom") {
    const customUrl = normalizeHttpProxyUrl(selection?.proxyUrl);
    const loopbackNoProxy = LOOPBACK_NO_PROXY.join(",");
    if (customUrl && !shouldBypassNoProxy(targetUrl, loopbackNoProxy)) {
      return {
        mode: "proxy",
        source: "provider_custom",
        proxyUrl: customUrl,
        displayProxyUrl: sanitizeProxyUrlForDisplay(customUrl),
        noProxy: loopbackNoProxy,
        dispatcherKind: "custom_agent"
      };
    }
    return {
      mode: "direct",
      source: "provider_custom",
      noProxy: loopbackNoProxy,
      dispatcherKind: globalCfg.enabled ? "direct_agent" : "global"
    };
  }

  // Default (proxyMode unset/null): follow global InkVoice policy (direct by default).
  if (globalCfg.enabled) {
    const chosen = shouldBypassNoProxy(targetUrl, globalCfg.noProxy)
      ? undefined
      : selectProxyForProtocol(targetUrl, globalCfg);
    if (chosen) {
      return {
        mode: "proxy",
        source: globalCfg.source === "inkvoice_proxy_url" ? "global_proxy_url" : "global_env_opt_in",
        proxyUrl: chosen,
        displayProxyUrl: sanitizeProxyUrlForDisplay(chosen),
        noProxy: globalCfg.noProxy,
        dispatcherKind: "global"
      };
    }
  }

  return {
    mode: "direct",
    source: "default_direct",
    noProxy: globalCfg.noProxy,
    dispatcherKind: "global"
  };
}

function getDirectDispatcher(): Agent {
  if (!directDispatcherCache) {
    directDispatcherCache = new Agent();
  }
  return directDispatcherCache;
}

function getProxyDispatcher(httpProxy: string | undefined, httpsProxy: string | undefined, noProxy: string): EnvHttpProxyAgent {
  const key = `${httpProxy ?? ""}|${httpsProxy ?? ""}|${noProxy}`;
  const existing = proxyDispatcherCache.get(key);
  if (existing) return existing;
  if (proxyDispatcherCache.size >= MAX_CACHED_DISPATCHERS) {
    const oldestKey = proxyDispatcherCache.keys().next().value;
    if (oldestKey) {
      const oldest = proxyDispatcherCache.get(oldestKey);
      proxyDispatcherCache.delete(oldestKey);
      void oldest?.close().catch(() => {});
    }
  }
  const agent = new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy });
  proxyDispatcherCache.set(key, agent);
  return agent;
}

function extractUrlString(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  if (typeof Request !== "undefined" && input instanceof Request) return input.url;
  return String(input);
}

function extractErrorCauseDetails(error: unknown): {
  errorName: string;
  errorMessage: string;
  causeCode?: string;
  causeMessage?: string;
} {
  const err = error as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown } | null;
  const errorName = typeof err?.name === "string" ? err.name : "Error";
  const errorMessage = typeof err?.message === "string" ? err.message : String(error);
  let causeCode = typeof err?.code === "string" ? err.code : undefined;
  let causeMessage: string | undefined;

  let current = err?.cause;
  let depth = 0;
  while (current && typeof current === "object" && depth < 4) {
    const c = current as { code?: unknown; message?: unknown; name?: unknown; cause?: unknown };
    if (!causeCode && typeof c.code === "string") causeCode = c.code;
    if (!causeMessage && typeof c.message === "string" && c.message !== errorMessage) {
      causeMessage = c.message;
    }
    current = c.cause;
    depth += 1;
  }

  return {
    errorName,
    errorMessage,
    ...(causeCode ? { causeCode } : {}),
    ...(causeMessage ? { causeMessage } : {})
  };
}

export function createOutboundFetch(
  selection?: ProviderProxySelection | null,
  options: {
    baseFetch?: typeof fetch;
    env?: NodeJS.ProcessEnv;
    onTransportFailure?: (failure: OutboundTransportFailure) => void;
  } = {}
): typeof fetch {
  const env = options.env ?? process.env;
  return async (input, init) => {
    const url = extractUrlString(input);
    const route = resolveProviderOutboundProxyRoute(selection, url, env);
    const startedAt = Date.now();
    try {
      if (options.baseFetch || route.dispatcherKind === "global") {
        const fn = options.baseFetch ?? globalThis.fetch;
        return await fn(input, init);
      }

      let dispatcher: Dispatcher;
      if (route.dispatcherKind === "direct_agent") {
        dispatcher = getDirectDispatcher();
      } else if (route.dispatcherKind === "env_agent") {
        const shell = resolveShellEnvProxyConfig(env);
        dispatcher = getProxyDispatcher(shell.httpProxy, shell.httpsProxy, shell.noProxy);
      } else {
        dispatcher = getProxyDispatcher(route.proxyUrl, route.proxyUrl, route.noProxy);
      }

      return (await undiciFetch(
        input as Parameters<typeof undiciFetch>[0],
        {
          ...(init as Parameters<typeof undiciFetch>[1]),
          dispatcher
        }
      )) as unknown as Response;
    } catch (error) {
      const details = extractErrorCauseDetails(error);
      options.onTransportFailure?.({
        url,
        elapsedMs: Date.now() - startedAt,
        route,
        ...details
      });
      throw error;
    }
  };
}

export function formatRouteLabel(route: EffectiveOutboundProxyRoute): string {
  if (route.mode === "proxy" && route.displayProxyUrl) {
    return `proxy ${route.displayProxyUrl} (${route.source})`;
  }
  return `direct (${route.source})`;
}

export function isConnectionOrTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const name = error.name || "";
  const message = error.message || "";
  if (
    name === "APIConnectionTimeoutError" ||
    name === "APIConnectionError" ||
    name === "TimeoutError" ||
    name === "ConnectTimeoutError"
  ) {
    return true;
  }
  if (/request timed out|connection error|fetch failed|ssl connection timeout|econnrefused|enotfound|etimedout|econnreset|und_err_connect_timeout/i.test(message)) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = "code" in cause && typeof (cause as { code?: unknown }).code === "string" ? (cause as { code: string }).code : "";
    if (/^(UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EHOSTUNREACH)$/i.test(code)) {
      return true;
    }
  }
  return false;
}

export function formatOutboundConnectionError(input: {
  error: unknown;
  targetLabel?: string;
  baseUrl?: string | null;
  route: EffectiveOutboundProxyRoute;
  failure?: OutboundTransportFailure | null;
  totalElapsedMs?: number;
}): string {
  const details = extractErrorCauseDetails(input.error);
  const causeCode = input.failure?.causeCode ?? details.causeCode;
  const elapsedMs = input.totalElapsedMs ?? input.failure?.elapsedMs;
  const elapsedText =
    typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0
      ? `${(elapsedMs / 1000).toFixed(1)}s`
      : null;

  let endpoint = input.baseUrl?.trim() || input.failure?.url || "";
  try {
    if (endpoint) endpoint = new URL(endpoint).origin;
  } catch {
    // Keep raw string.
  }

  const target = [input.targetLabel, endpoint ? `(${endpoint})` : ""].filter(Boolean).join(" ");
  const routeText =
    input.route.mode === "proxy" && input.route.displayProxyUrl
      ? `via proxy ${input.route.displayProxyUrl}`
      : "via direct connection";
  const meta = [causeCode, elapsedText].filter(Boolean).join(", ");
  const hint =
    input.route.mode === "proxy"
      ? "Check proxy routing/node health or switch this provider to Direct in Settings."
      : "Check network/endpoint reachability, or configure a proxy for this provider in Settings (or set INKVOICE_PROXY_URL / INKVOICE_USE_ENV_PROXY=1).";

  const baseMessage = details.errorMessage.replace(/\.$/, "");
  return `${baseMessage}${target ? ` contacting ${target}` : ""} ${routeText}${meta ? ` [${meta}]` : ""}. ${hint}`;
}

export function resetEnvProxyStateForTests() {
  configuredGlobalState = null;
  if (directDispatcherCache) {
    void directDispatcherCache.close().catch(() => {});
    directDispatcherCache = null;
  }
  for (const agent of proxyDispatcherCache.values()) {
    void agent.close().catch(() => {});
  }
  proxyDispatcherCache.clear();
}
