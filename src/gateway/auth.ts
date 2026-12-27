import { createHmac, timingSafeEqual } from "node:crypto";

export interface BasicAuthConfig {
  username: string;
  password: string;
  realm: string;
}

const AUTH_ENABLED_VALUES = new Set(["1", "true", "on", "yes", "enabled"]);
const AUTH_DISABLED_VALUES = new Set(["0", "false", "off", "no", "disabled"]);
const AUTH_COOKIE_NAME = "inkvoice_auth";
const AUTH_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

export function resolveBasicAuthConfig(env: NodeJS.ProcessEnv = process.env): BasicAuthConfig | null {
  const rawEnabled = env.INKVOICE_AUTH_ENABLED?.trim().toLowerCase();
  if (rawEnabled && AUTH_DISABLED_VALUES.has(rawEnabled)) return null;

  const username = env.INKVOICE_AUTH_USERNAME?.trim() ?? "";
  const password = env.INKVOICE_AUTH_PASSWORD?.trim() ?? "";
  const realm = env.INKVOICE_AUTH_REALM?.trim() || "InkVoice";

  // Standalone InkVoice defaults to no auth for immediate local startup unless explicitly enabled or credentials are provided.
  if (!rawEnabled && (!username || !password)) return null;
  if (rawEnabled && !AUTH_ENABLED_VALUES.has(rawEnabled) && (!username || !password)) return null;

  if (!username || !password) {
    throw new Error(
      "Auth is enabled. Set INKVOICE_AUTH_USERNAME and INKVOICE_AUTH_PASSWORD, or set INKVOICE_AUTH_ENABLED=0."
    );
  }

  return { username, password, realm };
}

export function basicAuthChallenge(config: Pick<BasicAuthConfig, "realm">) {
  return `Basic realm="${escapeHeaderValue(config.realm)}", charset="UTF-8"`;
}

export function isBasicAuthAuthorized(authorization: string | string[] | undefined, config: BasicAuthConfig) {
  const credentials = parseBasicAuthHeader(authorization);
  if (!credentials) return false;

  const usernameMatches = constantTimeEqual(credentials.username, config.username);
  const passwordMatches = constantTimeEqual(credentials.password, config.password);
  return usernameMatches && passwordMatches;
}

export function isAuthCookieAuthorized(cookie: string | string[] | undefined, config: BasicAuthConfig) {
  const cookieValue = parseCookie(cookie, AUTH_COOKIE_NAME);
  if (!cookieValue) return false;
  return constantTimeEqual(cookieValue, authCookieValue(config));
}

export function authCookieHeader(config: BasicAuthConfig, options: { secure?: boolean } = {}) {
  const secureFlag = options.secure ? "; Secure" : "";
  return `${AUTH_COOKIE_NAME}=${authCookieValue(config)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${AUTH_COOKIE_MAX_AGE_SECONDS}${secureFlag}`;
}

export function clearAuthCookieHeader(options: { secure?: boolean } = {}) {
  const secureFlag = options.secure ? "; Secure" : "";
  return `${AUTH_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureFlag}`;
}

export function isSecureRequest(
  headers: Record<string, string | string[] | undefined>,
  protocol?: string
): boolean {
  if (protocol?.toLowerCase() === "https") return true;
  const forwarded = headers["x-forwarded-proto"];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (!raw) return false;
  const first = raw.split(",", 1)[0]?.trim().toLowerCase();
  return first === "https";
}

export class LoginRateLimiter {
  private readonly attempts = new Map<string, number[]>();

  constructor(
    private readonly maxAttempts = 15,
    private readonly windowMs = 15 * 60 * 1000,
    private readonly maxTrackedKeys = 1024
  ) {}

  private prune(key: string, now: number): number[] {
    const cutoff = now - this.windowMs;
    const recent = (this.attempts.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length > 0) this.attempts.set(key, recent);
    else this.attempts.delete(key);
    return recent;
  }

  check(key: string, now = Date.now()): { allowed: boolean; retryAfterSeconds: number } {
    const recent = this.prune(key, now);
    if (recent.length < this.maxAttempts) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const oldest = recent[0] ?? now;
    const retryAfterMs = Math.max(1000, oldest + this.windowMs - now);
    return { allowed: false, retryAfterSeconds: Math.ceil(retryAfterMs / 1000) };
  }

  recordFailure(key: string, now = Date.now()): void {
    const recent = this.prune(key, now);
    recent.push(now);
    this.attempts.set(key, recent);
    if (this.attempts.size > this.maxTrackedKeys) {
      const oldestKey = this.attempts.keys().next().value;
      if (oldestKey && oldestKey !== key) this.attempts.delete(oldestKey);
    }
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }
}

function parseBasicAuthHeader(authorization: string | string[] | undefined) {
  const header = Array.isArray(authorization) ? authorization[0] : authorization;
  if (!header) return null;

  const [scheme, encoded] = header.split(/\s+/, 2);
  if (scheme?.toLowerCase() !== "basic" || !encoded) return null;

  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator < 0) return null;

  return {
    username: decoded.slice(0, separator),
    password: decoded.slice(separator + 1)
  };
}

function parseCookie(cookie: string | string[] | undefined, name: string) {
  const header = Array.isArray(cookie) ? cookie[0] : cookie;
  if (!header) return null;

  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const cookieName = part.slice(0, separator).trim();
    if (cookieName !== name) continue;
    return part.slice(separator + 1).trim();
  }

  return null;
}

function authCookieValue(config: BasicAuthConfig) {
  const signature = createHmac("sha256", `${config.username}\0${config.password}`)
    .update("inkvoice-auth-cookie-v1")
    .digest("base64url");
  return `v1.${signature}`;
}

function constantTimeEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");

  if (leftBuffer.length !== rightBuffer.length) {
    const paddedLength = Math.max(leftBuffer.length, rightBuffer.length);
    const paddedLeft = Buffer.alloc(paddedLength);
    const paddedRight = Buffer.alloc(paddedLength);
    leftBuffer.copy(paddedLeft);
    rightBuffer.copy(paddedRight);
    timingSafeEqual(paddedLeft, paddedRight);
    return false;
  }

  return timingSafeEqual(leftBuffer, rightBuffer);
}

function escapeHeaderValue(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
