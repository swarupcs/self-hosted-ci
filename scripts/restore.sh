#!/bin/bash
set -euo pipefail
: "${BACKUP_FILE:?Set encrypted backup path}"
: "${AGE_IDENTITY:?Set age private identity path}"
systemctl stop self-hosted-ci
umask 077
tmp=$(mktemp -d); trap 'rm -rf -- "$tmp"' EXIT
age -d -i "$AGE_IDENTITY" "$BACKUP_FILE" > "$tmp/backup.tar.gz"
for file in state.db config.yaml; do tar -xOzf "$tmp/backup.tar.gz" "$file" > "$tmp/$file"; done
self-hosted-ci restore --file "$tmp/state.db"
install -m 0640 -o root -g ci-broker "$tmp/config.yaml" /etc/self-hosted-ci/config.yaml
echo 'Restored paused. Review docker_host, images and native dependencies before restarting.'
