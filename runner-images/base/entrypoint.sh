#!/bin/bash
set -euo pipefail
umask 077
IFS= read -r jit
[[ "$jit" =~ ^[A-Za-z0-9+/=_-]+$ ]] || exit 1
cp -a /opt/runner/. /runner/
mkdir -p "$HOME"
cd /runner
exec ./run.sh --jitconfig "$jit"
