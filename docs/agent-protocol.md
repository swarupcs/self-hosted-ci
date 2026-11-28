# Outbound agent protocol v1

Every worker connects over HTTPS; loopback HTTP is allowed only for local development. Redirects are rejected. There is no incoming worker listener.

| Endpoint                       | Authentication            | Purpose                                              |
| ------------------------------ | ------------------------- | ---------------------------------------------------- |
| POST `/api/v1/agent/enroll`    | One-time enrollment token | Atomic exchange for server identity                  |
| POST `/api/v1/agent/heartbeat` | Agent bearer credential   | Capabilities, metrics, runner inventory, event batch |
| GET `/api/v1/agent/commands`   | Agent bearer credential   | Up to 10 durable commands                            |
| POST `/api/v1/agent/rotate`    | Agent bearer credential   | Issue replacement credential with 5-minute overlap   |

Shared Zod schemas reject unknown fields. Commands have version, UUID, intended server UUID, monotonic generation, expiration and allowlisted payload. Current operations are PROVISION_RUNNER, TERMINATE_MANAGED_RUNNER, RUN_DIAGNOSTICS, VERIFY_IMAGES and RECONCILE. Configuration promotion and upgrade commands are not exposed until broker-side validation is implemented. No arbitrary shell, mount, socket or image command exists.

Payload size is bounded to 512 KB and command delivery to 10 per poll. Each delivery is leased for 15 seconds, at most 20 attempts before expiration. Provisioning expires after five minutes. Cleanup is retried and retains reservations. Events are UUID-deduplicated and acknowledged after committing PostgreSQL changes. Worker events persist in SQLite until acknowledged. A command can only be polled and reported by its own server identity.

The worker records command ID/fingerprint before effects and verifies its own server and generation. A running container found after a crash is never sent JIT input again. Accepted non-provisioning operations can be retried idempotently. Runner deadlines are enforced locally during API outages. The loop backs off to 30 seconds while continuing local cleanup; it is not an independent scheduler. Command credentials travel only in the authenticated HTTPS response, encrypted database payload and broker stdin.
