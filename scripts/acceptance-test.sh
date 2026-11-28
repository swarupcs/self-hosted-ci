#!/bin/bash
set -u
[[ $EUID == 0 ]] || { echo 'Run as root to check service identities and isolation state.' >&2; exit 2; }
case "${1:-}" in ''|--online) ;; *) echo 'Usage: acceptance-test.sh [--online]' >&2; exit 2;; esac
failed=0
check() {
  local description=$1
  shift
  if "$@" >/dev/null 2>&1; then
    printf 'PASS %s\n' "$description"
  else
    printf 'FAIL %s\n' "$description"
    failed=1
  fi
}
scripts=$(cd -- "$(dirname -- "$0")" && pwd)
key=/etc/self-hosted-ci/github-app.pem
db=/var/lib/self-hosted-ci/state.db
# Called by check with the other predicates.
# shellcheck disable=SC2317,SC2329
denied() {
  # Expand the key argument only inside the target identity.
  # shellcheck disable=SC2016
  id "$1" >/dev/null 2>&1 && runuser -u "$1" -- sh -c '! test -r "$1"' sh "$key"
}
# shellcheck disable=SC2317,SC2329
sqlite_check() {
  local integrity foreign_keys
  [[ -f "$db" ]] &&
    integrity=$(sqlite3 -readonly "$db" 'PRAGMA quick_check;') &&
    [[ "$integrity" == ok ]] &&
    foreign_keys=$(sqlite3 -readonly "$db" 'PRAGMA foreign_key_check;') &&
    [[ -z "$foreign_keys" ]]
}
check 'Ubuntu 24.04, native architecture and cgroup v2' bash "$scripts/preflight.sh"
check 'Existing runtime, identities, dependencies and rootful Docker separation' bash "$scripts/preflight.sh" --reuse-existing-runtime
check 'Manager configuration' runuser -u ci-manager -- self-hosted-ci config validate
check 'Manager can read App key' runuser -u ci-manager -- test -r "$key"
check 'Runtime cannot read App key' denied ci-runtime
if id github-runner >/dev/null 2>&1; then
  check 'Existing runner cannot read App key' denied github-runner
else
  echo 'SKIP Existing runner account absent'
fi
check 'SQLite integrity and foreign keys' sqlite_check
check 'Manager service active' systemctl is-active --quiet self-hosted-ci.service
check 'Broker service active' systemctl is-active --quiet self-hosted-ci-runtime.service
check 'Network verification service active' systemctl is-active --quiet self-hosted-ci-network.service
check 'Network monitoring timer active' systemctl is-active --quiet self-hosted-ci-network-check.timer
check 'Stored network policy matches live host' bash "$scripts/check-network.sh" --verify-only
check 'Backup configuration installed' test -r /etc/self-hosted-ci/backup.env
check 'Backup timer active' systemctl is-active --quiet self-hosted-ci-backup.timer
if [[ "${1:-}" == --online ]]; then
  check 'GitHub App authentication' runuser -u ci-manager -- self-hosted-ci check-auth
else
  echo 'SKIP GitHub App authentication (--online makes read-only API calls)'
fi
echo 'NOT VERIFIED Live JIT runner registration, job assignment, cleanup and reboot recovery'
echo 'NOT VERIFIED Live CPU, memory, PID, workspace and browser enforcement (use verify-runtime.sh and a disposable job)'
echo 'NOT VERIFIED Off-host backup decryption and migration'
exit "$failed"
