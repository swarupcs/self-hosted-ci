# Local distributed development

Requires Node.js 24 and pnpm 10.28.1. Existing CLI development still uses `pnpm dev`.

```bash
pnpm install --frozen-lockfile
pnpm build:engine
pnpm build:packages
```

## Running each service

The API scripts, `setup-admin`, `reset-admin-password` and `db:migrate:local` load only `apps/api/.env` (gitignored); no other env file is read. Variables already set in the shell take priority over the file. These scripts act on whichever database `DATABASE_URL` names, so keep it pointed at a development database: `pnpm db:up` provides a disposable one at `postgresql://postgres@127.0.0.1:55439/ci_dev`. Never point it at production while `GITHUB_APP_ID` is set, or a second scheduler runs against the same data.

| Script                                  | What it starts                                                    |
| --------------------------------------- | ----------------------------------------------------------------- |
| `pnpm db:up` / `pnpm db:down`           | Disposable PostgreSQL 18 container on `127.0.0.1:55439`           |
| `pnpm db:migrate:local`                 | Migrations using `apps/api/.env`                                  |
| `pnpm setup-admin <email>`              | First administrator (password on stdin)                           |
| `pnpm reset-admin-password <email>`     | New password for an existing account (stdin); ends its sessions   |
| `pnpm dev:api` / `pnpm start:api`       | Control-plane API on :4000 (watch / built `dist`)                 |
| `pnpm dev:web` / `pnpm start:web`       | Dashboard on :3000 (`start` needs `pnpm build`)                   |
| `pnpm agent:enroll`                     | Enrolls a local worker using `apps/agent/.local/enrollment-token` |
| `pnpm dev:agent` / `pnpm start:agent`   | Worker agent with state in `apps/agent/.local/`                   |
| `pnpm dev:engine` / `pnpm start:engine` | Single-host engine (`config/` + GitHub App)                       |

Run each in its own terminal. `start:*` scripts need `pnpm build` first.

Provision a disposable local PostgreSQL instance only if desired (`pnpm db:up` does this for you):

```bash
docker run -d --name self-hosted-ci-dev-postgres \
  -p 127.0.0.1:55439:5432 \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=ci_test postgres:18-alpine
export DATABASE_URL=postgresql://postgres@127.0.0.1:55439/ci_test
pnpm db:migrate
export COMMAND_ENCRYPTION_KEY="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
export WEB_ORIGINS=http://localhost:3000
```

The trust-authenticated database above is for disposable local testing and binds only loopback. Use password authentication and an internal network for deployment. On PowerShell use `$env:NAME='value'` instead of `export NAME=value`. Generate the encryption key once and store it in protected deployment secrets; retain it with encrypted backups.

Initialize the only administrator without passing the password in process arguments:

```bash
read -rsp 'New administrator password (11+ characters): ' CI_ADMIN_PASSWORD; echo
printf '%s' "$CI_ADMIN_PASSWORD" | pnpm --filter @self-hosted-ci/api setup-admin admin@example.com
unset CI_ADMIN_PASSWORD
pnpm dev:api
# In a second terminal:
pnpm dev:web
```

For development the API is `http://localhost:4000`, web `http://localhost:3000`. The API runs without GitHub credentials for UI/enrollment development; GitHub-dependent actions return 503. Configure `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY_PATH` and `CONFIG_PATH` to enable GitHub integration. Never use production credentials for tests.

```bash
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
export TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55439/ci_test
pnpm test:postgres
pnpm --filter @self-hosted-ci/web exec playwright install chromium
pnpm test:e2e
pnpm build
```

Database workflow (see [database](database.md)):

```bash
pnpm db:check                      # offline: model == latest Drizzle snapshot
pnpm db:generate --name my_change  # after editing packages/database/src/schema
pnpm db:migrate                    # MIGRATION_DATABASE_URL, falls back to DATABASE_URL locally
pnpm db:drift                      # live schema vs migrations (rolled back)
pnpm db:studio                     # http://127.0.0.1:4983, local databases only
```

PostgreSQL and browser tests create random schemas and drop only those schemas. `TEST_DATABASE_URL` is explicitly opt-in; use a disposable database, not production. Browser testing uses web port 3015 and API port 4015. Linux-only tests remain skipped on Windows. Browser tests use the real Express API and PostgreSQL with synthetic records; they do not register GitHub runners.
