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
WEB_ORIGINS=https://ci.swarupdas.dev
COOKIE_SAME_SITE=lax
GITHUB_APP_ID=<your app ID>
GITHUB_PRIVATE_KEY_PATH=/run/secrets/github-app.pem
CONFIG_PATH=/run/secrets/ci-config.yaml
```

Mount the GitHub PEM read-only with mode 0400 or 0600 and ownership readable by the container `node` user. Mount a reviewed non-secret YAML based on `config/config.example.yaml`; owner, installation ID and instance label must match your App. Repository trust is controlled in PostgreSQL; the central scheduler does not use YAML repository trust for admission. Do not mount worker runtime directories or any Docker socket.

Before first startup run `pnpm db:migrate` in a one-off container with `MIGRATION_DATABASE_URL` supplied as the migration role. Initialize the admin via stdin:

```bash
docker run --rm -i --env DATABASE_URL self-hosted-ci-api:reviewed \
  pnpm --filter @self-hosted-ci/api setup-admin admin@example.com
```

Connect this container to the private database network if necessary. Feed the password from a protected interactive pipe as described in local-development.md. Do not bake secrets into builds. Migrations are explicit and not automatically run by every replica.

Configure HTTPS at `ci-api.swarupdas.dev`. Liveness is `/health/live`, readiness `/health/ready`. Allow long-lived `/api/v1/events` connections, disable proxy buffering and set an idle timeout above 60 seconds. Limit ingress body size; the API already limits JSON to 512 KB. Start with one API replica; scheduler leadership supports contention, but replicated auth throttling needs edge enforcement. Persist the encryption key across redeployments and keep it with encrypted backups. Changing workers must not redeploy or move this backend.
