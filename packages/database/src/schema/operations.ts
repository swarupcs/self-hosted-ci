import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import {
  createdAt,
  fkey,
  identity,
  int8,
  oneOf,
  tz,
  updatedAt,
} from "./columns.js";

type Json = Record<string, unknown>;

export const operationalTaskTypes = ["backup", "restore-validation"] as const;
export const defaultNotificationEvents = [
  "runner.failed",
  "server.switch.completed",
  "backup.completed",
];

/** Keyed JSON settings (`scheduler`, `retention`), validated by the API before writing. */
export const systemSettings = pgTable("system_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Json>().notNull(),
});

export const schedulerState = pgTable("scheduler_state", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: updatedAt(),
});

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: identity(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    target: text("target"),
    detail: jsonb("detail").notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("audit_history").on(t.createdAt)],
);

export const operationalEvents = pgTable(
  "operational_events",
  {
    id: identity(),
    type: text("type").notNull(),
    detail: jsonb("detail").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("operational_history").on(t.createdAt)],
);

/** Singleton row (`id = 1`). */
export const notificationPreferences = pgTable(
  "notification_preferences",
  {
    id: integer("id").primaryKey(),
    enabled: boolean("enabled").notNull().default(false),
    events: jsonb("events")
      .$type<string[]>()
      .notNull()
      .default(defaultNotificationEvents),
  },
  () => [check("notification_preferences_id_check", sql`id = 1`)],
);

export const notifications = pgTable(
  "notifications",
  {
    id: identity(),
    event: text("event").notNull(),
    target: text("target"),
    detail: jsonb("detail").notNull(),
    readAt: tz("read_at"),
    createdAt: createdAt(),
    deliveredAt: tz("delivered_at"),
    deliveryAttempts: integer("delivery_attempts").notNull().default(0),
    deliveryError: text("delivery_error"),
  },
  (t) => [
    index("notification_delivery")
      .on(t.deliveredAt, t.deliveryAttempts)
      .where(sql`delivered_at IS NULL`),
  ],
);

export const backupRecords = pgTable("backup_records", {
  id: uuid("id").primaryKey(),
  kind: text("kind").notNull(),
  location: text("location").notNull(),
  verifiedAt: tz("verified_at"),
  createdAt: createdAt(),
  checksum: text("checksum"),
  bytes: int8("bytes"),
  state: text("state").notNull().default("pending"),
  remoteLocation: text("remote_location"),
});

export const operationalTasks = pgTable(
  "operational_tasks",
  {
    id: uuid("id").primaryKey(),
    type: text("type", { enum: operationalTaskTypes }).notNull(),
    state: text("state").notNull().default("pending"),
    referenceId: uuid("reference_id"),
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    fkey(t.referenceId, backupRecords.id),
    check("operational_tasks_type_check", oneOf(t.type, operationalTaskTypes)),
  ],
);
