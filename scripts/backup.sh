#!/bin/bash
set -euo pipefail
: "${BACKUP_RECIPIENT:?Set an age public recipient}"
: "${BACKUP_DESTINATION:?Set an external mounted backup directory}"
command -v age >/dev/null
[[ -d "$BACKUP_DESTINATION" ]] || exit 1
umask 077
tmp=$(mktemp -d); trap 'rm -rf -- "$tmp"' EXIT
self-hosted-ci backup --file "$tmp/state.db"
cp /etc/self-hosted-ci/config.yaml "$tmp/config.yaml"
tar -C "$tmp" -czf - state.db config.yaml | age -r "$BACKUP_RECIPIENT" -o "$BACKUP_DESTINATION/self-hosted-ci-$(date -u +%Y%m%dT%H%M%SZ).tar.gz.age"
echo 'Encrypted backup written. Back up the App key separately.'
