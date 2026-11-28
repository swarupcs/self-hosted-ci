"""Render the CI-owned nftables table and runner DNS policy."""
import argparse
import ipaddress
import json
from pathlib import Path
import subprocess


BUILTIN = tuple(map(ipaddress.ip_network, (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8",
    "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/4",
    "240.0.0.0/4", "::/128", "::1/128", "::ffff:0:0/96", "64:ff9b::/96",
    "100::/64", "fc00::/7", "fe80::/10", "ff00::/8",
)))
STUBS = {"127.0.0.53", "127.0.0.54"}
# Provider metadata and translation ranges cannot be opted into as DNS.
FORBIDDEN = tuple(map(ipaddress.ip_network, (
    "169.254.0.0/16", "100.64.0.0/10", "fd00:ec2::254/128",
    "::ffff:0:0/96", "64:ff9b::/96", "64:ff9b:1::/48", "fe80::/10",
)))


def entries(path):
    if not path.exists():
        return []
    return [value for line in path.read_text().splitlines()
            if (value := line.split("#", 1)[0].strip())]


def render(uid, local, config, resolv_conf):
    explicit = tuple(ipaddress.ip_network(item, strict=False)
                     for item in entries(config / "blocked-networks.txt"))
    local = set(map(ipaddress.ip_address, local))
    approved = set(map(ipaddress.ip_address, entries(config / "host-dns.txt")))
    configured = []
    for line in entries(resolv_conf):
        fields = line.split()
        if fields[0] == "nameserver" and len(fields) > 1:
            value = fields[1]
            # Scoped, link-local resolvers cannot be trusted by destination alone.
            if "%" not in value:
                configured.append(ipaddress.ip_address(value))

    def public(address):
        return (address.is_global and not address.is_multicast and not address.is_reserved
                and not getattr(address, "is_site_local", False))

    def allowed(address, stub=False):
        return (not any(address in block for block in (*explicit, *FORBIDDEN))
                and (stub or (address not in local and not address.is_loopback))
                and not (address.is_multicast or address.is_unspecified
                         or address.is_reserved or address.is_link_local))

    host = set()
    for address in set(configured) | approved:
        stub = str(address) in STUBS and address in configured
        usable = allowed(address, stub) and (stub or public(address) or address in approved)
        if usable:
            host.add(address)
        elif address in approved:
            raise ValueError(f"Disallowed host DNS resolver: {address}")
    if not any(address in host for address in configured):
        raise ValueError("No usable nameserver in /etc/resolv.conf. Review the host resolver and host-dns.txt.")

    runner_file = config / "runner-dns.txt"
    runner = list(dict.fromkeys(map(ipaddress.ip_address,
                  entries(runner_file) if runner_file.exists() else ["1.1.1.1"])))
    if not 1 <= len(runner) <= 3 or any(not public(a) or not allowed(a) for a in runner):
        raise ValueError("runner-dns.txt must specify one to three permitted public IP addresses")

    rules = ["table inet self_hosted_ci {"]
    for version, family in [(4, "ipv4_addr"), (6, "ipv6_addr")]:
        blocked = {str(net) for net in (*BUILTIN, *explicit) if net.version == version}
        blocked.update(str(addr) for addr in local if addr.version == version)
        if blocked:
            rules.append(f" set blocked{version} {{ type {family}; flags interval; auto-merge; elements = {{ {', '.join(sorted(blocked))} }} }}")
    rules.append(" chain output { type filter hook output priority -10; policy accept;")
    for version, family in [(4, "ip"), (6, "ip6")]:
        addresses = sorted(str(addr) for addr in host if addr.version == version)
        if addresses:
            for protocol in ["udp", "tcp"]:
                rules.append(f" meta skuid {uid} {family} daddr {{ {', '.join(addresses)} }} {protocol} dport 53 accept")
        rules.append(f" meta skuid {uid} {family} daddr @blocked{version} reject")
    return "\n".join([*rules, " }", "}", ""]), {"runnerDns": [str(a) for a in runner]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("uid", type=int)
    parser.add_argument("stage", type=Path)
    args = parser.parse_args()
    interfaces = json.loads(subprocess.check_output(["ip", "-j", "addr"]))
    addresses = [address["local"] for link in interfaces for address in link.get("addr_info", [])]
    try:
        rules, dns = render(args.uid, addresses, Path("/etc/self-hosted-ci"), Path("/etc/resolv.conf"))
    except ValueError as error:
        parser.exit(1, f"CI DNS policy: {error}\n")
    (args.stage / "network.nft").write_text(rules)
    (args.stage / "network-dns.json").write_text(json.dumps(dns) + "\n")


if __name__ == "__main__":
    main()
