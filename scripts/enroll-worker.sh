#!/bin/bash
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
if [[ $# != 4 || $EUID != 0 ]]; then
  echo 'Usage: sudo bash scripts/enroll-worker.sh HTTPS_API_ORIGIN OWNER INSTALLATION_ID shared|dedicated' >&2
  exit 2
fi
api=$1 owner=$2 installation=$3 mode=$4
[[ "$api" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ &&
   "$owner" =~ ^[A-Za-z0-9-]{1,39}$ && "$installation" =~ ^[1-9][0-9]{0,15}$ &&
   ( "$mode" == shared || "$mode" == dedicated ) ]] || {
  echo 'Review the API origin, GitHub installation, and server mode.' >&2
  exit 2
}
cd "$(dirname "$0")/.."
umask 077
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
sed -e "s/^  owner: your-github-username$/  owner: $owner/" \
    -e "s/^  installation_id: 123456$/  installation_id: $installation/" \
    config/config.example.yaml > "$work/worker.yaml"
if [[ "$mode" == dedicated ]]; then
  sed -i -e 's/^  reserve_cpu: 2$/  reserve_cpu: 0.5/' \
    -e 's/^  reserve_memory_mb: 6144$/  reserve_memory_mb: 1536/' \
    -e 's/^  minimum_free_disk_gb: 20$/  minimum_free_disk_gb: 15/' \
    -e 's/^  max_cpu_percent: 75$/  max_cpu_percent: 85/' \
    -e 's/^  max_memory_percent: 80$/  max_memory_percent: 85/' "$work/worker.yaml"
fi
grep -Fxq "  owner: $owner" "$work/worker.yaml"
grep -Fxq "  installation_id: $installation" "$work/worker.yaml"
install_mode=--reuse-existing-runtime
if [[ "$mode" == dedicated && ! -e /etc/docker && ! -e /var/lib/docker ]] &&
   ! command -v docker >/dev/null &&
   [[ "$(systemctl show -p LoadState --value docker.service)" == not-found ]]; then
  install_mode=--fresh-install
fi
bash scripts/install-agent.sh "$install_mode" --dry-run
cat "$work/worker.yaml"
printf '\nAPI: %s\nWorker mode: %s\nInstaller mode: %s\n' "$api" "$mode" "$install_mode"
read -r -p 'Type install after reviewing the configuration: ' decision
[[ "$decision" == install ]] || { echo 'Installation cancelled.'; exit 0; }
bash scripts/install-agent.sh "$install_mode" --api-url "$api" --config "$work/worker.yaml"
systemctl is-active self-hosted-ci-network.service self-hosted-ci-runtime.service self-hosted-ci-agent.service
echo 'Check the first heartbeat and review native profile imports on the worker Health page.'
