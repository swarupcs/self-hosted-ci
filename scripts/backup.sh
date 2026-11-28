#!/bin/bash
set -euo pipefail
: "${BACKUP_RECIPIENT:?Set an age public recipient}"
: "${BACKUP_DESTINATION:?Set an external mounted backup directory}"
command -v age >/dev/null
[[ -d "$BACKUP_DESTINATION" ]] || exit 1
mount_target=$(findmnt -n -o TARGET --target "$BACKUP_DESTINATION")
[[ -n "$mount_target" && "$mount_target" != / ]] || {
  echo 'Mount the external backup destination before taking a backup.' >&2
  exit 1
}
umask 077
tmp=$(mktemp -d)
pending=
trap 'rm -rf -- "$tmp"; if [[ -n "$pending" ]]; then rm -f -- "$pending"; fi' EXIT
self-hosted-ci backup --file "$tmp/state.db"
cp /etc/self-hosted-ci/config.yaml "$tmp/config.yaml"
pending=$(mktemp "$BACKUP_DESTINATION/.self-hosted-ci-XXXXXXXX")
tar -C "$tmp" -czf - state.db config.yaml | age -r "$BACKUP_RECIPIENT" > "$pending"
destination="$BACKUP_DESTINATION/self-hosted-ci-$(date -u +%Y%m%dT%H%M%S%NZ).tar.gz.age"
mv -T -- "$pending" "$destination"
echo 'Encrypted backup written. Back up the App key separately.'
