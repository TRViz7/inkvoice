# Sherpa-ONNX InkVoice Local TTS Adapter

Optional local HTTP adapter for [k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) offline TTS models (`kokoro`, `matcha`, `vits`) exposing `GET /health`, `POST /inference_sft`, and `POST /inference_sft_stream` on `127.0.0.1:50002`.

> **License Notice**: `sherpa-onnx` code is `Apache-2.0`, but downloaded model weights and phonemizer assets carry their own licenses. In particular, `espeak-ng-data` used by Kokoro/Matcha is associated with **`GPL-3.0`**, and some VITS-Piper voices carry `CC-BY` or non-commercial terms. Do not bundle downloaded weights into this repository, and review each upstream model card before redistribution or commercial use.

## Setup

Create a Python 3.10+ virtual environment in `services/sherpa-tts/.venv`:

```bash
cd services/sherpa-tts
python3 -m venv .venv
.venv/bin/pip install fastapi uvicorn python-multipart numpy sherpa-onnx
# For CUDA GPU acceleration, install the GPU-enabled sherpa-onnx wheel per upstream docs
cp .env.example .env
```

Download one or more supported model directories from the [sherpa-onnx TTS releases](https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models) into `services/sherpa-tts/models/` (or set `SHERPA_MODELS_DIR` in `.env`):

- `kokoro-multi-lang-v1_1` (24kHz zh/en, 103 speakers)
- `matcha-icefall-zh-en` (16kHz zh/en)
- `vits-piper-zh_CN-xiao_ya-medium` (22kHz fast zh)

Start the service:

```bash
./services/sherpa-tts/run.sh
```

Verify health:

```bash
curl http://127.0.0.1:50002/health
```

## Configure InkVoice

Select **Sherpa-ONNX** in `/settings` -> **Speech Services**, or set in root `.env`:

```env
INKVOICE_TTS_PROVIDER=sherpaonnx
INKVOICE_SHERPAONNX_BASE_URL=http://127.0.0.1:50002
INKVOICE_SHERPAONNX_MODEL=kokoro
INKVOICE_SHERPAONNX_SPEAKER_ID=50
INKVOICE_SHERPAONNX_SPEED=1
INKVOICE_SHERPAONNX_SAMPLE_RATE=24000
```
