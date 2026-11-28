#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/preflight.sh
: "${CI_CONFIG_FILE:?Supply reviewed YAML with image digests and trusted repositories}"
: "${PROBE_IMAGE:?Supply an approved node image digest}"
bash scripts/install-dependencies.sh
bash scripts/setup-users.sh
bash scripts/setup-runtime.sh
install -m 0640 -o root -g ci-broker "$CI_CONFIG_FILE" /etc/self-hosted-ci/config.yaml
export CI_RUNTIME_UID
CI_RUNTIME_UID=$(id -u ci-runtime)
pnpm install --frozen-lockfile
node --input-type=module - <<'JS'
import fs from 'node:fs';
import YAML from 'yaml';
const path='/etc/self-hosted-ci/config.yaml';
const config=YAML.parse(fs.readFileSync(path,'utf8'));
config.runtime??={};
config.runtime.docker_host=`unix:///run/user/${process.env.CI_RUNTIME_UID}/docker.sock`;
fs.writeFileSync(path,YAML.stringify(config));
JS
export CONFIG_PATH=/etc/self-hosted-ci/config.yaml
pnpm build
node dist/cli.js validate
printf 'PROBE_IMAGE=%s\n' "$PROBE_IMAGE" > /etc/self-hosted-ci/runtime.env
chmod 0600 /etc/self-hosted-ci/runtime.env
bash scripts/setup-security.sh
bash scripts/verify-runtime.sh
bash scripts/setup-credentials.sh
install -d -m 0755 /opt/self-hosted-ci
cp -a dist node_modules package.json pnpm-lock.yaml scripts systemd /opt/self-hosted-ci/
chown -R root:root /opt/self-hosted-ci
chmod -R go-w /opt/self-hosted-ci
bash scripts/install-services.sh
echo 'Installed paused. Run sudo -u ci-manager self-hosted-ci doctor, then resume.'
