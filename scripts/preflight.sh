#!/bin/bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root'; exit 1; }
# shellcheck source=/dev/null
. /etc/os-release
[[ "$ID" == ubuntu && "$VERSION_ID" == 24.04 ]] || { echo 'Ubuntu 24.04 required'; exit 1; }
case "$(uname -m)" in x86_64|aarch64) ;; *) echo 'AMD64 or ARM64 required'; exit 1;; esac
[[ -f /sys/fs/cgroup/cgroup.controllers ]] || { echo 'cgroup v2 required'; exit 1; }
