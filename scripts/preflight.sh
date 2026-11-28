#!/bin/bash
set -euo pipefail
export PATH=/opt/self-hosted-ci-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 ]] || { echo 'Run as root'; exit 1; }
# shellcheck source=/dev/null
. /etc/os-release
[[ "$ID" == ubuntu && "$VERSION_ID" == 24.04 ]] || { echo 'Ubuntu 24.04 required'; exit 1; }
case "$(uname -m)" in x86_64|aarch64) ;; *) echo 'AMD64 or ARM64 required'; exit 1;; esac
[[ -f /sys/fs/cgroup/cgroup.controllers ]] || { echo 'cgroup v2 required'; exit 1; }

case "${1:-}" in
  --inventory)
    printf 'Architecture: %s\n' "$(uname -m)"
    for binary in node pnpm; do
      if command -v "$binary" >/dev/null; then "$binary" --version; else printf '%s is missing\n' "$binary"; fi
    done
    dpkg-query -W docker-ce docker.io containerd.io docker-ce-rootless-extras 2>/dev/null || true
    for identity in ci-manager ci-runtime; do id "$identity" || true; done
    if command -v docker >/dev/null && [[ -S /var/run/docker.sock ]]; then
      docker --host unix:///var/run/docker.sock info --format 'Rootful Docker: Swarm={{.Swarm.LocalNodeState}} containers={{.Containers}}' || true
      docker --host unix:///var/run/docker.sock ps --filter name=dokploy --format 'Dokploy container: {{.Names}}' || true
    fi
    if id ci-runtime >/dev/null 2>&1; then
      [[ ! -S /run/user/$(id -u ci-runtime)/docker.sock ]] || echo 'Rootless Docker socket present'
    fi
    find /etc/apt -maxdepth 2 -type f -exec grep -l 'download.docker.com' {} + 2>/dev/null || true
    ;;
  --reuse-existing-runtime)
    for binary in docker node pnpm nft jq python3 age sqlite3 loginctl runuser ip; do
      command -v "$binary" >/dev/null || { echo "Missing prerequisite: $binary. Bootstrap could not safely provision it. Review the package plan." >&2; exit 1; }
    done
    [[ "$(node -p 'process.versions.node.split(".")[0]')" == 24 && "$(pnpm --version)" == 10.28.1 ]] ||
      { echo 'Reuse mode requires Node 24 and pnpm 10.28.1' >&2; exit 1; }
    for identity in ci-manager ci-runtime; do
      id -nG "$identity" | tr ' ' '\n' | grep -qx ci-broker ||
        { echo "$identity must belong to ci-broker" >&2; exit 1; }
      if runuser -u "$identity" -- test -w /var/run/docker.sock; then
        echo "$identity can access rootful Docker; remove that access first" >&2
        exit 1
      fi
    done
    [[ "$(loginctl show-user ci-runtime -p Linger --value)" == yes ]] ||
      { echo 'Enable lingering for the ci-runtime account first' >&2; exit 1; }
    uid=$(id -u ci-runtime)
    info=$(runuser -u ci-runtime -- docker --host "unix:///run/user/$uid/docker.sock" info --format '{{json .}}')
    jq -e '.CgroupVersion == "2" and .CgroupDriver == "systemd" and any(.SecurityOptions[]; contains("rootless"))' <<< "$info" >/dev/null ||
      { echo 'Existing Docker must be rootless with systemd cgroup v2' >&2; exit 1; }
    ;;
esac
