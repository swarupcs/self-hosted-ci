import { z } from "zod";
const optionalUrl = z
  .string()
  .url()
  .optional()
  .or(z.literal("").transform(() => undefined));
export const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().min(1),
  COMMAND_ENCRYPTION_KEY: z.string().regex(/^[a-f0-9]{64}$/i),
  WEB_ORIGINS: z.string().min(1),
  COOKIE_SAME_SITE: z.enum(["lax", "none"]).default("lax"),
  /** Heartbeats older than this mark a worker offline and stop new provisioning. */
  AGENT_OFFLINE_THRESHOLD_SECONDS: z.coerce
    .number()
    .int()
    .min(15)
    .max(3600)
    .default(45),
  /** Sensitive operations require a password or GitHub sign-in within this window. */
  RECENT_AUTH_SECONDS: z.coerce.number().int().min(60).max(86400).default(600),
  APP_URL: optionalUrl,
  API_URL: optionalUrl,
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
