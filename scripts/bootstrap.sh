#!/bin/bash
set -euo pipefail
check_only=false
dry_run=false
install_mode=
mode=
original_directory=$PWD
export PATH=/opt/self-hosted-ci-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
while [[ $# -gt 0 ]]; do
  case "$1" in
    --reuse-existing-runtime|--fresh-install)
      [[ -z "$install_mode" ]] || { echo 'Select one installation mode' >&2; exit 2; }
      install_mode=${1#--}; shift ;;
    --dry-run) dry_run=true; shift ;;
    --check-only) check_only=true; shift ;;
    --config) CI_CONFIG_FILE=${2:?Supply a config path}; shift 2 ;;
    --mode)
      case "${2:-}" in auto) mode=auto ;; low-resource) mode=always ;; *) echo 'Use --mode auto or --mode low-resource' >&2; exit 2 ;; esac
      shift 2
      ;;
    *) echo "Unknown bootstrap option: $1" >&2; exit 2 ;;
  esac
done
cd "$(dirname "$0")/.."
bash scripts/preflight.sh
if "$dry_run"; then
  bash scripts/preflight.sh --inventory
  echo "Install mode: ${install_mode:-reuse-existing-runtime}. Configuration: ${CI_CONFIG_FILE:-/etc/self-hosted-ci/config.yaml}."
  echo 'Would validate configuration, verify runtime isolation, and start the manager paused.'
  exit 0
fi
if "$check_only"; then
  bash scripts/preflight.sh --inventory
  exit 0
fi
exec 9>/run/lock/self-hosted-ci-bootstrap.lock
flock -n 9 || { echo 'Another CI bootstrap is running.' >&2; exit 1; }
for unit in self-hosted-ci.service self-hosted-ci-runtime.service; do
  if systemctl is-active --quiet "$unit"; then
    echo "Drain and stop $unit before reinstalling." >&2
    exit 1
  fi
done
install_mode=${install_mode:-reuse-existing-runtime}
reuse_credentials=false
if [[ -e /etc/self-hosted-ci/manager.env ]]; then
  env_file=/etc/self-hosted-ci/manager.env
  if [[ -L "$env_file" || "$(stat -c '%u' "$env_file")" != 0 ]] ||
    (( (8#$(stat -c '%a' "$env_file") & 022) != 0 )); then
    echo 'Existing manager.env must be a root-owned file with no group or other write access' >&2
    exit 1
  fi
  set -a
  # shellcheck source=/dev/null
  source "$env_file"
  set +a
  GITHUB_KEY_FILE=${GITHUB_PRIVATE_KEY_PATH:-/etc/self-hosted-ci/github-app.pem}
  [[ "${CONFIG_PATH:-/etc/self-hosted-ci/config.yaml}" == /etc/self-hosted-ci/config.yaml ]] || {
    echo 'Existing CONFIG_PATH must match the runtime service configuration path' >&2
    exit 1
  }
  reuse_credentials=true
fi
CI_CONFIG_FILE=${CI_CONFIG_FILE:-/etc/self-hosted-ci/config.yaml}
if [[ -z "${PROBE_IMAGE:-}" ]]; then
  PROBE_IMAGE=$(awk '/^    image: .*\/node@sha256:/ {print $2; exit}' config/config.example.yaml)
fi
export PROBE_IMAGE
export CI_BOOTSTRAP_MODE="$mode"
: "${CI_CONFIG_FILE:?Supply reviewed YAML with image digests and trusted repositories}"
: "${PROBE_IMAGE:?Supply an approved node image digest}"
[[ "$CI_CONFIG_FILE" == /* ]] || CI_CONFIG_FILE="$original_directory/$CI_CONFIG_FILE"
[[ -f "$CI_CONFIG_FILE" ]] || { echo 'Configuration file missing' >&2; exit 1; }
[[ "$PROBE_IMAGE" =~ ^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$ ]] || { echo 'Use an immutable probe image digest' >&2; exit 1; }
: "${GITHUB_APP_ID:?Set GITHUB_APP_ID}"
: "${GITHUB_KEY_FILE:?Set path to GitHub App PEM}"
[[ "$GITHUB_KEY_FILE" == /* ]] || GITHUB_KEY_FILE="$original_directory/$GITHUB_KEY_FILE"
export GITHUB_APP_ID GITHUB_KEY_FILE
[[ "$GITHUB_APP_ID" =~ ^[0-9]+$ && -s "$GITHUB_KEY_FILE" ]] || { echo 'Invalid GitHub App ID or key path' >&2; exit 1; }
if [[ "$install_mode" == fresh-install ]]; then
  docker_packages=$(dpkg-query -W -f='${db:Status-Status}\n' docker-ce docker.io 2>/dev/null || true)
  if [[ -S /var/run/docker.sock || -d /var/lib/docker/volumes ]] ||
    systemctl is-active --quiet docker.service ||
    grep -qx installed <<< "$docker_packages"; then
    echo 'Rootful Docker is present. Use --reuse-existing-runtime on this host.' >&2
    exit 1
  fi
  bash scripts/install-dependencies.sh
else
  bash scripts/install-reuse-dependencies.sh
fi
bash scripts/install-toolchain.sh
bash scripts/setup-users.sh
bash scripts/setup-runtime.sh
bash scripts/preflight.sh --reuse-existing-runtime
runuser -u ci-manager -- test -r "$GITHUB_KEY_FILE" || {
  if "$reuse_credentials"; then echo 'The manager cannot read its existing key' >&2; exit 1; fi
}
if "$reuse_credentials"; then
  for identity in ci-runtime github-runner; do
    if id "$identity" >/dev/null 2>&1 && runuser -u "$identity" -- test -r "$GITHUB_KEY_FILE"; then
      echo "GitHub App key is readable by $identity" >&2
      exit 1
    fi
  done
fi
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
cp -- "$CI_CONFIG_FILE" "$stage/config.yaml"
export CI_STAGED_CONFIG="$stage/config.yaml"
export CI_RUNTIME_UID
CI_RUNTIME_UID=$(id -u ci-runtime)
pnpm install --frozen-lockfile
node --input-type=module - <<'JS'
import fs from 'node:fs';
import YAML from 'yaml';
const path=process.env.CI_STAGED_CONFIG;
const config=YAML.parse(fs.readFileSync(path,'utf8'));
if (process.env.CI_BOOTSTRAP_MODE) {
  config.scheduler ??= {};
  config.scheduler.low_resource = process.env.CI_BOOTSTRAP_MODE;
}
config.runtime??={};
config.runtime.docker_host=`unix:///run/user/${process.env.CI_RUNTIME_UID}/docker.sock`;
fs.writeFileSync(path,YAML.stringify(config));
JS
export CONFIG_PATH=/etc/self-hosted-ci/config.yaml
pnpm build
node dist/cli.js --config "$CI_STAGED_CONFIG" validate
install -m 0400 "$GITHUB_KEY_FILE" "$stage/github-app.pem"
GITHUB_PRIVATE_KEY_PATH="$stage/github-app.pem" node dist/cli.js --config "$CI_STAGED_CONFIG" check-auth
images=$(node --input-type=module - <<'JS'
import fs from 'node:fs';
import YAML from 'yaml';
const { profiles } = YAML.parse(fs.readFileSync(process.env.CI_STAGED_CONFIG, 'utf8'));
console.log([...new Set(Object.values(profiles).map(profile => profile.image))].join('\n'));
JS
)
case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64) arch=arm64 ;; esac
docker_ci() { runuser -u ci-runtime -- docker --host "unix:///run/user/$CI_RUNTIME_UID/docker.sock" "$@"; }
bash scripts/setup-security.sh
while IFS= read -r image; do
  if ! docker_ci image inspect "$image" >/dev/null 2>&1; then
    docker_ci pull --platform "linux/$arch" "$image"
  fi
  [[ "$(docker_ci image inspect --format '{{.Os}}/{{.Architecture}} {{.Config.User}}' "$image")" == "linux/$arch 1000:1000" ]] || {
    echo "Image must be native and run as 1000:1000: $image" >&2
    exit 1
  }
done <<< "$PROBE_IMAGE"$'\n'"$images"
bash scripts/verify-runtime.sh
if [[ -f "$CONFIG_PATH" ]] && ! cmp -s "$CI_STAGED_CONFIG" "$CONFIG_PATH"; then
  config_backup=$(mktemp "${CONFIG_PATH}.backup.XXXXXXXX")
  cp -- "$CONFIG_PATH" "$config_backup"
fi
config_stage=$(mktemp "${CONFIG_PATH}.new.XXXXXXXX")
install -m 0640 -o root -g ci-broker "$CI_STAGED_CONFIG" "$config_stage"
mv -fT -- "$config_stage" "$CONFIG_PATH"
printf 'PROBE_IMAGE=%s\n' "$PROBE_IMAGE" > /etc/self-hosted-ci/runtime.env
chmod 0600 /etc/self-hosted-ci/runtime.env
if ! "$reuse_credentials"; then GITHUB_KEY_FILE="$stage/github-app.pem" bash scripts/setup-credentials.sh; fi
install -d -m 0755 /opt/self-hosted-ci
cp -a dist node_modules package.json pnpm-lock.yaml scripts systemd config /opt/self-hosted-ci/
chown -R root:root /opt/self-hosted-ci
chmod -R a+rX,go-w /opt/self-hosted-ci
bash scripts/install-services.sh
echo 'Run sudo -u ci-manager self-hosted-ci doctor. Resume scheduling after verification.'
