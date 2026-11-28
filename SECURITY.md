# Security policy

The distributed API adds session/CSRF/CORS authorization and hashed worker credentials while preserving the rootless broker boundary. See [authentication](docs/authentication.md), [agent protocol](docs/agent-protocol.md), [remaining hardening](docs/implementation-checklist.md) and [manual acceptance](docs/distributed-acceptance.md). The full distributed implementation is not yet production-certified. Keep worker identities, App keys, PostgreSQL credentials and command encryption keys out of logs, builds and runner environments.

This is a preproduction infrastructure project. Review docs/security.md and complete docs/validation.md before enabling repositories. Restrict the App to selected trusted private test repositories during validation.

Report vulnerabilities privately to the owner through GitHub private vulnerability reporting when enabled. Never include keys, tokens, encoded JIT configuration or unredacted environments in public reports.

For suspected exposure: pause provisioning, stop manager, rotate App/installation access, inspect resources/audit events and rebuild the host if necessary. Resume only after runtime isolation is revalidated.
