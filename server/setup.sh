#!/usr/bin/env bash
# One-time setup of MovieGenAI on a network volume at /workspace. There's nothing heavy to install:
# every model runs on fal.ai. Safe to re-run.
# Run inside the pod:  bash /workspace/movie-gen-ai/server/setup.sh
set -euo pipefail
W=/workspace
command -v git >/dev/null && command -v ffmpeg >/dev/null || { apt-get update -qq && apt-get install -y -qq git ffmpeg >/dev/null; }
[ -d "$W/movie-gen-ai/.git" ] || git clone -q https://github.com/olahmyde/movie-gen-ai.git "$W/movie-gen-ai"
V=$W/venvs/web
[ -x "$V/bin/python" ] || { python3 -m venv "$V" && "$V/bin/pip" install -q fastapi uvicorn python-multipart pillow pillow-heif; }
echo "ready. Add a person:  $V/bin/python $W/movie-gen-ai/server/app.py adduser you@example.com"
