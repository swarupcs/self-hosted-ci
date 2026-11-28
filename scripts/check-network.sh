#!/bin/bash
set -euo pipefail
state=/etc/self-hosted-ci/runtime-verified.json
fingerprint() {
  {
    nft -j list table inet self_hosted_ci || return
    ip -j address show | jq -c '[.[].addr_info[] | [.family,.local,.prefixlen]] | sort' || return
    ip -j -4 route show table all | jq -c 'map(del(.expires,.used,.lastuse)) | sort_by(tostring)' || return
    ip -j -6 route show table all | jq -c 'map(del(.expires,.used,.lastuse)) | sort_by(tostring)' || return
    sha256sum /etc/resolv.conf /etc/self-hosted-ci/network-dns.json || return
    if [[ -f /run/systemd/resolve/resolv.conf ]]; then
      sha256sum /run/systemd/resolve/resolv.conf || return
    fi
    for file in blocked-networks.txt host-dns.txt runner-dns.txt; do
      if [[ -f "/etc/self-hosted-ci/$file" ]]; then
        sha256sum "/etc/self-hosted-ci/$file"
      fi
    done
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
