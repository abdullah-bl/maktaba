#!/usr/bin/env bash
# Start the worker as a user systemd unit (docs/WORKER_API.md §6). WORKER_TOKEN and the other WORKER_*
# settings come from ~/code/maktaba/.env.local. Logs: journalctl --user -u maktaba-worker -f
# Foreground instead (development): ./run.sh --fg
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
env_file="${MAKTABA_ENV:-$here/../.env.local}"
python="${WORKER_PYTHON:-$here/.venv/bin/python}"
port="${WORKER_PORT:-8796}"

[[ -x "$python" ]] || { echo "no Python at $python: run 'cd worker && uv sync' first" >&2; exit 1; }
[[ -f "$env_file" ]] || { echo "no $env_file: copy .env.example to .env.local and set WORKER_TOKEN" >&2; exit 1; }
# Only WORKER_* and HF_* keys are passed on: the model service never sees the LLM keys.
mapfile -t envs < <(grep -E '^(WORKER_|HF_)[A-Z0-9_]*=' "$env_file" | sed -E "s/^([A-Z0-9_]+)=([\"'])(.*)\\2[[:space:]]*\$/\\1=\\3/")
cmd=("$python" -m uvicorn maktaba_worker.main:app --host 127.0.0.1 --port "$port" --no-access-log)

if [[ "${1:-}" == "--fg" ]]; then
  exec env "${envs[@]}" PYTHONPATH="$here/src" "${cmd[@]}"
fi
props=(-p MemoryMax=64G --collect --unit=maktaba-worker --working-directory="$here" --setenv=PYTHONPATH="$here/src")
for e in "${envs[@]}"; do props+=(--setenv="$e"); done
systemctl --user stop maktaba-worker 2>/dev/null || true
systemd-run --user "${props[@]}" "${cmd[@]}"
echo "maktaba-worker started on 127.0.0.1:$port (journalctl --user -u maktaba-worker -f)"
