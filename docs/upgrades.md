# Controlled upgrades

Backend: pause scheduling, let in-flight provisioning reconcile, take and verify an encrypted PostgreSQL backup, review migrations, apply them once with the migration role, build/deploy the reviewed Docker image, then verify readiness, authentication, GitHub sync and retained reservations before resuming. Restore database/key backups into an isolated environment to test rollback. Do not roll binaries back across an incompatible schema change.

Worker: drain in the dashboard and confirm no reservations, containers or GitHub registrations remain. Obtain and checksum-verify a reviewed release. Stop only the agent, then run:

```bash
sudo systemctl stop self-hosted-ci-agent.service
sudo bash scripts/upgrade-agent.sh
sudo journalctl -u self-hosted-ci-agent.service -n 100 --no-pager
```

Identity and SQLite remain in `/var/lib/self-hosted-ci-agent`. Broker/image configuration changes require stopping and reviewing the broker separately. No rootful Docker, Swarm, Dokploy, unrelated container or other service is restarted by the upgrade script. Automatic dashboard release installation is not implemented.

To disable the worker after verified drain and credential revocation:

```bash
sudo bash scripts/uninstall-agent.sh --drained-and-revoked
```

This retains state, runtime and firewall for inspection; it does not delete production resources.

## Building native worker artifacts

The native worker packaging workflow is optional. Set the GitHub repository
variable `WORKER_RELEASE_REPOSITORY_ID` to the immutable numeric repository ID.
Set `WORKER_RELEASE_BRANCH` if the protected production branch differs from
`main`. Configure dedicated, disposable Ubuntu 24.04 Linux runners with the
`worker-release` label for both X64 and ARM64. Restrict runner access to the
trusted production workflow and branch. Do not connect these runners to
production secrets or use the regular CI workers as release builders.

A push to the production branch, including a merge commit, or a manual dispatch
on that branch builds the event's exact commit. Checkout uses the repository's
short-lived Actions credential with Contents read permission for public and
private repositories. Checkout does not persist that credential. The workflow
stores candidate archives as Actions artifacts with repository-level access.
It does not sign, approve or deploy them.

To build on an isolated native Ubuntu 24.04 host with Node 24, pnpm 10.28.1,
Python, Make and a C++ compiler:

```bash
bash scripts/package-worker-release.sh /absolute/path/outside/checkout
```

The script builds from `git archive HEAD` and checks lint, types and unit tests.
Set `TEST_DATABASE_URL` to a disposable PostgreSQL instance to include PostgreSQL
integration tests. The archive contains the compiled agent, runtime and engine,
production dependencies, scripts, units and a `worker-build.json` record.
SQLite is loaded on the build host to verify the native dependency.

The existing signing utility can include the build record and the archive's
exact size in the signed envelope. Review the outputs together on a separate
trusted machine with the signing key stored in a private file. Use the
signing and verification code from a trusted checkout.

```bash
node scripts/sign-agent-release.mjs "$archive" "$version" "$architecture" "$sequence" "$github_release_url" --native
node scripts/verify-agent-release.mjs "$archive" "$archive.manifest.json" "$trusted_public_key"
```

Run verification on the target architecture using Node 24 and a glibc
version at least as recent as the build host. The legacy
manifest and downloader still require a GitHub Release URL. Actions artifact
storage can hold private candidates, but the enrolled worker does not yet have
an authenticated path to those artifacts or an installer for these packages.
