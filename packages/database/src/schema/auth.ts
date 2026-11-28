import {
  check,
  index,
  integer,
  pgTable,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, fkey, int8, oneOf, tz } from "./columns.js";

export const sessionMethods = ["password", "github"] as const;

export const users = pgTable("users", {
  id: uuid("id").primaryKey(),
  email: text("email").notNull().unique("users_email_key"),
  passwordHash: text("password_hash").notNull(),
  createdAt: createdAt(),
  githubId: int8("github_id").unique("users_github_id_key"),
});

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
