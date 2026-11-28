#!/bin/bash
set -euo pipefail
install -m 0644 systemd/self-hosted-ci*.service systemd/self-hosted-ci*.timer /etc/systemd/system/
node_path=$(command -v node)
printf '#!/bin/bash\nset -euo pipefail\nset -a\nsource /etc/self-hosted-ci/manager.env\nset +a\nexec %s /opt/self-hosted-ci/dist/cli.js "$@"\n' "$node_path" > /usr/local/bin/self-hosted-ci
chmod 0755 /usr/local/bin/self-hosted-ci
# Keep existing reservations and data while requiring an explicit scheduling resume.
runuser -u ci-manager -- /usr/local/bin/self-hosted-ci pause
systemctl daemon-reload
systemctl enable --now self-hosted-ci-network.service
systemctl enable --now self-hosted-ci-runtime.service self-hosted-ci.service self-hosted-ci-backup.timer self-hosted-ci-network-check.timer
