#!/bin/bash
set -euo pipefail

# Keep the CI toolchain isolated from applications using /usr/local or a login shell.
export PATH=/opt/self-hosted-ci-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
prefix=/opt/self-hosted-ci-tools
if [[ -L "$prefix" || ( -e "$prefix" && ( ! -d "$prefix" || "$(stat -c %u "$prefix")" != 0 ) ) ]]; then
  echo "Expected a root-owned toolchain directory: $prefix" >&2
  exit 1
fi
install -d -o root -g root -m 0755 "$prefix"
if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" != 24 ]] || ! command -v npm >/dev/null; then
  version=${NODE_VERSION:-24.22.3}
  case "$(uname -m)" in
    x86_64) arch=x64; pinned=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb ;;
    aarch64) arch=arm64; pinned=6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c ;;
    *) echo 'Unsupported Node.js architecture' >&2; exit 1 ;;
  esac
  if [[ "$version" != 24.22.3 ]]; then
    : "${NODE_SHA256:?Provide the native archive checksum for a custom Node.js version}"
  fi
  checksum=${NODE_SHA256:-$pinned}
  [[ "$version" =~ ^24\.[0-9]+\.[0-9]+$ && "$checksum" =~ ^[a-f0-9]{64}$ ]] ||
    { echo 'Expected a Node.js 24 version and lowercase SHA-256' >&2; exit 1; }
  tmp=$(mktemp -d)
  trap 'rm -rf -- "$tmp"' EXIT
  curl --fail --silent --show-error --location "https://nodejs.org/dist/v${version}/node-v${version}-linux-${arch}.tar.xz" -o "$tmp/node.tar.xz"
  printf '%s  %s\n' "$checksum" "$tmp/node.tar.xz" | sha256sum -c -
  tar -xJf "$tmp/node.tar.xz" -C "$prefix" --strip-components=1 --no-same-owner
fi
if ! command -v pnpm >/dev/null || [[ "$(pnpm --version)" != 10.28.1 ]]; then
  npm install --global --prefix "$prefix" --ignore-scripts --no-audit --no-fund pnpm@10.28.1
fi
[[ "$(node -p 'process.versions.node.split(".")[0]')" == 24 && "$(pnpm --version)" == 10.28.1 ]]
