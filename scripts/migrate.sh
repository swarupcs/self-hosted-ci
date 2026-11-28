#!/bin/bash
set -euo pipefail
self-hosted-ci drain
bash /opt/self-hosted-ci/scripts/backup.sh
systemctl stop self-hosted-ci
echo 'Old manager stopped. Bootstrap target, restore securely, verify runtime, then resume only the target.'
