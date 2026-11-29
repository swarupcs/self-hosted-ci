# VPS resource and repository management

This checklist tracks phased delivery. The first commit records the starting point so the draft pull request can be opened before implementation.

- [x] Create an isolated feature branch from current main and record the delivery checklist.
- [ ] Phase 1. Audit worker telemetry, reservations, cleanup, recovery, and repository controls. Identify what can be extended without changing existing defaults.
- [ ] Phase 2. Collect bounded host telemetry, retain it safely, and expose current resources and history.
- [ ] Phase 3. Evaluate pressure and infrastructure reserves, add opt-in adaptive concurrency, and explain placement decisions.
- [ ] Phase 4. Extend diagnostics, safe managed cleanup, maintenance, reboot recovery, and alerts.
- [ ] Phase 5. Inspect technology stacks and workflow compatibility, recommend profiles, and explain onboarding readiness.
- [ ] Phase 6. Add reviewed migration proposals, policy templates, drift, and repository activity.
- [ ] Phase 7. Verify migrations, mixed-version compatibility, security, dashboard behavior, and deployment instructions.

## Starting point

The branch starts at main commit `2ce95b7`. Existing repository eligibility and runner selection are in the scope of the audit. The earlier local CI diagnostics branch is independent.

Each finished phase updates this checklist and is committed and pushed to the draft pull request. Keep the pull request in draft while implementation or validation remains open.
