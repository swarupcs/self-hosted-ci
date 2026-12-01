import { z } from "zod";
const optionalUrl = z
  .string()
  .url()
  .optional()
  .or(z.literal("").transform(() => undefined));
/**
 * A 32-byte key as 64 hex characters (`openssl rand -hex 32`). Surrounding whitespace and one
 * pair of matching quotes, common when pasting into deployment dashboards, are ignored. Errors
 * describe the value's shape only, never the value itself.
 */
export const hexKey = z.preprocess(
  (value) =>
    typeof value === "string"
      ? value.trim().replace(/^(["'])(.*)\1$/s, "$2")
      : value,
  z
    .string({ error: "is required: generate one with `openssl rand -hex 32`" })
    .superRefine((key, ctx) => {
      if (/^[a-f0-9]{64}$/i.test(key)) return;
      const problems = [`got ${key.length} characters`];
      if (/[^a-f0-9]/i.test(key)) problems.push("contains non-hex characters");
      if (/\s/.test(key)) problems.push("contains whitespace");
      if (/["']/.test(key)) problems.push("contains quotes");
      ctx.addIssue({
        code: "custom",
        message: `must be exactly 64 hex characters (openssl rand -hex 32); ${problems.join(", ")}`,
      });
    }),
);
export const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().min(1),
  /**
   * Apply pending migrations before serving requests. Off by default; the manual
   * `migrate.js` step stays available either way.
   */
  AUTO_MIGRATE: z.preprocess(
    (v) => (typeof v === "string" ? v.trim().toLowerCase() : v),
    z
      .union([z.boolean(), z.enum(["", "true", "false", "1", "0"])], {
        error: "must be true or false",
      })
      .optional()
      .transform((v) => v === true || v === "true" || v === "1"),
  ),
  /** Schema-owning role for AUTO_MIGRATE; DATABASE_URL is used when unset. */
  MIGRATION_DATABASE_URL: z.string().min(1).optional(),
  COMMAND_ENCRYPTION_KEY: hexKey,
  WEB_ORIGINS: z.string().min(1),
  COOKIE_SAME_SITE: z.enum(["lax", "none"]).default("lax"),
  /** Heartbeats older than this mark a worker offline and stop new provisioning. */
  AGENT_OFFLINE_THRESHOLD_SECONDS: z.coerce
    .number()
    .int()
    .min(15)
    .max(3600)
    .default(45),
  AGENT_HOST_RESOURCE_INTERVAL_SECONDS: z.coerce
    .number()
    .int()
    .min(10)
    .max(60)
    .default(15),
  /** Sensitive operations require a password or GitHub sign-in within this window. */
  RECENT_AUTH_SECONDS: z.coerce.number().int().min(60).max(86400).default(600),
  SCHEDULER_APPROVALS_REQUIRED: z
    .union([z.boolean(), z.enum(["true", "false"])])
    .default(false)
    .transform((value) => value === true || value === "true"),
  EVENT_DRIVEN_QUEUE: z
    .union([z.boolean(), z.enum(["true", "false"])])
    .default("true")
    .transform((value) => value === true || value === "true"),
  AGENT_COMMAND_WAIT_SECONDS: z.coerce
    .number()
    .int()
    .min(0)
    .max(10)
    .default(10),
  QUEUE_RECONCILE_SECONDS: z.coerce.number().int().min(5).max(30).default(5),
  GITHUB_ACTIVE_POLL_SECONDS: z.coerce
    .number()
    .int()
    .min(15)
    .max(300)
    .default(30),
  GITHUB_IDLE_POLL_SECONDS: z.coerce
    .number()
    .int()
    .min(30)
    .max(3600)
    .default(300),
  GITHUB_HINT_BATCH_SIZE: z.coerce.number().int().min(1).max(24).default(8),
  GITHUB_RATE_LIMIT_RESERVE: z.coerce
    .number()
    .int()
    .min(100)
    .max(1000)
    .default(100),
  WORKFLOW_PREFLIGHT_REPOS: z
    .string()
    .regex(/^\d{1,18}(,\d{1,18})*$/)
    .optional(),
  CI_AUTOSCALE: z.string().max(8000).optional(),
  CI_LINODE_INSTANCES: z.string().max(2000).optional(),
  CI_LINODE_RETIRE_IDLE_MINUTES: z.coerce
    .number()
    .int()
    .min(30)
    .max(10080)
    .optional(),
  CI_LINODE_ENROLLMENT_SSH: z.string().max(4096).optional(),
  CI_LINODE_DEMAND: z.string().max(4096).optional(),
  CI_LINODE_PROVISION: z.string().max(4096).optional(),
  CI_LINODE_PROVISION_TOKEN: z.string().min(1).max(512).optional(),
  CI_LINODE_TOKEN: z.string().min(1).max(512).optional(),
  VERCEL_PREVIEW_TOKEN: z.string().min(1).max(1000).optional(),
  CI_PREVIEW: z.string().max(12000).optional(),
  CI_OWNER_ALERTS: z.string().max(16000).optional(),
  BLOCKED_CHECKS_REPOS: z
    .string()
    .regex(/^\d{1,18}(,\d{1,18})*$/)
    .optional(),
  RELEASE_REGISTRY_REPOS: z
    .string()
    .regex(/^\d{1,18}(,\d{1,18})*$/)
    .optional(),
  RELEASE_REGISTRY_ORIGIN: optionalUrl,
  RELEASE_REGISTRY_NAMESPACE: z
    .string()
    .max(120)
    .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/)
    .optional(),
  RELEASE_REGISTRY_AUTHORIZATION: z
    .string()
    .max(4096)
    .regex(/^(?:Basic|Bearer) [A-Za-z0-9._~+/=-]+$/)
    .optional(),
  RELEASE_PUBLISH_REPOS: z
    .string()
    .regex(/^\d{1,18}(,\d{1,18})*$/)
    .optional(),
  RELEASE_FINALIZE_REPOS: z
    .string()
    .regex(/^\d{1,18}(,\d{1,18})*$/)
    .optional(),
  RELEASE_ATTESTATION_PUBLIC_KEY_FILE: z.string().startsWith("/").optional(),
  BUILD_PROVENANCE_REPOS: z
    .string()
    .regex(/^\d{1,18}(,\d{1,18})*$/)
    .optional(),
  CI_AUTO_AI_REPOS: z
    .string()
    .regex(/^\d{1,18}(,\d{1,18})*$/)
    .optional(),
  CI_AUTO_RERUN_REPOS: z
    .string()
    .regex(/^\d{1,18}(,\d{1,18})*$/)
    .optional(),
  CI_OBSERVATION_REPOS: z
    .string()
    .regex(/^\d{1,18}(,\d{1,18})*$/)
    .optional(),
  REVIEWED_WORKFLOW_CATALOG_SHA: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  BUILD_CACHE_DIRECTORY: z.string().startsWith("/").optional(),
  BUILD_CACHE_TOKEN_KEY: z
    .string()
    .regex(/^[a-f\d]{64}$/i)
    .optional(),
  BUILD_CACHE_QUOTA_MB: z.coerce
    .number()
    .int()
    .min(16)
    .max(65_536)
    .default(4096),
  BUILD_CACHE_ARTIFACT_MB: z.coerce.number().int().min(1).max(256).default(64),
  PASSKEYS_ENABLED: z
    .union([z.boolean(), z.enum(["true", "false"])])
    .default(false)
    .transform((v) => v === true || v === "true"),
  APP_URL: optionalUrl,
  WORKER_BOOTSTRAP_COMMIT: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  WORKER_BOOTSTRAP_SHA256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  API_URL: optionalUrl,
  WORKER_RELEASE_PUBLIC_KEY_FILE: z.string().startsWith("/").optional(),
  WORKER_RELEASE_APPROVAL_FILE: z.string().startsWith("/").optional(),
  WORKER_ARTIFACT_DIRECTORY: z.string().startsWith("/").optional(),
  GITHUB_OAUTH_CLIENT_ID: z.string().max(100).optional(),
  GITHUB_OAUTH_CLIENT_SECRET: z.string().max(200).optional(),
  /** Immutable numeric GitHub account IDs allowed to sign in with GitHub. */
  ADMIN_GITHUB_IDS: z
    .string()
    .regex(/^\s*(\d+\s*(,\s*\d+\s*)*)?$/)
    .optional(),
});
export type Environment = z.infer<typeof envSchema>;
export function oauthConfigured(env: Partial<Environment>) {
  return !!(
    env.GITHUB_OAUTH_CLIENT_ID &&
    env.GITHUB_OAUTH_CLIENT_SECRET &&
    env.ADMIN_GITHUB_IDS?.trim() &&
    env.API_URL &&
    env.APP_URL
  );
}
