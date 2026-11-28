#!/bin/bash
set -euo pipefail
registry=${1:-ghcr.io}
[[ "$registry" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]+)?$ ]] || {
  echo 'Supply a registry hostname with an optional port' >&2
  exit 2
}
hostname=${registry%%:*}
if ! timeout 12s runuser -u ci-runtime -- getent ahosts "$hostname" >/dev/null; then
  echo "CI runtime DNS failed for $hostname. Review /etc/resolv.conf, host-dns.txt and the CI nftables table." >&2
  exit 1
fi
if ! status=$(timeout 20s runuser -u ci-runtime -- curl --noproxy '*' -sS --connect-timeout 8 --max-time 15 -o /dev/null -w '%{http_code}' "https://$registry/v2/"); then
  echo "CI runtime could not reach $registry over HTTPS. Review DNS, egress, and the registry TLS certificate." >&2
  exit 1
fi
if [[ "$status" != 200 && "$status" != 401 ]]; then
  echo "Unexpected HTTP $status from https://$registry/v2/" >&2
  exit 1
fi
printf 'CI runtime DNS and registry HTTPS verified for %s\n' "$registry"
