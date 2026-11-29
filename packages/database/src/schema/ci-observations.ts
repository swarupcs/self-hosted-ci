import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
} from "drizzle-orm/pg-core";
import { createdAt, fkey, identity, int8 } from "./columns.js";
import { workflowRuns } from "./github.js";

export const ciObservations = pgTable(
  "ci_observations",
  {
    id: identity(),
    runId: int8("run_id").notNull(),
    attempt: integer("attempt").notNull(),
    kind: text("kind").notNull(),
    source: text("source").notNull(),
    key: text("key").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    fkey(t.runId, workflowRuns.id),
    unique("ci_observation_key").on(
      t.runId,
      t.attempt,
      t.kind,
      t.source,
      t.key,
    ),
    index("ci_observation_cursor").on(t.runId, t.attempt, t.id),
    index("ci_observation_retention").on(t.createdAt),
  ],
);
