#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

if [ -f .env ]; then
  set -a
  source .env
  set +a
fi

NVIDIA_LIBS="$("$DIR/.venv/bin/python" -c 'import glob; print(":".join(sorted(glob.glob(".venv/lib/python3.*/site-packages/nvidia/*/lib"))))')"
export LD_LIBRARY_PATH="${NVIDIA_LIBS}:/usr/lib/wsl/lib:${LD_LIBRARY_PATH:-}"

HOST="${SHERPA_HOST:-127.0.0.1}"
PORT="${SHERPA_PORT:-50002}"

exec "$DIR/.venv/bin/uvicorn" app:app --host "$HOST" --port "$PORT"
