import { index, pgTable, primaryKey, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth.js";
import { workflowRuns } from "./github.js";
import { createdAt, fkey, int8 } from "./columns.js";

export const savedRuns = pgTable(
  "saved_runs",
  {
    userId: uuid("user_id").notNull(),
    runId: int8("run_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "saved_runs_pkey", columns: [t.userId, t.runId] }),
    fkey(t.userId, users.id).onDelete("cascade"),
    fkey(t.runId, workflowRuns.id).onDelete("cascade"),
    index("saved_runs_run").on(t.runId),
  ],
);
