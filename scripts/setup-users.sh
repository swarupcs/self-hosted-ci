#!/bin/bash
set -euo pipefail
getent group ci-broker >/dev/null || groupadd --system ci-broker
id ci-manager >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/self-hosted-ci --shell /usr/sbin/nologin ci-manager
id ci-runtime >/dev/null 2>&1 || useradd --create-home --home-dir /var/lib/ci-runtime --shell /bin/bash ci-runtime
usermod -aG ci-broker ci-manager
usermod -aG ci-broker ci-runtime
grep -q '^ci-runtime:' /etc/subuid
grep -q '^ci-runtime:' /etc/subgid
install -d -m 0700 -o ci-manager -g ci-manager /var/lib/self-hosted-ci
install -d -m 0750 -o root -g ci-broker /etc/self-hosted-ci
loginctl enable-linger ci-runtime
