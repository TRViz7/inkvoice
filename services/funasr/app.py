from __future__ import annotations

import asyncio
import os
import subprocess
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from funasr import AutoModel
from funasr.utils.postprocess_utils import rich_transcription_postprocess

MODEL_ID = os.getenv("FUNASR_MODEL_ID", "iic/SenseVoiceSmall")
VAD_MODEL_ID = os.getenv("FUNASR_VAD_MODEL_ID", "fsmn-vad")
PUNC_MODEL_ID = os.getenv("FUNASR_PUNC_MODEL_ID", "")
MODEL_PATH = os.getenv("FUNASR_MODEL_PATH")
VAD_MODEL_PATH = os.getenv("FUNASR_VAD_MODEL_PATH")
PUNC_MODEL_PATH = os.getenv("FUNASR_PUNC_MODEL_PATH")
DEVICE = os.getenv("FUNASR_DEVICE", "cuda:0")
MAX_AUDIO_BYTES = int(os.getenv("FUNASR_MAX_AUDIO_BYTES", str(20 * 1024 * 1024)))

model: AutoModel | None = None
inference_lock = asyncio.Lock()


@asynccontextmanager
async def lifespan(_: FastAPI):
    global model
    model = await asyncio.to_thread(load_model)
    yield
    model = None


app = FastAPI(title="InkVoice FunASR service", version="0.1.0", lifespan=lifespan)


@app.get("/health")
async def health():
    return {
        "ok": model is not None,
        "model": MODEL_ID,
        "device": DEVICE,
    }


@app.post("/v1/audio/transcriptions")
async def transcribe(
    file: UploadFile = File(...),
    model_name: str = Form("sensevoice", alias="model"),
    response_format: str = Form("json"),
    language: str = Form("auto"),
):
    del model_name, response_format
    if model is None:
        raise HTTPException(status_code=503, detail="FunASR model is not ready.")

    suffix = suffix_for_upload(file)
    with tempfile.TemporaryDirectory(prefix="inkvoice-funasr-") as temp_dir:
        source_path = Path(temp_dir) / f"input{suffix}"
        wav_path = Path(temp_dir) / "input.wav"
        await write_limited_upload(file, source_path)
        try:
            await asyncio.to_thread(convert_to_wav, source_path, wav_path)
            async with inference_lock:
                text = await asyncio.to_thread(run_transcription, wav_path, language)
        except subprocess.CalledProcessError as error:
            detail = error.stderr.decode("utf-8", errors="replace").strip() if error.stderr else str(error)
            raise HTTPException(status_code=400, detail=f"Audio decoding failed: {detail[-500:]}") from error
        except HTTPException:
            raise
        except Exception as error:
            raise HTTPException(status_code=500, detail=f"FunASR inference failed: {error}") from error

    if not text:
        raise HTTPException(status_code=422, detail="No speech was detected.")
    return {"text": text}


def load_model() -> AutoModel:
    options: dict[str, Any] = {
        "model": MODEL_ID,
        "vad_model": VAD_MODEL_ID,
        "device": DEVICE,
        "disable_update": True,
        "check_latest": False,
    }
    add_local_model_path(options, "model_path", MODEL_PATH)
    vad_options: dict[str, Any] = {"check_latest": False}
    add_local_model_path(vad_options, "model_path", VAD_MODEL_PATH)
    options["vad_kwargs"] = vad_options
    if PUNC_MODEL_ID:
        options["punc_model"] = PUNC_MODEL_ID
        punc_options: dict[str, Any] = {"check_latest": False}
        add_local_model_path(punc_options, "model_path", PUNC_MODEL_PATH)
        options["punc_kwargs"] = punc_options
    return AutoModel(**options)


def add_local_model_path(options: dict[str, Any], key: str, configured_path: str | None):
    if not configured_path:
        return
    path = Path(configured_path).expanduser().resolve()
    if not path.is_dir():
        raise RuntimeError(f"Configured FunASR model path was not found: {path}")
    options[key] = str(path)


def run_transcription(wav_path: Path, language: str = "auto") -> str:
    if model is None:
        return ""
    results = model.generate(
        input=str(wav_path),
        cache={},
        language="en" if language == "en" else "auto",
        use_itn=True,
        batch_size_s=60,
        merge_vad=True,
        merge_length_s=15,
    )
    parts: list[str] = []
    for result in results or []:
        value = result.get("text") if isinstance(result, dict) else None
        if isinstance(value, str) and value.strip():
            parts.append(rich_transcription_postprocess(value).strip())
    return "".join(parts).strip()


async def write_limited_upload(upload: UploadFile, target: Path):
    total = 0
    with target.open("wb") as output:
        while chunk := await upload.read(1024 * 1024):
            total += len(chunk)
            if total > MAX_AUDIO_BYTES:
                raise HTTPException(status_code=413, detail="Audio recording is too large.")
            output.write(chunk)
    if total == 0:
        raise HTTPException(status_code=400, detail="Audio recording is empty.")


def convert_to_wav(source: Path, target: Path):
    subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            str(source),
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            str(target),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )


def suffix_for_upload(upload: UploadFile):
    content_type = (upload.content_type or "").lower()
    by_type = {
        "audio/webm": ".webm",
        "audio/ogg": ".ogg",
        "audio/wav": ".wav",
        "audio/x-wav": ".wav",
        "audio/mpeg": ".mp3",
        "audio/mp4": ".m4a",
        "audio/x-m4a": ".m4a",
    }
    if content_type in by_type:
        return by_type[content_type]
    suffix = Path(upload.filename or "").suffix.lower()
    return suffix if suffix in set(by_type.values()) else ".bin"
