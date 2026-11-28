# Backend deployment through Dokploy

Deployment is manual. Build from repository root with Dockerfile `apps/api/Dockerfile`, container port **4000**. The runtime is Node.js 24, runs as `node`, has no Docker socket, systemd access, host users or firewall permissions, and stores durable state in external PostgreSQL.

```bash
docker build -f apps/api/Dockerfile -t self-hosted-ci-api:reviewed .
```

Configure protected environment values in Dokploy:

```text
NODE_ENV=production
PORT=4000
DATABASE_URL=postgresql://ci_app:PASSWORD@INTERNAL_DB:5432/ci
COMMAND_ENCRYPTION_KEY=<32 random bytes encoded as 64 hex characters>
WEB_ORIGINS=https://ci.example.com
COOKIE_SAME_SITE=lax
GITHUB_APP_ID=<your app ID>
GITHUB_PRIVATE_KEY_PATH=/run/secrets/github-app.pem
CONFIG_PATH=/run/secrets/ci-config.yaml
```

Mount the GitHub PEM read-only with mode 0400 or 0600 and ownership readable by the container `node` user. Mount a reviewed non-secret YAML based on `config/config.example.yaml`; owner, installation ID and instance label must match your App. Repository trust is controlled in PostgreSQL; the central scheduler does not use YAML repository trust for admission. Do not mount worker runtime directories or any Docker socket.

## Database migrations

Prepare the database and roles first ([PostgreSQL setup](postgresql-setup.md)). Migrations are explicit: the API never migrates, and `/health/ready` reports `503 {"reason":"schema"}` until the database matches the image, so a release that skipped this step receives no traffic.

Run the migration as a one-off container from the **same image** you are about to deploy, on the database network, with the migration role. Read the URL from a protected file so it never enters shell history:

```bash
docker run --rm --network <dokploy-db-network> \
  -e NODE_ENV=production \
  -e MIGRATION_DATABASE_URL="$(cat /root/secrets/ci-migration-url)" \
  self-hosted-ci-api:reviewed node packages/database/dist/migrate.js
docker run --rm --network <dokploy-db-network> \
  -e MIGRATION_DATABASE_URL="$(cat /root/secrets/ci-migration-url)" \
  self-hosted-ci-api:reviewed pnpm db:drift
```

In Dokploy you can run the same command as a one-off task or as the service's pre-deploy command. Do not set `MIGRATION_DATABASE_URL` on the long-running API service. Concurrent runs are safe because they serialize on an advisory lock. A failed run rolls back completely and the previous release keeps serving. Fix the cause, then run it again.

Every redeploy follows the same order: back up → migrate with the new image → deploy the new image. Default privileges grant the application role access to new tables, so no manual SQL is needed.

Initialize the administrator once, via stdin:

```bash
docker run --rm -i --network <dokploy-db-network> --env DATABASE_URL self-hosted-ci-api:reviewed \
  pnpm --filter @self-hosted-ci/api setup-admin admin@example.com
```

Feed the password from a protected interactive pipe as described in local-development.md. Do not bake secrets into builds.

Configure HTTPS at `ci-api.example.com`. Liveness is `/health/live`, readiness `/health/ready`. Allow long-lived `/api/v1/events` connections, disable proxy buffering and set an idle timeout above 60 seconds. Limit ingress body size; the API already limits JSON to 512 KB. Start with one API replica; scheduler leadership supports contention, but replicated auth throttling needs edge enforcement. Persist the encryption key across redeployments and keep it with encrypted backups. Changing workers must not redeploy or move this backend.
