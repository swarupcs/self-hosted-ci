#!/bin/bash
set -euo pipefail
export PATH=/opt/self-hosted-ci-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 ]] || exit 1
: "${PROBE_IMAGE:?Set an approved node runner image with @sha256 digest}"
[[ "$PROBE_IMAGE" =~ ^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$ ]] || exit 1
config=/etc/self-hosted-ci
# shellcheck source=scripts/runtime-lock.sh
source "$(dirname "$0")/runtime-lock.sh"
runtime_lock "$config"
rm -f "$config/runtime-verified.json"
uid=$(id -u ci-runtime)
systemctl start "user@${uid}.service"
dhost="unix:///run/user/$uid/docker.sock"
docker_ci() { timeout 25s runuser -u ci-runtime -- docker --host "$dhost" "$@"; }
# The lingered user's Docker unit may still be starting at boot.
for ((attempt=0; attempt<30; attempt++)); do
  if timeout 2s runuser -u ci-runtime -- docker --host "$dhost" version --format '{{.Server.Version}}' >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
socket_reader="$(dirname "$0")/runtime-socket-identity.mjs"
socket_identity=$(node "$socket_reader" "$dhost")
info=$(docker_ci info --format '{{json .}}')
jq -e '.CgroupVersion == "2" and .CgroupDriver == "systemd" and any(.SecurityOptions[]; contains("rootless"))' <<< "$info" >/dev/null
bash "$(dirname "$0")/check-registry.sh" ghcr.io
bash "$(dirname "$0")/setup-security.sh" --check-rendered
network_snapshot=$(bash "$(dirname "$0")/check-network.sh" --snapshot)
firewall=$(jq -er '.networkInputs.firewall' <<<"$network_snapshot")
[[ -f "$config/applied-firewall.sha256" && "$firewall" == "$(cat "$config/applied-firewall.sha256")" ]] ||
  { echo 'SECURITY_FIREWALL_DOES_NOT_MATCH_APPLIED_POLICY' >&2; exit 1; }
dns_json=$(jq -ce '.runnerDns | select(type == "array" and length > 0)' "$config/network-dns.json")
name="personal-ci-probe-$$"
probe_dir=$(mktemp -d)
listener=
cleanup() {
  docker_ci rm -fv "$name" >/dev/null 2>&1 || true
  if [[ -n "$listener" ]]; then kill "$listener" 2>/dev/null || true; fi
  rm -rf -- "$probe_dir"
}
trap cleanup EXIT
docker_ci image inspect --format '{{json .}}' "$PROBE_IMAGE" > "$probe_dir/image.json"
node "$(dirname "$0")/runtime-probe-args.mjs" "$dns_json" \
  < "$probe_dir/image.json" > "$probe_dir/create.args"
mapfile -d '' -t isolation_args < "$probe_dir/create.args"
python3 - "$probe_dir/port" <<'PYTHON' &
import http.server, pathlib, sys
class Probe(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(204)
        self.end_headers()
    def log_message(self, *args):
        pass
with http.server.HTTPServer(("127.0.0.1", 0), Probe) as server:
    pathlib.Path(sys.argv[1]).write_text(str(server.server_port))
    server.serve_forever()
PYTHON
listener=$!
for ((attempt=0; attempt<20; attempt++)); do
  if [[ -s "$probe_dir/port" ]]; then break; fi
  sleep .1
done
port=$(cat "$probe_dir/port")
curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$port/" >/dev/null
docker_ci create --name "$name" "${isolation_args[@]}" --entrypoint /bin/sleep "$PROBE_IMAGE" 180 >/dev/null
docker_ci start "$name" >/dev/null
[[ "$(docker_ci exec "$name" cat /sys/fs/cgroup/memory.max)" == 268435456 ]] || { echo 'Runtime memory limit was not enforced' >&2; exit 1; }
[[ "$(docker_ci exec "$name" cat /sys/fs/cgroup/memory.swap.max)" == 0 ]] || { echo 'Runtime swap restriction was not enforced' >&2; exit 1; }
[[ "$(docker_ci exec "$name" cat /sys/fs/cgroup/pids.max)" == 64 ]]
# Expansion belongs to the shell inside the container.
# shellcheck disable=SC2016
docker_ci exec "$name" sh -c 'read q p < /sys/fs/cgroup/cpu.max; test "$q" != max; test "$((q * 2))" -eq "$p"'
# shellcheck disable=SC2016
docker_ci exec "$name" sh -ec '
  test "$(id -u):$(id -g)" = "1000:1000"
  for capability in CapPrm CapEff CapBnd; do
    grep -Eq "^${capability}:[[:space:]]+0+$" /proc/self/status
  done
  grep -Eq "^Seccomp:[[:space:]]+2$" /proc/self/status || { echo "Runtime seccomp filtering was not enforced" >&2; exit 1; }
  grep -Eq "^NoNewPrivs:[[:space:]]+1$" /proc/self/status
  grep -Eq "[[:space:]]/[[:space:]][^[:space:]]+[[:space:]]+ro([,[:space:]]|$)" /proc/mounts
  test ! -e /var/run/docker.sock
  test ! -e /run/docker.sock
  test ! -e /var/lib/self-hosted-ci-agent/identity.json
  test ! -e /run/self-hosted-ci-runtime/broker.sock
  test ! -e /etc/self-hosted-ci/github-app.pem
  printf "#!/bin/sh\nexit 0\n" > /runner/probe
  chmod 700 /runner/probe
  /runner/probe
  cp /runner/probe /tmp/probe
  if /tmp/probe 2>/dev/null; then exit 1; fi
  dd if=/dev/zero of=/runner/fill bs=1M count=1 status=none
  if dd if=/dev/zero of=/runner/overflow bs=1M count=2 status=none 2>/dev/null; then exit 1; fi
'
for transport in udp tcp; do
  options='attempts:1 timeout:3'
  if [[ "$transport" == tcp ]]; then options+=' use-vc'; fi
  if ! docker_ci exec -e "RES_OPTIONS=$options" "$name" getent ahosts ghcr.io. >/dev/null; then
    echo "Rootless runner container DNS failed over $transport. Review runner-dns.txt and outbound port 53." >&2
    exit 1
  fi
done
docker_ci exec "$name" curl -fsS --connect-timeout 10 --max-time 20 https://github.com/ >/dev/null
for registry in https://ghcr.io/v2/ https://registry.npmjs.org/; do
  docker_ci exec "$name" curl -sS --connect-timeout 10 --max-time 20 "$registry" >/dev/null
done
if ! probe_result=$(docker_ci exec -i "$name" node --input-type=module - "$port" < "$(dirname "$0")/runtime-network-probe.mjs") ||
  [[ "$probe_result" != RUNTIME_NETWORK_BOUNDARY_VERIFIED ]]; then
  echo 'Runtime network isolation could not be verified. Review the TCP probe and rootless Docker diagnostics.' >&2
  exit 1
fi
curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$port/" >/dev/null || {
  echo 'The host TCP control listener stopped responding during verification.' >&2
  exit 1
}
[[ "$(bash "$(dirname "$0")/check-network.sh" --snapshot)" == "$network_snapshot" ]] || {
  echo 'Network policy changed during verification; retry.' >&2
  exit 1
}
[[ "$(node "$socket_reader" "$dhost")" == "$socket_identity" ]] || {
  echo 'The rootless Docker socket changed during verification. Retry with the daemon running.' >&2
  exit 1
}
RUNNER_DNS="$dns_json" NETWORK_SNAPSHOT="$network_snapshot" BOOT_ID=$(cat /proc/sys/kernel/random/boot_id) DOCKER_HOST_VALUE="$dhost" SOCKET_IDENTITY="$socket_identity" python3 - <<'PY' | runtime_atomic_write "$config/runtime-verified.json"
import json, os, time
now = int(time.time())
print(json.dumps(dict(
    version=3, verifiedAt=now, checkedAt=now, bootId=os.environ['BOOT_ID'],
    dockerHost=os.environ['DOCKER_HOST_VALUE'], socketIdentity=os.environ['SOCKET_IDENTITY'],
    enforcement=True, network=True,
    runnerDns=json.loads(os.environ['RUNNER_DNS']),
    **json.loads(os.environ['NETWORK_SNAPSHOT']),
)))
PY
echo 'Runtime resource and network verification passed'
