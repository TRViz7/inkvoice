from __future__ import annotations

import asyncio
import os
import queue
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import numpy as np
import sherpa_onnx
from fastapi import FastAPI, Form, HTTPException
from fastapi.responses import Response, StreamingResponse

SERVICE_DIR = Path(__file__).resolve().parent
MODELS_DIR = Path(os.getenv("SHERPA_MODELS_DIR", str(SERVICE_DIR / "models"))).expanduser().resolve()
DEFAULT_MODEL = os.getenv("SHERPA_DEFAULT_MODEL", "kokoro").strip().lower() or "kokoro"
PROVIDER = os.getenv("SHERPA_PROVIDER", "cuda").strip().lower() or "cuda"
NUM_THREADS = int(os.getenv("SHERPA_NUM_THREADS", "4"))
MAX_TEXT_LENGTH = int(os.getenv("SHERPA_MAX_TEXT_LENGTH", "1500"))

MODEL_SPECS: dict[str, dict[str, Any]] = {
    "kokoro": {
        "label": "Kokoro-82M v1.1-zh (24kHz 中英双语 103音色)",
        "dir": "kokoro-multi-lang-v1_1",
        "default_sid": 50,
    },
    "matcha": {
        "label": "Matcha-TTS zh-en (16kHz 中英双语)",
        "dir": "matcha-icefall-zh-en",
        "default_sid": 0,
    },
    "vits": {
        "label": "VITS-Piper 小雅 (22kHz 极速中文)",
        "dir": "vits-piper-zh_CN-xiao_ya-medium",
        "default_sid": 0,
    },
}

loaded_models: dict[str, sherpa_onnx.OfflineTts] = {}
inference_lock = asyncio.Lock()


def build_tts_config(model_key: str, provider: str) -> sherpa_onnx.OfflineTtsConfig:
    if model_key == "kokoro":
        m = MODELS_DIR / "kokoro-multi-lang-v1_1"
        if not (m / "model.onnx").is_file():
            raise RuntimeError(f"Kokoro model not found at {m}")
        return sherpa_onnx.OfflineTtsConfig(
            model=sherpa_onnx.OfflineTtsModelConfig(
                kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
                    model=str(m / "model.onnx"),
                    voices=str(m / "voices.bin"),
                    tokens=str(m / "tokens.txt"),
                    data_dir=str(m / "espeak-ng-data"),
                    lexicon=f"{m / 'lexicon-us-en.txt'},{m / 'lexicon-zh.txt'}",
                ),
                provider=provider,
                num_threads=NUM_THREADS,
                debug=False,
            ),
            rule_fsts=f"{m / 'phone-zh.fst'},{m / 'date-zh.fst'},{m / 'number-zh.fst'}",
            max_num_sentences=1,
        )

    if model_key == "matcha":
        m = MODELS_DIR / "matcha-icefall-zh-en"
        if not (m / "model-steps-3.onnx").is_file():
            raise RuntimeError(f"Matcha model not found at {m}")
        return sherpa_onnx.OfflineTtsConfig(
            model=sherpa_onnx.OfflineTtsModelConfig(
                matcha=sherpa_onnx.OfflineTtsMatchaModelConfig(
                    acoustic_model=str(m / "model-steps-3.onnx"),
                    vocoder=str(m / "vocos-16khz-univ.onnx"),
                    lexicon=str(m / "lexicon.txt"),
                    tokens=str(m / "tokens.txt"),
                    data_dir=str(m / "espeak-ng-data"),
                ),
                provider=provider,
                num_threads=NUM_THREADS,
                debug=False,
            ),
            rule_fsts=f"{m / 'phone-zh.fst'},{m / 'date-zh.fst'},{m / 'number-zh.fst'}",
            max_num_sentences=1,
        )

    if model_key == "vits":
        m = MODELS_DIR / "vits-piper-zh_CN-xiao_ya-medium"
        if not (m / "zh_CN-xiao_ya-medium.onnx").is_file():
            raise RuntimeError(f"VITS model not found at {m}")
        return sherpa_onnx.OfflineTtsConfig(
            model=sherpa_onnx.OfflineTtsModelConfig(
                vits=sherpa_onnx.OfflineTtsVitsModelConfig(
                    model=str(m / "zh_CN-xiao_ya-medium.onnx"),
                    lexicon=str(m / "lexicon.txt"),
                    tokens=str(m / "tokens.txt"),
                ),
                provider=provider,
                num_threads=NUM_THREADS,
                debug=False,
            ),
            rule_fsts=f"{m / 'phone.fst'},{m / 'date.fst'},{m / 'number.fst'}",
            max_num_sentences=1,
        )

    raise ValueError(f"Unsupported Sherpa-ONNX model key: {model_key}")


def load_model_sync(model_key: str) -> sherpa_onnx.OfflineTts:
    normalized = model_key if model_key in MODEL_SPECS else DEFAULT_MODEL
    existing = loaded_models.get(normalized)
    if existing is not None:
        return existing
    try:
        cfg = build_tts_config(normalized, PROVIDER)
        tts = sherpa_onnx.OfflineTts(cfg)
    except Exception:
        if PROVIDER != "cpu":
            cfg = build_tts_config(normalized, "cpu")
            tts = sherpa_onnx.OfflineTts(cfg)
        else:
            raise
    # Warm up cuDNN / ONNX Runtime execution caches so the first user turn is already hot.
    default_sid = int(MODEL_SPECS[normalized]["default_sid"])
    for sample in ("你好。", "预热完成。"):
        try:
            tts.generate(sample, sid=default_sid, speed=1.0)
        except Exception:
            pass
    loaded_models[normalized] = tts
    return tts


def samples_to_pcm16(samples: Any) -> bytes:
    arr = np.asarray(samples, dtype=np.float32)
    if arr.size == 0:
        return b""
    np.clip(arr, -1.0, 1.0, out=arr)
    return (arr * 32767.0).astype("<i2").tobytes()


def validate_inputs(tts_text: str, model: str, sid: int, speed: float) -> tuple[str, str, int, float]:
    clean = " ".join(tts_text.split()).strip()
    if not clean:
        raise HTTPException(status_code=400, detail="tts_text is empty.")
    if len(clean) > MAX_TEXT_LENGTH:
        raise HTTPException(status_code=400, detail=f"tts_text exceeds {MAX_TEXT_LENGTH} characters.")
    model_key = (model or DEFAULT_MODEL).strip().lower()
    if model_key not in MODEL_SPECS:
        model_key = DEFAULT_MODEL
    clamped_speed = max(0.5, min(2.0, float(speed)))
    return clean, model_key, max(0, int(sid)), clamped_speed


@asynccontextmanager
async def lifespan(_: FastAPI):
    await asyncio.to_thread(load_model_sync, DEFAULT_MODEL)
    # Also warm up VITS (~60MB) when available so instant switching has zero cold load.
    if DEFAULT_MODEL != "vits" and (MODELS_DIR / "vits-piper-zh_CN-xiao_ya-medium" / "zh_CN-xiao_ya-medium.onnx").is_file():
        await asyncio.to_thread(load_model_sync, "vits")
    yield
    loaded_models.clear()


app = FastAPI(title="InkVoice Sherpa-ONNX GPU TTS Service", version="0.1.0", lifespan=lifespan)


@app.get("/health")
async def health():
    available = {
        key: (MODELS_DIR / spec["dir"]).is_dir()
        for key, spec in MODEL_SPECS.items()
    }
    active_info = {
        key: {"sample_rate": tts.sample_rate, "num_speakers": tts.num_speakers}
        for key, tts in loaded_models.items()
    }
    return {
        "ok": len(loaded_models) > 0,
        "provider": PROVIDER,
        "default_model": DEFAULT_MODEL,
        "available_models": available,
        "loaded_models": active_info,
    }


@app.post("/inference_sft")
async def inference_sft(
    tts_text: str = Form(...),
    model: str = Form(DEFAULT_MODEL),
    sid: int = Form(-1),
    speed: float = Form(1.0),
):
    text, model_key, raw_sid, clamped_speed = validate_inputs(tts_text, model, sid if sid >= 0 else MODEL_SPECS.get(model, MODEL_SPECS[DEFAULT_MODEL])["default_sid"], speed)
    t0 = time.perf_counter()
    try:
        async with inference_lock:
            tts = await asyncio.to_thread(load_model_sync, model_key)
            safe_sid = min(raw_sid, max(0, tts.num_speakers - 1)) if tts.num_speakers > 0 else 0
            audio = await asyncio.to_thread(tts.generate, text, sid=safe_sid, speed=clamped_speed)
            pcm = samples_to_pcm16(audio.samples)
            sample_rate = int(audio.sample_rate)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Sherpa-ONNX inference failed: {exc}") from exc

    synth_ms = (time.perf_counter() - t0) * 1000.0
    return Response(
        content=pcm,
        media_type="application/octet-stream",
        headers={
            "X-Sample-Rate": str(sample_rate),
            "X-Synth-Ms": f"{synth_ms:.1f}",
            "X-Sherpa-Model": model_key,
        },
    )


@app.post("/inference_sft_stream")
async def inference_sft_stream(
    tts_text: str = Form(...),
    model: str = Form(DEFAULT_MODEL),
    sid: int = Form(-1),
    speed: float = Form(1.0),
):
    effective_sid = sid if sid >= 0 else MODEL_SPECS.get(model, MODEL_SPECS[DEFAULT_MODEL])["default_sid"]
    text, model_key, raw_sid, clamped_speed = validate_inputs(tts_text, model, effective_sid, speed)
    async with inference_lock:
        tts = await asyncio.to_thread(load_model_sync, model_key)
    sample_rate = int(tts.sample_rate)
    safe_sid = min(raw_sid, max(0, tts.num_speakers - 1)) if tts.num_speakers > 0 else 0

    chunk_queue: queue.Queue[bytes | None | Exception] = queue.Queue()

    def run_generation():
        try:
            def on_chunk(samples: np.ndarray, _progress: float) -> int:
                pcm = samples_to_pcm16(samples)
                if pcm:
                    chunk_queue.put(pcm)
                return 1

            tts.generate(text, sid=safe_sid, speed=clamped_speed, callback=on_chunk)
        except Exception as exc:
            chunk_queue.put(exc)
        finally:
            chunk_queue.put(None)

    async def stream_generator():
        async with inference_lock:
            worker = threading.Thread(target=run_generation, daemon=True)
            worker.start()
            while True:
                item = await asyncio.to_thread(chunk_queue.get)
                if item is None:
                    break
                if isinstance(item, Exception):
                    raise item
                # Emit in sub-chunks (16KB ~ 330ms @24kHz) so WebAudio starts immediately.
                for offset in range(0, len(item), 16_384):
                    yield item[offset : offset + 16_384]

    return StreamingResponse(
        stream_generator(),
        media_type="application/octet-stream",
        headers={
            "X-Sample-Rate": str(sample_rate),
            "X-Sherpa-Model": model_key,
        },
    )
