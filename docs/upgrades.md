# Worker releases and upgrades

The optional native release workflow builds the exact production branch head on
Ubuntu 24.04 amd64 and arm64. Each job checks out with the short-lived Actions
credential and builds with locked dependencies. It runs lint, type checks,
tests and a native SQLite smoke test. The artifacts include the compiled
engine, runtime and agent, production dependencies, network recovery scripts,
and worker service and timer templates.

The optional publishing job runs only after both builds succeed. It checks
the production head again, signs both manifests on a separate protected
runner, and publishes both archives to a private volume. The approval file is
replaced only after both archives pass signature, size, and checksum checks.
The API checks the approval file at startup and every five minutes. It can
also approve a signed release through **Scheduling → Worker release rollout**.
Signed manifest sequences increase independently of the package version.

## Configure the builder and publisher

Set these GitHub repository or protected environment variables.

| Variable                         | Value                                                                    |
| -------------------------------- | ------------------------------------------------------------------------ |
| `WORKER_RELEASE_REPOSITORY_ID`   | Immutable numeric GitHub repository ID                                   |
| `WORKER_RELEASE_BRANCH`          | Protected release branch, default `main`                                 |
| `WORKER_RELEASE_AUTOPUBLISH`     | `true` to enable the protected publisher job                             |
| `WORKER_RELEASE_WORKERS`         | JSON array of enrolled worker UUIDs in rollout order, canary first       |
| `WORKER_RELEASE_SEQUENCE_BASE`   | Optional nonnegative offset when replacing an older publication sequence |
| `WORKER_ARTIFACT_DIRECTORY`      | Absolute path to the artifact directory on the publisher volume          |
| `WORKER_RELEASE_APPROVAL_FILE`   | Absolute path to the approval file on that volume                        |
| `WORKER_RELEASE_PUBLIC_KEY_FILE` | Absolute path to the corresponding public key                            |

Create the protected GitHub environment `worker-release-publish` and add the
Ed25519 private PEM as its `WORKER_RELEASE_SIGNING_KEY_PEM` environment secret.
Configure environment deployment restrictions for the reviewed production
branch and any eligible release tags. Restrict the
publisher runner to reviewed production releases and the trusted workflow.
Use an isolated, single-job runner labeled `worker-release-publisher`. The build runner
labels are `worker-release` plus the standard Linux and architecture labels.
Use dedicated isolated native runners and restrict access to the trusted
workflow. For a public repository, this setup requires runner isolation and
runner access restrictions that prevent pull request or fork code from landing
on the publisher. The publishing step writes the secret to a private temporary file for signing. The build jobs
receive read-only GitHub repository access and need no signing, database,
or GitHub App secrets. The existing GitHub App continues serving job scheduling
and repository sync. The release workflow uses GitHub Actions authentication.

Provision the build runners before registering them. On each disposable
Ubuntu 24.04 builder, install the native build and test prerequisites.

```bash
sudo apt-get update
sudo apt-get install -y build-essential ca-certificates git jq python3
```

On the publisher, provide Bash, Git, GNU tar, OpenSSL and flock. The workflow
installs Node and pnpm on the builders and publisher.

On the protected publisher, create the key pair once. Deliver the public key
to Dokploy and the workers using an independent trusted channel.

```bash
umask 077
openssl genpkey -algorithm ED25519 -out agent-release-signing.pem
openssl pkey -in agent-release-signing.pem -pubout -out agent-release.pub
openssl pkey -pubin -in agent-release.pub -outform DER | sha256sum
```

Create an artifact directory and a separate approval-file location on a
persistent private filesystem. Give the publisher write access and Dokploy
read access. Use a shared group with setgid publication directories when
the publisher and API use separate Unix identities. Mount the volume
read-only in the API. Set these Dokploy variables to paths **inside the API
container**.

```dotenv
WORKER_ARTIFACT_DIRECTORY=/var/lib/self-hosted-ci-releases/artifacts
WORKER_RELEASE_APPROVAL_FILE=/var/lib/self-hosted-ci-releases/approved.json
WORKER_RELEASE_PUBLIC_KEY_FILE=/etc/self-hosted-ci/agent-release.pub
```

Omit `WORKER_RELEASE_APPROVAL_FILE` for manual dashboard approval. The API
uses PostgreSQL's existing scheduler state and audit tables.

## Enrolled worker migration

Deploy the updated API first. Check the existing database schema with
`pnpm db:check`, apply pending migrations with `pnpm db:migrate`, and verify
the applied schema with `pnpm db:drift`. These changes add no migrations.
Deploy the matching frontend before using the dashboard rollout controls.

For an older enrolled worker, select **Drain** in the dashboard. Wait for
its reservations and runners to clear. Acquire the reviewed bootstrap
checkout using the repository's authorized access and independently verify
the intended full commit. Keep the worker drained during the migration.

On the worker, set `REVIEWED_CHECKOUT` to the reviewed checkout,
`REVIEWED_COMMIT` to its independently verified full commit, and
`TRUSTED_PUBLIC_KEY` to the independently acquired Ed25519 public key.
Populate the values locally before executing this block.

```bash
test "$(git -C "$REVIEWED_CHECKOUT" rev-parse HEAD)" = "$REVIEWED_COMMIT"
openssl pkey -pubin -in "$TRUSTED_PUBLIC_KEY" -outform DER | sha256sum
sudo bash "$REVIEWED_CHECKOUT/scripts/preflight.sh" --reuse-existing-runtime
sudo systemctl stop self-hosted-ci-agent.service
sudo env RELEASE_DIRECTORY="$REVIEWED_CHECKOUT" RELEASE_COMMIT="$REVIEWED_COMMIT" \
  bash "$REVIEWED_CHECKOUT/scripts/upgrade-agent.sh"
sudo bash /opt/self-hosted-ci/scripts/enable-worker-upgrades.sh \
  "$TRUSTED_PUBLIC_KEY" https://ci.api.swarupdas.dev
sudo systemctl is-active self-hosted-ci-agent.service self-hosted-ci-runtime.service \
  self-hosted-ci-agent-upgrade.path
sudo bash /opt/self-hosted-ci/scripts/check-network.sh --verify-only
```

Compare the public-key fingerprint before installation. The existing
migration builds the reviewed checkout, preserves identity and persistent
state in place, and prints its root-private backup path. Review the worker's
health and server ID in the dashboard. Resume it only after the checks pass.
For fresh enrollments, run the enable script after installation with the same
key and origin. During key rotation, pause rollout, replace the independently
verified public key on each enrolled worker and the API, and switch the
publisher key before signing a new sequence.

## Rollout and recovery

The controller verifies the canary before opening additional rollout slots. It uses the current
scheduler's drain and fencing behavior. It waits for the worker's local drain
report and reservation cleanup before issuing an upgrade command. A worker
with an invalid runtime can still heartbeat and fetch a command. The private
download endpoint requires a live command for that enrolled worker and
generation, and serves only the signed checksum's file on the private volume.

A root-owned systemd path activates the installer. The installer rechecks
authorization, signature, size, checksum, architecture, Node ABI, glibc and
archive paths. It checks the CI rootless Docker daemon for live runners. It
stops the worker and its recovery units, records a recovery journal and uses
Linux directory exchange to swap the application at its fixed path. It
reinstalls the worker units, runs network verification, and waits for a healthy
heartbeat for the candidate commit. The controller resumes scheduling only
after the worker reports the committed installation.

If installation fails, the journal restores the previous tree and worker units.
Recovery checks the previous release's revocation state and verifies networking
before restarting the worker. Identity, SQLite and runtime state remain in
place. Inspect installer and network recovery logs after a failure.

```bash
sudo journalctl --no-pager -n 150 \
  -u self-hosted-ci-agent-upgrade.service \
  -u self-hosted-ci-network.service \
  -u self-hosted-ci-runtime.service
```

A failed rollout leaves its worker drained for inspection. Pause prevents new
upgrade commands. Cancel stops the remaining rollout. Revoking its release
denies new authorizations and prevents the installer from restoring that
release during automatic rollback. An installation already past its final
authorization check reaches either committed startup or recovery. Existing CI
Docker services have their own user and socket. Unrelated rootful Docker
workloads remain outside the upgrade service's scope.

## Maintenance windows, concurrency, and operator rollback

When approving a release in Scheduling, select one or two signed
`*.manifest.json` files and enter the worker IDs in rollout order. Enter a
concurrency limit from 1 to 10 and, optionally, a daily maintenance window in UTC.
Use `HH:mm` for both
ends. For example, `23:00` to `01:00` spans midnight. Blank times allow starts
at any hour, and concurrency defaults to one. The first worker is always a
canary. Once it reports a healthy committed installation, the controller can
drain up to the configured number of workers at once. The window controls
when new drains begin. Workers already draining or installing can finish
after it closes.

For automated publishing, set the optional GitHub variable
`WORKER_RELEASE_ROLLOUT_POLICY`. An example value is
`{"concurrency":2,"window":{"start":"23:00","end":"01:00"}}`.

Select **Roll back worker** in Scheduling and choose the worker and an older
compatible release whose archive is still
available. This requires recent administrator authentication. The worker
must be on a committed release and eligible for scheduling so that the
controller can drain it. The installer validates the signed archive and
checks authorization for the exact source release. Revoked targets are
denied. The higher sequence remains recorded as the minimum for subsequent
ordinary upgrades. Deploy the updated agent and installer to a worker before
using this rollback control on it. An older rollback target may require a
normal upgrade before the control can be used on that worker again.

The dashboard rollback form lists manifests retained from signed rollout approvals made after this update. The API verifies the selected manifest again and checks architecture, sequence and revocation. Previously issued signed manifests can still be submitted through the existing API for older releases missing from the picker.

## Stage a catalog release on one worker

Pause or drain the worker and wait for its local scheduling status and runner
cleanup to be confirmed. Open **Servers → worker → Configuration → Upgrade
agent** and choose a previously approved release for that architecture with a
sequence newer than the installed release. Confirm your identity when prompted.
The API verifies the retained signature against its current public key and
blocks revoked releases, workers participating in a rollout, and duplicate live
upgrade commands. The worker independently verifies the signature, artifact
checksum, platform compatibility, and authorization. Resume the worker after
installation is confirmed. **Stage manifest file** accepts a reviewed signed
manifest for an older publication outside the catalog.
