#!/bin/bash
set -euo pipefail
export PATH=/opt/self-hosted-ci-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
config=/etc/self-hosted-ci
state="$config/runtime-verified.json"
failure="$config/runtime-verification-failure.json"

# shellcheck source=scripts/runtime-lock.sh
source "$(dirname "$0")/runtime-lock.sh"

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
  if firewall=$(nft -j list table inet self_hosted_ci | jq -ecS '
    select(.nftables | type == "array" and any(.[]; .table.name? == "self_hosted_ci"))
    | .nftables |= map(
        del(.metainfo)
        | with_entries(
            .value |= if type == "object" then del(.handle) else . end
          )
        | walk(if type == "object" and (.counter | type) == "object"
            then .counter |= del(.packets, .bytes) else . end)
      ) | .nftables |= map(select(length > 0))') &&
    blocked=$(optional_hashes "$config/blocked-networks.txt"); then
    firewall_hash=$(printf '%s\n' "$firewall" "$blocked" | hash)
  fi
  if addresses=$(ip -j address show | jq -ec '[.[] | .ifname as $interface | .addr_info[] | [$interface,.family,.local,.prefixlen,.scope,.peer,.broadcast]] | sort | unique'); then
    addresses_hash=$(printf '%s\n' "$addresses" | hash)
  fi
  if ipv4=$(ip -j -4 route show table all | jq -ecS 'map(del(.expires,.used,.lastuse)) | sort | unique') &&
    ipv6=$(ip -j -6 route show table all | jq -ecS 'map(del(.expires,.used,.lastuse)) | sort | unique'); then
    routes_hash=$(printf '%s\n' "$ipv4" "$ipv6" | hash)
  fi
  if dns=$(sha256sum /etc/resolv.conf "$config/network-dns.json") &&
    resolved=$(optional_hashes /run/systemd/resolve/resolv.conf) &&
    runner_dns=$(optional_hashes "$config/host-dns.txt" "$config/runner-dns.txt"); then
    dns_hash=$(printf '%s\n' "$dns" "$resolved" "$runner_dns" | hash)
  fi
  if [[ -n "$firewall_hash" && -n "$addresses_hash" && -n "$routes_hash" && -n "$dns_hash" ]]; then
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

case "${1:-}" in
  --firewall-fingerprint)
    snapshot | jq -er '.networkInputs.firewall | select(length > 0)'
    exit
    ;;
  --fingerprint)
    snapshot | jq -er '.networkFingerprint | select(length > 0)'
    exit
    ;;
  --snapshot)
    snapshot | jq -ec 'select(.networkFingerprint != "")'
    exit
    ;;
esac

readonly=false
if [[ "${1:-}" == --verify-only ]]; then
  readonly=true
else
  runtime_lock "$config"
fi
if [[ ! -f "$state" ]]; then
  "$readonly" && echo 'VERIFICATION_RECORD_MISSING' >&2
  exit 1
fi
saved=$(cat -- "$state") || saved=''
uid=$(id -u ci-runtime 2>/dev/null) || uid=''
host="unix:///run/user/$uid/docker.sock"
code=''
current='{}'
if [[ -L "$state" || $(stat -c '%u:%a' "$state") != 0:644 ]] || ! jq -e '
  type == "object" and
  (.networkFingerprint | type == "string" and test("^[0-9a-f]{64}$"))
' <<<"$saved" >/dev/null 2>&1; then
  code=VERIFICATION_RECORD_INVALID
elif ! jq -e '.version == 3' <<<"$saved" >/dev/null; then
  code=VERIFICATION_SCHEMA_UNSUPPORTED
elif ! jq -e --arg boot "$(cat /proc/sys/kernel/random/boot_id)" \
  --arg host "$host" '
  keys == ["bootId","checkedAt","dockerHost","enforcement","network","networkFingerprint","networkInputs","runnerDns","socketIdentity","verifiedAt","version"] and
  .bootId == $boot and .dockerHost == $host and .enforcement == true and .network == true and
  (.socketIdentity | type == "string" and test("^[0-9]{1,20}:[0-9]{1,20}:[0-9]{1,21}$")) and
  ([.verifiedAt,.checkedAt] | all(type == "number" and . > 0 and . == floor)) and
  (.networkInputs | keys == ["addresses","dns","firewall","routes"] and all(.[]; type == "string" and test("^[0-9a-f]{64}$"))) and
  (.runnerDns | type == "array" and length >= 1 and length <= 3 and all(.[]; type == "string"))
' <<<"$saved" >/dev/null 2>&1; then
  code=VERIFICATION_RECORD_INVALID
elif ! socket_identity=$(node "$(dirname "$0")/runtime-socket-identity.mjs" "$host"); then
  code=ROOTLESS_DOCKER_UNAVAILABLE
elif ! jq -e --arg identity "$socket_identity" '.socketIdentity == $identity' <<<"$saved" >/dev/null; then
  echo 'The rootless Docker socket changed since verification.' >&2
  code=VERIFICATION_RECORD_INVALID
else
  current=$(snapshot) || current='{}'
  if ! jq -e '.networkFingerprint // "" | length > 0' <<<"$current" >/dev/null; then
    code=NETWORK_FINGERPRINT_FAILED
  elif ! jq -e --argjson current "$current" '
    .networkFingerprint == $current.networkFingerprint
  ' <<<"$saved" >/dev/null; then
    code=NETWORK_FINGERPRINT_CHANGED
  elif ! jq -e --slurpfile dns "$config/network-dns.json" '.runnerDns == $dns[0].runnerDns' <<<"$saved" >/dev/null; then
    code=VERIFICATION_RECORD_INVALID
  elif ! jq -e --argjson at "$(date +%s)" '
    .verifiedAt <= .checkedAt and .checkedAt <= $at and ($at - .checkedAt) < 120
  ' <<<"$saved" >/dev/null; then
    code=VERIFICATION_RECORD_EXPIRED
  fi
fi
if [[ -z "$code" ]]; then
  if ! "$readonly"; then
    jq --argjson at "$(date +%s)" '.checkedAt = $at' <<<"$saved" | runtime_atomic_write "$state"
  fi
  exit 0
fi
if ! "$readonly"; then rm -f -- "$state"; fi
baseline=$(jq -ec '.networkInputs // {} | objects' <<<"$saved" 2>/dev/null) || baseline='{}'
report=$(jq -nc --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --argjson before "$baseline" --argjson current "$current" '
    {invalidatedAt: $at,
     changedInputs: [$current.networkInputs // {} | to_entries[] |
       select(.value != "" and ($before[.key] // "") != "" and .value != $before[.key]) | .key],
     unreadableInputs: [$current.networkInputs // {} | to_entries[] | select(.value == "") | .key]}')
echo "$code $(jq -c '{changedInputs, unreadableInputs}' <<<"$report")" >&2
if ! "$readonly"; then
  runtime_atomic_write "$failure" <<<"$report"
  # Kept separate from the public diagnostic record for older agents.
  jq -nc --arg code "$code" --argjson saved "$(jq -ec 'objects' <<<"$saved" 2>/dev/null || echo '{}')" '
    {code:$code, lastVerifiedAt:($saved.verifiedAt // null), lastCheckedAt:($saved.checkedAt // null)}
  ' | runtime_atomic_write "$config/runtime-invalidation.json"
fi
exit 1
