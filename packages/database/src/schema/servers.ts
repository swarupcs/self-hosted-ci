import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, fkey, identity, oneOf, tz, updatedAt } from "./columns.js";

type Json = Record<string, unknown>;

export const serverModes = ["shared", "dedicated"] as const;
export const serverStates = [
  "standby",
  "active",
  "paused",
  "draining",
  "maintenance",
  "revoked",
  "decommissioned",
] as const;
export const switchOperationStates = [
  "requested",
  "validating",
  "draining",
  "waiting_for_cleanup",
  "activating",
  "completed",
  "failed",
  "cancelled",
  "blocked",
  "rolled_back",
] as const;
/** At most one switch may be in any of these states (enforced by `one_pending_switch`). */
export const pendingSwitchOperationStates = [
  "requested",
  "validating",
  "draining",
  "waiting_for_cleanup",
  "activating",
  "blocked",
] as const;

export const servers = pgTable(
  "servers",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    mode: text("mode", { enum: serverModes }).notNull(),
    state: text("state", { enum: serverStates }).notNull().default("standby"),
    /** Fencing token: commands are delivered only for the current generation. */
    generation: integer("generation").notNull().default(1),
    credentialHash: text("credential_hash").unique(
      "servers_credential_hash_key",
    ),
    credentialExpiresAt: tz("credential_expires_at"),
    heartbeatAt: tz("heartbeat_at"),
    capabilities: jsonb("capabilities").$type<Json>().notNull().default({}),
    configuration: jsonb("configuration").$type<Json>().notNull(),
    createdAt: createdAt(),
    priority: integer("priority").notNull().default(100),
    rotationRequested: boolean("rotation_requested").notNull().default(false),
    agentState: jsonb("agent_state").$type<Json>(),
    provider: text("provider"),
  },
  (t) => [
    check("servers_mode_check", oneOf(t.mode, serverModes)),
    check("servers_state_check", oneOf(t.state, serverStates)),
    check("servers_priority_check", sql`priority BETWEEN 0 AND 1000`),
    check(
      "servers_provider_check",
      sql`provider IS NULL OR length(provider) <= 80`,
    ),
  ],
);

/** Single-use enrollment tokens, stored only as SHA-256 hashes. */
export const serverEnrollmentTokens = pgTable(
  "server_enrollment_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    serverId: uuid("server_id").notNull(),
    expiresAt: tz("expires_at").notNull(),
    usedAt: tz("used_at"),
  },
  (t) => [fkey(t.serverId, servers.id)],
);

/** Agent credentials (hashes only); the overlap window allows rotation without downtime. */
export const serverCredentials = pgTable(
  "server_credentials",
  {
    tokenHash: text("token_hash").primaryKey(),
    serverId: uuid("server_id").notNull(),
    expiresAt: tz("expires_at").notNull(),
  },
  (t) => [fkey(t.serverId, servers.id)],
);

export const serverMetrics = pgTable(
  "server_metrics",
  {
    id: identity(),
    serverId: uuid("server_id").notNull(),
    data: jsonb("data").$type<Json>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    fkey(t.serverId, servers.id),
    index("metric_history").on(t.serverId, t.createdAt),
  ],
);

export const serverMetricsHourly = pgTable(
  "server_metrics_hourly",
  {
    serverId: uuid("server_id").notNull(),
    hour: tz("hour").notNull(),
    cpu: real("cpu"),
    memory: real("memory"),
    disk: real("disk"),
    samples: integer("samples").notNull(),
  },
  (t) => [
    primaryKey({
      name: "server_metrics_hourly_pkey",
      columns: [t.serverId, t.hour],
    }),
    fkey(t.serverId, servers.id).onDelete("cascade"),
  ],
);

export const serverSwitchOperations = pgTable(
  "server_switch_operations",
  {
    id: uuid("id").primaryKey(),
    sourceId: uuid("source_id"),
    targetId: uuid("target_id").notNull(),
    state: text("state", { enum: switchOperationStates }).notNull(),
    reason: text("reason"),
    deadline: tz("deadline").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    previousPolicy: jsonb("previous_policy").$type<Json>(),
    fencingEvidence: jsonb("fencing_evidence").$type<Json>(),
    forced: boolean("forced").notNull().default(false),
    attempts: integer("attempts").notNull().default(1),
    drainTimeoutMinutes: integer("drain_timeout_minutes").notNull().default(30),
    history: jsonb("history").$type<Json[]>().notNull().default([]),
  },
  (t) => [
    fkey(t.sourceId, servers.id),
    fkey(t.targetId, servers.id),
    check("switch_state", oneOf(t.state, switchOperationStates)),
    check(
      "server_switch_operations_drain_timeout_minutes_check",
      sql`drain_timeout_minutes BETWEEN 5 AND 720`,
    ),
    // Constant-expression unique index: at most one row may be in a pending state.
    uniqueIndex("one_pending_switch")
      .on(sql`(true)`)
      .where(oneOf(t.state, pendingSwitchOperationStates)),
  ],
);
