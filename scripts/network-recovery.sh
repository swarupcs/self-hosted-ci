#!/bin/bash
set -euo pipefail
export PATH=/opt/self-hosted-ci-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
cd "$(dirname "$0")/.."
config=/etc/self-hosted-ci
status="$config/runtime-recovery.json"
state="$config/runtime-verified.json"
invalidation="$config/runtime-invalidation.json"
# shellcheck source=scripts/runtime-lock.sh
source scripts/runtime-lock.sh

case "${1:-}" in
  '') systemctl is-active --quiet self-hosted-ci-runtime.service || exit 0 ;;
  --initialize|--retry) ;;
  *) exit 2 ;;
esac
runtime_lock "$config"

update_status() {
  local phase=$1 code=$2 next=$3
  local last
  last=$(jq -ec 'objects' "$invalidation" 2>/dev/null) || last='{}'
  jq -nc --arg phase "$phase" --arg code "$code" --argjson attempt "$attempt" \
    --argjson last "$last" \
    --argjson lastAttemptAt "$now" --argjson nextAttemptAt "$next" \
    '
      def time: if type == "number" and floor == . and . > 0 and . < 4102444800 then . else null end;
      {phase:$phase, code:$code, attempt:$attempt, lastAttemptAt:$lastAttemptAt, nextAttemptAt:$nextAttemptAt,
       lastVerifiedAt:($last.lastVerifiedAt | time), lastCheckedAt:($last.lastCheckedAt | time)}
    ' |
    runtime_atomic_write "$status"
  echo "component=network-recovery phase=$phase code=$code attempt=$attempt next_attempt=$next"
}

quarantine() {
  local action=$1
  if nft list table inet self_hosted_ci_quarantine >/dev/null 2>&1; then
    if [[ "$action" == enable ]]; then
      # Replace atomically so a stale CI quarantine cannot masquerade as the current one.
      printf 'delete table inet self_hosted_ci_quarantine\n'
    fi
  elif [[ "$action" == disable ]]; then
    return 0
  fi
  if [[ "$action" == enable ]]; then
    printf 'table inet self_hosted_ci_quarantine {\n chain output { type filter hook output priority -20; policy accept; meta skuid %s drop; }\n}\n' "$uid"
  else
    printf 'delete table inet self_hosted_ci_quarantine\n'
  fi
}

apply_quarantine() {
  local rules
  rules=$(quarantine "$1") || return
  if [[ -n "$rules" ]]; then nft -f - <<<"$rules"; fi
}

docker_ci() { timeout 15s runuser -u ci-runtime -- docker --host "unix:///run/user/$uid/docker.sock" "$@"; }

contain() {
  local instance runners
  # Use the configured instance and only the CI user's verified rootless socket.
  instance=$(node --input-type=module -e 'import {loadConfig} from "./dist/config/config.loader.js"; console.log(loadConfig("/etc/self-hosted-ci/config.yaml").instance.name)') || return
  runners=$(docker_ci ps --filter "label=io.self-hosted-ci.instance=$instance" \
    --filter 'label=io.self-hosted-ci.profile' --format '{{.ID}} {{.Names}}') || return
  if [[ -n "$runners" ]]; then
    local id name
    local -a owned=()
    while read -r id name; do
      [[ "$id" =~ ^[a-f0-9]{12,64}$ && "$name" =~ ^personal-ci-[0-9]+-${instance}-(amd64|arm64)-[a-f0-9]{12}$ ]] || return 1
      owned+=("$id")
    done <<<"$runners"
    docker_ci stop --time 5 "${owned[@]}" >/dev/null || return
    runners=$(docker_ci ps --filter "label=io.self-hosted-ci.instance=$instance" \
      --filter 'label=io.self-hosted-ci.profile' --quiet) || return
    [[ -z "$runners" ]] || return
  fi
}

if [[ "${1:-}" != --initialize ]] && bash scripts/check-network.sh; then
  # Recover diagnostics if verification finished but the previous service stopped
  # before it could publish the final outcome.
  if [[ -f "$status" ]] && jq -e '.phase != "recovered"' "$status" >/dev/null 2>&1; then
    now=$(date +%s)
    attempt=$(jq -er '.attempt | select(type == "number" and . >= 1 and . <= 5)' "$status") || attempt=1
    update_status recovered VERIFIED null
  fi
  exit 0
fi
if [[ "${1:-}" != --initialize && -f "$state" ]]; then
  # A checker error before invalidation cannot authorize a repair over a live attestation.
  exit 1
fi

now=$(date +%s)
attempt=0
if [[ -z "${1:-}" && -f "$status" ]]; then
  attempt=$(jq -er 'select(.phase != "recovered") | .attempt | select(type == "number" and floor == . and . >= 0 and . <= 5)' "$status") || attempt=0
  next=$(jq -er '.nextAttemptAt // 0 | select(type == "number" and floor == . and . >= 0 and . < 4102444800)' "$status") || next=0
  if (( attempt >= 5 || next > now )); then exit 0; fi
fi
attempt=$((attempt + 1))
reason=VERIFICATION_RECORD_MISSING
if [[ -f "$invalidation" ]]; then
  reason=$(jq -er '.code | select(test("^[A-Z_]{1,60}$"))' "$invalidation") || reason=VERIFICATION_RECORD_MISSING
fi
uid=$(id -u ci-runtime)
# Install the fail-closed egress guard before trying to stop managed workloads.
# A failed stop leaves the guard in place and prevents any verification success.
rm -f -- "$state"
update_status recovering "$reason" null || echo "component=network-recovery code=RECOVERY_STATUS_WRITE_FAILED" >&2
code=''
if ! apply_quarantine enable; then code=ISOLATION_QUARANTINE_FAILED; fi
if ! systemctl start "user@$uid.service" ||
  ! docker_ci info --format '{{json .SecurityOptions}}' |
    jq -e 'any(.[]; contains("rootless"))' >/dev/null; then
  code=${code:-ROOTLESS_DOCKER_UNAVAILABLE}
elif ! contain; then
  code=${code:-RUNNER_CONTAINMENT_FAILED}
fi
if [[ -z "$code" ]]; then
  # A route-only change can be reprobed without replacing an unchanged firewall.
  if [[ "$reason" != NETWORK_FINGERPRINT_CHANGED ]] ||
    ! jq -e '.changedInputs == ["routes"] and .unreadableInputs == []' \
      "$config/runtime-verification-failure.json" >/dev/null 2>&1; then
    bash scripts/setup-security.sh || code=SECURITY_POLICY_FAILED
  fi
  if [[ -z "$code" ]] && ! apply_quarantine disable; then code=ISOLATION_QUARANTINE_FAILED; fi
  if [[ -z "$code" ]] && ! bash scripts/verify-runtime.sh; then code=SECURITY_VERIFICATION_FAILED; fi
fi
if [[ -z "$code" ]]; then
  update_status recovered VERIFIED null
  rm -f -- "$invalidation"
  exit 0
fi
rm -f -- "$state"
apply_quarantine enable || code=ISOLATION_QUARANTINE_FAILED
if ((attempt >= 5)); then
  update_status exhausted "$code" null
else
  update_status backoff "$code" "$(( $(date +%s) + 30 * 2 ** (attempt - 1) ))"
fi
exit 1
