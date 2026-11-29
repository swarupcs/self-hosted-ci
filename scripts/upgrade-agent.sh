#!/bin/bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root' >&2; exit 1; }
: "${RELEASE_DIRECTORY:?Set path to a reviewed release checkout}"
: "${RELEASE_COMMIT:?Set the reviewed full commit SHA}"
[[ "$RELEASE_COMMIT" =~ ^[a-f0-9]{40}$ ]]
[[ "$(git -C "$RELEASE_DIRECTORY" rev-parse HEAD)" == "$RELEASE_COMMIT" ]]
[[ -f /var/lib/self-hosted-ci-agent/identity.json ]] || { echo 'Agent is not enrolled' >&2; exit 1; }
exec 9>/run/lock/self-hosted-ci-bootstrap.lock
flock -n 9 || { echo 'Another CI installation or upgrade is active' >&2; exit 1; }
for unit in self-hosted-ci.service self-hosted-ci-agent.service; do
  if systemctl is-active --quiet "$unit"; then
    echo "Drain CI and stop $unit before upgrading" >&2
    exit 1
  fi
done

export PATH=/opt/self-hosted-ci-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
install_root=/opt/self-hosted-ci
stage=$(mktemp -d /opt/.self-hosted-ci-worker.XXXXXXXX)
backup=$(mktemp -d /opt/self-hosted-ci-worker-backup.XXXXXXXX)
units=(self-hosted-ci-agent.service self-hosted-ci-runtime.service self-hosted-ci-network.service
  self-hosted-ci-network-check.service self-hosted-ci-network-check.timer self-hosted-ci-network-recover.service)
paused=false
switched=false
timer=self-hosted-ci-network-check.timer
timer_active=false
systemctl is-active --quiet "$timer" && timer_active=true

cleanup() {
  local result=$?
  if ((result != 0)) && "$paused"; then
    systemctl stop "$timer" self-hosted-ci-agent.service self-hosted-ci-runtime.service \
      self-hosted-ci-network-check.service self-hosted-ci-network-recover.service || true
    if "$switched"; then
      if [[ -d "$install_root" ]]; then mv -T -- "$install_root" "$backup/failed-release"; fi
      mv -T -- "$backup/release" "$install_root"
      for unit in "${units[@]}"; do
        if [[ -f "$backup/units/$unit" ]]; then
          install -m 0644 "$backup/units/$unit" /etc/systemd/system/
        else
          rm -f -- "/etc/systemd/system/$unit"
        fi
      done
      systemctl daemon-reload
    fi
    # An older verifier does not know the CI-only quarantine. Reapply its policy
    # before removing the guard. The runner preflight proved CI was empty.
    if [[ ! -f /etc/systemd/system/self-hosted-ci-network-recover.service ]] &&
      nft list table inet self_hosted_ci_quarantine >/dev/null 2>&1; then
      if bash "$install_root/scripts/setup-security.sh"; then
        nft delete table inet self_hosted_ci_quarantine || true
      fi
    fi
    # Leave the agent and timer stopped for a deliberate rollback check.
    if systemctl restart self-hosted-ci-network.service; then
      systemctl start self-hosted-ci-runtime.service || true
    fi
    echo "Previous worker release retained or restored. Inspect CI logs before resuming. Backup: $backup" >&2
  fi
  if [[ -d "$stage" ]]; then rm -rf -- "$stage"; fi
}
trap cleanup EXIT
git -C "$RELEASE_DIRECTORY" archive "$RELEASE_COMMIT" | tar -xf - -C "$stage"
(
  cd "$stage"
  bash scripts/preflight.sh --reuse-existing-runtime
  pnpm install --frozen-lockfile
  pnpm build:engine
  pnpm build:packages
  pnpm --filter @self-hosted-ci/agent build
  node dist/cli.js --config /etc/self-hosted-ci/config.yaml validate
  chown -R root:root .
  chmod -R a+rX,go-w .
)
# The agent is stopped and the rootless daemon is dedicated to CI. Refuse an upgrade
# while any managed CI runner is running. Never connect to the system Docker socket.
uid=$(id -u ci-runtime)
docker_ci() { timeout 15s runuser -u ci-runtime -- docker --host "unix:///run/user/$uid/docker.sock" "$@"; }
docker_ci info --format '{{json .SecurityOptions}}' | jq -e 'any(.[];contains("rootless"))' >/dev/null
running=$(docker_ci ps --filter label=io.self-hosted-ci.instance --quiet)
[[ -z "$running" ]] || { echo 'Drain all managed CI runners before upgrading' >&2; exit 1; }

paused=true
systemctl stop "$timer" self-hosted-ci-network-check.service self-hosted-ci-runtime.service self-hosted-ci-network.service
if systemctl cat self-hosted-ci-network-recover.service >/dev/null 2>&1; then
  systemctl stop self-hosted-ci-network-recover.service
fi
mkdir -m 0700 "$backup/units"
for unit in "${units[@]}"; do
  if [[ -f "/etc/systemd/system/$unit" ]]; then cp -a "/etc/systemd/system/$unit" "$backup/units/"; fi
done
# Identity, state and configuration stay in place. The backup is root-private.
tar -C / -cpf "$backup/state.tar" etc/self-hosted-ci var/lib/self-hosted-ci-agent var/lib/self-hosted-ci-runtime
mv -T -- "$install_root" "$backup/release"
switched=true
mv -T -- "$stage" "$install_root"
for unit in "${units[@]}"; do
  install -m 0644 "$install_root/systemd/$unit" /etc/systemd/system/
done
systemctl daemon-reload
systemctl start self-hosted-ci-network.service self-hosted-ci-runtime.service
runuser -u ci-runtime -- node "$install_root/dist/cli.js" runtime-ready
bash "$install_root/scripts/check-network.sh" --verify-only
systemctl start self-hosted-ci-agent.service
if "$timer_active"; then systemctl start "$timer"; fi
echo "Worker upgraded. Review the dashboard before resuming scheduling. Backup: $backup"
