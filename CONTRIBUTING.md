# Contributing to InkVoice

Thank you for your interest in contributing to InkVoice!

## Development Setup

```bash
cp .env.example .env
npm install
npm run dev
```

## Verification Before Opening a Pull Request

Please make sure the following checks pass cleanly:

```bash
npm run typecheck
npm test
npm run build
```

## Guidelines

- Keep pull requests focused and include unit tests for new behavior or bug fixes.
- Do not commit secrets, `.env` files, SQLite databases, or model weight binaries.
- If adding third-party fonts, datasets, or dependencies with special licenses (e.g., OFL, GPL, LGPL, Arphic), update [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) and [third-party-assets-manifest.json](./third-party-assets-manifest.json).
- All contributions are licensed under the project's [MIT License](./LICENSE).
