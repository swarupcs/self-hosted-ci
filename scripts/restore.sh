#!/bin/bash
set -euo pipefail
: "${BACKUP_FILE:?Set encrypted backup path}"
: "${AGE_IDENTITY:?Set age private identity path}"
umask 077
tmp=$(mktemp -d); trap 'rm -rf -- "$tmp"' EXIT
age -d -i "$AGE_IDENTITY" "$BACKUP_FILE" > "$tmp/backup.tar.gz"
for file in state.db config.yaml; do tar -xOzf "$tmp/backup.tar.gz" "$file" > "$tmp/$file"; done
export CI_RESTORE_CONFIG="$tmp/config.yaml" CI_RUNTIME_UID
CI_RUNTIME_UID=$(id -u ci-runtime)
cd /opt/self-hosted-ci
node --input-type=module - <<'JS'
import fs from 'node:fs';
import YAML from 'yaml';
const path = process.env.CI_RESTORE_CONFIG;
const config = YAML.parse(fs.readFileSync(path, 'utf8'));
config.runtime ??= {};
config.runtime.docker_host = `unix:///run/user/${process.env.CI_RUNTIME_UID}/docker.sock`;
fs.writeFileSync(path, YAML.stringify(config));
JS
self-hosted-ci --config "$tmp/config.yaml" validate
if systemctl is-active --quiet self-hosted-ci.service; then
  self-hosted-ci drain
  systemctl stop self-hosted-ci.service
fi
systemctl stop self-hosted-ci-runtime.service
chown ci-manager:ci-manager "$tmp" "$tmp/state.db"
runuser -u ci-manager -- self-hosted-ci restore --file "$tmp/state.db"
install -m 0640 -o root -g ci-broker "$tmp/config.yaml" /etc/self-hosted-ci/config.yaml
echo 'Restored paused. Review images and native dependencies before restarting.'
