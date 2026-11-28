#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -n ${1:-} && $1 == /* ]] || { echo 'Supply an absolute output archive path outside this checkout' >&2; exit 2; }
tar --exclude=node_modules --exclude=dist -czf "$1" package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json src packages/shared apps/agent scripts systemd config/config.example.yaml config/blocked-networks.example.txt
sha256sum "$1" > "$1.sha256"
echo 'Review and independently publish the checksum through a trusted release channel. Never execute an unverified mutable download.'
