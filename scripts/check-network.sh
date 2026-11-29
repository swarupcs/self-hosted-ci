#!/bin/bash
set -euo pipefail
config=/etc/self-hosted-ci
state="$config/runtime-verified.json"
failure="$config/runtime-verification-failure.json"

hash() { sha256sum | cut -d' ' -f1; }

optional_hashes() {
  local file
  for file in "$@"; do
    if [[ -f "$file" ]]; then sha256sum "$file" || return; fi
  done
}

snapshot() {
  local firewall addresses ipv4 ipv6 dns resolved blocked runner_dns value
  local firewall_hash='' addresses_hash='' routes_hash='' dns_hash='' fingerprint=''
  if firewall=$(nft -j list table inet self_hosted_ci) &&
    blocked=$(optional_hashes "$config/blocked-networks.txt"); then
    firewall_hash=$(printf '%s\n' "$firewall" "$blocked" | hash)
  fi
  if addresses=$(ip -j address show | jq -c '[.[].addr_info[] | [.family,.local,.prefixlen]] | sort'); then
    addresses_hash=$(printf '%s\n' "$addresses" | hash)
  fi
  if ipv4=$(ip -j -4 route show table all | jq -c 'map(del(.expires,.used,.lastuse)) | sort_by(tostring)') &&
    ipv6=$(ip -j -6 route show table all | jq -c 'map(del(.expires,.used,.lastuse)) | sort_by(tostring)'); then
    routes_hash=$(printf '%s\n' "$ipv4" "$ipv6" | hash)
  fi
  if dns=$(sha256sum /etc/resolv.conf "$config/network-dns.json") &&
    resolved=$(optional_hashes /run/systemd/resolve/resolv.conf) &&
    runner_dns=$(optional_hashes "$config/host-dns.txt" "$config/runner-dns.txt"); then
    dns_hash=$(printf '%s\n' "$dns" "$resolved" "$runner_dns" | hash)
  fi
  if [[ -n "$firewall_hash" && -n "$addresses_hash" && -n "$routes_hash" && -n "$dns_hash" ]]; then
    # Preserve the aggregate fingerprint for attestations created by older workers.
    fingerprint=$(
      {
        printf '%s\n' "$firewall" "$addresses" "$ipv4" "$ipv6" "$dns"
        for value in "$resolved" "$blocked" "$runner_dns"; do
          if [[ -n "$value" ]]; then printf '%s\n' "$value"; fi
        done
      } | hash
    )
  fi
  jq -nc --arg fingerprint "$fingerprint" --arg firewall "$firewall_hash" \
    --arg routes "$routes_hash" --arg addresses "$addresses_hash" --arg dns "$dns_hash" \
    '{networkFingerprint: $fingerprint, networkInputs: {firewall: $firewall, routes: $routes, addresses: $addresses, dns: $dns}}'
}

write_failure() (
  tmp=$(mktemp "$failure.XXXXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  printf '%s\n' "$1" > "$tmp"
  chmod 0644 "$tmp"
  mv -f -- "$tmp" "$failure"
)

case "${1:-}" in
  --fingerprint)
    snapshot | jq -er '.networkFingerprint | select(length > 0)'
    exit
    ;;
  --snapshot)
    snapshot | jq -ec 'select(.networkFingerprint != "")'
    exit
    ;;
esac

[[ -f "$state" ]] || { echo 'Runtime network verification is missing' >&2; exit 1; }
saved=$(cat -- "$state") || saved=''
current=$(snapshot) || current='{}'
if ! jq -e --argjson current "$current" \
  '$current.networkFingerprint != null and $current.networkFingerprint != "" and .networkFingerprint == $current.networkFingerprint' \
  <<<"$saved" >/dev/null; then
  # Diagnostics are best effort. Invalidate the attestation before recording them.
  if [[ "${1:-}" != --verify-only ]]; then rm -f -- "$state"; fi
  echo 'CI network state changed. Reverify self-hosted-ci-network.service before resuming.' >&2
  baseline=$(jq -ec '.networkInputs // {} | objects' <<<"$saved" 2>/dev/null) || baseline='{}'
  report=$(jq -nc --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --argjson before "$baseline" --argjson current "$current" '
      {invalidatedAt: $at,
       changedInputs: [$current.networkInputs // {} | to_entries[] |
         select(.value != "" and ($before[.key] // "") != "" and .value != $before[.key]) | .key],
       unreadableInputs: [$current.networkInputs // {} | to_entries[] | select(.value == "") | .key]}')
  jq -r '
    if .changedInputs | length > 0 then "Changed inputs: " + (.changedInputs | join(", ")) else empty end,
    if .unreadableInputs | length > 0 then "Inputs that could not be checked: " + (.unreadableInputs | join(", ")) else empty end
  ' <<<"$report" >&2
  if [[ "${1:-}" != --verify-only ]]; then write_failure "$report"; fi
  exit 1
fi
if [[ "${1:-}" != --verify-only ]]; then touch -- "$state"; fi
