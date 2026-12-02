# Self-Hosted CI

The repository now also contains a distributed control plane and dashboard: Next.js web (`apps/web`), Express API (`apps/api`), PostgreSQL (`packages/database`) and an outbound SQLite-backed worker (`apps/agent`). The original headless engine described below remains intact for controlled migration.

Start with [local development](docs/local-development.md), [Dokploy deployment](docs/dokploy-deployment.md), [Vercel deployment](docs/frontend-deployment.md), [PostgreSQL setup](docs/postgresql-setup.md), [VPS enrollment](docs/agent-installation.md), [runtime recovery and worker upgrades](docs/runtime-recovery.md), [API reference](docs/api.md), [repository eligibility and routing](docs/repository-eligibility.md), and [server switching](docs/server-switching.md).

**The full distributed specification is not finished or production-certified.** See the explicit [implementation checklist and remaining work](docs/implementation-checklist.md), [completion report](docs/implementation-report.md) and [manual acceptance matrix](docs/distributed-acceptance.md). Do not run the legacy and central schedulers simultaneously for the same repositories.

A headless GitHub Actions runner manager for personal GitHub App installations. Built for Ubuntu 24.04, Node.js 24, native AMD64/ARM64, and a 2-core / 12 GB baseline.

The manager discovers trusted private repositories, polls jobs, reserves capacity in SQLite, registers JIT runners, and launches disposable non-root containers through a restricted Unix-socket broker. A 2-core host runs one job with a 1.5 CPU budget. Larger hosts share CPU and memory budgets across profiles.

## Development

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm dev --config config/config.example.yaml validate
pnpm dev --help
```

Configuration, database and policy tests run on Windows. Execution and installation require Linux. CI includes native AMD64/ARM64 test jobs; those jobs must pass before claiming a deployed release supports both platforms. Enable the optional Git hook with `pnpm exec husky`.

## Install

Read [installation](docs/installation.md) and [GitHub App setup](docs/github-app-setup.md). Review workflows and collaborators before opting in repositories. The example configuration pins the published AMD64 and ARM64 runner images. Supply GitHub App credentials securely.

```bash
sudo env \
  CI_CONFIG_FILE=/secure/config.yaml \
  GITHUB_APP_ID=123456 \
  GITHUB_KEY_FILE=/secure/github-app.pem \
  PROBE_IMAGE=ghcr.io/swarupcs/self-hosted-ci/node@sha256:417435a7d0ac95ae45d843738b777f423fdb4f866f6f7fc099aeda1e94327bcd \
  bash scripts/bootstrap.sh --fresh-install

sudo -u ci-manager self-hosted-ci doctor
sudo -u ci-manager self-hosted-ci resume
```

Supply real values for placeholders. On an existing Docker or Dokploy host, follow the reuse procedure in the installation guide. Bootstrap computes the runtime UID and starts new databases paused. Existing installations retain their pause state; drain and stop services before reinstalling.

## Integrate repositories

The distributed control plane automatically enrolls eligible private repositories discovered through the GitHub App installation. Give the installation access to **All repositories** to include current and future private repositories owned by the configured account. See [automatic enrollment](docs/repository-eligibility.md#automatic-private-repository-enrollment).

Use `[self-hosted, linux, personal-ci, node]`, replacing `node` with `light`, `express`, `nextjs`, `playwright`, or `monorepo` as needed. Omit architecture labels for portable jobs. Reusable workflows live in `.github/workflows`.

```yaml
name: CI
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
jobs:
  ci:
    uses: swarupcs/self-hosted-ci/.github/workflows/node-ci.yml@REVIEWED_COMMIT_SHA
```

If your central workflow repository is private, enable reusable workflow access in its Actions settings. Projects must declare their pnpm version and provide the selected scripts. Review **all** workflows capable of requesting matching labels; polling filters do not constrain GitHub job assignment.

## Operations

```bash
sudo -u ci-manager self-hosted-ci status
sudo -u ci-manager self-hosted-ci hardware
sudo -u ci-manager self-hosted-ci capacity
sudo -u ci-manager self-hosted-ci repos
sudo -u ci-manager self-hosted-ci jobs
sudo -u ci-manager self-hosted-ci runners
sudo -u ci-manager self-hosted-ci pause
sudo -u ci-manager self-hosted-ci drain
sudo -u ci-manager self-hosted-ci resume
```

Stop the manager before offline `sync`, `cleanup`, or `restore`. `resume` clears provisioning retry counters. `backup --file PATH` writes a consistent SQLite snapshot; the encrypted backup script also includes configuration.

## Implementation status

This is an initial implementation, not a production-certified v1.0 release. Local checks cover policies, resource accounting, fairness, GitHub pagination/polling, API backoff, broker restrictions, crash cleanup and SQLite backup. Live registration, rootless enforcement, reboot recovery, Playwright sandboxing, native image builds and migration require [acceptance testing](docs/validation.md).

The writable runner tree is bounded tmpfs. This enforces a size ceiling without unsupported rootless overlay quotas, but its contents and browser downloads count toward the memory limit. Measure workloads and raise profile memory where necessary.

GitHub-managed caches are supported. Persistent local caches, automatic image promotion, notifications, dashboards, Docker actions/service containers, Windows runners and multi-host scheduling are outside this release. Image upgrades use reviewed digest changes and drain/restart. Keep exactly one manager active per installation/instance.

## Documentation

- [Architecture](docs/architecture.md)
- [Configuration](docs/configuration.md)
- [Security](docs/security.md)
- [ARM64](docs/arm64-support.md)
- [Low-resource mode](docs/low-resource-mode.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Roadmap](docs/roadmap.md)
- [Migration and recovery](docs/migration.md)
- [Production validation](docs/validation.md)

## License

Released under the [MIT License](LICENSE).
