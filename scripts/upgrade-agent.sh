#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ ${EUID:-$(id -u)} == 0 ]] || { echo 'Run as root' >&2; exit 1; }
[[ -f /var/lib/self-hosted-ci-agent/identity.json ]] || { echo 'Agent is not enrolled' >&2; exit 1; }
echo 'Drain the server in the dashboard before upgrading. Existing identity and SQLite state are preserved.'
if systemctl is-active --quiet self-hosted-ci.service; then
  echo 'Stop the legacy CI manager before upgrading the worker broker' >&2; exit 1
fi
if systemctl is-active --quiet self-hosted-ci-agent.service; then
  echo 'Stop the drained agent before upgrading' >&2; exit 1
fi
export PATH=/opt/self-hosted-ci-tools/bin:$PATH
pnpm install --frozen-lockfile
pnpm build:engine
pnpm build:packages
pnpm --filter @self-hosted-ci/agent build
systemctl stop self-hosted-ci-runtime.service
cp -a dist node_modules package.json pnpm-lock.yaml pnpm-workspace.yaml scripts /opt/self-hosted-ci/
cp -a apps/agent /opt/self-hosted-ci/apps/
cp -a packages/shared /opt/self-hosted-ci/packages/
chown -R root:root /opt/self-hosted-ci
chmod -R a+rX,go-w /opt/self-hosted-ci
systemctl restart self-hosted-ci-network.service
systemctl start self-hosted-ci-runtime.service
systemctl start self-hosted-ci-agent.service
echo 'Verify heartbeat, diagnostics and image health before reactivation.'
