import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeConfig, publicConfig, resolveConfiguredModel } from "../config.js";
import {
  createOutboundFetch,
  formatOutboundConnectionError,
  formatOutboundProxyStartupSummary,
  resetEnvProxyStateForTests,
  resolveEnvProxyConfig,
  resolveGlobalOutboundProxyUrl,
  resolveProviderOutboundProxyRoute,
  sanitizeProxyUrlForDisplay,
  shouldBypassNoProxy,
  type OutboundTransportFailure
} from "../envProxy.js";
import { mergeModelConfigSecrets, redactModelConfigSecrets } from "../security.js";

describe("outbound proxy policy (default-direct, explicit opt-in)", () => {
  afterEach(() => {
    resetEnvProxyStateForTests();
  });

  it("connects directly by default even when shell HTTP_PROXY / HTTPS_PROXY are set", () => {
    const env = {
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "localhost,127.0.0.1"
    };
    const resolved = resolveEnvProxyConfig(env);
    expect(resolved.enabled).toBe(false);
    expect(resolved.source).toBe("none");
    expect(resolved.ignoredShellEnvProxy).toBe(true);
    expect(resolved.httpProxy).toBeUndefined();
    expect(resolved.httpsProxy).toBeUndefined();
    expect(resolveGlobalOutboundProxyUrl("https://api.openai.com/v1", env)).toBeNull();

    const summary = formatOutboundProxyStartupSummary(resolved);
    expect(summary.mode).toBe("direct");
    expect(summary.ignoredShellEnvProxy).toBe(true);
    expect(summary.hint).toMatch(/INKVOICE_PROXY_URL/);
  });

  it("enables global proxy when INKVOICE_PROXY_URL is explicitly configured and redacts credentials in logs", () => {
    const env = {
      INKVOICE_PROXY_URL: "http://alice:s3cr3t@127.0.0.1:7890",
      INKVOICE_NO_PROXY: "api.deepseek.com"
    };
    const resolved = resolveEnvProxyConfig(env);
    expect(resolved.enabled).toBe(true);
    expect(resolved.source).toBe("inkvoice_proxy_url");
    expect(resolved.httpsProxy).toBe("http://alice:s3cr3t@127.0.0.1:7890/");
    expect(resolved.noProxy.split(",")).toEqual(
      expect.arrayContaining(["api.deepseek.com", "localhost", "127.0.0.1", "::1"])
    );
    expect(resolveGlobalOutboundProxyUrl("https://api.openai.com/v1", env)).toBe(
      "http://alice:s3cr3t@127.0.0.1:7890/"
    );
    expect(resolveGlobalOutboundProxyUrl("https://api.deepseek.com/v1", env)).toBeNull();
    expect(resolveGlobalOutboundProxyUrl("http://127.0.0.1:8000/v1", env)).toBeNull();

    const summary = formatOutboundProxyStartupSummary(resolved);
    expect(summary.mode).toBe("proxy");
    expect(summary.httpsProxy).toBe("http://***:***@127.0.0.1:7890");
    expect(JSON.stringify(summary)).not.toContain("s3cr3t");
  });

  it("enables shell env proxy when INKVOICE_USE_ENV_PROXY=1", () => {
    const env = {
      INKVOICE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: ".internal.corp"
    };
    const resolved = resolveEnvProxyConfig(env);
    expect(resolved.enabled).toBe(true);
    expect(resolved.source).toBe("env_opt_in");
    expect(resolved.httpsProxy).toBe("http://127.0.0.1:7890/");
    expect(resolved.ignoredShellEnvProxy).toBe(false);
  });

  it("resolves per-provider proxy routes cleanly (default, direct, env, custom)", () => {
    const shellEnv = {
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "api.deepseek.com"
    };

    // Default provider ignores shell proxy unless globally opted in
    const defaultRoute = resolveProviderOutboundProxyRoute(
      { proxyMode: null, proxyUrl: null },
      "https://xmapi.site/v1/responses",
      shellEnv
    );
    expect(defaultRoute.mode).toBe("direct");
    expect(defaultRoute.source).toBe("default_direct");
    expect(defaultRoute.dispatcherKind).toBe("global");

    // Provider opted into env proxy uses shell proxy (respecting NO_PROXY)
    const envRoute = resolveProviderOutboundProxyRoute(
      { proxyMode: "env", proxyUrl: null },
      "https://api.openai.com/v1/responses",
      shellEnv
    );
    expect(envRoute.mode).toBe("proxy");
    expect(envRoute.source).toBe("provider_env");
    expect(envRoute.displayProxyUrl).toBe("http://127.0.0.1:7890");
    expect(envRoute.dispatcherKind).toBe("env_agent");

    const envBypassRoute = resolveProviderOutboundProxyRoute(
      { proxyMode: "env", proxyUrl: null },
      "https://api.deepseek.com/v1/responses",
      shellEnv
    );
    expect(envBypassRoute.mode).toBe("direct");

    // Provider with custom proxy uses its own proxy URL and still bypasses loopback
    const customRoute = resolveProviderOutboundProxyRoute(
      { proxyMode: "custom", proxyUrl: "http://127.0.0.1:8888" },
      "https://api.openai.com/v1/responses",
      {}
    );
    expect(customRoute.mode).toBe("proxy");
    expect(customRoute.source).toBe("provider_custom");
    expect(customRoute.displayProxyUrl).toBe("http://127.0.0.1:8888");
    expect(customRoute.dispatcherKind).toBe("custom_agent");

    const customLoopbackRoute = resolveProviderOutboundProxyRoute(
      { proxyMode: "custom", proxyUrl: "http://127.0.0.1:8888" },
      "http://127.0.0.1:11434/v1/chat/completions",
      {}
    );
    expect(customLoopbackRoute.mode).toBe("direct");

    // Provider forced direct overrides global INKVOICE_PROXY_URL
    const globalProxyEnv = { INKVOICE_PROXY_URL: "http://127.0.0.1:7890" };
    const forcedDirect = resolveProviderOutboundProxyRoute(
      { proxyMode: "direct", proxyUrl: null },
      "https://xmapi.site/v1/responses",
      globalProxyEnv
    );
    expect(forcedDirect.mode).toBe("direct");
    expect(forcedDirect.source).toBe("provider_direct");
    expect(forcedDirect.dispatcherKind).toBe("direct_agent");
  });

  it("matches NO_PROXY rules accurately", () => {
    expect(shouldBypassNoProxy("https://api.deepseek.com/v1", "deepseek.com")).toBe(true);
    expect(shouldBypassNoProxy("https://api.deepseek.com/v1", ".deepseek.com")).toBe(true);
    expect(shouldBypassNoProxy("https://notdeepseek.com/v1", "deepseek.com")).toBe(false);
    expect(shouldBypassNoProxy("http://127.0.0.1:8000/health", "localhost,127.0.0.1")).toBe(true);
    expect(shouldBypassNoProxy("http://[::1]:4318/api/health", "[::1]")).toBe(true);
    expect(shouldBypassNoProxy("https://anything.example.com", "*")).toBe(true);
  });

  it("captures transport failure details and formats actionable connection diagnostics", async () => {
    const failures: OutboundTransportFailure[] = [];
    const baseFetch = vi.fn().mockRejectedValue(
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" })
      })
    ) as unknown as typeof fetch;

    const wrappedFetch = createOutboundFetch(
      { proxyMode: "custom", proxyUrl: "http://user:pass@127.0.0.1:7890" },
      {
        baseFetch,
        env: {},
        onTransportFailure: (failure) => failures.push(failure)
      }
    );

    await expect(wrappedFetch("https://xmapi.site/v1/responses")).rejects.toThrow("fetch failed");
    expect(failures).toHaveLength(1);
    expect(failures[0].causeCode).toBe("UND_ERR_CONNECT_TIMEOUT");
    expect(failures[0].route.mode).toBe("proxy");
    expect(failures[0].route.displayProxyUrl).toBe("http://***:***@127.0.0.1:7890");

    const proxyDiag = formatOutboundConnectionError({
      error: new Error("Request timed out."),
      targetLabel: "xmapi/gpt-6.3-astra",
      baseUrl: "https://xmapi.site/v1",
      route: failures[0].route,
      failure: failures[0],
      totalElapsedMs: 35020
    });
    expect(proxyDiag).toContain("xmapi/gpt-6.3-astra");
    expect(proxyDiag).toContain("https://xmapi.site");
    expect(proxyDiag).toContain("via proxy http://***:***@127.0.0.1:7890");
    expect(proxyDiag).toContain("UND_ERR_CONNECT_TIMEOUT");
    expect(proxyDiag).toContain("35.0s");
    expect(proxyDiag).toContain("switch this provider to Direct");
    expect(proxyDiag).not.toContain("pass");

    const directDiag = formatOutboundConnectionError({
      error: new Error("Request timed out."),
      targetLabel: "openai/gpt-4.1",
      baseUrl: "https://api.openai.com/v1",
      route: resolveProviderOutboundProxyRoute({ proxyMode: "direct" }, "https://api.openai.com/v1", {}),
      totalElapsedMs: 10500
    });
    expect(directDiag).toContain("via direct connection");
    expect(directDiag).toContain("INKVOICE_PROXY_URL");
  });

  it("normalizes, resolves, and redacts provider proxy settings safely", () => {
    const normalized = normalizeConfig({
      models: {
        defaultModelId: "xmapi:gpt-6.3-astra",
        providers: [
          {
            id: "xmapi",
            label: "xmapi",
            baseUrl: "https://xmapi.site/v1",
            apiKey: "sk-live-secret",
            apiStyle: "responses",
            proxyMode: "custom",
            proxyUrl: "http://alice:topsecret@127.0.0.1:7890",
            models: [{ id: "xmapi:gpt-6.3-astra", label: "gpt-6.3-astra", model: "gpt-6.3-astra" }]
          }
        ]
      }
    });

    const resolvedModel = resolveConfiguredModel(null, normalized);
    expect(resolvedModel.proxyMode).toBe("custom");
    expect(resolvedModel.proxyUrl).toBe("http://alice:topsecret@127.0.0.1:7890");

    const pub = publicConfig(normalized);
    expect(pub.models.providers[0].proxyMode).toBe("custom");
    expect(pub.models.providers[0].proxyUrl).toBe("http://***:***@127.0.0.1:7890");
    expect(JSON.stringify(pub)).not.toContain("topsecret");

    const redacted = redactModelConfigSecrets(normalized);
    expect(redacted.models.providers[0].proxyUrl).toContain("********");
    expect(redacted.models.providers[0].proxyUrl).not.toContain("topsecret");

    // Re-saving redacted config preserves original proxy password
    const merged = mergeModelConfigSecrets(redacted, normalized);
    expect(merged.models.providers[0].proxyUrl).toBe("http://alice:topsecret@127.0.0.1:7890");
    expect(sanitizeProxyUrlForDisplay("http://127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
  });
});
