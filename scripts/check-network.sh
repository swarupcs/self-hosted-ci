#!/bin/bash
set -euo pipefail
state=/etc/self-hosted-ci/runtime-verified.json
fingerprint() {
  {
    nft -j list table inet self_hosted_ci
    ip -j address show | jq -c '[.[].addr_info[] | [.family,.local,.prefixlen]] | sort'
    ip -j -4 route show table all | jq -c 'map(del(.expires,.used,.lastuse)) | sort_by(tostring)'
    ip -j -6 route show table all | jq -c 'map(del(.expires,.used,.lastuse)) | sort_by(tostring)'
    if [[ -f /etc/self-hosted-ci/blocked-networks.txt ]]; then
      cat /etc/self-hosted-ci/blocked-networks.txt
    fi
  } | sha256sum | cut -d' ' -f1
}
if [[ "${1:-}" == --fingerprint ]]; then
  fingerprint
  exit
fi
[[ -f "$state" ]] || { echo 'Runtime network verification is missing' >&2; exit 1; }
if ! current=$(fingerprint) || ! jq -e --arg fingerprint "$current" '.networkFingerprint == $fingerprint' "$state" >/dev/null; then
  if [[ "${1:-}" != --verify-only ]]; then rm -f -- "$state"; fi
  echo 'CI network state changed. Reverify self-hosted-ci-network.service before resuming.' >&2
  exit 1
fi
if [[ "${1:-}" != --verify-only ]]; then touch -- "$state"; fi
