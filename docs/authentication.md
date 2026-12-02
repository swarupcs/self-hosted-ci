# Authentication

Single administrator, no public registration. Initialize once by piping an 11–256 character password to `pnpm --filter @self-hosted-ci/api setup-admin you@example.com`.

`setup-admin` never changes an existing account. To change a forgotten password, pipe the new one (11–256 characters) to `pnpm reset-admin-password you@example.com`; it updates that account, ends all of its sessions and writes an `auth.password.reset` audit event. On Windows PowerShell:

```powershell
$p = Read-Host -AsSecureString "New password"; [System.Net.NetworkCredential]::new("", $p).Password | pnpm reset-admin-password you@example.com; Remove-Variable p
```

## Two-step sign-in

Turn it on in **Settings → Two-step sign-in**: scan the QR code with an authenticator app (or type the key), enter the 6-digit code, then save the 10 recovery codes, which are shown only once. Turning it on signs out every other browser.

- With it on, password sign-in and identity confirmation also need a code from the app or an unused recovery code. Sign-in with GitHub is not affected; it relies on your GitHub account's own two-step settings.
- Codes follow RFC 6238 (SHA-1, 30 seconds, 6 digits) and allow one step of clock drift. Each code and each recovery code is accepted once, enforced by a conditional database update.
- After the password, the browser receives a five-minute single-use challenge, not a session. Five wrong codes end it; code attempts are rate limited and failures are audited as `auth.second_factor.failed`.
- The authenticator secret is sealed with `COMMAND_ENCRYPTION_KEY`; changing that key turns codes off in practice, so keep it stable. Recovery codes are stored as SHA-256 hashes.
- **New recovery codes** and **Turn off** each need a current code or a recovery code.
- Lost the authenticator and every recovery code? With shell and database access, run `pnpm reset-admin-two-step you@example.com`. It turns two-step sign-in off, ends all sessions and writes `auth.two_step.reset` to the audit log. Then sign in with the password and set it up again.

Migration `0001_two_step_sign_in` adds the columns and tables. It only adds, so the previous API keeps working while it is applied.

## Sessions and security

- Passwords use salted scrypt. Sessions are random 32-byte tokens stored as SHA-256 hashes, 12-hour expiry, `HttpOnly`; `Secure` and `__Host-` prefix in production. CSRF tokens are HMAC-bound to the session; mutations require an allowlisted `Origin` and `X-CSRF-Token`.
- Login, re-authentication, OAuth and enrollment are rate limited in PostgreSQL, so limits hold across API replicas. Failed logins are audited without storing the address. Set `trust proxy` correctly (production trusts one proxy hop) so limits use the client address.
- **Recent authentication**: revoking or decommissioning servers, rotating agent credentials, forced cutovers, agent upgrades, terminating runners, revoking all sessions and bulk trust changes require a sign-in within `RECENT_AUTH_SECONDS` (default 600). The dashboard prompts for the password and retries automatically.
- **Optional GitHub OAuth** uses a separate GitHub OAuth App (never the GitHub App key). Set `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, `API_URL`, `APP_URL` and `ADMIN_GITHUB_IDS` (comma-separated **numeric** account IDs: `curl https://api.github.com/users/<login>` → `id`). Callback URL: `https://<api>/api/v1/auth/github/callback`. The flow uses PKCE and a browser-bound state cookie; only allowlisted IDs are accepted and the account is linked to the existing administrator.
- **CORS** is an explicit allowlist (`WEB_ORIGINS`); credentialed wildcard CORS is never used. Frontend and API on sibling subdomains (`ci.example.com`, `ci-api.example.com`) work with `COOKIE_SAME_SITE=lax`.
- **Vercel previews**: preview origins are not in `WEB_ORIGINS`, so they cannot call the production API. Point previews at a separate non-production API if needed.
- Agent credentials authenticate only `/api/v1/agent/*` and can never reach administrator routes.

## Passkey sign-in

Apply migration `0011_passkeys` and deploy the API and dashboard together. Set `PASSKEYS_ENABLED=true` and use the exact public HTTPS dashboard origin as `APP_URL`. Include that origin in `WEB_ORIGINS`. Use the documented cookie setup for your API and dashboard domains so the browser can return the Secure challenge cookie to the API.

In **Settings → Account & sessions → Passkeys**, add a device after confirming your identity. The browser registers a discoverable credential with local verification, such as a PIN or biometric. The sign-in page then accepts registered passkeys. Registration and login verify the configured origin, relying party, and single-use challenge. Existing password sign-in, authenticator/recovery codes, and password confirmation remain available. Removing a passkey blocks new sign-ins with that credential. Revoke existing sessions separately if a device is lost. Changing the dashboard hostname can require new passkeys.

An administrator with a registered passkey can also use **Confirm with passkey** when a sensitive operation requests recent authentication. The challenge is single-use and bound to the existing session and account. The browser requires user verification.
