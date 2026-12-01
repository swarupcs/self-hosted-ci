import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, fkey, int8, oneOf, tz } from "./columns.js";

export const sessionMethods = ["password", "github", "passkey"] as const;

export const users = pgTable("users", {
  id: uuid("id").primaryKey(),
  email: text("email").notNull().unique("users_email_key"),
  passwordHash: text("password_hash").notNull(),
  createdAt: createdAt(),
  githubId: int8("github_id").unique("users_github_id_key"),
  /** Two-step sign-in: authenticator secrets are AES-GCM sealed with COMMAND_ENCRYPTION_KEY. */
  totpSecret: text("totp_secret"),
  totpPendingSecret: text("totp_pending_secret"),
  totpEnabledAt: tz("totp_enabled_at"),
  /** Highest accepted time step; a code is never accepted twice. */
  totpLastStep: int8("totp_last_step"),
});

/** One-time recovery codes for two-step sign-in, stored only as SHA-256 hashes. */
export const recoveryCodes = pgTable(
  "recovery_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    userId: uuid("user_id").notNull(),
    createdAt: createdAt(),
    usedAt: tz("used_at"),
  },
  (t) => [
    fkey(t.userId, users.id).onDelete("cascade"),
    index("recovery_codes_user").on(t.userId),
  ],
);

/** A password accepted but awaiting the second factor. Tokens are stored only as hashes. */
export const signInChallenges = pgTable(
  "sign_in_challenges",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: uuid("user_id").notNull(),
    expiresAt: tz("expires_at").notNull(),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [
    fkey(t.userId, users.id).onDelete("cascade"),
    index("sign_in_challenges_expiration").on(t.expiresAt),
  ],
);

/** Session tokens and CSRF secrets are stored only as SHA-256 hashes. */
export const sessions = pgTable(
  "sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: uuid("user_id").notNull(),
    csrfHash: text("csrf_hash").notNull(),
    expiresAt: tz("expires_at").notNull(),
    authenticatedAt: tz("authenticated_at").notNull().defaultNow(),
    method: text("method", { enum: sessionMethods })
      .notNull()
      .default("password"),
  },
  (t) => [
    fkey(t.userId, users.id).onDelete("cascade"),
    index("sessions_expiration").on(t.expiresAt),
    check("sessions_method_check", oneOf(t.method, sessionMethods)),
  ],
);

/** WebAuthn public keys. Platform credentials never expose the user's private key. */
export const passkeys = pgTable(
  "passkeys",
  {
    id: text("id").primaryKey(),
    userId: uuid("user_id").notNull(),
    name: text("name").notNull(),
    publicKey: text("public_key").notNull(),
    counter: int8("counter").notNull(),
    createdAt: createdAt(),
    usedAt: tz("used_at"),
  },
  (t) => [
    fkey(t.userId, users.id).onDelete("cascade"),
    index("passkeys_user").on(t.userId),
  ],
);

export const passkeyChallenges = pgTable(
  "passkey_challenges",
  {
    binding: text("binding").primaryKey(),
    challenge: text("challenge").notNull(),
    expiresAt: tz("expires_at").notNull(),
  },
  (t) => [index("passkey_challenges_expiration").on(t.expiresAt)],
);

/** Browser-bound OAuth state; the PKCE verifier never leaves the API. */
export const oauthStates = pgTable("oauth_states", {
  stateHash: text("state_hash").primaryKey(),
  verifier: text("verifier").notNull(),
  expiresAt: tz("expires_at").notNull(),
});

/** Rate limits shared by every API replica. Keys are hashes, never raw addresses. */
export const authenticationLimits = pgTable(
  "authentication_limits",
  {
    key: text("key").primaryKey(),
    attempts: integer("attempts").notNull(),
    resetAt: tz("reset_at").notNull(),
  },
  (t) => [index("authentication_limit_retention").on(t.resetAt)],
);

/** Operators have separate identities and tokens to preserve isolation during an API rollback. */
export const operatorAccounts = pgTable("operator_accounts", {
  id: uuid("id").primaryKey(),
  githubId: int8("github_id")
    .notNull()
    .unique("operator_accounts_github_id_key"),
  repositories: text("repositories").array().notNull(),
  canRetry: boolean("can_retry").notNull().default(false),
  enabled: boolean("enabled").notNull().default(true),
});

export const operatorSessions = pgTable(
  "operator_sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    operatorId: uuid("operator_id").notNull(),
    expiresAt: tz("expires_at").notNull(),
  },
  (t) => [
    fkey(t.operatorId, operatorAccounts.id).onDelete("cascade"),
    index("operator_sessions_expiration").on(t.expiresAt),
  ],
);
