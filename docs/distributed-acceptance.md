# Manual deployment acceptance — not yet executed

Automated tests are evidence only for the paths they exercise. They do not establish live GitHub registration, safe Ubuntu installation, enforcement on a VPS or native ARM64 execution.

Use disposable infrastructure and a disposable private repository first. Preserve existing runners until every required test passes. Record dates, reviewed release SHA, architecture, workflow URL, job ID, intended runner, actual GitHub runner ID, container ID and cleanup evidence.

1. Backend: connect to self-hosted PostgreSQL, migrate with the separate role, initialize/login, verify secure cookies, blocked CORS/CSRF, session revocation, GitHub App ownership/permissions and repository discovery. Restart the API and verify persistent settings/reservations/commands. Repeat with two backend instances contending for leadership.
2. Worker: run installer check/dry-run, inventory production services before/after, enroll once, confirm replay rejection and retain the first healthy standby heartbeat, inspect file permissions, native architecture, cgroup capacity, rootless broker isolation, firewall rules, image ownership/digests and diagnostics. Test expired/revoked credentials and rotation recovery.
3. Isolation: run the existing `scripts/verify-runtime.sh` on the disposable host and controlled endpoints. Verify CPU, memory, PID, workspace, network IPv4/IPv6/metadata/private addresses, no Docker/broker sockets, no agent/App credentials, no writable host mounts and browser sandbox support. Do not disable isolation to obtain a pass.
4. First job: approve the repository after all matching workflow review, add a native approved profile, activate the worker and resume scheduling. Push a compatible smoke workflow. Observe queued job, reservation, JIT registration, durable delivery, non-root container, actual assignment, successful result, local destruction, GitHub registration removal, resource release and dashboard refresh.
5. Network recovery: on a disposable worker, observe admission becoming blocked after a controlled network change, then confirm a new successful verification restores worker health.
6. Interruption: repeat during agent restart, broker restart, host reboot, API outage, PostgreSQL interruption, dropped command response, dropped event acknowledgement and failed cleanup. Verify local timeouts, no duplicate JIT execution, no released uncertain reservation and eventual reconciliation.
7. Switching: run work on AMD64, enroll/verify ARM64 standby, preview and switch. Source must drain, backend must retain operations after restart, target must activate only after confirmed cleanup. Execute another portable workflow without modifying repository labels. Test explicit x64 rejection, stale target, unreachable source, deadline blocking and safe cancellation.
8. Worker release: install a reviewed signed candidate on one disposable staging worker, then roll back to a reviewed older native release. Record both committed transitions, successful resume and the retained sequence floor.
9. Recovery: restore encrypted PostgreSQL and worker backups in isolation. Never run duplicate identities or the legacy independent scheduler alongside the new scheduler.

Unsupported: Docker actions, job/service containers, privileged/nested Docker, host networking, arbitrary host mounts, Windows/macOS jobs, QEMU execution, workflows requiring sudo, shared writable caches, live migration. Some referenced actions may themselves require Docker; inspect them before onboarding. Shared-host rootless containers do not provide the isolation boundary of a dedicated VM.

## Verify staging enrollment

Run the built controller revision and enroll one disposable worker through
the normal installer. Record the worker ID, native architecture, and UTC
start time from the staging database before enrolling. Run this check
while the worker is still on standby, before assigning jobs.

```sh
pnpm verify:staging-enrollment --worker "$STAGING_WORKER_ID" \
  --since "$STAGING_STARTED_AT" --architecture amd64
```

Set `STAGING_DATABASE_URL` to the read-only staging connection. Use
`arm64` when appropriate and set `--offline-seconds` to match any custom
controller heartbeat threshold. The verifier checks one successful
enrollment on the current fencing generation, retirement of outstanding
tokens, and a fresh idle heartbeat with a verified Linux runtime and
at least one verified image. It reports timestamps, architecture and a
count of verified images. Collect the report before token or audit
retention removes the records. Exercise replay rejection separately on
the disposable staging endpoint. The command reads evidence without
sending another token or opening a worker connection.

Exit `0` means passed, `1` means conflicting evidence, `2` means invalid
input or unavailable data, and `3` means enrollment or a healthy heartbeat
is pending. In the default `public` schema, the evidence reader needs
only these column grants for this command.

```sql
GRANT USAGE ON SCHEMA public TO staging_evidence_reader;
GRANT SELECT (id,actor,action,target,detail,created_at)
  ON audit_logs TO staging_evidence_reader;
GRANT SELECT (id,generation,state,capabilities,agent_state,heartbeat_at,credential_expires_at)
  ON servers TO staging_evidence_reader;
GRANT SELECT (server_id,used_at,expires_at)
  ON server_enrollment_tokens TO staging_evidence_reader;
```

## Verify the first staging job

The smoke workflow and verifier produce repeatable evidence for step 4. Use
a **disposable private repository, staging PostgreSQL database, and staging
worker**. For each architecture, approve the worker's native `node` profile
and select the worker in the staging scheduler.

1. Copy `config/self-hosted-ci-staging.example.yml` to
   `.github/workflows/self-hosted-ci-staging.yml` in the staging repository.
   Keep the job and step names, including **Verify runner isolation**. Match
   the installation label with your staging deployment. Protect the default
   branch and set the repository's
   `SELF_HOSTED_CI_STAGING_REPOSITORY_ID` Actions variable to its numeric ID.
2. Review and merge the workflow, then run **Self-hosted CI staging smoke**
   from the protected default branch with `amd64` or `arm64`. Record the
   repository ID, run ID, run attempt, reviewed commit SHA and enrolled
   worker UUID.
3. Configure `STAGING_DATABASE_URL` in a protected environment using a
   dedicated staging database account with read-only access. Run the
   verifier from a built checkout of the matching API version.

```sh
pnpm build:engine
pnpm build:packages
pnpm --filter @self-hosted-ci/api build
pnpm verify:staging --repository "$STAGING_REPOSITORY_ID" \
  --repository-name "$STAGING_REPOSITORY_NAME" --require-isolation \
  --run "$STAGING_RUN_ID" --attempt "$STAGING_RUN_ATTEMPT" \
  --commit "$STAGING_COMMIT_SHA" --worker "$STAGING_WORKER_ID" \
  --architecture "$STAGING_ARCHITECTURE" --wait-seconds 300
```

Set `STAGING_REPOSITORY_NAME` to `OWNER/REPO` and provide
`STAGING_GITHUB_TOKEN` through the protected environment. Scope the
credential to the staging repository with **Actions: read** and
**Administration: read**.

The report compares the GitHub-observed successful smoke job and runner ID
with the controller's intended assignment, the identified worker's start and
removal events, the scheduler's remote cleanup transition, and reservation
release. It omits logs, commands, credentials and event bodies. The
direct GitHub check confirms the private repository ID,
the exact attempt's completed job and runner ID, and the runner's absence
from GitHub's complete repository runner list. A disposable staging
repository can have at most 100 registered runners for this check. A report
with `githubVerified: true` passed the direct check. The current smoke
also checks the actual runner's capabilities, seccomp, no-new-privileges,
read-only root, restricted temporary mounts, memory, CPU and process limits,
and absence of the known Docker, broker and credential paths. With
`--require-isolation`, the verifier requires a successful isolation step
from both database inventory and the exact GitHub attempt. A passing
report includes `isolationVerified: true` and `githubVerified: true`.
Use the command without `--require-isolation` to inspect an older smoke's
assignment and cleanup. Network and host-side isolation checks are covered
by step 3.

### Verify both native architectures together

Use `--matrix staging-runs.json` in place of the individual run arguments
after dispatching both architectures. The JSON file must be an array of two
objects with `repository`, `run`, `attempt`, `commit`, `worker`, and
`architecture` fields. Use string values for GitHub IDs, a number for the
attempt, and distinct run IDs and worker UUIDs. Both runs must use the
same private repository and reviewed commit. Each architecture must appear
once. The file contains run identifiers only.

```sh
pnpm verify:staging --matrix staging-runs.json \
  --repository-name "$STAGING_REPOSITORY_NAME" --wait-seconds 300
```

Matrix mode requires direct GitHub verification and successful isolation
evidence for both runs. The output contains each run's report and a combined
status. Either failed run fails the matrix. The matrix stays pending until
both runs pass.

Exit status
`0` means passed, `1` means evidence disagreed, `2` means invalid input or
database error, and `3` means evidence was still pending at the deadline.
Run the verifier before rerunning the workflow or aging out lifecycle data.

If your staging database uses the default `public` schema, a database
administrator can limit an existing login role to the verifier's columns.
Keep this role separate from the runtime and migration roles.

```sql
GRANT USAGE ON SCHEMA public TO staging_evidence_reader;
GRANT SELECT (id,eligible,metadata) ON repositories TO staging_evidence_reader;
GRANT SELECT (id,repo_id,workflow_id,attempt,branch,event,head_repo_id,metadata,status,conclusion)
  ON workflow_runs TO staging_evidence_reader;
GRANT SELECT (id,repo_id,path) ON workflows TO staging_evidence_reader;
GRANT SELECT (id,repo_id,run_id,attempt,status,conclusion,labels,runner_id,metadata)
  ON jobs TO staging_evidence_reader;
GRANT SELECT (name,server_id,job_id,actual_job_id,profile_id,github_id,repo_id,state,created_at)
  ON runner_instances TO staging_evidence_reader;
GRANT SELECT (id,architecture) ON runner_profiles TO staging_evidence_reader;
GRANT SELECT (runner_name,state,created_at) ON runner_lifecycle_events TO staging_evidence_reader;
GRANT SELECT (runner_name,server_id,type,created_at) ON agent_events TO staging_evidence_reader;
GRANT SELECT (runner_name,job_id) ON job_reservations TO staging_evidence_reader;
```

Repeat the smoke with the native standby after switching. Record isolation,
network recovery, reboot, signed upgrade and rollback evidence separately.
Use the direct GitHub check for live acceptance. The manual host and
failure tests remain part of complete deployment acceptance.

### Verify a drained switch between native workers

Use single-active scheduling on the disposable staging installation. Start
the source smoke with `hold_seconds: "120"` (or `"60"`). After the hold step
starts, request a normal switch to the reviewed target in the dashboard.
Record the switch operation UUID. Wait for the switch to complete and
dispatch the target smoke at the same protected commit with the default
hold. Use those two runs in the matrix and verify before changing scheduling
mode or switching again.

```sh
pnpm verify:staging --matrix staging-runs.json --switch "$STAGING_SWITCH_ID" \
  --repository-name "$STAGING_REPOSITORY_NAME" --wait-seconds 300
```

This check adds a `cutover` result after both smoke runs pass isolation,
assignment and cleanup verification. It requires GitHub's job timestamps to
show the source was running when the switch was requested, the source runner
to be reconciled before activation, and the target runner reservation to
follow switch completion. It checks an ordered normal drain and the target's
active placement. Forced, blocked or retried operations fail this exercise.
Use synchronized UTC clocks on the staging control plane. Keep separate
evidence for restart, timeout, cancellation and forced-fencing tests.

Apply these three additional grants to the read-only staging role in the
default `public` schema.

```sql
GRANT SELECT (id,source_id,target_id,state,forced,attempts,history,previous_policy)
  ON server_switch_operations TO staging_evidence_reader;
GRANT SELECT (id,state) ON servers TO staging_evidence_reader;
GRANT SELECT (key,value) ON system_settings TO staging_evidence_reader;
```

## Verify a staged signed upgrade and operator rollback

Use one disposable worker on the staging deployment. Build the matching checkout
and deploy its API before starting the test so it records the completed
transitions. Record the UTC start time from the staging database clock before
requesting the upgrade. Keep the worker assigned to its existing active or
standby role for the test.

1. Select two reviewed, separately signed native manifests for the same
   architecture and distinct commits. Keep the independently reviewed Ed25519
   public key available to verify both signatures.
2. Use Scheduling to roll out the newer candidate to the one disposable
   worker. Wait for the rollout to complete and the worker to report local
   scheduling enabled.
3. Use **Roll back worker** to select the older signed release for the same
   worker. Wait for the rollout to complete. Run the verifier before any other
   rollout, worker re-enrollment, or change to its scheduling role.

Set `STAGING_DATABASE_URL` in the protected environment using the read-only
staging database connection.

```sh
pnpm build:engine
pnpm build:packages
pnpm --filter @self-hosted-ci/api build
pnpm verify:staging-rollout --worker "$STAGING_WORKER_ID" --since "$STAGING_STARTED_AT" \\
  --release-key "$REVIEWED_RELEASE_PUBLIC_KEY" \\
  --upgrade-manifest "$REVIEWED_UPGRADE_MANIFEST" \\
  --rollback-manifest "$REVIEWED_ROLLBACK_MANIFEST"
```

`STAGING_STARTED_AT` uses UTC ISO 8601 format, such as
`2026-01-01T10:00:00Z`. The optional `--offline-seconds` matches the
staging API's worker heartbeat threshold and defaults to 45 seconds.

The report compares the signed release IDs, commits, artifact digests and
sequences against two ordered controller completion records. It confirms
the same worker generation and scheduling role, the worker acknowledgements
for staging and resuming both transitions, and a fresh verified heartbeat
for the committed rollback. The restored release must report the higher
sequence from the upgrade. The report contains the IDs, digests and
timestamps needed to correlate evidence. Artifact URLs, signatures,
command payloads and event bodies stay out of the report.

Exit status `0` means passed, `1` means conflicting evidence, `2` means
the command could not verify the signatures or open the evidence source,
and `3` means completion or a healthy resumed heartbeat is pending.
Preserve the JSON report with separate worker-side enrollment, reboot,
runtime recovery, and installer recovery evidence.

An existing staging evidence reader can be granted the required columns
in the default `public` schema without granting access to command
payloads, event details or worker credentials.

```sql
GRANT USAGE ON SCHEMA public TO staging_evidence_reader;
GRANT SELECT (id,actor,action,target,detail,created_at)
  ON audit_logs TO staging_evidence_reader;
GRANT SELECT (id,server_id,generation,type,state,created_at)
  ON agent_commands TO staging_evidence_reader;
GRANT SELECT (server_id,command_id,type,created_at)
  ON agent_events TO staging_evidence_reader;
GRANT SELECT (id,generation,state,capabilities,agent_state,heartbeat_at,credential_expires_at)
  ON servers TO staging_evidence_reader;
```

## Verify observed network invalidation and recovery

Run this exercise on a disposable staging worker with the updated
controller. Record the UTC start time from the staging database before
introducing one reviewed change to the CI firewall, routes, addresses,
or DNS. Include a worker heartbeat during invalidation and another after
the worker restores verification. Run the verifier from the built checkout
while the worker is healthy and before the next network change.

```sh
pnpm verify:staging-network --worker "$STAGING_WORKER_ID" \\
  --since "$STAGING_STARTED_AT" --input routes
```

Use the actual changed input in place of `routes`. Set `STAGING_DATABASE_URL`
to the read-only staging connection. Set `--offline-seconds` if the
deployment uses a worker heartbeat threshold other than 45 seconds. The
staging rollout verifier grants above include the columns this command
reads from `audit_logs` and `servers`.

The command checks an unverified heartbeat and a subsequent verified
heartbeat for the same worker generation and invalidation. The recovery
must report a fresh verification for the selected network input. A passing
report also requires a recent healthy heartbeat and local scheduling
enabled. The audit records contain the changed input names, generation
and timestamps. Keep separate host evidence for actual broker admission,
workload containment and network isolation.

Exit `0` means passed, `1` means conflicting or incomplete transition
evidence, `2` means invalid input or database access failure, and `3` means
the change, recovery, or healthy heartbeat is pending. A change and recovery
that finish between heartbeats provide insufficient evidence for this check.

## Verify the queue-driven Linode lifecycle

Use a disposable staging account, worker, and private repository with the
reviewed [queue-driven Linode settings](ci-automation.md#create-and-retire-managed-linode-workers).
Record the UTC start time from PostgreSQL before a fresh demand request. Let
the worker enroll, complete a staging job, and retire through the automatic
idle policy. Use the request UUID from the `ci-worker-<UUID>` provider label
and the numeric Linode ID from the managed worker record.

```sh
pnpm verify:staging-cloud --worker "$STAGING_WORKER_ID" \
  --request "$STAGING_CLOUD_REQUEST_ID" --instance "$STAGING_LINODE_ID" \
  --since "$STAGING_STARTED_AT"
```

Set `STAGING_DATABASE_URL` to the read-only staging connection. The command
checks one request from queue demand, submission and provider readiness
through enrollment, acknowledged drain, credential fencing and confirmed
retirement in the controller records. It checks the current worker has no
remaining credentials, unused enrollment tokens, reservations or active
runners. The report includes the matching provider event ID when the
controller recovered a lost deletion response. The verifier reads PostgreSQL
only and does not contact Linode or GitHub. Keep the separate provider and
first-job evidence for the staging run.

Exit `0` means passed, `1` means conflicting or missing evidence for a
completed request, `2` means invalid input or database access failure,
and `3` means a transition is pending. Start the exercise with the updated
controller. Older requests lack the correlation fields. Collect the report
before retention removes audit records, agent commands, or events. In the
default `public` schema, grant the required columns:

```sql
GRANT USAGE ON SCHEMA public TO staging_evidence_reader;
GRANT SELECT (id,actor,action,target,detail,created_at)
  ON audit_logs TO staging_evidence_reader;
GRANT SELECT (key,value) ON scheduler_state TO staging_evidence_reader;
GRANT SELECT (id,state,generation,credential_expires_at)
  ON servers TO staging_evidence_reader;
GRANT SELECT (server_id) ON server_credentials,job_reservations TO staging_evidence_reader;
GRANT SELECT (server_id,used_at) ON server_enrollment_tokens TO staging_evidence_reader;
GRANT SELECT (server_id,state) ON runner_instances TO staging_evidence_reader;
GRANT SELECT (id,server_id,generation,type,state,created_at)
  ON agent_commands TO staging_evidence_reader;
GRANT SELECT (command_id,server_id,type,created_at)
  ON agent_events TO staging_evidence_reader;
```
