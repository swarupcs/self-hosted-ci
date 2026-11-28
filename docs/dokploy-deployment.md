# Backend deployment through Dokploy (Nixpacks) + Vercel Frontend

The backend API (`@self-hosted-ci/api`) is configured to deploy on **Dokploy** using **Nixpacks** via the root [`nixpacks.toml`](../nixpacks.toml), while the frontend (`@self-hosted-ci/web`) is deployed on **Vercel** (see [Vercel frontend deployment](frontend-deployment.md)).

> **Note:** [`apps/api/Dockerfile`](../apps/api/Dockerfile) remains in the repository if you ever switch to a Docker build, but the default Dokploy setup below uses **Nixpacks**.

---

## 1. Prerequisites

1. **PostgreSQL 16, 17, or 18** running in Dokploy (or on a private network reachable by Dokploy).
   - Prepare the `ci` database and the two roles (`ci_migrator` and `ci_app`) as documented in [PostgreSQL setup](postgresql-setup.md).
2. **Domains**:
   - Backend API: e.g. `https://ci-api.example.com`
   - Frontend (Vercel): e.g. `https://ci.example.com`
3. **Secrets & Config files** on the Dokploy host (or mounted via Dokploy **Mounts**):
   - GitHub App private key PEM (`/run/secrets/github-app.pem`)
   - Reviewed non-secret YAML config (`/run/secrets/ci-config.yaml`) based on [`config/config.example.yaml`](../config/config.example.yaml)

---

## 2. Create the Dokploy Application (Nixpacks)

In the Dokploy dashboard:

1. Create a new **Application** inside your project (e.g. `self-hosted-ci-api`).
2. **Source / Provider**:
   - Connect your Git repository.
   - **Build Path / Root Directory**: `/` (repository root — required so Nixpacks sees `pnpm-workspace.yaml`, `nixpacks.toml`, `src/`, `packages/`, and `apps/api/`).
3. **Build Type**:
   - Select **Nixpacks**.
   - Nixpacks automatically reads [`nixpacks.toml`](../nixpacks.toml) from the repository root:
     - **Setup**: installs `nodejs_24`, `pnpm`, `python3`, `gnumake`, `gcc`, and `postgresql` (`pg_dump` / `pg_restore` for backups).
     - **Install**: `pnpm install --frozen-lockfile`
     - **Build**: `pnpm build:engine`, `pnpm build:packages`, `pnpm --filter @self-hosted-ci/api build`
     - **Start**: `node apps/api/dist/index.js`
4. **Network / Port**:
   - Container / Target Port: **`4000`**

---

## 3. Environment Variables in Dokploy

Add the following environment variables in **Dokploy → Application → Environment**:

```env
NODE_ENV=production
PORT=4000
DATABASE_URL=postgresql://ci_app:PASSWORD@INTERNAL_DB_HOST:5432/ci
COMMAND_ENCRYPTION_KEY=<64-hex-character-key>
WEB_ORIGINS=https://ci.example.com
COOKIE_SAME_SITE=lax
APP_URL=https://ci.example.com
API_URL=https://ci-api.example.com
AGENT_OFFLINE_THRESHOLD_SECONDS=45
RECENT_AUTH_SECONDS=600

# GitHub App (control plane only)
GITHUB_APP_ID=<your-github-app-id>
GITHUB_PRIVATE_KEY_PATH=/run/secrets/github-app.pem
CONFIG_PATH=/run/secrets/ci-config.yaml
```

Generate `COMMAND_ENCRYPTION_KEY` (32 random bytes as 64 hex characters):

```bash
openssl rand -hex 32
```

> **Cookie `SameSite` note for Vercel:**
>
> - If your Vercel frontend and Dokploy backend share the same apex domain (e.g. `ci.example.com` and `ci-api.example.com`), keep `COOKIE_SAME_SITE=lax`.
> - If your Vercel frontend is on a different domain (e.g. `*.vercel.app` while the API is on `ci-api.example.com`), set `COOKIE_SAME_SITE=none`.
> - Include every exact frontend origin in `WEB_ORIGINS` (comma-separated, no trailing slashes).

### Optional Environment Variables

- **GitHub OAuth sign-in**:
  ```env
  GITHUB_OAUTH_CLIENT_ID=<oauth-client-id>
  GITHUB_OAUTH_CLIENT_SECRET=<oauth-client-secret>
  ADMIN_GITHUB_IDS=<comma-separated-numeric-github-user-ids>
  ```
- **Backups** (if enabled, mount a persistent volume at `/var/lib/self-hosted-ci-backups`):
  ```env
  BACKUP_DIRECTORY=/var/lib/self-hosted-ci-backups
  BACKUP_ENCRYPTION_KEY=<64-hex-character-key>
  BACKUP_RETENTION_COUNT=14
  ```
- **Signed runner policy delivery**:
  ```env
  POLICY_SIGNING_PRIVATE_KEY_PATH=/run/secrets/policy-signing.pem
  ```

> **Important:** Set `MIGRATION_DATABASE_URL` on the running API service only together with `AUTO_MIGRATE=true` (below). The API then uses it once at startup and removes it from its own environment.

### Optional: automatic migrations on deploy

```env
AUTO_MIGRATE=true
```

Each start applies pending migrations before the API serves requests: in one transaction, under the migration lock, so several containers starting together are safe. A failed migration leaves the schema unchanged and stops startup with `Automatic migration failed`; Dokploy then keeps or rolls back to the previous version. Set `MIGRATION_DATABASE_URL` for a separate schema-owning role, or leave it unset when the application role owns the schema. Migrations then run without the manual backup step, so keep scheduled backups.

---

## 4. Volume & Secret Mounts in Dokploy

In **Dokploy → Application → Advanced → Volumes / Mounts**:

1. **GitHub App PEM** (File Mount or Bind Mount, read-only):
   - Host path: `/root/secrets/github-app.pem` (mode `0400` or `0600`)
   - Mount path: `/run/secrets/github-app.pem`
2. **CI Config YAML** (File Mount or Bind Mount, read-only):
   - Host path: `/root/secrets/ci-config.yaml`
   - Mount path: `/run/secrets/ci-config.yaml`
   - Ensure `github.owner`, `github.installation_id`, and `instance.name` match your GitHub App.
3. **Backups Volume** (optional, if `BACKUP_DIRECTORY` is set):
   - Mount path: `/var/lib/self-hosted-ci-backups`

Do **not** mount `/var/run/docker.sock` or any worker runtime directories into the API container.

---

## 5. Domain, HTTPS, and SSE Proxy Settings

In **Dokploy → Application → Domains**:

1. Add domain `ci-api.example.com` pointing to port `4000` with **HTTPS / Let's Encrypt** enabled.
2. **Health checks**:
   - Liveness: `/health/live`
   - Readiness: `/health/ready` (returns `503 {"reason":"schema"}` until migrations are applied)
3. **SSE (`/api/v1/events`) & Traefik / Reverse Proxy**:
   - Ensure proxy buffering is disabled and idle timeouts are above **60 seconds** (the API sets `keepAliveTimeout = 65000` ms and `headersTimeout = 66000` ms).
   - Start with **1 replica** for the API service.

---

## 6. Deploy, Migrate Database, and Initialize Admin

### Step 1: Trigger Initial Build & Deploy in Dokploy

Click **Deploy** in Dokploy so Nixpacks builds the workspace and starts the API container. Connect the API service to the same Docker network as your Dokploy PostgreSQL service if needed.

### Step 2: Run Database Migrations

Skip this step when `AUTO_MIGRATE=true`; check the startup log for `Applied … migration(s) before startup` instead. Otherwise open the **Dokploy Terminal** (or `docker exec` into the running API container on the server) and run with the `ci_migrator` role:

```bash
MIGRATION_DATABASE_URL='postgresql://ci_migrator:PASSWORD@INTERNAL_DB_HOST:5432/ci' \
  NODE_ENV=production \
  node packages/database/dist/migrate.js
```

Verify there is no schema drift:

```bash
MIGRATION_DATABASE_URL='postgresql://ci_migrator:PASSWORD@INTERNAL_DB_HOST:5432/ci' \
  pnpm db:drift
```

Once migrations succeed, `/health/ready` will start returning `200`.

### Step 3: Initialize the Administrator Account (Once)

From the same container shell (using `DATABASE_URL` already set in the container, or passing it interactively):

```bash
pnpm --filter @self-hosted-ci/api setup-admin admin@example.com
```

Enter the admin password when prompted via stdin.

---

## 7. Deploy the Frontend on Vercel

1. In **Vercel**, import the same Git repository.
2. Configure **Project Settings**:
   - **Root Directory**: `apps/web`
   - **Framework Preset**: `Next.js`
   - **Node.js Version**: `24.x`
   - **Include files outside the root directory**: Enabled (required for the pnpm monorepo workspace; [`apps/web/vercel.json`](../apps/web/vercel.json) runs `pnpm install --frozen-lockfile` and `pnpm --filter @self-hosted-ci/web build`).
3. **Environment Variables** in Vercel:
   ```env
   NEXT_PUBLIC_API_URL=https://ci-api.example.com
   ```
   Do **not** put `DATABASE_URL`, `COMMAND_ENCRYPTION_KEY`, or GitHub App keys in Vercel.
4. **Domain**:
   - Attach `ci.example.com` with HTTPS enabled.
   - Verify `https://ci.example.com` is listed in `WEB_ORIGINS` on the Dokploy backend.
5. **Deploy** on Vercel and verify:
   - Sign in with the admin account created in Step 3.
   - Confirm `/api/v1/events` SSE stream connects and session cookies persist across reloads.

---

## 8. Redeploy / Upgrade Checklist

For every future backend release:

1. **Back up** PostgreSQL (see [backup and restore](backup-restore.md)).
2. **Deploy** the new commit in Dokploy (Nixpacks rebuilds `@self-hosted-ci/api` and `@self-hosted-ci/database`).
3. **Migrate** if schema changed (automatic with `AUTO_MIGRATE=true`):
   ```bash
   MIGRATION_DATABASE_URL='postgresql://ci_migrator:PASSWORD@INTERNAL_DB_HOST:5432/ci' \
     NODE_ENV=production \
     node packages/database/dist/migrate.js
   ```
4. **Verify** `/health/ready` returns `200`.
