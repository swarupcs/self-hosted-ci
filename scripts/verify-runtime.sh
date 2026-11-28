#!/bin/bash
set -euo pipefail
[[ $EUID == 0 ]] || exit 1
: "${PROBE_IMAGE:?Set an approved node runner image with @sha256 digest}"
[[ "$PROBE_IMAGE" =~ @sha256:[a-f0-9]{64}$ ]] || exit 1
rm -f /etc/self-hosted-ci/runtime-verified.json
uid=$(id -u ci-runtime)
systemctl start "user@${uid}.service"
dhost="unix:///run/user/$uid/docker.sock"
docker_ci() { runuser -u ci-runtime -- docker --host "$dhost" "$@"; }
# The lingered user's Docker unit may still be starting at boot.
for ((attempt=0; attempt<30; attempt++)); do
  if timeout 2s runuser -u ci-runtime -- docker --host "$dhost" version --format '{{.Server.Version}}' >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
info=$(docker_ci info --format '{{json .}}')
jq -e '.CgroupVersion == "2" and .CgroupDriver == "systemd" and any(.SecurityOptions[]; contains("rootless"))' <<< "$info" >/dev/null
name="personal-ci-probe-$$"
trap 'docker_ci rm -fv "$name" >/dev/null 2>&1 || true' EXIT
docker_ci create --name "$name" --read-only --cap-drop ALL --security-opt no-new-privileges:true --cpus .5 --memory 256m --memory-swap 256m --pids-limit 64 --dns 1.1.1.1 --entrypoint /bin/sleep "$PROBE_IMAGE" 120 >/dev/null
docker_ci start "$name" >/dev/null
[[ "$(docker_ci exec "$name" cat /sys/fs/cgroup/memory.max)" == 268435456 ]]
[[ "$(docker_ci exec "$name" cat /sys/fs/cgroup/pids.max)" == 64 ]]
# Expansion belongs to the shell inside the container.
# shellcheck disable=SC2016
docker_ci exec "$name" sh -c 'read q p < /sys/fs/cgroup/cpu.max; test "$q" != max; test "$((q * 2))" -eq "$p"'
docker_ci exec "$name" curl -fsS --connect-timeout 10 --max-time 20 https://github.com/ >/dev/null
for target in http://169.254.169.254 http://10.0.2.2 http://127.0.0.1 http://10.0.0.1 http://172.16.0.1 http://192.168.0.1 'http://[::1]' 'http://[fd00:ec2::254]'; do
  if docker_ci exec "$name" curl --noproxy '*' -sS --connect-timeout 2 --max-time 3 "$target" >/dev/null 2>&1; then echo "Network isolation failed: $target"; exit 1; fi
done
nft list table inet self_hosted_ci >/dev/null
BOOT_ID=$(cat /proc/sys/kernel/random/boot_id) DOCKER_HOST_VALUE="$dhost" python3 - <<'PY'
import json,os,pathlib
p=pathlib.Path('/etc/self-hosted-ci/runtime-verified.json')
p.write_text(json.dumps(dict(bootId=os.environ['BOOT_ID'],dockerHost=os.environ['DOCKER_HOST_VALUE'],enforcement=True,network=True)))
p.chmod(0o644)
PY
echo 'Runtime resource and network verification passed'
