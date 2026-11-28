#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl gnupg uidmap dbus-user-session slirp4netns fuse-overlayfs nftables jq sqlite3 python3 build-essential git xz-utils age iproute2
if ! grep -qs 'https://download.docker.com/linux/ubuntu' /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; then
  key_stage=$(mktemp -d)
  trap 'rm -rf -- "$key_stage"' EXIT
  temp_key="$key_stage/docker.asc"
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o "$temp_key"
  fingerprint=$(gpg --homedir "$key_stage" --batch --show-keys --with-colons "$temp_key" | awk -F: '$1 == "fpr" && !printed {print $10; printed=1}')
  [[ "$fingerprint" == 9DC858229FC7DD38854AE2D88D81803C0EBFCD88 ]] ||
    { echo 'The Docker APT signing key fingerprint did not match.' >&2; exit 1; }
  install -m 0755 -d /etc/apt/keyrings
  install -m 0644 "$temp_key" /etc/apt/keyrings/self-hosted-ci-docker.asc
  # shellcheck source=/dev/null
  . /etc/os-release
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/self-hosted-ci-docker.asc] https://download.docker.com/linux/ubuntu %s stable\n' "$(dpkg --print-architecture)" "$VERSION_CODENAME" > /etc/apt/sources.list.d/self-hosted-ci-docker.list
  apt-get update
fi
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-ce-rootless-extras
