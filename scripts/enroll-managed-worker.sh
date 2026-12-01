#!/bin/bash
# Install as the restricted, root-owned SSH forced command on a reviewed worker image.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
[[ $EUID == 0 && $# == 0 ]] || exit 2
case "${SSH_ORIGINAL_COMMAND:-}" in
  self-hosted-ci-enroll|self-hosted-ci-enroll-check) ;;
  *) exit 2 ;;
esac
directory=/etc/self-hosted-ci-managed-enrollment
[[ -d "$directory" && ! -L "$directory" && $(stat -c '%u:%a' "$directory") == 0:700 ]] || exit 2
for name in api-origin install-mode config.yaml source.tar.gz source.sha256; do
  file="$directory/$name"
  [[ -f "$file" && ! -L "$file" && $(stat -c '%u:%a' "$file") == 0:600 ]] || exit 2
done
api=$(<"$directory/api-origin")
checksum=$(<"$directory/source.sha256")
mode=$(<"$directory/install-mode")
[[ "$api" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ && "$checksum" =~ ^[0-9a-f]{64}$ ]] || exit 2
case "$mode" in
  fresh-install|reuse-existing-runtime) ;;
  *) exit 2 ;;
esac
[[ ! -e /var/lib/self-hosted-ci-agent/identity.json ]] || exit 1
archive="$directory/source.tar.gz"
(( $(stat -c '%s' "$archive") <= 52428800 )) || exit 2
printf '%s  %s\n' "$checksum" "$archive" | sha256sum --status --check
if [[ "$SSH_ORIGINAL_COMMAND" == self-hosted-ci-enroll-check ]]; then exit 0; fi
work=$(mktemp -d /var/tmp/self-hosted-ci-managed.XXXXXXXX)
secret_dir=''
cleanup() {
  rm -rf -- "$work"
  if [[ -n "$secret_dir" ]]; then rm -rf -- "$secret_dir"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
tar -xzf "$archive" -C "$work" --strip-components=1 --no-same-owner --no-same-permissions
secret_dir=$(mktemp -d /run/self-hosted-ci-enrollment.XXXXXXXX)
IFS= read -r -t 30 -n 44 token
[[ "$token" =~ ^[A-Za-z0-9_-]{43}$ ]] || exit 2
printf '%s' "$token" > "$secret_dir/token"
unset token
bash "$work/scripts/install-agent.sh" "--$mode" --api-url "$api" \
  --config "$directory/config.yaml" --enrollment-token-file "$secret_dir/token" </dev/null
for unit in self-hosted-ci-network.service self-hosted-ci-runtime.service self-hosted-ci-agent.service; do
  systemctl is-active --quiet "$unit"
done
