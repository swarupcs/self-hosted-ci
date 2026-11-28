#!/bin/bash
set -euo pipefail
export PATH=/opt/self-hosted-ci-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
api_url='' token_file='' config_file='' mode=reuse-existing-runtime check=false dry=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --api-url) api_url=${2:?Supply API origin}; shift 2 ;;
    --enrollment-token-file) token_file=${2:?Supply private token file}; shift 2 ;;
    --config) config_file=${2:?Supply reviewed worker configuration}; shift 2 ;;
    --reuse-existing-runtime) mode=reuse-existing-runtime; shift ;;
    --fresh-install) mode=fresh-install; shift ;;
    --check-only) check=true; shift ;;
    --dry-run) dry=true; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
cd "$(dirname "$0")/.."
bash scripts/preflight.sh
if "$check" || "$dry"; then
  bash scripts/preflight.sh --inventory
  echo "Would install worker in $mode mode without GitHub credentials; production services are preserved."
  exit 0
fi
[[ "$api_url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || { echo 'Supply an HTTPS API origin' >&2; exit 2; }
[[ -n "$config_file" && "$config_file" == /* && -f "$config_file" ]] || { echo 'Supply --config /absolute/reviewed/worker.yaml (no GitHub key required)' >&2; exit 2; }
exec 9>/run/lock/self-hosted-ci-bootstrap.lock
flock -n 9 || { echo 'Another installer is active' >&2; exit 1; }
[[ ! -e /var/lib/self-hosted-ci-agent/identity.json ]] || { echo 'Existing identity found; use upgrade-agent.sh' >&2; exit 1; }
for unit in self-hosted-ci.service self-hosted-ci-agent.service self-hosted-ci-runtime.service; do
  if systemctl is-active --quiet "$unit"; then
    echo "Drain, back up and stop $unit before installation. See docs/migration.md." >&2
    exit 1
  fi
done
if [[ "$mode" == fresh-install ]]; then
  if [[ -S /var/run/docker.sock || -d /var/lib/docker/volumes ]] || systemctl is-active --quiet docker.service; then
    echo 'Existing rootful Docker detected; use --reuse-existing-runtime' >&2; exit 1
  fi
  bash scripts/install-dependencies.sh
else
  bash scripts/install-reuse-dependencies.sh
fi
bash scripts/install-toolchain.sh
bash scripts/setup-users.sh
bash scripts/setup-runtime.sh
bash scripts/preflight.sh --reuse-existing-runtime
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
cp -- "$config_file" "$stage/config.yaml"
export CI_STAGED_CONFIG="$stage/config.yaml" CI_RUNTIME_UID
CI_RUNTIME_UID=$(id -u ci-runtime)
pnpm install --frozen-lockfile
pnpm build:engine
pnpm build:packages
pnpm --filter @self-hosted-ci/agent build
node --input-type=module - <<'JS'
import fs from 'node:fs';
import YAML from 'yaml';
import { configSchema } from './dist/config/config.schema.js';
const path=process.env.CI_STAGED_CONFIG;
const c=YAML.parse(fs.readFileSync(path,'utf8'));
c.runtime??={};c.runtime.docker_host=`unix:///run/user/${process.env.CI_RUNTIME_UID}/docker.sock`;
configSchema.parse(c);fs.writeFileSync(path,YAML.stringify(c));
JS
install -m 0640 -o root -g ci-broker "$stage/config.yaml" /etc/self-hosted-ci/config.yaml
export PROBE_IMAGE
PROBE_IMAGE=${PROBE_IMAGE:-$(awk '/^    image: .*\/node@sha256:/ {print $2; exit}' "$stage/config.yaml")}
[[ "$PROBE_IMAGE" =~ ^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$ ]] || { echo 'Supply immutable PROBE_IMAGE' >&2; exit 1; }
bash scripts/setup-security.sh
case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64) arch=arm64 ;; *) exit 1 ;; esac
images=$(node --input-type=module - <<'JS'
import fs from 'node:fs';import YAML from 'yaml';
const c=YAML.parse(fs.readFileSync(process.env.CI_STAGED_CONFIG,'utf8'));
console.log([...new Set(Object.values(c.profiles).map(p=>p.image))].join('\n'));
JS
)
while IFS= read -r image; do
  runuser -u ci-runtime -- docker --host "unix:///run/user/$CI_RUNTIME_UID/docker.sock" pull --platform "linux/$arch" "$image"
done <<< "$PROBE_IMAGE"$'\n'"$images"
printf 'PROBE_IMAGE=%s\n' "$PROBE_IMAGE" > /etc/self-hosted-ci/runtime.env
chmod 0600 /etc/self-hosted-ci/runtime.env
bash scripts/verify-runtime.sh
install -d -m 0755 /opt/self-hosted-ci/apps /opt/self-hosted-ci/packages
cp -a dist node_modules package.json pnpm-lock.yaml pnpm-workspace.yaml scripts systemd config /opt/self-hosted-ci/
cp -a apps/agent /opt/self-hosted-ci/apps/
cp -a packages/shared /opt/self-hosted-ci/packages/
chown -R root:root /opt/self-hosted-ci
chmod -R a+rX,go-w /opt/self-hosted-ci
install -d -m 0700 -o ci-manager -g ci-manager /var/lib/self-hosted-ci-agent
if [[ -e /var/lib/self-hosted-ci-agent/identity.json ]]; then
  echo 'Identity already exists; use upgrade-agent.sh instead of re-enrolling' >&2; exit 1
fi
if [[ -z "$token_file" ]]; then
  read -rsp 'Enrollment token: ' enrollment_secret; echo
  printf '%s' "$enrollment_secret" > "$stage/token"; unset enrollment_secret
  chmod 0600 "$stage/token"; token_file="$stage/token"
fi
[[ -f "$token_file" && ! -L "$token_file" ]] || { echo 'Token must be a private regular file' >&2; exit 1; }
(( (8#$(stat -c '%a' "$token_file") & 077) == 0 )) || { echo 'Token permissions must be 0600 or stricter' >&2; exit 1; }
install -m 0600 -o ci-manager -g ci-manager "$token_file" /var/lib/self-hosted-ci-agent/enrollment-token
runuser -u ci-manager -- node /opt/self-hosted-ci/apps/agent/dist/index.js enroll --api-url "$api_url" --token-file /var/lib/self-hosted-ci-agent/enrollment-token --identity /var/lib/self-hosted-ci-agent/identity.json
rm -f /var/lib/self-hosted-ci-agent/enrollment-token
install -m 0644 systemd/self-hosted-ci-agent.service systemd/self-hosted-ci-runtime.service systemd/self-hosted-ci-network*.service systemd/self-hosted-ci-network*.timer /etc/systemd/system/
systemctl disable self-hosted-ci.service 2>/dev/null || true
systemctl daemon-reload
systemctl enable --now self-hosted-ci-network.service self-hosted-ci-runtime.service self-hosted-ci-network-check.timer self-hosted-ci-agent.service
echo 'Agent enrolled on standby. Review health in the dashboard before switching active VPS.'
