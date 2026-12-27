# KittenTTS InkVoice adapter

This is a drop-in local TTS adapter for InkVoice's CosyVoice-compatible route. It
uses the open-source [KittenTTS](https://github.com/KittenML/KittenTTS) Python
package and exposes the same `POST /inference_sft` and
`POST /inference_sft_stream` form fields (`tts_text` and `spk_id`). Both return
mono signed 16-bit PCM. The streaming route sends PCM chunks and reports its
sample rate in `X-Sample-Rate`, matching the CosyVoice adapter protocol.

The default model is the 80M-parameter `kitten-tts-mini-0.8` ONNX model. It is
intended for real-time CPU use and does not need the PyTorch CUDA stack. The
lightweight 0.8 voices are primarily English; use `KittenML/kitten-tts-2` in
`.env` when Chinese quality is more important than latency.

## KittenTTS 2 vLLM on RTX 20-series GPUs

For Chinese output on an RTX 2080 Ti, install the optional vLLM backend and use
FP16 plus 4-bit weights (compute capability 7.5 does not support BF16):

```bash
uv pip install --python .venv/bin/python 'kittenml[vllm]'
```

Then set these values in `.env`:

```env
KITTENTTS_MODEL=KittenML/kitten-tts-2
KITTENTTS_BACKEND=vllm
KITTENTTS_VLLM_DTYPE=float16
KITTENTTS_VLLM_QUANTIZATION=w4a16
KITTENTTS_DEVICE=cuda
```

The official benchmark measured about 0.30 seconds of synthesis per second of
audio on an RTX 2070 with this configuration. vLLM startup is much slower than
regular inference, so keep the process running between requests.

## Try it

Python 3.10--3.12 and `uv` are recommended:

```bash
cd services/kittentts
uv venv --python 3.11
uv pip install -e .
cp .env.example .env
uv run --project . uvicorn app:app --host 127.0.0.1 --port 50001
```

The first start downloads the model into `KITTENTTS_CACHE_DIR`. Later starts
reuse that directory without contacting Hugging Face. Check it with:

```bash
curl http://127.0.0.1:50001/health
curl -X POST http://127.0.0.1:50001/inference_sft \
  -d 'tts_text=你好，这是 KittenTTS 的本地配音测试。' \
  -d 'spk_id=Bella' --output /tmp/kittentts.pcm
```

## Point InkVoice at KittenTTS

Configure `kittentts` (or CosyVoice-compatible mode) in speech
settings (or environment variables):

```env
INKVOICE_TTS_PROVIDER=kittentts
INKVOICE_KITTENTTS_BASE_URL=http://127.0.0.1:50001
INKVOICE_KITTENTTS_SPEAKER=Bella
INKVOICE_KITTENTTS_SAMPLE_RATE=24000
```

No frontend or gateway code change is required. Restore the old `50000` URL to
switch back to CosyVoice. KittenTTS 2 supports voice cloning through its
`reference` argument; this compatibility demo intentionally starts with
built-in voices so the two backends can be compared fairly.

