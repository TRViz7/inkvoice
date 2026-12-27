import type { EditableInkVoiceConfig, SpeechSettings } from "../shared/types.js";

export const REDACTED_SECRET_MASK = "••••••••";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isLoopbackAddress(host: string | undefined | null): boolean {
  if (!host) return false;
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return false;
  return LOOPBACK_HOSTS.has(trimmed);
}

function extractHostnameFromHostHeader(hostHeader: string): string | null {
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const endBracket = trimmed.indexOf("]");
    if (endBracket < 0) return null;
    return trimmed.slice(0, endBracket + 1);
  }
  const colonIndex = trimmed.indexOf(":");
  return colonIndex >= 0 ? trimmed.slice(0, colonIndex) : trimmed;
}

function extractHostnameFromOrigin(originHeader: string): string | null {
  try {
    const parsed = new URL(originHeader.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export interface RemoteBindSecurityInput {
  boundHost: string;
  authEnabled: boolean;
  allowUnauthenticatedRemote?: boolean;
}

/**
 * Prevents accidental exposure of an unauthenticated InkVoice server on a
 * non-loopback network interface (e.g. 0.0.0.0) without explicit opt-in.
 */
export function validateRemoteBindSecurity(input: RemoteBindSecurityInput): LocalRequestSecurityResult {
  if (isLoopbackAddress(input.boundHost) || input.authEnabled) {
    return { allowed: true };
  }
  if (input.allowUnauthenticatedRemote) {
    return {
      allowed: true,
      reason:
        "Binding to a non-loopback interface without built-in authentication is explicitly enabled; ensure an authenticating HTTPS reverse proxy is in front."
    };
  }
  return {
    allowed: false,
    reason:
      `Refusing to bind non-loopback host "${input.boundHost}" without authentication. ` +
      `Set INKVOICE_AUTH_ENABLED=1 with INKVOICE_AUTH_USERNAME and INKVOICE_AUTH_PASSWORD, ` +
      `or pass --allow-unauthenticated (INKVOICE_ALLOW_UNAUTHENTICATED_REMOTE=1) only behind a trusted authenticating reverse proxy.`
  };
}

export interface LocalRequestSecurityInput {
  boundHost: string;
  method: string;
  path: string;
  hostHeader?: string | string[] | undefined;
  originHeader?: string | string[] | undefined;
}

export interface LocalRequestSecurityResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Protects loopback-bound servers against DNS rebinding and cross-site
 * requests / WebSocket hijacking even when optional Basic Auth is disabled.
 */
export function validateLocalRequestSecurity(input: LocalRequestSecurityInput): LocalRequestSecurityResult {
  if (!isLoopbackAddress(input.boundHost)) {
    return { allowed: true };
  }

  const hostRaw = Array.isArray(input.hostHeader) ? input.hostHeader[0] : input.hostHeader;
  if (hostRaw) {
    const hostname = extractHostnameFromHostHeader(hostRaw);
    if (!hostname || !isLoopbackAddress(hostname)) {
      return { allowed: false, reason: "Invalid Host header for loopback server." };
    }
  }

  const originRaw = Array.isArray(input.originHeader) ? input.originHeader[0] : input.originHeader;
  const method = input.method.toUpperCase();
  const requiresOriginCheck =
    !SAFE_HTTP_METHODS.has(method) || input.path === "/events" || input.path === "/mcp/runtime";

  if (requiresOriginCheck && originRaw) {
    const originHost = extractHostnameFromOrigin(originRaw);
    if (!originHost || !isLoopbackAddress(originHost)) {
      return { allowed: false, reason: "Cross-origin requests are not allowed for loopback server." };
    }
  }

  return { allowed: true };
}

function maskSecret(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? REDACTED_SECRET_MASK : null;
}

const REDACTED_PROXY_PASSWORD = "********";

function maskProxyUrlCredentials(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!parsed.password) return trimmed;
    parsed.password = REDACTED_PROXY_PASSWORD;
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return trimmed;
  }
}

function resolveUpdatedProxyUrl(incoming: string | null | undefined, existing: string | null | undefined): string | null {
  if (typeof incoming !== "string") return null;
  const trimmed = incoming.trim();
  if (!trimmed) return null;
  try {
    const parsedIncoming = new URL(trimmed);
    if (
      (parsedIncoming.password === REDACTED_PROXY_PASSWORD ||
        decodeURIComponent(parsedIncoming.password) === REDACTED_SECRET_MASK) &&
      existing?.trim()
    ) {
      const parsedExisting = new URL(existing.trim());
      if (
        parsedIncoming.protocol === parsedExisting.protocol &&
        parsedIncoming.host === parsedExisting.host &&
        parsedIncoming.username === parsedExisting.username
      ) {
        return existing.trim();
      }
    }
  } catch {
    // Keep trimmed value if not a parseable URL.
  }
  return trimmed;
}

function resolveUpdatedSecret(incoming: string | null | undefined, existing: string | null | undefined): string | null {
  if (incoming === REDACTED_SECRET_MASK) {
    return existing?.trim() ? existing : null;
  }
  if (typeof incoming !== "string") return null;
  const trimmed = incoming.trim();
  return trimmed || null;
}

export function redactModelConfigSecrets(config: EditableInkVoiceConfig): EditableInkVoiceConfig {
  return {
    ...config,
    models: {
      ...config.models,
      providers: config.models.providers.map((provider) => ({
        ...provider,
        apiKey: maskSecret(provider.apiKey),
        proxyUrl: maskProxyUrlCredentials(provider.proxyUrl),
        models: provider.models.map((model) => ({
          ...model,
          apiKey: maskSecret(model.apiKey)
        }))
      }))
    }
  };
}

export function mergeModelConfigSecrets(
  incoming: EditableInkVoiceConfig,
  existing: EditableInkVoiceConfig
): EditableInkVoiceConfig {
  const existingProviderById = new Map(existing.models.providers.map((provider) => [provider.id, provider]));
  return {
    ...incoming,
    models: {
      ...incoming.models,
      providers: incoming.models.providers.map((provider) => {
        const prevProvider = existingProviderById.get(provider.id);
        const prevModelById = new Map((prevProvider?.models ?? []).map((model) => [model.id, model]));
        return {
          ...provider,
          apiKey: resolveUpdatedSecret(provider.apiKey, prevProvider?.apiKey),
          proxyUrl: resolveUpdatedProxyUrl(provider.proxyUrl, prevProvider?.proxyUrl),
          models: provider.models.map((model) => ({
            ...model,
            apiKey: resolveUpdatedSecret(model.apiKey, prevModelById.get(model.id)?.apiKey)
          }))
        };
      })
    }
  };
}

export function redactSpeechSettingsSecrets(settings: SpeechSettings): SpeechSettings {
  return {
    ...settings,
    transcription: {
      ...settings.transcription,
      apiKey: maskSecret(settings.transcription.apiKey)
    },
    synthesis: {
      ...settings.synthesis,
      openai: settings.synthesis.openai
        ? {
            ...settings.synthesis.openai,
            apiKey: maskSecret(settings.synthesis.openai.apiKey)
          }
        : undefined,
      azure: {
        ...settings.synthesis.azure,
        apiKey: maskSecret(settings.synthesis.azure.apiKey)
      },
      minimax: {
        ...settings.synthesis.minimax,
        apiKey: maskSecret(settings.synthesis.minimax.apiKey)
      }
    }
  };
}

export function mergeSpeechSettingsSecrets(incoming: SpeechSettings, existing: SpeechSettings): SpeechSettings {
  return {
    ...incoming,
    transcription: {
      ...incoming.transcription,
      apiKey: resolveUpdatedSecret(incoming.transcription.apiKey, existing.transcription.apiKey)
    },
    synthesis: {
      ...incoming.synthesis,
      openai: incoming.synthesis.openai
        ? {
            ...incoming.synthesis.openai,
            apiKey: resolveUpdatedSecret(incoming.synthesis.openai.apiKey, existing.synthesis.openai?.apiKey)
          }
        : existing.synthesis.openai,
      azure: {
        ...incoming.synthesis.azure,
        apiKey: resolveUpdatedSecret(incoming.synthesis.azure.apiKey, existing.synthesis.azure.apiKey)
      },
      minimax: {
        ...incoming.synthesis.minimax,
        apiKey: resolveUpdatedSecret(incoming.synthesis.minimax.apiKey, existing.synthesis.minimax.apiKey)
      }
    }
  };
}
