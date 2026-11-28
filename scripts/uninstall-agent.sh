#!/bin/bash
set -euo pipefail
[[ ${EUID:-$(id -u)} == 0 ]] || { echo 'Run as root' >&2; exit 1; }
[[ ${1:-} == --drained-and-revoked ]] || { echo 'Drain, verify local/GitHub cleanup, revoke access, then use --drained-and-revoked' >&2; exit 2; }
systemctl disable --now self-hosted-ci-agent.service
echo 'Worker service disabled. Identity, SQLite, broker, firewall and rootless Docker retained for inspection. Production resources unchanged.'
