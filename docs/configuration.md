# Configuration

`CONFIG_PATH`/`--config` selects YAML; `DATABASE_PATH`/`--database` selects SQLite. App authentication uses `GITHUB_APP_ID` and `GITHUB_PRIVATE_KEY_PATH`. Owner and installation ID belong in YAML; `GITHUB_INSTALLATION_ID` can override the ID. `.env.example` is a reference; development commands do not automatically load dotenv files. Installed commands load the protected manager environment file.

The schema in src/config/config.schema.ts rejects unknown fields. Use the implemented example rather than the aspirational full plan. Profiles define immutable image digest, CPU, memory MB, writable-space ceiling GB and total timeout minutes. Default scheduling: three runners globally, one per repository, automatic low-resource mode, 120-second startup grace, 300-second idle timeout and three provisioning failures before intervention.

`instance.name` is the routing and broker ownership label; keep it stable across migration. Managed names use `personal-ci-REPO_ID-INSTANCE-ARCH-RANDOM`. Do not give manual runners names in this namespace. All job labels must match self-hosted, linux, instance name, one configured profile, and optionally the native architecture.

`runtime.docker_host` must reference the runtime user's rootless daemon. Bootstrap computes the UID. Broker requests require approved profiles, exact memory/disk limits and a CPU limit no larger than the profile. Configuration is root-owned and read-only to both services.

Include/exclude lists support `*` globs; trusted names are exact. No public-repository exception or untrusted-event flag is supported. Security/profile changes require drain/restart of both services. Image updates require reviewed digests, preload, restart and doctor.

Commands produce JSON. Status includes the last successful tick; an old heartbeat warrants investigation. Unsupported jobs have null profiles. Unschedulable profiles and failure counters are stored in system_state. Resume resets provisioning failures. No public HTTP API is opened.
