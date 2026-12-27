# Third-Party Notices

> Last verified: 2026-12-26 · Release: `InkVoice v0.3.0`
> Main project license: `MIT` (`Copyright (c) 2026 zhaoxiao`, see [LICENSE](./LICENSE))

InkVoice's MIT license applies **only to InkVoice's original source code**. Third-party fonts, stroke data, npm packages, and optional external/local speech services remain governed by their own original licenses and copyright notices below.

---

## 1. Bundled Fonts and Stroke Data Assets

InkVoice serves and builds the following static content assets under `/ink-fonts/*`, `/ink-data/*`, and `/ink-licenses.json`:

### 1.1 Excalifont (`excalifont@1.0.0`)
- **License**: SIL Open Font License, Version 1.1 (`OFL-1.1`)
- **Copyright**: `Copyright (c) 2024 by Excalidraw. All rights reserved.`
- **License file**: `node_modules/excalifont/OFL.txt` (emitted and served at `/ink-fonts/OFL.txt`)
- **Obligations**: May be bundled and redistributed with software, must not be sold by itself, and must preserve the copyright notice and `OFL.txt` in all copies.

### 1.2 Xiaolai SC / 小赖字体 (`@chinese-fonts/xiaolai@3.0.0`)
- **Font software license**: SIL Open Font License, Version 1.1 (`OFL-1.1`)
- **Font copyright**: `Copyright 2020-2024 LXGW (https://github.com/lxgw/kose-font)` and `Copyright 2014 Nozomi Seto (SetoFont)` (embedded font metadata: `Xiaolai SC:Version 3.11`)
- **Wrapper package license**: MIT License (`Copyright (c) 2024 KonghaYao`) for the `@chinese-fonts/xiaolai` webfont split wrapper
- **License files**:
  - Full upstream font OFL-1.1 text: [licenses/XIAOLAI-OFL.txt](./licenses/XIAOLAI-OFL.txt) (emitted and served at `/ink-fonts/XIAOLAI-OFL.txt`)
  - npm wrapper license: `node_modules/@chinese-fonts/xiaolai/LICENSE` (emitted and served at `/ink-fonts/XIAOLAI-WRAPPER-LICENSE.txt`)
- **Obligations**: The font files remain strictly under `OFL-1.1` (not the wrapper's MIT license and not InkVoice's MIT license); do not sell the font files by themselves and always keep `XIAOLAI-OFL.txt` with distributions.

### 1.3 Hanzi Writer Data (`hanzi-writer-data@2.0.1`)
- **License**: Arphic Public License (`ARPHICPL.TXT`)
- **Copyright**: `Copyright (C) 1999 Arphic Technology Co., Ltd.` (derived via Make Me a Hanzi / Hanzi Writer Data)
- **License file**: `node_modules/hanzi-writer-data/ARPHICPL.TXT` (emitted and served at `/ink-data/ARPHICPL.TXT`)
- **Redistribution & modification notice**: InkVoice extracts stroke `medians` and partitions them into hash buckets (`welcome.json`, `common.json`, `0.json`–`127.json`). Every generated bucket includes a modification and license notice (`ARPHICPL.TXT` Clause 2(a)), and the full unmodified `ARPHICPL.TXT` is distributed alongside the bucket files under `/ink-data/`. Per `ARPHICPL.TXT` Clause 2, the partitioned stroke data remains freely available under `ARPHICPL.TXT`, while independent InkVoice source code remains under MIT.

---

## 2. Direct Runtime npm Dependencies

| Package | Version Range | License | Purpose |
|---|---|---|---|
| `@chinese-fonts/xiaolai` | `^3.0.0` | Wrapper `MIT` / Font `OFL-1.1` | Chinese handwriting webfont chunks |
| `@fastify/static` | `^8.3.0` | `MIT` | Static web UI serving |
| `@fastify/websocket` | `^11.2.0` | `MIT` | Real-time gateway event stream |
| `@openai/agents` | `^0.13.5` | `MIT` | Built-in API-key agent runtime |
| `@tanstack/react-query` | `^5.90.7` | `MIT` | Client state and request caching |
| `@tanstack/react-router` | `^1.170.18` | `MIT` | Frontend routing |
| `better-sqlite3` | `^12.4.1` | `MIT` (SQLite is Public Domain) | Local SQLite storage |
| `excalifont` | `^1.0.0` | `OFL-1.1` | Latin handwriting webfont |
| `fastify` | `^5.6.2` | `MIT` | Local HTTP/SSE/WebSocket server |
| `hanzi-writer-data` | `2.0.1` | `ARPHICPL.TXT` | Chinese character stroke medians |
| `https-proxy-agent` | `^9.1.0` | `MIT` | Optional HTTP/HTTPS proxy tunneling for pure-Node Edge TTS |
| `lucide-react` | `^0.548.0` | `ISC` | UI icons |
| `nanoid` | `^5.1.6` | `MIT` | Unique ID generation |
| `openai` | `^6.48.0` | `Apache-2.0` | OpenAI-compatible API client |
| `perfect-freehand` | `^1.2.3` | `MIT` | Pressure-sensitive stroke rendering |
| `react` | `^19.2.0` | `MIT` | UI library |
| `react-dom` | `^19.2.0` | `MIT` | DOM renderer |
| `react-markdown` | `^10.1.0` | `MIT` | Markdown rendering |
| `remark-gfm` | `^4.0.1` | `MIT` | GitHub Flavored Markdown plugin |
| `roughjs` | `^4.6.6` | `MIT` | Sketchy vector primitives |
| `undici` | `^7.30.5` | `MIT` | Global HTTP/HTTPS proxy-aware fetch dispatcher (`HTTP_PROXY`/`HTTPS_PROXY`) |
| `ws` | `^8.23.4` | `MIT` | Pure Node.js WebSocket client for Edge TTS |
| `zod` | `^4.1.12` | `MIT` | Runtime schema validation |

---

## 3. Development Dependencies (Build & Test Only)

| Package | License | Purpose |
|---|---|---|
| `@types/better-sqlite3`, `@types/node`, `@types/react`, `@types/react-dom`, `@types/ws` | `MIT` | TypeScript type definitions |
| `@vitejs/plugin-react` | `MIT` | Vite React transform |
| `concurrently` | `MIT` | Dev script runner |
| `jsdom` | `MIT` | DOM test environment |
| `tsx` | `MIT` | TypeScript execution in dev |
| `typescript` | `Apache-2.0` | Type checking and compilation |
| `vite` | `MIT` | Frontend bundler |
| `vitest` | `MIT` | Unit test runner |

---

## 4. Built-in Edge TTS & Optional System `ffmpeg`

InkVoice's built-in Edge TTS client (`src/gateway/edgeTtsWorkerClient.ts`) is implemented in pure Node.js using `ws` (`MIT`) and `https-proxy-agent` (`MIT`) — **no Python packages are required or bundled**.

- **Online service notice**: Edge TTS connects to Microsoft Edge's online Read Aloud endpoint for personal/development convenience; no official Microsoft affiliation, license grant, or commercial SLA is implied.
- **Optional `ffmpeg` CLI**: If the user has `ffmpeg` installed on `PATH`, InkVoice may invoke it as an external child process to stream-decode Edge TTS MP3 chunks into PCM16 for lower latency. `ffmpeg` is not bundled or linked into InkVoice; without it, InkVoice plays pure-Node MP3 responses directly.

---

## 5. Optional Local Speech Companion Adapters (`services/`)

The `services/` directory provides thin local HTTP adapter scripts for optional self-hosted ASR/TTS engines. **No Python virtual environments or model weights are bundled in this repository.** When installing upstream engines or downloading model weights, you must comply with **both** the engine code license and each model's own license:

| Adapter | Upstream Project License | Common Model Weights | Compliance Notes |
|---|---|---|---|
| `services/funasr` | `modelscope/FunASR` (`MIT`) | `iic/SenseVoiceSmall`, `iic/speech_fsmn_vad_*` | Code `MIT` does not cover model weights; verify each ModelScope model card before commercial use or redistribution. |
| `services/cosyvoice` | `FunAudioLLM/CosyVoice` (`Apache-2.0`) | `iic/CosyVoice-300M-SFT`, `iic/CosyVoice2-0.5B` | Follow upstream ModelScope model card terms; obtain explicit consent before zero-shot voice cloning. |
| `services/sherpa-tts` | `k2-fsa/sherpa-onnx` (`Apache-2.0`) | Kokoro-82M (`Apache-2.0`), Matcha-TTS, VITS-Piper, `espeak-ng-data` | Some Piper speaker weights carry `CC-BY` or non-commercial restrictions, and `espeak-ng-data` is associated with **`GPL-3.0`**; evaluate license boundaries before redistributing bundled models. |
| `services/kittentts` | `KittenML/KittenTTS` (`Apache-2.0`) | `KittenML/kitten-tts-mini-0.8`, `KittenML/kitten-tts-2` | Check Hugging Face model cards for weight terms; optional `vLLM` backend is `Apache-2.0`. |

See [docs/local-speech.md](./docs/local-speech.md) for local companion setup instructions.
