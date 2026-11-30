# CI planning and governance

- [x] Branch from the merged CI operations features.
- [x] Add read-only scheduler replay and cost and capacity scenarios.
- [x] Add queue and provisioning service targets with alerts.
- [x] Add reviewed policy changes and rollback.
- [x] Record and expose build provenance.
- [x] Validate migrations and run the unit and PostgreSQL suites.

The draft pull request tracks the browser and hosted workflow checks.

Publish each milestone to the draft pull request. Production configuration changes and deployment are separate from this implementation.

## Scheduler replay and costs

Planning compares the current scheduler settings and worker inventory with a proposed routing strategy, concurrency setting, worker resize, or additional worker. It replays at most 500 completed self-hosted jobs from the last seven days. Jobs missing usable timing or requirements are counted separately. The scheduler uses today’s worker availability and image readiness throughout the simulation, so historical outages and inventory changes are outside the model.

Enter worker hourly rates in one currency. Estimated job cost uses planned allocation time, and the historical breakdown uses recorded runner allocation time. Unpriced hours remain visible.

## Latency targets

Set fleet, repository, or profile targets in Planning. Queue latency uses completed jobs matched to the runner that executed them. Provisioning latency measures allocation to runner registration for successful registrations. A p95 breach needs sufficient samples in two consecutive complete windows. The alert recovers after a sufficiently sampled window is within target. Both events are recorded in the audit log. Subscribe to them in Notification preferences for in-app and configured webhook delivery.

## Scheduler policy review

Preview and propose fleet scheduler changes from Planning. The preview applies current repository admission, routing and worker health rules to compare candidate sets. It does not predict per-job fit, approval-time topology, or queue contention. Each proposal freezes its previous settings, requires a recent sign-in from a second administrator for approval, and compares its previous settings with the live settings at apply time. A rollback is a new proposal that requires a second administrator's approval.

Set `SCHEDULER_APPROVALS_REQUIRED=true` on all API replicas to enforce approval for direct scheduler settings edits. The default preserves the existing direct-edit workflow so installations with one administrator can continue operating. Server cutover and repository trust retain their dedicated controls. Provision a separate administrator from the trusted control-plane environment with `pnpm setup-admin --add reviewer@example.com`, passing the password on standard input. The default bootstrap command only creates the first account.

## Build provenance

Private repository job details show the run attempt, source commit, and digest-pinned image reference recorded at reservation for the runner that actually executed the job. The administrator can collect GitHub evidence once the job and workflow attempt finish. Configure `BUILD_PROVENANCE_REPOS` as a comma-separated list of numeric repository IDs to collect automatically for recent completed runs. The GitHub App needs Actions read and Contents read to fetch all available fields. Records captured before artifact expiry retain GitHub's reported SHA-256 values.

A workflow blob is resolved at the source commit for same-repository push and workflow dispatch runs when GitHub provides the workflow path. GitHub artifact metadata covers the workflow run, including reruns, and has no job-level attribution. The panel shows up to 100 artifacts and marks missing checksums. Runner image digests are available for new self-hosted reservations. Hosted runners and older reservations may have no image evidence. The records contain observed metadata and do not attest to artifact contents.
