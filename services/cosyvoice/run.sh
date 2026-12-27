#!/usr/bin/env bash
set -euo pipefail

service_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if [[ -f "$service_dir/.env" ]]; then
  set -a
  source "$service_dir/.env"
  set +a
fi

python_site="$service_dir/.venv/lib/python3.10/site-packages"
cuda_library_path="$(find "$python_site/nvidia" -mindepth 2 -maxdepth 2 -type d -name lib -print 2>/dev/null | paste -sd: -)"
if [[ -n "$cuda_library_path" ]]; then
  export LD_LIBRARY_PATH="$cuda_library_path${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi

exec "$service_dir/.venv/bin/uvicorn" app:app \
  --app-dir "$service_dir" \
  --host "${COSYVOICE_HOST:-127.0.0.1}" \
  --port "${COSYVOICE_PORT:-50000}" \
  --workers 1
