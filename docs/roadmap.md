# Roadmap

Improvements and their status. Planned entries record how the platform behaves today, what is proposed and when it counts as done. Items 3 and 5 are done.

| #   | Item                                                                                      | Kind       | Status          |
| --- | ----------------------------------------------------------------------------------------- | ---------- | --------------- |
| 1   | [Automatic worker agent updates](#1-automatic-worker-agent-updates)                       | Feature    | Planned, large  |
| 2   | [Single-command worker setup](#2-single-command-worker-setup)                             | Feature    | Planned, medium |
| 3   | [No screen jump when switching pages](#3-no-screen-jump-when-switching-pages)             | Bug        | Done            |
| 4   | [Runner profiles generated from the worker](#4-runner-profiles-generated-from-the-worker) | Feature    | Planned, medium |
| 5   | [Dialogs stay open until you close them](#5-dialogs-stay-open-until-you-close-them)       | Bug and UX | Done            |

Suggested order for the remaining items: 4, 2, then 1.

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
