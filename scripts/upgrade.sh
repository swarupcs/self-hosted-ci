#!/bin/bash
set -euo pipefail
: "${RELEASE_DIRECTORY:?Set path to independently verified release checkout}"
self-hosted-ci drain
systemctl stop self-hosted-ci
cd "$RELEASE_DIRECTORY"
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
cp -a dist node_modules package.json /opt/self-hosted-ci/
chown -R root:root /opt/self-hosted-ci
systemctl start self-hosted-ci
echo 'Upgrade installed paused; run doctor and resume.'
