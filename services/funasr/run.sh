#!/usr/bin/env bash
set -euo pipefail

service_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if [[ -f "$service_dir/.env" ]]; then
  set -a
  source "$service_dir/.env"
  set +a
fi

exec "$service_dir/.venv/bin/uvicorn" app:app \
  --app-dir "$service_dir" \
  --host "${FUNASR_HOST:-127.0.0.1}" \
  --port "${FUNASR_PORT:-8000}" \
  --workers 1
