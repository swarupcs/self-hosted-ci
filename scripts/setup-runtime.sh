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
install -d -m 0700 -o ci-runtime -g ci-runtime /var/lib/ci-runtime/.config/systemd/user/docker.service.d
printf '[Service]\nEnvironment=DOCKERD_ROOTLESS_ROOTLESSKIT_FLAGS=--disable-host-loopback\n' > /var/lib/ci-runtime/.config/systemd/user/docker.service.d/isolation.conf
runuser -u ci-runtime -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user daemon-reload
runuser -u ci-runtime -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user restart docker
