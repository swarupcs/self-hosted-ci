#!/bin/bash
set -euo pipefail
case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64) arch=arm64 ;; *) exit 1 ;; esac
host="unix:///run/user/$(id -u ci-runtime)/docker.sock"
scripts=$(dirname "$0")
docker_ci() { runuser -u ci-runtime -- docker --host "$host" "$@"; }
declare -A seen=() checked_registry=()
while IFS= read -r image; do
  [[ "$image" =~ ^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$ ]] || { echo 'Supply an immutable runtime image' >&2; exit 1; }
  if [[ ${seen[$image]+seen} ]]; then continue; fi
  seen[$image]=1
  if ! docker_ci image inspect "$image" >/dev/null 2>&1; then
    component=${image%%/*}
    registry='registry-1.docker.io'
    if [[ "$image" == */* && ( "$component" == *.* || "$component" == *:* || "$component" == localhost ) ]]; then
      registry=$component
    fi
    if [[ ! ${checked_registry[$registry]+seen} ]]; then
      bash "$scripts/check-registry.sh" "$registry"
      checked_registry[$registry]=1
    fi
    if ! timeout 600s runuser -u ci-runtime -- docker --host "$host" pull --platform "linux/$arch" "$image"; then
      echo "Rootless Docker pull failed for $image after runtime registry checks. Review Docker user-service logs and registry credentials." >&2
      exit 1
    fi
  fi
  [[ "$(docker_ci image inspect --format '{{.Os}}/{{.Architecture}} {{.Config.User}}' "$image")" == "linux/$arch 1000:1000" ]] || {
    echo "Image must be native and run as 1000:1000: $image" >&2
    exit 1
  }
done
