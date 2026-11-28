#!/bin/bash
set -euo pipefail
uid=$(id -u ci-runtime)
runtime_dir="/run/user/$uid"
host="unix://$runtime_dir/docker.sock"
as_runtime() {
  runuser -u ci-runtime -- env XDG_RUNTIME_DIR="$runtime_dir" DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime_dir/bus" "$@"
}

if [[ -S "$runtime_dir/docker.sock" ]]; then
  if ! timeout 15s runuser -u ci-runtime -- docker --host "$host" info --format '{{json .}}' |
    jq -e '.CgroupVersion == "2" and .CgroupDriver == "systemd" and any(.SecurityOptions[]; contains("rootless"))' >/dev/null; then
    echo 'Existing CI Docker is unreachable or incompatible. Inspect its user service and cgroup settings before retrying.' >&2
    exit 1
  fi
  loginctl enable-linger ci-runtime
  as_runtime systemctl --user enable docker.service
  exit 0
fi

command -v dockerd-rootless-setuptool.sh >/dev/null || {
  echo 'Docker rootless setup tooling is missing. Obtain docker-ce-rootless-extras matching the installed Docker release without upgrading the engine.' >&2
  exit 1
}
for binary in newuidmap newgidmap slirp4netns; do
  command -v "$binary" >/dev/null || { echo "Rootless setup requires $binary" >&2; exit 1; }
done
delegate_dir="/etc/systemd/system/user@${uid}.service.d"
install -d -m 0755 "$delegate_dir"
printf '[Service]\nDelegate=cpu cpuset io memory pids\n' > "$delegate_dir/self-hosted-ci.conf"
systemctl daemon-reload
systemctl start "user@${uid}.service"
if as_runtime systemctl --user cat docker.service >/dev/null 2>&1; then
  # Preserve existing configuration. The preflight and runtime probes verify it after startup.
  as_runtime systemctl --user enable --now docker.service
else
  # Expand HOME inside the ci-runtime process.
  # shellcheck disable=SC2016
  as_runtime bash -c '
    umask 077
    directory="$HOME/.config/systemd/user/docker.service.d"
    mkdir -p "$directory"
    temporary=$(mktemp "$directory/.isolation.XXXXXXXX")
    printf "[Service]\nEnvironment=DOCKERD_ROOTLESS_ROOTLESSKIT_FLAGS=--disable-host-loopback\n" > "$temporary"
    mv -fT -- "$temporary" "$directory/isolation.conf"
  '
  as_runtime dockerd-rootless-setuptool.sh install
fi
loginctl enable-linger ci-runtime
