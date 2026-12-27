from __future__ import annotations

import asyncio
import os
import sys
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Iterable

import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import Response, StreamingResponse

COSYVOICE_REPO = Path(os.getenv("COSYVOICE_REPO", "./CosyVoice")).resolve()
MODEL_DIR = os.getenv("COSYVOICE_MODEL_DIR", str(COSYVOICE_REPO / "pretrained_models/CosyVoice-300M-SFT"))
MAX_TEXT_LENGTH = int(os.getenv("COSYVOICE_MAX_TEXT_LENGTH", "1200"))
MAX_PROMPT_BYTES = int(os.getenv("COSYVOICE_MAX_PROMPT_BYTES", str(10 * 1024 * 1024)))


def env_bool(name: str, default: bool):
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}

cosyvoice: Any | None = None
inference_lock = asyncio.Lock()


@asynccontextmanager
async def lifespan(_: FastAPI):
    global cosyvoice
    cosyvoice = await asyncio.to_thread(load_model)
    if env_bool("COSYVOICE_WARMUP", True):
        await asyncio.to_thread(warmup_model, cosyvoice)
    yield
    cosyvoice = None


app = FastAPI(title="InkVoice CosyVoice service", version="0.1.0", lifespan=lifespan)


@app.get("/health")
async def health():
    speakers = []
    if cosyvoice is not None:
        try:
            speakers = list(cosyvoice.list_available_spks())
        except Exception:
            speakers = []
    return {
        "ok": cosyvoice is not None,
        "model": MODEL_DIR,
        "sample_rate": getattr(cosyvoice, "sample_rate", None),
        "speakers": speakers,
    }


@app.post("/inference_sft")
async def inference_sft(tts_text: str = Form(...), spk_id: str = Form(...)):
    text = validated_text(tts_text)
    active_model = require_model()
    try:
        async with inference_lock:
            output = await asyncio.to_thread(active_model.inference_sft, text, spk_id, False)
            pcm = await asyncio.to_thread(collect_pcm, output)
    except Exception as error:
        raise HTTPException(status_code=500, detail=f"CosyVoice inference failed: {error}") from error
    return pcm_response(pcm)


@app.post("/inference_sft_stream")
async def inference_sft_stream(tts_text: str = Form(...), spk_id: str = Form(...)):
    text = validated_text(tts_text)
    active_model = require_model()
    return StreamingResponse(
        stream_pcm(active_model, "inference_sft", text, spk_id),
        media_type="application/octet-stream",
        headers={"X-Sample-Rate": str(getattr(active_model, "sample_rate", 22050))},
    )


@app.post("/inference_zero_shot")
async def inference_zero_shot(
    tts_text: str = Form(...),
    prompt_text: str = Form(...),
    prompt_wav: UploadFile = File(...),
):
    text = validated_text(tts_text)
    active_model = require_model()
    with tempfile.TemporaryDirectory(prefix="inkvoice-cosyvoice-") as temp_dir:
        prompt_path = Path(temp_dir) / "prompt.wav"
        await write_limited_upload(prompt_wav, prompt_path)
        try:
            async with inference_lock:
                output = await asyncio.to_thread(
                    active_model.inference_zero_shot,
                    text,
                    prompt_text,
                    str(prompt_path),
                    False,
                )
                pcm = await asyncio.to_thread(collect_pcm, output)
        except Exception as error:
            raise HTTPException(status_code=500, detail=f"CosyVoice inference failed: {error}") from error
    return pcm_response(pcm)


def load_model():
    if not COSYVOICE_REPO.is_dir():
        raise RuntimeError(f"CosyVoice repository was not found at {COSYVOICE_REPO}.")
    sys.path.insert(0, str(COSYVOICE_REPO))
    sys.path.insert(0, str(COSYVOICE_REPO / "third_party/Matcha-TTS"))
    import torch
    from cosyvoice.cli.cosyvoice import AutoModel

    # Prevent TorchScript JIT from re-profiling/re-compiling for every new sentence length on Turing GPUs.
    if hasattr(torch._C, "_jit_set_profiling_executor"):
        torch._C._jit_set_profiling_executor(False)
    if hasattr(torch._C, "_jit_set_profiling_mode"):
        torch._C._jit_set_profiling_mode(False)

    use_fp16 = env_bool("COSYVOICE_FP16", True)
    use_jit = env_bool("COSYVOICE_LOAD_JIT", True)
    model = AutoModel(model_dir=MODEL_DIR, fp16=use_fp16, load_jit=use_jit)

    # Lower first-chunk hop length (1.0s instead of 2.0s) so streaming playback starts much sooner,
    # then ramp chunk size back up via stream_scale_factor for stable prosody.
    inner = getattr(model, "model", None)
    if inner is not None and hasattr(inner, "token_min_hop_len") and hasattr(inner, "flow"):
        frame_rate = int(getattr(inner.flow, "input_frame_rate", 50) or 50)
        min_hop = int(os.getenv("COSYVOICE_MIN_HOP_TOKENS", str(frame_rate)))
        if min_hop >= 30:
            inner.token_min_hop_len = min_hop
            inner.stream_scale_factor = float(os.getenv("COSYVOICE_STREAM_SCALE_FACTOR", "2"))
    return model


def warmup_model(active_model: Any):
    try:
        speakers = list(active_model.list_available_spks())
    except Exception:
        return
    if not speakers:
        return
    speaker = os.getenv("COSYVOICE_WARMUP_SPEAKER", "中文女").strip()
    if speaker not in speakers:
        speaker = speakers[0]
    for sample in ("你好。", "我已经把最新调研资料排好版推到你面前了。"):
        try:
            for _ in active_model.inference_sft(sample, speaker, True):
                pass
        except Exception as error:
            print(f"[cosyvoice] warmup skipped: {error}", file=sys.stderr, flush=True)
            break


def require_model():
    if cosyvoice is None:
        raise HTTPException(status_code=503, detail="CosyVoice model is not ready.")
    return cosyvoice


def validated_text(value: str):
    text = value.strip()
    if not text:
        raise HTTPException(status_code=400, detail="Text is required.")
    if len(text) > MAX_TEXT_LENGTH:
        raise HTTPException(status_code=413, detail="Text is too long.")
    return text


def collect_pcm(output: Iterable[dict[str, Any]]):
    chunks: list[bytes] = []
    for item in output:
        speech = item.get("tts_speech")
        if speech is None:
            continue
        samples = speech.detach().cpu().numpy().reshape(-1)
        pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
        chunks.append(pcm.tobytes())
    return b"".join(chunks)


def pcm_response(pcm: bytes):
    if not pcm:
        raise HTTPException(status_code=502, detail="CosyVoice returned empty audio.")
    return Response(content=pcm, media_type="application/octet-stream")


async def stream_pcm(active_model: Any, method: str, text: str, speaker: str):
    async with inference_lock:
        output = await asyncio.to_thread(getattr(active_model, method), text, speaker, True)
        end = object()
        while True:
            item = await asyncio.to_thread(next_item, output, end)
            if item is end:
                break
            speech = item.get("tts_speech")
            if speech is None:
                continue
            samples = speech.detach().cpu().numpy().reshape(-1)
            yield (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()


def next_item(iterator: Iterable[dict[str, Any]], end: object):
    return next(iterator, end)


async def write_limited_upload(upload: UploadFile, target: Path):
    total = 0
    with target.open("wb") as output:
        while chunk := await upload.read(1024 * 1024):
            total += len(chunk)
            if total > MAX_PROMPT_BYTES:
                raise HTTPException(status_code=413, detail="Prompt audio is too large.")
            output.write(chunk)
    if total == 0:
        raise HTTPException(status_code=400, detail="Prompt audio is empty.")
