#!/bin/bash
set -euo pipefail
getent group ci-broker >/dev/null || groupadd --system ci-broker
group_entry=$(getent group ci-broker)
IFS=: read -r _ _ broker_gid supplemental <<< "$group_entry"
IFS=, read -ra members <<< "$supplemental"
if ! getent passwd | awk -F: -v gid="$broker_gid" '
  $4 == gid && $1 != "ci-manager" && $1 != "ci-runtime" { unsafe=1 }
  END { exit unsafe }
'; then
  echo 'ci-broker has an unrelated primary-group member; review the group before installing.' >&2
  exit 1
fi
for member in "${members[@]}"; do
  case "$member" in
    ci-manager|ci-runtime) ;;
    *) echo 'ci-broker has an unrelated supplementary member; review the group before installing.' >&2; exit 1 ;;
  esac
done
id ci-manager >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/self-hosted-ci --shell /usr/sbin/nologin ci-manager
id ci-runtime >/dev/null 2>&1 || useradd --create-home --home-dir /var/lib/ci-runtime --shell /bin/bash ci-runtime
manager_uid=$(id -u ci-manager)
runtime_uid=$(id -u ci-runtime)
[[ "$manager_uid" != 0 && "$runtime_uid" != 0 && "$manager_uid" != "$runtime_uid" ]] ||
  { echo 'CI service identities must be distinct unprivileged users' >&2; exit 1; }
for identity in ci-manager ci-runtime; do
  if runuser -u "$identity" -- test -w /var/run/docker.sock; then
    echo "$identity can access rootful Docker. Remove that access before bootstrapping." >&2
    exit 1
  fi
  if ! id -nG "$identity" | tr ' ' '\n' | grep -qx ci-broker; then
    usermod -aG ci-broker "$identity"
  fi
done
subid_plan=$(python3 - "$runtime_uid" <<'PYTHON'
from pathlib import Path
import sys

uid = sys.argv[1]
for path, flag, database in [
    ("/etc/subuid", "--add-subuids", "/etc/passwd"),
    ("/etc/subgid", "--add-subgids", "/etc/group"),
]:
    ranges = []
    owned = []
    for line in Path(path).read_text().splitlines() if Path(path).exists() else []:
        identity, start, count = line.split(":")
        start, count = int(start), int(count)
        ranges.append((start, start + count))
        if identity in ("ci-runtime", uid):
            owned.append(count)
    if any(count >= 65536 for count in owned):
        continue
    if owned:
        sys.exit(f"{path} already has CI mappings smaller than 65536. Review the mappings before retrying.")
    for line in Path(database).read_text().splitlines():
        existing = int(line.split(":")[2])
        ranges.append((existing, existing + 1))
    start = 100000
    for first, end in sorted(ranges):
        if start + 65536 <= first:
            break
        if start < end:
            start = end
    if start + 65536 > 600100000:
        sys.exit(f"No free subordinate range in {path}")
    print(flag)
    print(f"{start}-{start + 65535}")
PYTHON
)
if [[ -n "$subid_plan" ]]; then
  mapfile -t subid_options <<< "$subid_plan"
  usermod "${subid_options[@]}" ci-runtime
fi
for file in /etc/subuid /etc/subgid; do
  awk -F: -v uid="$runtime_uid" '($1 == "ci-runtime" || $1 == uid) && $3 >= 65536 { found=1 } END { exit !found }' "$file" ||
    { echo "Rootless Docker requires a dedicated 65536-ID range in $file" >&2; exit 1; }
done
install -d -m 0700 -o ci-manager -g ci-manager /var/lib/self-hosted-ci
install -d -m 0750 -o root -g ci-broker /etc/self-hosted-ci
