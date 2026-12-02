import { z } from "zod";

export const repositoryVisibilityPolicy = z.enum([
  "private-only",
  "public-only",
  "private-and-public",
  "selected-repositories",
]);
const runnerPreference = z.enum(["self-hosted", "github-hosted"]);
export const repositorySettingsSchema = z.strictObject({
  visibilityPolicy: repositoryVisibilityPolicy.default("private-only"),
  privateDefaultRunner: runnerPreference.default("self-hosted"),
  publicDefaultRunner: runnerPreference.default("github-hosted"),
  allowRepositoryOverrides: z.boolean().default(true),
  allowPublicSelfHostedExecution: z.boolean().default(false),
  automaticRepositoryDiscovery: z.boolean().default(true),
  automaticPrivateRepositoryEnrollment: z.boolean().default(true),
  automaticRoutingReconciliation: z.boolean().default(true),
});
export type RepositorySettings = z.infer<typeof repositorySettingsSchema>;
