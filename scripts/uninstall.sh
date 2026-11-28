#!/bin/bash
set -euo pipefail
self-hosted-ci drain
systemctl disable --now self-hosted-ci self-hosted-ci-runtime self-hosted-ci-backup.timer
echo 'Services stopped. State, credentials, runtime and network policy retained for administrator review.'
