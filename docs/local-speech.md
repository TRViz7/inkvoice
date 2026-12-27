# Speech Setup (Cloud Zero-Setup & Optional Local Services)

InkVoice runs speech around the conversation runtime:

```text
browser microphone -> local voice activity detection -> turn recording -> InkVoice gateway -> ASR (Groq / SiliconFlow / OpenAI / Local FunASR)
transcription -> conversation runtime -> streamed assistant text -> TTS (Edge TTS / OpenAI TTS / Azure / MiniMax / optional local GPU engines) -> browser audio
```

Recordings and generated audio are not written to SQLite or transcript events.

## Default Mode: Zero Overhead (Speech Off Until Enabled)

Out of the box, **both ASR and TTS are disabled (`off`)**:
- Zero model downloads during `npm install` or `inkvoice setup`.
- Zero background Edge TTS WebSockets or ONNX memory usage.
- Ideal when using InkVoice primarily as a live whiteboard MCP server with **Antigravity / Codex / Claude / Cursor**.

Whenever you want voice conversation in the browser, enable it on demand from `/settings` -> **Speech Services (ASR / TTS)** or via CLI / `.env`.

## Recommended Quick Start: Built-in Lightweight Local ASR or Free Cloud Presets

Core InkVoice is **100% pure Node.js** — you do **not** need Python, a GPU, `ffmpeg`, or any separate speech daemon to use full live voice conversations.

### 1. Speech Recognition (ASR)

Open `/settings` -> **Speech Services (ASR / TTS)** and pick a preset:

- **Built-in Lightweight Local ASR (Offline, ~270 MB, CPU-only, Zero Python/GPU/ffmpeg — recommended for offline)**:
  - Runs `SenseVoiceSmall INT8 (ONNX)` inside the InkVoice Node gateway via `sherpa-onnx-node` (zh / en / yue / ja / ko with punctuation).
  - Click **Built-in Local (~270 MB)** -> **Download & Enable** in `/settings`, or run:
    ```bash
    node ./bin/inkvoice.mjs asr install           # download runtime + model & enable local ASR
    node ./bin/inkvoice.mjs asr install --with-tts # also enable built-in Edge TTS
    node ./bin/inkvoice.mjs asr remove            # uninstall and reclaim disk space
    ```
  - Loads lazily on first utterance and automatically unloads from RAM after 10 minutes of inactivity (override via `INKVOICE_LOCAL_ASR_IDLE_UNLOAD_MS`).
  - Browser recordings are converted to 16 kHz mono WAV in the browser via Web Audio API, so `ffmpeg` is not required.
- **Groq (Free & Fast cloud)**:
  1. Sign up at [console.groq.com](https://console.groq.com) (free tier, no credit card required) and create an API key (`gsk_...`).
  2. Click the **Groq** preset in `/settings` and paste your API key, or set:
     ```env
     INKVOICE_ASR_BASE_URL=https://api.groq.com/openai/v1
     INKVOICE_ASR_API_KEY=gsk_your_key_here
     INKVOICE_ASR_MODEL=whisper-large-v3-turbo
     ```
- **SiliconFlow (Mainland China direct access)**:
  ```env
  INKVOICE_ASR_BASE_URL=https://api.siliconflow.cn/v1
  INKVOICE_ASR_API_KEY=sk_your_key_here
  INKVOICE_ASR_MODEL=FunAudioLLM/SenseVoiceSmall
  ```
- **OpenAI (or any OpenAI-compatible `/audio/transcriptions` gateway)**:
  ```env
  INKVOICE_ASR_BASE_URL=https://api.openai.com/v1
  INKVOICE_ASR_API_KEY=sk_your_key_here
  INKVOICE_ASR_MODEL=gpt-4o-mini-transcribe
  ```

### 2. Speech Synthesis (TTS)

- **Edge TTS (Built-in Pure Node.js & Free — opt-in)**:
  Off by default; select **Edge TTS** in `/settings` (or set `INKVOICE_TTS_PROVIDER=edgetts` in `.env`) for zero-Python, zero-download speech synthesis:
  ```env
  INKVOICE_TTS_PROVIDER=edgetts
  INKVOICE_EDGETTS_VOICE=zh-CN-XiaoxiaoNeural
  INKVOICE_EDGETTS_RATE=+0%
  INKVOICE_EDGETTS_PITCH=+0Hz
  INKVOICE_EDGETTS_VOLUME=+0%
  # Optional proxy if your network cannot reach Microsoft Edge directly:
  # INKVOICE_EDGETTS_PROXY=http://127.0.0.1:7890
  ```
  - Without `ffmpeg`, Edge TTS synthesizes and plays MP3 cleanly in pure Node.js.
  - When `ffmpeg` is available on `PATH`, Edge TTS automatically upgrades to low-latency streaming PCM16 audio.
  - > Note: Edge TTS connects to Microsoft Edge's online Read Aloud WebSocket endpoint without an official SLA. For commercial or production workloads, prefer Azure Speech (free F0 tier includes 500k neural characters/month), OpenAI TTS, MiniMax, or a self-hosted local TTS engine below.

- **OpenAI-compatible TTS (`/v1/audio/speech`)**:
  ```env
  INKVOICE_TTS_PROVIDER=openai
  INKVOICE_OPENAI_TTS_BASE_URL=https://api.openai.com/v1
  INKVOICE_OPENAI_TTS_API_KEY=sk_your_key_here
  INKVOICE_OPENAI_TTS_MODEL=gpt-4o-mini-tts
  INKVOICE_OPENAI_TTS_VOICE=alloy
  INKVOICE_OPENAI_TTS_SPEED=1
  ```

## Optional Local Companion Services (`services/`)

If you want fully offline or local-GPU speech processing, the repository provides optional thin HTTP adapter services under `services/funasr`, `services/cosyvoice`, `services/kittentts`, and `services/sherpa-tts`. They use separate `uv` environments because their PyTorch and model dependency versions differ. No model weights are bundled in this repository.

### Prerequisites (FunASR / CosyVoice)

- Python 3.10+ and [`uv`](https://docs.astral.sh/uv/)
- `ffmpeg`, `sox`, and `libsox-dev`
- For GPU inference on WSL2, use the Windows NVIDIA driver exposed via `/dev/dxg` (do not install a Linux NVIDIA driver inside WSL)
- For CosyVoice, clone [FunAudioLLM/CosyVoice](https://github.com/FunAudioLLM/CosyVoice) recursively (for example at `./services/cosyvoice/CosyVoice`)

Create or refresh the locked environments from the repository root:

```bash
uv sync --project services/funasr --frozen
uv sync --project services/cosyvoice --frozen
```

Copy each service's `.env.example` to `.env` when overriding defaults.

### Models

FunASR downloads `iic/SenseVoiceSmall` and FSMN VAD through ModelScope on first load. Set `FUNASR_MODEL_PATH` and `FUNASR_VAD_MODEL_PATH` in `services/funasr/.env` to local snapshot directories for fully offline startups.

Download the SFT model used by CosyVoice:

```bash
cd ./services/cosyvoice/CosyVoice
../.venv/bin/python -c "from modelscope import snapshot_download; snapshot_download('iic/CosyVoice-300M-SFT', local_dir='pretrained_models/CosyVoice-300M-SFT')"
```

### Start the local services

Run one process per model (inference is serialized inside each service):

```bash
./services/funasr/run.sh
./services/cosyvoice/run.sh
```

The scripts bind only to localhost and expose:

```text
GET  http://127.0.0.1:8000/health
POST http://127.0.0.1:8000/v1/audio/transcriptions
GET  http://127.0.0.1:50000/health
POST http://127.0.0.1:50000/inference_sft
POST http://127.0.0.1:50000/inference_zero_shot
```

### KittenTTS local adapter

`services/kittentts` provides a drop-in local adapter for [KittenTTS](https://github.com/KittenML/KittenTTS) on port `50001`. Follow [services/kittentts/README.md](../services/kittentts/README.md), then configure:

```env
INKVOICE_TTS_PROVIDER=kittentts
INKVOICE_KITTENTTS_BASE_URL=http://127.0.0.1:50001
INKVOICE_KITTENTTS_SPEAKER=Bella
INKVOICE_KITTENTTS_SAMPLE_RATE=24000
```

## InkVoice `.env` configuration

### FunASR + CosyVoice

```env
INKVOICE_FUNASR_BASE_URL=http://127.0.0.1:8000
INKVOICE_FUNASR_MODEL=sensevoice
INKVOICE_TTS_PROVIDER=cosyvoice
INKVOICE_COSYVOICE_BASE_URL=http://127.0.0.1:50000
INKVOICE_COSYVOICE_MODE=sft
INKVOICE_COSYVOICE_SPEAKER=中文女
INKVOICE_COSYVOICE_SAMPLE_RATE=22050
```

For CosyVoice 2/3 zero-shot voice cloning, use a consented prompt WAV and set:

```env
INKVOICE_COSYVOICE_MODE=zero_shot
INKVOICE_COSYVOICE_PROMPT_WAV=/path/to/prompt.wav
INKVOICE_COSYVOICE_PROMPT_TEXT=参考音频中逐字说出的文字
INKVOICE_COSYVOICE_SAMPLE_RATE=24000
```

### Azure Speech TTS

```env
INKVOICE_TTS_PROVIDER=azure
INKVOICE_AZURE_SPEECH_ENDPOINT=https://eastasia.api.cognitive.microsoft.com
INKVOICE_AZURE_SPEECH_KEY=replace-with-your-api-key
INKVOICE_AZURE_SPEECH_VOICE=zh-CN-XiaoxiaoNeural
INKVOICE_AZURE_SPEECH_STYLE=chat
```

### MiniMax TTS

For a mainland China account:

```env
INKVOICE_TTS_PROVIDER=minimax
INKVOICE_MINIMAX_ENDPOINT=https://api.minimaxi.com/v1/t2a_v2
INKVOICE_MINIMAX_API_KEY=replace-with-your-api-key
INKVOICE_MINIMAX_GROUP_ID=replace-if-required-by-your-account
INKVOICE_MINIMAX_MODEL=speech-2.8-turbo
INKVOICE_MINIMAX_VOICE_ID=Chinese (Mandarin)_Lyrical_Voice
INKVOICE_MINIMAX_LANGUAGE_BOOST=Chinese
INKVOICE_MINIMAX_SPEED=1
INKVOICE_MINIMAX_VOLUME=1
INKVOICE_MINIMAX_PITCH=0
INKVOICE_MINIMAX_SAMPLE_RATE=32000
```

International accounts use `https://api.minimax.io/v1/t2a_v2` (or `https://api-uw.minimax.io/v1/t2a_v2`). Do not mix an international endpoint with a mainland China API key. Set `INKVOICE_TTS_TIMEOUT_MS` and `INKVOICE_TTS_MAX_RESPONSE_BYTES` to override shared TTS limits.

## Behavior and limits

- The browser records WebM/Opus, Ogg/Opus, or MP4 depending on browser support.
- Manual voice input inserts the transcription into the composer and waits for confirmation.
- Live voice conversation detects speech locally, ends the turn after ~900 ms of silence, submits the transcription, reads the reply, and resumes listening.
- While a reply is streaming or spoken, sustained user speech stops playback and interrupts with the next turn.
- Wake-word listening defaults to `你好 InkVoice` (customizable in `/settings`), using local browser VAD so audio is only uploaded on detected utterances.
- Automatic reading speaks completed sentences as assistant text streams, excluding code fences, reasoning, tools, and errors.
- Default max recording size is 20 MiB. Speech failures never block text conversation.

## Microphone access

Browsers expose `getUserMedia` only in a secure context (`https://...` or `http://localhost:<port>` / `http://127.0.0.1:<port>`). Accessing InkVoice over a plain HTTP LAN IP disables microphone APIs before the app can request permission.
