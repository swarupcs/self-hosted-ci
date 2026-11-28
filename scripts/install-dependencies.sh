#!/bin/bash
set -euo pipefail
apt-get update
apt-get install -y ca-certificates curl gnupg uidmap dbus-user-session slirp4netns fuse-overlayfs nftables jq sqlite3 python3 build-essential git xz-utils age
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
# shellcheck source=/dev/null
. /etc/os-release
printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu %s stable\n' "$(dpkg --print-architecture)" "$VERSION_CODENAME" > /etc/apt/sources.list.d/self-hosted-ci-docker.list
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-ce-rootless-extras
if ! command -v node >/dev/null || [[ "$(node -p 'Number.parseInt(process.versions.node, 10)')" != 24 ]]; then
  : "${NODE_VERSION:?Set a reviewed Node.js 24 version}"
  : "${NODE_SHA256:?Set its native architecture SHA256}"
  case "$(uname -m)" in x86_64) arch=x64;; aarch64) arch=arm64;; esac
  tmp=$(mktemp -d); trap 'rm -rf -- "$tmp"' EXIT
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.xz" -o "$tmp/node.tar.xz"
  echo "$NODE_SHA256  $tmp/node.tar.xz" | sha256sum -c -
  tar xJf "$tmp/node.tar.xz" -C /usr/local --strip-components=1
fi
npm install -g pnpm@10.28.1
