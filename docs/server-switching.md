# Server switching

Open **Servers**, select the target and choose **Switch active VPS**. The preview lists readiness blockers (heartbeat, runtime verification, credential, approved verified images), queued jobs that cannot run on the target, and the source's running, idle, provisioning and cleanup workload. Confirm with a drain timeout (5–720 minutes).

## State machine

`requested → validating → draining → waiting_for_cleanup → activating → completed`, plus `blocked`, `failed`, `cancelled`, `rolled_back`. Every transition is durable, audited and recorded in the operation's history, so it resumes after API restarts or redeployments.

- **validating** re-checks the target; failure ends in `failed`.
- **draining** sets the source to `draining`, sends it `DRAIN`, cancels undelivered provisioning and terminates runners GitHub reports as idle. Running jobs finish; they are never migrated.
- **waiting_for_cleanup** waits until the worker and GitHub confirm every runner removal.
- **activating** atomically makes the target active, the source standby, and sends `RESUME` to both.
- **blocked** means the deadline passed, the source is unreachable, or the target became unhealthy. It recovers automatically when the condition clears.

## Controls

- **Cancel** (before activation): restores the source and its previous scheduling state.
- **Retry** (failed or blocked): new deadline; failed switches revalidate from scratch.
- **Roll back**: before activation restores the previous verified policy; after completion starts a new drained switch back to the previous server.
- **Forced cutover** (blocked or draining only, recent authentication, type the source name, record evidence): for a source that is unreachable or destroyed. The source gets a new fencing generation and `maintenance` state, its pending commands expire, and its runners become `orphaned` and stay tracked. When the old worker reconnects it receives termination commands for those runners; GitHub registrations are removed when GitHub allows. Revoking credentials or forcing a cutover does **not** stop jobs already running on that host — stop the VM at the provider if needed.

Fixed architecture labels need onboarding changes before switching architectures. Portable labels (`[self-hosted, linux, personal-ci, <profile>]`) need no workflow changes.
