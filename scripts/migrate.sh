#!/bin/bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run migration on the source host as root.' >&2; exit 1; }
[[ -r /etc/self-hosted-ci/backup.env ]] || {
  echo 'Configure the encrypted external backup before migrating.' >&2
  exit 1
}
runuser -u ci-manager -- self-hosted-ci drain
systemctl start self-hosted-ci-backup.service
systemctl disable --now self-hosted-ci.service
echo 'Source manager disabled and stopped. Restore the encrypted backup on the target before resuming.'
