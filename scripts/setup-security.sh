#!/bin/bash
set -euo pipefail
config=/etc/self-hosted-ci
stage=$(mktemp -d "$config/.network.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
python3 "$(dirname "$0")/network-policy.py" "$(id -u ci-runtime)" "$stage"
if nft list table inet self_hosted_ci >/dev/null 2>&1; then
  { echo 'delete table inet self_hosted_ci'; cat "$stage/network.nft"; } > "$stage/transaction.nft"
else
  cp "$stage/network.nft" "$stage/transaction.nft"
fi
# Validate the full replacement before changing the live table. nft applies the
# deletion and replacement atomically and leaves other tables in place.
nft -c -f "$stage/transaction.nft"
nft -f "$stage/transaction.nft"
rm -f "$config/runtime-verified.json"
mv -f "$stage/network.nft" "$config/network.nft"
mv -f "$stage/network-dns.json" "$config/network-dns.json"
