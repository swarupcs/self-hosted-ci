# Release acceptance

Distributed validation commands and limits are recorded in [implementation report](implementation-report.md), [local development](local-development.md), [implementation checklist](implementation-checklist.md) and [manual distributed acceptance](distributed-acceptance.md). Existing broker/rootless/network checks below remain required. PostgreSQL/browser integration does not prove live VPS execution.

Local tests cannot certify a Linux host, GitHub installation or ARM64 workload. Run these release checks on **both architectures**:

- Bootstrap fresh Ubuntu 24.04; repeat after draining.
- Verify native SQLite/Node loading and effective cgroup capacity.
- Exercise simultaneous demand from three repositories, one-job low-resource mode, global limits and fairness.
- Register a real JIT runner, execute one job, and confirm container, writable data, volumes and GitHub registration disappear.
- Cancel jobs; force startup failure, exit, OOM, manager SIGKILL and host reboot. Confirm bounded provisioning and eventual cleanup.
- Kill the manager between JIT creation, Docker creation and persisted transitions; verify exact-name/ownership recovery.
- Inspect actual cpu.max/memory.max/pids.max inside containers; force exhaustion and test tmpfs ceilings.
- Prove App key, manager DB/socket, Docker socket, SSH keys and production files are inaccessible.
- Test reachable controlled host/private/production endpoints and metadata over IPv4/IPv6, DNS and custom translation prefixes. Unreachable endpoints alone do not prove enforcement.
- Confirm unsafe PR workflows cannot request matching labels through repository policy.
- Run Node/Express, Next.js, monorepo and Chromium E2E without sudo; verify browser sandboxing on the real host.
- Revoke API access and simulate rate limits; verify backoff, secret-free logs and safe reservations.
- Check repository/architecture cache isolation and absence of shared writable stores.
- Decrypt external backups and restore both drained and in-flight snapshots; reconstruct demand after DB loss.
- Complete drained AMD64-to-ARM64 migration with only the target manager active.
- Review checksums, image digests, pinned action commits and journal retention.

No live GitHub end-to-end test using real credentials has run locally. Execute native CI/image workflows and record acceptance evidence before production release.

The development verification includes Windows tests and an AMD64 Linux Node 24 container run with native better-sqlite3, build/type checks, and real Unix-socket transport. Docker operations and GitHub requests in these tests are mocked. Rootless host enforcement and native ARM64 execution remain unverified locally.

## Disposable workload and cleanup

Use the workflows in [examples](examples/) in disposable private repositories only. Run with a trusted branch and allow the configured polling interval for the first job. Test Node, the monorepo build, and the Playwright browser independently. Configure the consumer's Chromium project with `use.launchOptions.chromiumSandbox: true` to require sandboxing for its tests as well as the reusable workflow's startup probe. If sandbox startup fails on the host, leave the Playwright profile unavailable until a reviewed kernel, AppArmor and runtime configuration supports it.

After the run, record the assigned runner name. Check `sudo -u ci-manager self-hosted-ci runners` and `sudo -u ci-manager self-hosted-ci health` until its reservation and cleanup state are gone. Inspect the assigned runner in the disposable repository's Actions settings and confirm its registration disappears. Verify the container is absent using the rootless runtime socket, deriving the UID with `id -u ci-runtime`. The runner's tmpfs mounts are destroyed with the container.

`sudo bash /opt/self-hosted-ci/scripts/acceptance-test.sh` reads host state and prints PASS, FAIL, SKIP or NOT VERIFIED. `--online` also checks the App API without registering a runner. Creating a real runner, executing browser jobs, rebooting either host and testing recovery are separate live activities.
