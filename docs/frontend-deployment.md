# Vercel frontend deployment

Select the repository in Vercel and use root directory `apps/web`, framework Next.js, Node.js 24. Enable access to files outside the root directory for the pnpm workspace. The tracked `apps/web/vercel.json` uses `pnpm install --frozen-lockfile` and `pnpm --filter @self-hosted-ci/web build`.

Set the public build-time value `NEXT_PUBLIC_API_URL=https://ci-api.swarupdas.dev`. Attach `ci.swarupdas.dev`, enable HTTPS and add that exact origin to backend `WEB_ORIGINS`. No database URL, GitHub App key, enrollment secret or agent identity belongs in Vercel. Redeploy the frontend if the public API URL changes.

Manual local verification:

```bash
pnpm --filter @self-hosted-ci/web build
pnpm --filter @self-hosted-ci/web start
```

Login must set a Secure HttpOnly API cookie and subsequent requests must include credentials. Verify CSRF rejection, sign-out and SSE through both deployed custom domains. Preview deployment origins are not automatically authorized; use staging configuration or explicit trusted preview origins, never wildcard credentialed CORS. No Vercel account changes or deployments are performed by repository scripts.
