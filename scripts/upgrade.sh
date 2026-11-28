#!/bin/bash
set -euo pipefail
export PATH=/opt/self-hosted-ci-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 ]] || { echo 'Run upgrade as root.' >&2; exit 1; }
: "${RELEASE_DIRECTORY:?Set path to independently verified release checkout}"
: "${RELEASE_COMMIT:?Set the full commit ID from a trusted release source}"
[[ "$RELEASE_COMMIT" =~ ^[a-f0-9]{40}$ ]]
[[ "$(git -C "$RELEASE_DIRECTORY" rev-parse HEAD)" == "$RELEASE_COMMIT" ]]
[[ -r /etc/self-hosted-ci/backup.env ]] || { echo 'Configure encrypted backups first.' >&2; exit 1; }
install_root=/opt/self-hosted-ci
stage=$(mktemp -d /opt/.self-hosted-ci-upgrade.XXXXXXXX)
previous=${stage}.previous
switched=false
cleanup() {
  local result=$?
  if ((result != 0)) && "$switched"; then
    systemctl stop self-hosted-ci.service self-hosted-ci-runtime.service || true
    if [[ -e "$install_root" ]]; then mv -T -- "$install_root" "${stage}.failed"; fi
    mv -T -- "$previous" "$install_root"
    systemctl restart self-hosted-ci-network.service &&
      systemctl start self-hosted-ci-runtime.service self-hosted-ci.service ||
      echo "Previous release restored at $install_root; inspect service logs." >&2
  fi
  if [[ -d "$stage" ]]; then rm -rf -- "$stage"; fi
}
trap cleanup EXIT
git -C "$RELEASE_DIRECTORY" archive "$RELEASE_COMMIT" | tar -xf - -C "$stage"
(
  cd "$stage"
  bash scripts/preflight.sh --reuse-existing-runtime
  pnpm install --frozen-lockfile
  pnpm typecheck
  pnpm test
  pnpm build
  node dist/cli.js --config /etc/self-hosted-ci/config.yaml validate
)
chmod -R a+rX,go-w "$stage"
runuser -u ci-manager -- self-hosted-ci drain
systemctl start self-hosted-ci-backup.service
systemctl stop self-hosted-ci.service self-hosted-ci-runtime.service
mv -T -- "$install_root" "$previous"
switched=true
mv -T -- "$stage" "$install_root"
systemctl restart self-hosted-ci-network.service
systemctl start self-hosted-ci-runtime.service self-hosted-ci.service
runuser -u ci-manager -- self-hosted-ci doctor
echo "Upgrade installed paused. Previous release retained at $previous."
