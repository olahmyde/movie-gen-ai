#!/usr/bin/env bash
# Starts MovieGenAI at every boot of its CPU pod (no GPU: every model runs on fal.ai).
# The pod's start command fetches git, pulls this repo on the volume, then runs this script:
#   apt-get update -qq && apt-get install -y -qq git ffmpeg >/dev/null 2>&1; cd /workspace/movie-gen-ai &&
#   git config --global --add safe.directory /workspace/movie-gen-ai; git pull -q; exec bash server/start.sh
set -uo pipefail
W=/workspace
echo "start.sh at $(date -u)"

# ffmpeg builds the movie; the container disk loses it on every stop
command -v ffmpeg >/dev/null || { apt-get update -qq && apt-get install -y -qq ffmpeg >/dev/null; }

# The server's few Python packages live on the volume, installed once
V=$W/venvs/web
[ -x "$V/bin/python" ] || { python3 -m venv "$V" && "$V/bin/pip" install -q fastapi uvicorn python-multipart; }

exec "$V/bin/python" "$W/movie-gen-ai/server/app.py"
