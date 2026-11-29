#!/bin/bash
set -euo pipefail
config=/etc/self-hosted-ci
# shellcheck source=scripts/runtime-lock.sh
source "$(dirname "$0")/runtime-lock.sh"
runtime_lock "$config"
stage=$(mktemp -d "$config/.network.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
python3 "$(dirname "$0")/network-policy.py" "$(id -u ci-runtime)" "$stage"
if [[ "${1:-}" == --check-rendered ]]; then
  if ! cmp -s "$stage/network.nft" "$config/network.nft" ||
    ! cmp -s "$stage/network-dns.json" "$config/network-dns.json"; then
    echo 'SECURITY_POLICY_CHANGED_DURING_VERIFICATION' >&2
    exit 1
  fi
  exit 0
fi
if nft list table inet self_hosted_ci >/dev/null 2>&1; then
  { echo 'delete table inet self_hosted_ci'; cat "$stage/network.nft"; } > "$stage/transaction.nft"
else
  cp "$stage/network.nft" "$stage/transaction.nft"
fi
# Validate the full replacement before changing the live table. nft applies the
# deletion and replacement atomically and leaves other tables in place.
nft -c -f "$stage/transaction.nft"
rm -f "$config/runtime-verified.json"
nft -f "$stage/transaction.nft"
mv -f "$stage/network.nft" "$config/network.nft"
mv -f "$stage/network-dns.json" "$config/network-dns.json"
bash "$(dirname "$0")/check-network.sh" --firewall-fingerprint | runtime_atomic_write "$config/applied-firewall.sha256"
