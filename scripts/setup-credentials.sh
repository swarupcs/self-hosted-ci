#!/bin/bash
set -euo pipefail
: "${GITHUB_APP_ID:?Set GITHUB_APP_ID}"
: "${GITHUB_KEY_FILE:?Set path to GitHub App PEM}"
[[ "$GITHUB_APP_ID" =~ ^[0-9]+$ ]] || exit 1
install -m 0400 -o ci-manager -g ci-manager "$GITHUB_KEY_FILE" /etc/self-hosted-ci/github-app.pem
printf 'GITHUB_APP_ID=%s\nGITHUB_PRIVATE_KEY_PATH=/etc/self-hosted-ci/github-app.pem\nCONFIG_PATH=/etc/self-hosted-ci/config.yaml\nDATABASE_PATH=/var/lib/self-hosted-ci/state.db\n' "$GITHUB_APP_ID" > /etc/self-hosted-ci/manager.env
chown root:ci-manager /etc/self-hosted-ci/manager.env
chmod 0640 /etc/self-hosted-ci/manager.env
