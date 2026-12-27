# Security Policy

## Deployment & Local Security Model

- By default, InkVoice binds to `127.0.0.1:4318` for local personal use.
- Loopback servers enforce `Host` and cross-origin `Origin` checks to mitigate DNS rebinding and cross-site request/WebSocket hijacking.
- Binding to a non-loopback interface (e.g., `INKVOICE_HOST=0.0.0.0`) **refuses to start without authentication** (`INKVOICE_AUTH_ENABLED=1` with `INKVOICE_AUTH_USERNAME` and `INKVOICE_AUTH_PASSWORD`), unless explicitly overridden with `--allow-unauthenticated` / `INKVOICE_ALLOW_UNAUTHENTICATED_REMOTE=1` behind a trusted authenticating HTTPS reverse proxy.
- When authentication is enabled, login attempts are rate-limited per client IP (`HTTP 429`), sessions can be cleared via `POST /api/auth/logout`, and auth cookies automatically include the `Secure` attribute over HTTPS (including `X-Forwarded-Proto: https`).
- API keys stored in InkVoice settings are redacted in HTTP API responses, and `/api/health` does not disclose internal filesystem paths.
- **Never expose InkVoice directly to the public internet or untrusted LANs without authentication and TLS.**

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Instead, report it privately via GitHub Security Advisories (or contact the maintainer directly) with:

- A clear description of the issue and affected component/file
- Reproduction steps or proof of concept
- Suggested mitigation (if available)

We aim to acknowledge reports promptly and release fixes responsibly.
