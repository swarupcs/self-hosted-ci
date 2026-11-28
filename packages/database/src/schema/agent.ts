import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, fkey, int8, oneOf, tz } from "./columns.js";
import { runnerInstances } from "./runners.js";
import { servers } from "./servers.js";

export const agentCommandStates = [
  "pending",
  "delivered",
  "completed",
  "failed",
  "expired",
] as const;

/**
 * Durable command queue. `payload` is AES-GCM sealed by the API (it may contain JIT runner
 * configuration) and is never returned by administrator routes.
 */
export const agentCommands = pgTable(
  "agent_commands",
  {
    id: uuid("id").primaryKey(),
    serverId: uuid("server_id").notNull(),
    generation: integer("generation").notNull(),
    runnerName: text("runner_name"),
    type: text("type").notNull(),
    payload: text("payload").notNull(),
    state: text("state", { enum: agentCommandStates })
      .notNull()
      .default("pending"),
    expiresAt: tz("expires_at").notNull(),
    attempts: integer("attempts").notNull().default(0),
    lastDelivery: tz("last_delivery"),
    createdAt: createdAt(),
    sequence: int8("sequence").notNull().generatedAlwaysAsIdentity(),
  },
  (t) => [
    fkey(t.serverId, servers.id),
    fkey(t.runnerName, runnerInstances.name),
    check("agent_commands_state_check", oneOf(t.state, agentCommandStates)),
    index("command_delivery").on(t.serverId, t.state, t.createdAt),
    index("agent_command_sequence").on(t.serverId, t.sequence),
  ],
);

export const agentEvents = pgTable(
  "agent_events",
  {
    id: uuid("id").primaryKey(),
    serverId: uuid("server_id").notNull(),
    type: text("type").notNull(),
    detail: text("detail").notNull(),
    createdAt: createdAt(),
    runnerName: text("runner_name"),
    commandId: uuid("command_id"),
  },
  (t) => [
    fkey(t.serverId, servers.id),
    fkey(t.runnerName, runnerInstances.name),
    fkey(t.commandId, agentCommands.id),
  ],
);

export const serverConfigurationVersions = pgTable(
  "server_configuration_versions",
  {
    serverId: uuid("server_id").notNull(),
    version: integer("version").notNull(),
    configuration: jsonb("configuration")
      .$type<Record<string, unknown>>()
      .notNull(),
    state: text("state").notNull().default("pending"),
    commandId: uuid("command_id"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({
      name: "server_configuration_versions_pkey",
      columns: [t.serverId, t.version],
    }),
    fkey(t.serverId, servers.id),
    fkey(t.commandId, agentCommands.id),
  ],
);
