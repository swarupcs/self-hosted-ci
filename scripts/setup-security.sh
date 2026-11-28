#!/bin/bash
set -euo pipefail
export CI_RUNTIME_UID
CI_RUNTIME_UID=$(id -u ci-runtime)
python3 - <<'PY'
import ipaddress,json,os,subprocess,pathlib
v4=['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12','192.168.0.0/16','224.0.0.0/4','240.0.0.0/4']
v6=['::/128','::1/128','::ffff:0:0/96','64:ff9b::/96','100::/64','fc00::/7','fe80::/10','ff00::/8']
for link in json.loads(subprocess.check_output(['ip','-j','addr'])):
 for addr in link.get('addr_info',[]):
  a=ipaddress.ip_address(addr['local']);(v4 if a.version==4 else v6).append(str(a))
extra=pathlib.Path('/etc/self-hosted-ci/blocked-networks.txt')
if extra.exists():
 for line in extra.read_text().splitlines():
  line=line.split('#')[0].strip()
  if line:
   n=ipaddress.ip_network(line,strict=False);(v4 if n.version==4 else v6).append(str(n))
uid=int(os.environ['CI_RUNTIME_UID'])
rules=f'''table inet self_hosted_ci {{
 set blocked4 {{ type ipv4_addr; flags interval; auto-merge; elements = {{ {', '.join(v4)} }} }}
 set blocked6 {{ type ipv6_addr; flags interval; auto-merge; elements = {{ {', '.join(v6)} }} }}
 chain output {{ type filter hook output priority -10; policy accept;
 meta skuid {uid} ip daddr @blocked4 reject
 meta skuid {uid} ip6 daddr @blocked6 reject
 }}
}}
'''
pathlib.Path('/etc/self-hosted-ci/network.nft').write_text(rules)
PY
if nft list table inet self_hosted_ci >/dev/null 2>&1; then
  { echo 'delete table inet self_hosted_ci'; cat /etc/self-hosted-ci/network.nft; } | nft -f -
else nft -f /etc/self-hosted-ci/network.nft; fi
