# Roadmap

Improvements and their status. Planned entries record how the platform behaves today, what is proposed and when it counts as done. Items 3, 5 and 14 are done; the rest are planned.

| #   | Item                                                                                      | Kind        | Status          |
| --- | ----------------------------------------------------------------------------------------- | ----------- | --------------- |
| 1   | [Automatic worker agent updates](#1-automatic-worker-agent-updates)                       | Feature     | Planned, large  |
| 2   | [Single-command worker setup](#2-single-command-worker-setup)                             | Feature     | Planned, medium |
| 3   | [No screen jump when switching pages](#3-no-screen-jump-when-switching-pages)             | Bug         | Done            |
| 4   | [Runner profiles generated from the worker](#4-runner-profiles-generated-from-the-worker) | Feature     | Planned, medium |
| 5   | [Dialogs stay open until you close them](#5-dialogs-stay-open-until-you-close-them)       | Bug and UX  | Done            |
| 6   | [Setup checklist page](#6-setup-checklist-page)                                           | Feature     | Planned, medium |
| 7   | [Clearer startup errors](#7-clearer-startup-errors)                                       | Improvement | Planned, small  |
| 8   | [Optional automatic migrations on deploy](#8-optional-automatic-migrations-on-deploy)     | Feature     | Planned, small  |
| 9   | [Forms in place of JSON entry](#9-forms-in-place-of-json-entry)                           | Improvement | Planned, small  |
| 10  | [Live job progress and logs](#10-live-job-progress-and-logs)                              | Feature     | Research first  |
| 11  | [Why is my job waiting?](#11-why-is-my-job-waiting)                                       | Feature     | Planned, medium |
| 12  | [Failure insights](#12-failure-insights)                                                  | Feature     | Planned, medium |
| 13  | [Estimated savings](#13-estimated-savings)                                                | Feature     | Planned, small  |
| 14  | [Two-step sign-in](#14-two-step-sign-in)                                                  | Security    | Done            |
| 15  | [Signed releases and safe worker upgrades](#15-signed-releases-and-safe-worker-upgrades)  | Security    | See item 1      |
| 16  | [Narrower GitHub access per repository](#16-narrower-github-access-per-repository)        | Security    | Planned, medium |
| 17  | [Build caching](#17-build-caching)                                                        | Feature     | Later, large    |
| 18  | [Automatic server scaling](#18-automatic-server-scaling)                                  | Feature     | Later, large    |
| 19  | [More users with roles](#19-more-users-with-roles)                                        | Feature     | Later, large    |

Suggested order: 7 and 6, which address the setup problems hit during the first deployment; then 11, 4, 2 and 1. Items 17 to 19 are larger changes for later.

## 1. Automatic worker agent updates

Goal: after new code is released on GitHub, workers update themselves.

**Today**

- Updates are manual: drain, obtain a checksummed release, stop the agent and run `scripts/upgrade-agent.sh` ([upgrades](upgrades.md)).
- The dashboard's **Upgrade agent** action only stages a release: the agent checks the Ed25519 signature against the root-owned `/etc/self-hosted-ci/agent-release.pub`, the native architecture and the checksum, then downloads it. It does not install it.
- The release workflow builds a source archive and checksum for version tags. It does not sign or publish a release manifest.

**Proposed**

1. On a version tag, CI publishes a GitHub release and a signed manifest per architecture (`scripts/sign-agent-release.mjs`). Keep the signing key in a protected environment that requires manual approval.
2. A root-owned systemd updater picks up a staged release. The unprivileged agent never installs anything itself.
3. The updater re-verifies signature and checksum, rejects an older or equal `sequence`, waits for the drain to finish, installs into a versioned directory, switches a symlink and restarts the services.
4. If the heartbeat or runtime verification fails, it switches back to the previous version and reports the failure.
5. Automatic updating is opt-in per server.

**Safety requirement:** workers must not install whatever is on a branch such as `main`. The updater runs as root, so that would give anyone who can push to the repository root access to every worker. Only signed, versioned releases are acceptable.

**Done when:** a signed release reaches a drained worker without SSH; a tampered or older release is refused; a broken release rolls back; running jobs are never interrupted.

## 2. Single-command worker setup

Goal: set up a new VPS with one command.

**Today:** `scripts/install-agent.sh` already installs dependencies, creates users, configures the rootless runtime and firewall, pulls images, verifies isolation, enrolls and enables services. You still have to do these by hand ([agent installation](agent-installation.md)):

1. Obtain the release and verify its checksum.
2. Copy and edit the worker YAML (owner, installation ID, reserved resources).
3. Create the server in the dashboard and save the one-time token to a private file.
4. Choose shared or dedicated mode and run `--check-only` and `--dry-run`.
5. Approve matching runner profiles centrally (see item 4).

**Proposed**

- **Add server** in the dashboard shows one command with the pinned release version and its checksum.
- A setup script verifies the release, asks for the token without echoing it, and generates the worker YAML from the detected CPU, memory and disk, using larger reserves in shared mode.
- It shows what it will change and asks for confirmation, then runs the existing installer. It is safe to rerun after a failure.
- It ends with a pass/fail summary: heartbeat, rootless runtime, network policy and images.

**Constraints:** do not pipe a mutable remote script into a shell; verify before executing. The enrollment token must not appear in process arguments or shell history. On a shared host, never stop or reconfigure existing Docker, Swarm or unrelated services. The installer has not yet been accepted on a real VPS, so test on a disposable one first.

**Done when:** a fresh supported Ubuntu server reaches "online, verified, standby" from one command plus the token.

## 3. No screen jump when switching pages

**Done.** The catch-all page used to render the whole dashboard, so every navigation rebuilt it: cached data was dropped, the full-screen "Checking session…" view returned and the sidebar was recreated. The root layout now renders the dashboard once and only the content follows the path, so the session, cached data, live connection and sidebar survive navigation. A browser test checks that the session check does not return and the sidebar is not rebuilt.

## 4. Runner profiles generated from the worker

Goal: no manual profile entry.

**Today:** the scheduler uses only profiles stored in the database. The worker separately enforces the `profiles:` block in its own YAML, and its heartbeat reports verified **images** but not profile names or limits. `pnpm seed:profiles` adds the reviewed AMD64 set ([runner profiles](runner-profiles.md)), but needs the worker's block copied by hand and covers only AMD64.

**Proposed**

- The agent includes its locally approved profiles (name, image, CPU, memory, disk, timeout) in the heartbeat.
- The server page lists them with a status: matching, missing or different. One action, **Approve profiles**, creates the missing ones after you review them, for AMD64 or ARM64.
- Only profiles with a verified image are offered. Mark any that cannot fit the server's capacity after reserves.
- Existing rows are never overwritten; differences are shown as conflicts, as the seed command does today.

**Decisions**

- Approval stays a deliberate click. A compromised worker could otherwise approve its own images.
- Sizing new profiles from hardware means changing the worker's YAML first (item 2), because the worker rejects commands that exceed its local limits.

**Compatibility:** the heartbeat schema rejects unknown fields, so deploy the API before upgrading agents, and keep the field optional.

**Done when:** enrolling a worker and clicking once yields schedulable profiles with no typing.

## 5. Dialogs stay open until you close them

**Done.**

- Dialogs closed on their own because table column definitions were rebuilt whenever list data changed, which remounted every row button along with its dialog. Columns now stay stable and rows are identified by record ID.
- A failed background refresh no longer replaces a loaded page with an error view, which would also close open dialogs. The error view appears only when there is no data to show.
- Clicking outside a dialog, including on a notification, no longer closes it. Escape and the Close or Cancel button still do, and a dialog closes after its action succeeds. After an error it stays open with its input intact.

A browser test keeps a row dialog open, with typed text, through a data refresh and an outside click. A dialog can still close if its button is removed because the record changed state and the action no longer applies.

## Making setup easier

### 6. Setup checklist page

**Today:** setup state is spread across Servers, Runner profiles, Repositories, Scheduling and Security. Nothing says what to do next.

**Proposed:** one page with a pass, fail or not-yet state and a link to the fix for each step: database migrated, administrator created, GitHub App configured with sufficient permissions, a worker online and verified, an approved profile with a verified image, a trusted repository, scheduling resumed and a first successful job. Show it on the overview until every step passes.

**Done when:** a new installation can be completed by following the page alone.

### 7. Clearer startup errors

**Today:** a missing or unreadable GitHub config file stops the API with only `Cannot read or parse YAML configuration`, without the path or the reason. The private key and App ID have similar gaps.

**Proposed:** name the setting, the path and the reason (missing, permission denied, invalid YAML at a line, wrong file mode), never the file's contents. Print a startup summary of what is enabled, such as GitHub on or off and the schema version.

**Done when:** each common misconfiguration produces a message that says which setting to fix.

### 8. Optional automatic migrations on deploy

**Today:** migrations are run by hand with the migration role. Until then, `/health/ready` reports `schema`.

**Proposed:** an opt-in setting runs pending migrations before the API starts, using `MIGRATION_DATABASE_URL` only for that step, under the existing advisory lock. It stays off by default to keep the backup-first workflow, and the API refuses to start if a migration fails.

**Done when:** with the setting on, deploying a release with a new migration needs no manual step; with it off, behavior is unchanged.

### 9. Forms in place of JSON entry

**Today:** most editors already use forms. **Upgrade agent** still asks you to paste a signed release envelope as JSON, and the server Configuration tab shows settings as read-only JSON.

**Proposed:** upgrade by choosing a published release once item 1 publishes signed manifests, and show configuration as labelled values with an Edit form.

**Done when:** no administrator task needs typing or reading raw JSON.

## Everyday use

### 10. Live job progress and logs

**Today:** job logs can be downloaded from GitHub after a job finishes. Worker events appear under Logs.

**Proposed:** first check what GitHub's API provides while a job runs (step status from the jobs endpoint; full logs may only be available after completion), and whether runner output can be streamed safely from the worker without exposing secrets. Then show step progress live, and logs as soon as they are available.

**Done when:** a running job shows its current step without leaving the dashboard.

### 11. Why is my job waiting?

**Today:** every queued job has a recorded reason, shown on Scheduling and the job page.

**Proposed:** one screen that groups waiting jobs by reason and gives the fix for each, such as "Trust this repository", "Resume scheduling", "No approved profile named X for amd64" or "Not enough free memory on server Y", with a link to the right action.

**Done when:** every waiting reason has a clear explanation and a next step.

### 12. Failure insights

**Today:** Analytics shows job counts by outcome, durations and queue times per repository.

**Proposed:** flaky jobs (the same commit failing and then passing), the slowest workflows and jobs, failure-rate trends and the most common failing step.

**Done when:** you can see which workflows fail most often and which are slowest, over time.

### 13. Estimated savings

**Proposed:** an estimate of what the same minutes would cost on GitHub-hosted runners, using configurable per-minute rates, shown beside your own server costs if you enter them. Always label it as an estimate, never as a bill.

**Done when:** Analytics shows minutes used and an estimated monthly saving.

## Security

### 14. Two-step sign-in

**Done** for authenticator-app codes with one-time recovery codes; see [authentication](authentication.md#two-step-sign-in). Password sign-in and identity confirmation need a code once it is turned on, and `pnpm reset-admin-two-step` recovers a lost authenticator. Passkeys remain planned.

### 15. Signed releases and safe worker upgrades

Covered by [item 1](#1-automatic-worker-agent-updates): signed, versioned releases, an installer that verifies them, and rollback.

### 16. Narrower GitHub access per repository

**Today:** the installation token carries every permission the App has, for every repository it is installed on. Registering runners needs Administration write, which is broad.

**Proposed:** request tokens scoped to a single repository and only the permissions each call needs, and show which repositories the installation can reach.

**Done when:** a leaked token can affect only one repository, with only the permission it was created for.

## Later

### 17. Build caching

**Today:** GitHub-managed caches work. Persistent local caches are deliberately not supported, because runners are single-use and isolated.

**Proposed:** a cache that cannot leak between repositories, for example per repository, read-only for untrusted branches, and keyed by architecture, runtime and lockfile.

**Done when:** repeat builds are measurably faster without weakening isolation.

### 18. Automatic server scaling

**Today:** servers are added and switched by hand, and jobs wait when capacity is full.

**Proposed:** start a pre-configured server through a provider's API when jobs have waited longer than a threshold, and drain and stop it when idle. This needs provider credentials stored securely and a spending limit.

**Done when:** sustained queues add capacity and idle capacity is removed, within a set budget.

### 19. More users with roles

**Today:** the platform has one administrator account.

**Proposed:** invited users with roles such as viewer, operator (run and cancel jobs) and administrator (trust, servers, settings), with every action attributed in the audit log. This touches authentication, authorization on every route and the UI, so it is a large change.

**Done when:** a teammate can watch or operate CI without full administrator rights.
