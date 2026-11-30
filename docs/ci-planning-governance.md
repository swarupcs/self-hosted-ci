# CI planning and governance

- [x] Branch from the merged CI operations features.
- [x] Add read-only scheduler replay and cost and capacity scenarios.
- [x] Add queue and provisioning service targets with alerts.
- [ ] Add reviewed policy changes and rollback.
- [ ] Record and expose build provenance.
- [ ] Run integration, security, and rollout validation.

Publish each milestone to the draft pull request. Production configuration changes and deployment are separate from this implementation.

## Scheduler replay and costs

Planning compares the current scheduler settings and worker inventory with a proposed routing strategy, concurrency setting, worker resize, or additional worker. It replays at most 500 completed self-hosted jobs from the last seven days. Jobs missing usable timing or requirements are counted separately. The scheduler uses today’s worker availability and image readiness throughout the simulation, so historical outages and inventory changes are outside the model.

Enter worker hourly rates in one currency. Estimated job cost uses planned allocation time, and the historical breakdown uses recorded runner allocation time. Unpriced hours remain visible.

## Latency targets

Set fleet, repository, or profile targets in Planning. Queue latency uses completed jobs matched to the runner that executed them. Provisioning latency measures allocation to runner registration for successful registrations. A p95 breach needs sufficient samples in two consecutive complete windows. The alert recovers after a sufficiently sampled window is within target. Both events are recorded in the audit log. Subscribe to them in Notification preferences for in-app and configured webhook delivery.
