# Workspace structure

`apps/web` is Next.js 16 / React 19. `apps/api` is Express 5. `apps/agent` is the outbound Ubuntu worker. `packages/shared` contains Zod protocol and policy schemas. `packages/database` owns PostgreSQL connections and migrations.

The root package remains `@self-hosted-ci/engine` and exports the existing `src` modules through `dist`. This preserves the CLI, broker, reusable workflows, images and existing test imports. Build the engine before applications: `pnpm build`. Shared packages publish local declarations to `dist`; `pnpm typecheck` builds those packages before checking applications. `pnpm build:engine` is the legacy-only build used by installers.

No Redis, Kubernetes, database server, incoming worker port or web server is required on a worker. The current installer still installs the source workspace dependency graph; reducing artifact footprint is outstanding. Agent runtime does not launch or import the API or dashboard.
