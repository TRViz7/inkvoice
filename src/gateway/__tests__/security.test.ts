import { describe, expect, it } from "vitest";
import {
  authCookieHeader,
  clearAuthCookieHeader,
  isSecureRequest,
  LoginRateLimiter
} from "../auth.js";
import { DEFAULT_CONFIG } from "../config.js";
import {
  REDACTED_SECRET_MASK,
  mergeModelConfigSecrets,
  mergeSpeechSettingsSecrets,
  redactModelConfigSecrets,
  redactSpeechSettingsSecrets,
  validateLocalRequestSecurity,
  validateRemoteBindSecurity
} from "../security.js";
import { resolveLocalSpeechConfig, speechSettingsFromConfig } from "../speech.js";

describe("gateway local request security", () => {
  it("blocks DNS rebinding Host headers on loopback servers", () => {
    expect(
      validateLocalRequestSecurity({
        boundHost: "127.0.0.1",
        method: "GET",
        path: "/api/health",
        hostHeader: "evil.example.com:4318"
      }).allowed
    ).toBe(false);

    expect(
      validateLocalRequestSecurity({
        boundHost: "127.0.0.1",
        method: "GET",
        path: "/api/health",
        hostHeader: "127.0.0.1:4318"
      }).allowed
    ).toBe(true);

    expect(
      validateLocalRequestSecurity({
        boundHost: "127.0.0.1",
        method: "GET",
        path: "/api/health",
        hostHeader: "localhost:4318"
      }).allowed
    ).toBe(true);
  });

  it("blocks cross-origin mutations and WebSocket upgrades on loopback servers", () => {
    expect(
      validateLocalRequestSecurity({
        boundHost: "127.0.0.1",
        method: "POST",
        path: "/api/boards",
        hostHeader: "127.0.0.1:4318",
        originHeader: "https://attacker.example"
      }).allowed
    ).toBe(false);

    expect(
      validateLocalRequestSecurity({
        boundHost: "127.0.0.1",
        method: "GET",
        path: "/events",
        hostHeader: "127.0.0.1:4318",
        originHeader: "https://attacker.example"
      }).allowed
    ).toBe(false);

    expect(
      validateLocalRequestSecurity({
        boundHost: "127.0.0.1",
        method: "POST",
        path: "/api/boards",
        hostHeader: "127.0.0.1:4318",
        originHeader: "http://localhost:5173"
      }).allowed
    ).toBe(true);
  });

  it("does not interfere when bound to a non-loopback host", () => {
    expect(
      validateLocalRequestSecurity({
        boundHost: "0.0.0.0",
        method: "POST",
        path: "/api/boards",
        hostHeader: "inkvoice.internal:4318",
        originHeader: "https://inkvoice.internal"
      }).allowed
    ).toBe(true);
  });

  it("refuses unauthenticated non-loopback bind unless explicitly allowed", () => {
    expect(validateRemoteBindSecurity({ boundHost: "127.0.0.1", authEnabled: false }).allowed).toBe(true);
    expect(validateRemoteBindSecurity({ boundHost: "0.0.0.0", authEnabled: true }).allowed).toBe(true);
    expect(validateRemoteBindSecurity({ boundHost: "0.0.0.0", authEnabled: false }).allowed).toBe(false);
    const optIn = validateRemoteBindSecurity({
      boundHost: "0.0.0.0",
      authEnabled: false,
      allowUnauthenticatedRemote: true
    });
    expect(optIn.allowed).toBe(true);
    expect(optIn.reason).toBeTruthy();
  });

  it("sets Secure flag on auth cookies for HTTPS/proxied requests and enforces login rate limits", () => {
    const cfg = { username: "admin", password: "secret", realm: "InkVoice" };
    expect(authCookieHeader(cfg, { secure: false })).not.toContain("; Secure");
    expect(authCookieHeader(cfg, { secure: true })).toContain("; Secure");
    expect(clearAuthCookieHeader({ secure: true })).toContain("Max-Age=0; Secure");
    expect(isSecureRequest({ "x-forwarded-proto": "https, http" }, "http")).toBe(true);
    expect(isSecureRequest({ "x-forwarded-proto": "http" }, "http")).toBe(false);
    expect(isSecureRequest({}, "https")).toBe(true);

    const limiter = new LoginRateLimiter(2, 60_000);
    expect(limiter.check("1.2.3.4", 1000).allowed).toBe(true);
    limiter.recordFailure("1.2.3.4", 1000);
    limiter.recordFailure("1.2.3.4", 2000);
    const blocked = limiter.check("1.2.3.4", 3000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(limiter.check("1.2.3.4", 62_000).allowed).toBe(true);
    limiter.recordFailure("1.2.3.4", 62_000);
    limiter.recordFailure("1.2.3.4", 62_500);
    limiter.reset("1.2.3.4");
    expect(limiter.check("1.2.3.4", 63_000).allowed).toBe(true);
  });
});

describe("API key redaction and secret preservation", () => {
  it("redacts model provider and per-model API keys while preserving unchanged masks on update", () => {
    const stored = {
      ...DEFAULT_CONFIG,
      models: {
        ...DEFAULT_CONFIG.models,
        providers: [
          {
            ...DEFAULT_CONFIG.models.providers[0],
            apiKey: "sk-real-provider-secret",
            models: [
              {
                ...DEFAULT_CONFIG.models.providers[0].models[0],
                apiKey: "sk-real-model-secret"
              }
            ]
          }
        ]
      }
    };

    const redacted = redactModelConfigSecrets(stored);
    expect(redacted.models.providers[0].apiKey).toBe(REDACTED_SECRET_MASK);
    expect(redacted.models.providers[0].models[0].apiKey).toBe(REDACTED_SECRET_MASK);

    // Submitting unchanged redacted values preserves existing stored secrets.
    const preserved = mergeModelConfigSecrets(redacted, stored);
    expect(preserved.models.providers[0].apiKey).toBe("sk-real-provider-secret");
    expect(preserved.models.providers[0].models[0].apiKey).toBe("sk-real-model-secret");

    // Replacing or clearing keys updates stored secrets.
    const updated = mergeModelConfigSecrets(
      {
        ...redacted,
        models: {
          ...redacted.models,
          providers: [
            {
              ...redacted.models.providers[0],
              apiKey: "sk-new-secret",
              models: [{ ...redacted.models.providers[0].models[0], apiKey: null }]
            }
          ]
        }
      },
      stored
    );
    expect(updated.models.providers[0].apiKey).toBe("sk-new-secret");
    expect(updated.models.providers[0].models[0].apiKey).toBeNull();
  });

  it("redacts and preserves speech provider API keys", () => {
    const base = speechSettingsFromConfig(resolveLocalSpeechConfig({}));
    const stored = {
      ...base,
      transcription: {
        ...base.transcription,
        apiKey: "gsk-real-asr-key"
      },
      synthesis: {
        ...base.synthesis,
        openai: {
          ...(base.synthesis.openai ?? {
            baseUrl: "https://api.openai.com/v1",
            apiKey: null,
            model: "gpt-4o-mini-tts",
            voice: "alloy",
            speed: 1
          }),
          apiKey: "sk-real-openai-tts-key"
        },
        azure: { ...base.synthesis.azure, apiKey: "azure-real-key" },
        minimax: { ...base.synthesis.minimax, apiKey: "minimax-real-key" }
      }
    };

    const redacted = redactSpeechSettingsSecrets(stored);
    expect(redacted.transcription.apiKey).toBe(REDACTED_SECRET_MASK);
    expect(redacted.synthesis.openai?.apiKey).toBe(REDACTED_SECRET_MASK);
    expect(redacted.synthesis.azure.apiKey).toBe(REDACTED_SECRET_MASK);
    expect(redacted.synthesis.minimax.apiKey).toBe(REDACTED_SECRET_MASK);

    const preserved = mergeSpeechSettingsSecrets(redacted, stored);
    expect(preserved.transcription.apiKey).toBe("gsk-real-asr-key");
    expect(preserved.synthesis.openai?.apiKey).toBe("sk-real-openai-tts-key");
    expect(preserved.synthesis.azure.apiKey).toBe("azure-real-key");
    expect(preserved.synthesis.minimax.apiKey).toBe("minimax-real-key");

    const cleared = mergeSpeechSettingsSecrets(
      {
        ...redacted,
        transcription: { ...redacted.transcription, apiKey: null },
        synthesis: {
          ...redacted.synthesis,
          openai: redacted.synthesis.openai ? { ...redacted.synthesis.openai, apiKey: "sk-rotated-openai" } : undefined,
          azure: { ...redacted.synthesis.azure, apiKey: null },
          minimax: { ...redacted.synthesis.minimax, apiKey: "minimax-rotated-key" }
        }
      },
      stored
    );
    expect(cleared.transcription.apiKey).toBeNull();
    expect(cleared.synthesis.openai?.apiKey).toBe("sk-rotated-openai");
    expect(cleared.synthesis.azure.apiKey).toBeNull();
    expect(cleared.synthesis.minimax.apiKey).toBe("minimax-rotated-key");
  });
});
