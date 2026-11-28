# Security policy

This is a preproduction infrastructure project. Review docs/security.md and complete docs/validation.md before enabling repositories. Restrict the App to selected trusted private test repositories during validation.

Report vulnerabilities privately to the owner through GitHub private vulnerability reporting when enabled. Never include keys, tokens, encoded JIT configuration or unredacted environments in public reports.

For suspected exposure: pause provisioning, stop manager, rotate App/installation access, inspect resources/audit events and rebuild the host if necessary. Resume only after runtime isolation is revalidated.
