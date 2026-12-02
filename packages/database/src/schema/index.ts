/**
 * Complete Drizzle model of every application-managed PostgreSQL table.
 *
 * Kept as reviewed custom SQL because Drizzle cannot represent them (migration 002): the
 * `capture_run_attempt` / `capture_job_attempt` PL/pgSQL functions and the
 * `run_attempt_history` / `job_attempt_history` triggers. `schema_migrations` belongs to the
 * migration runner. `tests/distributed/schema.test.ts` compares this model with a database
 * built by the migrations, column by column and constraint by constraint.
 */
export * from "./auth.js";
export * from "./servers.js";
export * from "./github.js";
export * from "./runners.js";
export * from "./agent.js";
export * from "./operations.js";
export * from "./relations.js";
export * from "./failures.js";
export * from "./build-cache.js";
export * from "./ci-observations.js";
export * from "./saved-runs.js";
