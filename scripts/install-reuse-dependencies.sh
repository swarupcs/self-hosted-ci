#!/bin/bash
set -euo pipefail
export LC_ALL=C

command -v docker >/dev/null || {
  echo 'Reuse mode needs an installed Docker engine. Select --fresh-install only on a dedicated host without existing Docker data.' >&2
  exit 1
}
missing=()
runtime_uid=$(id -u ci-runtime 2>/dev/null || true)
if [[ -z "$runtime_uid" || ! -S "/run/user/$runtime_uid/docker.sock" ]]; then
  for entry in newuidmap:uidmap slirp4netns:slirp4netns; do
    if ! command -v "${entry%:*}" >/dev/null; then missing+=("${entry#*:}"); fi
  done
  if ! command -v dockerd-rootless-setuptool.sh >/dev/null; then
    engine=$(dpkg-query -W -f='${db:Status-Status} ${Version}' docker-ce 2>/dev/null || true)
    if [[ "$engine" != 'installed '* ]]; then
      echo 'Cannot match rootless extras to the installed Docker package. Supply a compatible rootless setup without replacing the existing engine.' >&2
      exit 1
    fi
    missing+=("docker-ce-rootless-extras=${engine#installed }")
  fi
fi
for entry in curl:curl xz:xz-utils jq:jq sqlite3:sqlite3 age:age nft:nftables python3:python3 make:make g++:g++ ip:iproute2; do
  if ! command -v "${entry%:*}" >/dev/null; then missing+=("${entry#*:}"); fi
done
if ((${#missing[@]} == 0)); then exit 0; fi
args=(install --no-install-recommends --no-remove --no-upgrade)
if ! plan=$(apt-get --simulate "${args[@]}" "${missing[@]}"); then
  echo 'Cannot resolve missing CI prerequisites with existing APT metadata. Review the package sources and retry.' >&2
  exit 1
fi
# APT marks upgrades as "Inst package [old-version]". Only allow explicitly
# reviewed new packages, including their non-service runtime libraries.
packages=()
declare -A new_packages=()
while IFS= read -r line; do
  case "$line" in
    'Remv '*|'Purg '*)
      echo "Unsafe APT plan: $line. Resolve it before running bootstrap." >&2
      exit 1 ;;
    'Inst '*)
      read -r _ package old _ <<< "$line"
      name=${package%%:*}
      if [[ "$old" == \[* ]]; then
        echo "APT would upgrade $package. No packages were installed." >&2
        exit 1
      fi
      case "$name" in
        curl|xz-utils|jq|sqlite3|age|nftables|python3|make|g++|iproute2|libbpf1|libxtables12|libcap2-bin|uidmap|slirp4netns|docker-ce-rootless-extras|libsubid4|libslirp0|libjq1|libonig5|libsqlite3-0|libnftables1|libnftnl11|libmnl0|libjansson4) ;;
        *)
          echo "APT would add unreviewed dependency $package. Review apt-get --simulate install ${missing[*]} before retrying." >&2
          exit 1 ;;
      esac
      version=${old#\(}
      version=${version%\)}
      [[ "$old" == \(* && "$version" =~ ^[0-9A-Za-z.+:~_-]+$ ]] ||
        { echo "Cannot read the planned version of $package" >&2; exit 1; }
      packages+=("$package=$version")
      new_packages["$name"]=1 ;;
    'Conf '*)
      read -r _ package _ <<< "$line"
      if [[ -z "${new_packages[${package%%:*}]:-}" ]]; then
        echo "APT would configure existing package $package. Finish the pending transaction separately." >&2
        exit 1
      fi ;;
  esac
done <<< "$plan"
if ((${#packages[@]} == 0)); then
  echo 'Missing commands are already marked installed by APT. Repair the local packages before retrying.' >&2
  exit 1
fi
NEEDRESTART_MODE=l DEBIAN_FRONTEND=noninteractive apt-get -y "${args[@]}" "${packages[@]}"
