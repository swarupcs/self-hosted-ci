#!/bin/bash
set -euo pipefail
[[ $EUID == 0 && $# == 2 ]] || { echo 'Run as root with TRUSTED_PUBLIC_KEY HTTPS_API_ORIGIN' >&2; exit 2; }
[[ "$2" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || { echo 'Expected a bare HTTPS origin' >&2; exit 2; }
export PATH=/opt/self-hosted-ci-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
cd /opt/self-hosted-ci
exec 9>/run/self-hosted-ci-bootstrap.lock
flock -n 9
test -f /var/lib/self-hosted-ci-agent/identity.json
test -f scripts/apply-agent-upgrade.mjs
test -f scripts/extract-worker-release.py
node --check scripts/apply-agent-upgrade.mjs
openssl pkey -pubin -in "$1" -noout
test ! -e /var/lib/self-hosted-ci-agent/upgrades/request.json
install -o root -g root -m 0644 -- "$1" /etc/self-hosted-ci/agent-release.pub
origin=$(mktemp /etc/self-hosted-ci/.upgrade-origin.XXXXXXXX)
trap 'rm -f -- "$origin"' EXIT
printf '%s\n' "$2" > "$origin"
mv -fT -- "$origin" /etc/self-hosted-ci/upgrade-api-origin
install -m 0644 systemd/self-hosted-ci-agent-upgrade.{service,path} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now self-hosted-ci-agent-upgrade.path
