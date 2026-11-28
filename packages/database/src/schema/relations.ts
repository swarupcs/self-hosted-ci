import { relations } from "drizzle-orm";
import { agentCommands, agentEvents } from "./agent.js";
import { sessions, users } from "./auth.js";
import { jobs, repositories, workflowRuns, workflows } from "./github.js";
import { jobReservations, runnerInstances, runnerProfiles } from "./runners.js";
import { servers } from "./servers.js";

export const usersRelations = relations(users, ({ many }) => ({
  sessions: many(sessions),
}));
export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userId], references: [users.id] }),
}));
export const repositoriesRelations = relations(repositories, ({ many }) => ({
  workflows: many(workflows),
  runs: many(workflowRuns),
  jobs: many(jobs),
}));
export const workflowsRelations = relations(workflows, ({ one }) => ({
  repository: one(repositories, {
    fields: [workflows.repoId],
    references: [repositories.id],
  }),
}));
export const workflowRunsRelations = relations(
  workflowRuns,
  ({ one, many }) => ({
    repository: one(repositories, {
      fields: [workflowRuns.repoId],
      references: [repositories.id],
    }),
    jobs: many(jobs),
  }),
);
export const jobsRelations = relations(jobs, ({ one }) => ({
  repository: one(repositories, {
    fields: [jobs.repoId],
    references: [repositories.id],
  }),
  run: one(workflowRuns, {
    fields: [jobs.runId],
    references: [workflowRuns.id],
  }),
}));
export const serversRelations = relations(servers, ({ many }) => ({
  runners: many(runnerInstances),
  commands: many(agentCommands),
  events: many(agentEvents),
}));
export const runnerInstancesRelations = relations(
  runnerInstances,
  ({ one }) => ({
    server: one(servers, {
      fields: [runnerInstances.serverId],
      references: [servers.id],
    }),
    repository: one(repositories, {
      fields: [runnerInstances.repoId],
      references: [repositories.id],
    }),
    job: one(jobs, { fields: [runnerInstances.jobId], references: [jobs.id] }),
    profile: one(runnerProfiles, {
      fields: [runnerInstances.profileId],
      references: [runnerProfiles.id],
    }),
  }),
);
export const jobReservationsRelations = relations(
  jobReservations,
  ({ one }) => ({
    job: one(jobs, { fields: [jobReservations.jobId], references: [jobs.id] }),
    runner: one(runnerInstances, {
      fields: [jobReservations.runnerName],
      references: [runnerInstances.name],
    }),
    server: one(servers, {
      fields: [jobReservations.serverId],
      references: [servers.id],
    }),
  }),
);
export const agentCommandsRelations = relations(agentCommands, ({ one }) => ({
  server: one(servers, {
    fields: [agentCommands.serverId],
    references: [servers.id],
  }),
}));
export const agentEventsRelations = relations(agentEvents, ({ one }) => ({
  server: one(servers, {
    fields: [agentEvents.serverId],
    references: [servers.id],
  }),
}));
