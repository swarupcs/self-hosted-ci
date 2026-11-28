# Authentication

Single administrator, no public registration. Initialize once by piping an 11–256 character password to `pnpm --filter @self-hosted-ci/api setup-admin you@example.com`.

`setup-admin` never changes an existing account. To change a forgotten password, pipe the new one (11–256 characters) to `pnpm reset-admin-password you@example.com`; it updates that account, ends all of its sessions and writes an `auth.password.reset` audit event. On Windows PowerShell:

```powershell
$p = Read-Host -AsSecureString "New password"; [System.Net.NetworkCredential]::new("", $p).Password | pnpm reset-admin-password you@example.com; Remove-Variable p
```

- Passwords use salted scrypt. Sessions are random 32-byte tokens stored as SHA-256 hashes, 12-hour expiry, `HttpOnly`; `Secure` and `__Host-` prefix in production. CSRF tokens are HMAC-bound to the session; mutations require an allowlisted `Origin` and `X-CSRF-Token`.
- Login, re-authentication, OAuth and enrollment are rate limited in PostgreSQL, so limits hold across API replicas. Failed logins are audited without storing the address. Set `trust proxy` correctly (production trusts one proxy hop) so limits use the client address.
- **Recent authentication**: revoking or decommissioning servers, rotating agent credentials, forced cutovers, agent upgrades, terminating runners, revoking all sessions and bulk trust changes require a sign-in within `RECENT_AUTH_SECONDS` (default 600). The dashboard prompts for the password and retries automatically.
- **Optional GitHub OAuth** uses a separate GitHub OAuth App (never the GitHub App key). Set `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, `API_URL`, `APP_URL` and `ADMIN_GITHUB_IDS` (comma-separated **numeric** account IDs: `curl https://api.github.com/users/<login>` → `id`). Callback URL: `https://<api>/api/v1/auth/github/callback`. The flow uses PKCE and a browser-bound state cookie; only allowlisted IDs are accepted and the account is linked to the existing administrator.
- **CORS** is an explicit allowlist (`WEB_ORIGINS`); credentialed wildcard CORS is never used. Frontend and API on sibling subdomains (`ci.example.com`, `ci-api.example.com`) work with `COOKIE_SAME_SITE=lax`.
- **Vercel previews**: preview origins are not in `WEB_ORIGINS`, so they cannot call the production API. Point previews at a separate non-production API if needed.
- Agent credentials authenticate only `/api/v1/agent/*` and can never reach administrator routes.
