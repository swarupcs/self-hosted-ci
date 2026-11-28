# Security boundaries

Run trusted private repository code only. Containers share the host kernel and do not provide VM isolation. App administrative credentials are powerful; the PEM belongs only to the manager. Broker group membership is administrative lifecycle access and must never reach job users.

GitHub may assign any compatible repository job. Polling filters cannot enforce branch/event trust once a runner is online. Review all workflows, contributors, branch protection and label usage before opting in a repository.

Container policy prohibits root, sudo, privileged mode, host sockets/mounts and host networking. Writable data is bounded tmpfs/private shared memory and disappears after removal. Docker actions/service containers are unsupported. Never supply production credentials to jobs.

Host nftables output rules apply to ci-runtime, including rootless outbound networking. Private/link-local/multicast ranges, metadata, host addresses and configured production CIDRs are rejected for IPv4/IPv6. RootlessKit host loopback is disabled. Add public production addresses and custom NAT64 prefixes explicitly. Public relays, application proxies and VPNs can bypass destination rules; never supply access to them. Validate against actual network topology and repeat after changes.

The runtime requires a root-owned boot-specific attestation. The root network unit reapplies rules and probes real cgroups/connectivity on boot. This is a startup gate, not continuous proof that administrators never change the firewall. Keep nftables protected and reverify after changes.

The root filesystem is read-only. /runner is bounded tmpfs charging against memory; /tmp is capped at 256 MB and /dev/shm at 512 MB. OOM may occur before the disk ceiling. No persistent writable local caches are mounted. Reusable workflows cache only the dedicated pnpm store. The key includes repository, OS, architecture, pnpm and Node.js versions, lockfile hash and a format version.

The installer leaves SSH policy to the administrator. Verify key access before disabling passwords/root login. Configure security updates and journald limits. Rotate App/registry credentials after suspected compromise.

References: [Docker rootless](https://docs.docker.com/engine/security/rootless/), [resource constraints](https://docs.docker.com/engine/containers/resource_constraints/).

The CI network monitor compares the live CI-owned nftables table, local addresses, routes and blocked-network input against the last successful probe. Changes invalidate the network attestation and stop new provisioning. The timer detects drift on its next check and cannot enforce arbitrary upstream routing or firewall policy. The bootstrap network probe includes a temporary loopback listener verified from the host and denied from the runner via RootlessKit's default host gateway. Verify your routed private networks, metadata paths and any custom NAT64 prefixes separately on the live host. Keep sensitive workloads on a separate host if rootless Docker isolation is insufficient for your threat model.
