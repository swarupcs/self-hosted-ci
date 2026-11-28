# Low-resource mode

Effective CPU capacity at or below two cores enables one-job mode; force it with scheduler.low_resource: always. CPU budget is at most 1.5, leaving the configured host reserve. Profiles are capped to this CPU budget. Memory is never silently reduced; profiles above six GB or host budget remain unschedulable.

Defaults reserve 0.5 CPU and 1536 MB. Reservations account for full memory limits. CPU/memory thresholds, Linux pressure and low runtime-storage disk pause new work. Existing jobs retain hard limits.

Tools must explicitly consume CI_LOW_RESOURCE_MODE/CI_RUNNER_CPU_LIMIT to adapt concurrency. Arbitrary environment variables cannot throttle every build tool. Playwright workflows use one worker. Image builds are sequential and active polling slows to 60 seconds.

The tmpfs workspace, dependencies, runner distribution and browser downloads charge to profile memory alongside process memory. Measure real builds and increase profiles where necessary. Simulate low-resource limits on the larger VPS, then repeat native ARM64 validation.
