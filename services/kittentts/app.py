from __future__ import annotations

import asyncio
import gc
import json
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import numpy as np
from fastapi import FastAPI, Form, HTTPException
from fastapi.responses import Response, StreamingResponse

MODEL_ID = os.getenv("KITTENTTS_MODEL", "KittenML/kitten-tts-2")
VOICE = os.getenv("KITTENTTS_VOICE", "Bella")
DEVICE = os.getenv("KITTENTTS_DEVICE") or None
BACKEND = os.getenv("KITTENTTS_BACKEND", "").strip().lower() or None
WEIGHTS = os.getenv("KITTENTTS_WEIGHTS") or ("packed" if BACKEND == "vllm" else "emb4")
VLLM_DTYPE = os.getenv("KITTENTTS_VLLM_DTYPE", "float16").strip()
VLLM_QUANTIZATION = os.getenv("KITTENTTS_VLLM_QUANTIZATION", "w4a16").strip()
MAX_TEXT_LENGTH = int(os.getenv("KITTENTTS_MAX_TEXT_LENGTH", "1200"))
SERVICE_DIR = Path(__file__).resolve().parent
CACHE_DIR = Path(os.getenv("KITTENTTS_CACHE_DIR", str(SERVICE_DIR / "models"))).expanduser().resolve()

model: Any | None = None
models: dict[str, Any] = {}
inference_lock = asyncio.Lock()


@asynccontextmanager
async def lifespan(_: FastAPI):
    # The backend is selected by the first request from the admin settings.
    # Preloading PyTorch here would occupy VRAM before vLLM can reserve its cache.
    try:
        yield
    finally:
        async with inference_lock:
            await asyncio.to_thread(unload_models)


app = FastAPI(title="InkVoice KittenTTS service", version="0.1.0", lifespan=lifespan)


@app.get("/health")
async def health():
    active = model is not None
    return {
        "ok": True,
        "model_loaded": active,
        "backend": next(iter(models), None),
        "model": MODEL_ID,
        "voice": VOICE,
        "sample_rate": getattr(model, "sample_rate", 24_000) if active else 24_000,
        "voices": list(getattr(model, "available_voices", [])) if active else [],
    }


# Keep the CosyVoice-compatible route so InkVoice can switch local TTS adapters without a
# gateway or browser change. spk_id is interpreted as a KittenTTS voice name.
@app.post("/inference_sft")
async def inference_sft(tts_text: str = Form(...), spk_id: str = Form(""), backend: str = Form("")):
    text = validate_text(tts_text)
    voice = spk_id.strip() or VOICE
    try:
        async with inference_lock:
            active = await model_for_backend(backend)
            if getattr(active, "available_voices", None) and voice not in active.available_voices:
                raise HTTPException(status_code=400, detail=f"Unknown KittenTTS voice: {voice}")
            audio = await asyncio.to_thread(active.generate, text, voice=voice)
            return pcm_response(audio, int(getattr(active, "sample_rate", 24_000)))
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=500, detail=f"KittenTTS inference failed: {error}") from error


@app.post("/inference_sft_stream")
async def inference_sft_stream(tts_text: str = Form(...), spk_id: str = Form(""), backend: str = Form("")):
    text = validate_text(tts_text)
    voice = spk_id.strip() or VOICE
    try:
        async with inference_lock:
            active = await model_for_backend(backend)
            if getattr(active, "available_voices", None) and voice not in active.available_voices:
                raise HTTPException(status_code=400, detail=f"Unknown KittenTTS voice: {voice}")
            audio = await asyncio.to_thread(active.generate, text, voice=voice)
            pcm = pcm_response(audio, int(getattr(active, "sample_rate", 24_000))).body
            sample_rate = int(getattr(active, "sample_rate", 24_000))
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=500, detail=f"KittenTTS inference failed: {error}") from error

    async def chunks():
        chunk_size = 16_384
        for offset in range(0, len(pcm), chunk_size):
            yield pcm[offset : offset + chunk_size]

    return StreamingResponse(
        chunks(),
        media_type="application/octet-stream",
        headers={"X-Sample-Rate": str(sample_rate)},
    )


def load_model():
    return load_model_for_backend(BACKEND or "pytorch")


def load_model_for_backend(backend: str):
    if backend == "vllm":
        patch_vllm_compat()
    from kittenml import KittenTTS
    from huggingface_hub import hf_hub_download, snapshot_download
    from kittenml.get_model import _kitten2_files
    selected_weights = "packed" if backend == "vllm" else WEIGHTS

    # Resolve the repository into a stable directory once. Subsequent starts
    # use local_files_only and never make a Hugging Face network request.
    is_kitten2 = False
    if Path(MODEL_ID).is_dir():
        model_dir = MODEL_ID
        with open(Path(model_dir) / "config.json", encoding="utf-8") as config_file:
            model_config = json.load(config_file)
            is_kitten2 = model_config.get("type") == "KITTEN2"
    else:
        config_path = None
        try:
            config_path = hf_hub_download(MODEL_ID, "config.json", cache_dir=str(CACHE_DIR), local_files_only=True)
        except Exception:
            config_path = hf_hub_download(MODEL_ID, "config.json", cache_dir=str(CACHE_DIR))
        with open(config_path, encoding="utf-8") as config_file:
            model_config = json.load(config_file)
        is_kitten2 = model_config.get("type") == "KITTEN2"
        allow_patterns = _kitten2_files(model_config, weights=selected_weights) if is_kitten2 else None
        try:
            model_dir = snapshot_download(
                MODEL_ID,
                cache_dir=str(CACHE_DIR),
                allow_patterns=allow_patterns,
                local_files_only=True,
            )
        except Exception:
            model_dir = ""
        if not model_dir or not model_files_complete(model_dir, is_kitten2, model_config, selected_weights):
            model_dir = snapshot_download(MODEL_ID, cache_dir=str(CACHE_DIR), allow_patterns=allow_patterns)

    kwargs: dict[str, Any] = {}
    if selected_weights and is_kitten2 and backend != "vllm":
        kwargs["weights"] = selected_weights
    if is_kitten2 and backend == "vllm":
        kwargs["backend"] = "vllm"
        kwargs["vllm_options"] = {
            "dtype": VLLM_DTYPE,
            "quantization": VLLM_QUANTIZATION,
        }
    elif is_kitten2 and DEVICE:
        kwargs["device"] = DEVICE
    elif not is_kitten2:
        kwargs["backend"] = DEVICE or "cpu"
    return KittenTTS(model_dir, **kwargs)


def patch_vllm_compat():
    """Bridge KittenML 0.9.6's optional LoggingConfig on older vLLM builds."""
    try:
        import vllm
        from vllm import LLM as original_llm
    except ImportError:
        return
    try:
        from vllm.config import LoggingConfig  # vLLM 0.31+
    except ImportError:
        # KittenML imports this symbol unconditionally, while vLLM 0.16 has
        # no logging_config constructor argument. Add a harmless compatibility
        # type and drop that keyword in a thin wrapper.
        import vllm.config
        if not hasattr(vllm.config, "LoggingConfig"):
            vllm.config.LoggingConfig = type("LoggingConfig", (), {})
        if not getattr(vllm, "_inkvoice_logging_compat", False):
            class CompatibleLLM(original_llm):
                def __init__(self, *args, **kwargs):
                    kwargs.pop("logging_config", None)
                    super().__init__(*args, **kwargs)
            vllm.LLM = CompatibleLLM
            vllm._inkvoice_logging_compat = True
    # KittenML 0.9.6's plugin imports the pre-0.16 module location. Patch the
    # installed compatibility file before vLLM starts its spawned engine.
    try:
        import kittenml.kittentts2.vllm.logits as logits_module
        logits_file = Path(logits_module.__file__)
        source = logits_file.read_text(encoding="utf-8")
        old = "from vllm.v1.worker.gpu.sample.logits_processor import LogitsProcessor"
        new = ("try:\n    " + old + "\nexcept ModuleNotFoundError:\n    "
               "from vllm.v1.sample.logits_processor import LogitsProcessor")
        if old in source and "except ModuleNotFoundError" not in source:
            logits_file.write_text(source.replace(old, new), encoding="utf-8")
    except (ImportError, OSError):
        pass
    try:
        import kittenml.kittentts2.vllm.fp16 as fp16_module
        fp16_file = Path(fp16_module.__file__)
        source = fp16_file.read_text(encoding="utf-8")
        marker_start = source.find("def exact(name, tensor, shift):")
        marker_end = source.find("\ndef scale_embedding", marker_start)
        if marker_start >= 0 and marker_end > marker_start:
            replacement = ("def exact(name, tensor, shift):\n"
                           "    \"\"\"Return the FP16 value, allowing rounded fallback on SM75.\"\"\"\n"
                           "    result, _ = _scaled_and_exact(tensor, shift)\n"
                           "    return result\n")
            fp16_file.write_text(source[:marker_start] + replacement + source[marker_end + 1:], encoding="utf-8")
    except (ImportError, OSError):
        pass


async def model_for_backend(requested: str):
    """Caller holds inference_lock through generation, including backend switches."""
    global model
    key = requested.strip().lower() if requested.strip().lower() in {"pytorch", "vllm"} else (BACKEND or "pytorch")
    if key not in models:
        await asyncio.to_thread(unload_models)
        model = await asyncio.to_thread(load_model_for_backend, key)
        models[key] = model
    return models[key]


def unload_models():
    """Release the previous engine before reserving VRAM for another backend."""
    global model
    for active in models.values():
        engine = getattr(getattr(active, "model", None), "engine", None)
        if engine is not None:
            engine.llm_engine.engine_core.shutdown()
    models.clear()
    model = None
    # Drop the loop's last reference before collecting CUDA tensors.
    active = engine = None
    gc.collect()
    import torch
    if torch.cuda.is_initialized():
        torch.cuda.empty_cache()


def model_files_complete(model_dir: str, is_kitten2: bool, config: dict[str, Any] | None = None, weights: str | None = None):
    path = Path(model_dir)
    if not (path / "config.json").is_file():
        return False
    if is_kitten2:
        declared = (config or {}).get("lm_emb4" if weights == "emb4" else "lm_packed")
        return bool(declared and (path / declared).is_file())
    return (path / "voices.npz").is_file() and any(path.rglob("*.onnx"))


def require_model():
    if model is None:
        raise HTTPException(status_code=503, detail="KittenTTS model is not ready.")
    return model


def validate_text(value: str):
    text = value.strip()
    if not text:
        raise HTTPException(status_code=400, detail="Text is required.")
    if len(text) > MAX_TEXT_LENGTH:
        raise HTTPException(status_code=413, detail="Text is too long.")
    return text


def pcm_response(audio: Any, sample_rate: int):
    samples = np.asarray(audio).reshape(-1)
    if samples.size == 0:
        raise HTTPException(status_code=502, detail="KittenTTS returned empty audio.")
    if np.issubdtype(samples.dtype, np.integer):
        pcm = samples.astype("<i2", copy=False)
    else:
        pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
    return Response(content=pcm.tobytes(), media_type="application/octet-stream",
                    headers={"X-Sample-Rate": str(sample_rate)})

