#!/bin/bash
# Root writers share one lock with the broker's runner admission operations.
runtime_lock() {
  [[ $EUID == 0 ]] || { echo 'Runtime verification writes require root' >&2; return 1; }
  if [[ "${CI_RUNTIME_LOCKED:-}" == 1 ]]; then return; fi
  local lock="$1/runtime-verification.lock"
  if [[ ! -e "$lock" ]]; then
    (umask 022; set -o noclobber; : > "$lock") 2>/dev/null || test -f "$lock" || return
  fi
  [[ ! -L "$lock" && -f "$lock" && $(stat -c '%u:%a' "$lock") == 0:644 ]] || return 1
  exec 8<"$lock"
  flock -x -w 20 8 || { echo 'RUNTIME_VERIFICATION_BUSY' >&2; return 1; }
  export CI_RUNTIME_LOCKED=1
}

runtime_atomic_write() (
  local file=$1 pending
  pending=$(mktemp "$file.XXXXXXXX")
  trap 'rm -f -- "$pending"' EXIT
  cat > "$pending"
  chmod 0644 "$pending"
  mv -fT -- "$pending" "$file"
)
