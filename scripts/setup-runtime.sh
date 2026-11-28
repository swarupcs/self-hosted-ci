#!/bin/bash
set -euo pipefail
uid=$(id -u ci-runtime)
delegate_dir="/etc/systemd/system/user@${uid}.service.d"
install -d -m 0755 "$delegate_dir"
printf '[Service]\nDelegate=cpu cpuset io memory pids\n' > "$delegate_dir/self-hosted-ci.conf"
systemctl daemon-reload
# Enabling linger may already have started this user's unit before delegation.
systemctl restart "user@${uid}.service"
runuser -u ci-runtime -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" dockerd-rootless-setuptool.sh install
# Expand HOME inside the ci-runtime process.
# shellcheck disable=SC2016
runuser -u ci-runtime -- bash -c '
  umask 077
  directory="$HOME/.config/systemd/user/docker.service.d"
  mkdir -p "$directory"
  temporary=$(mktemp "$directory/.isolation.XXXXXXXX")
  printf "[Service]\nEnvironment=DOCKERD_ROOTLESS_ROOTLESSKIT_FLAGS=--disable-host-loopback\n" > "$temporary"
  mv -fT -- "$temporary" "$directory/isolation.conf"
'
runuser -u ci-runtime -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user daemon-reload
runuser -u ci-runtime -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user restart docker
