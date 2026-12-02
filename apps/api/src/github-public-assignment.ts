import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";

const id = z.number().int().positive();
export const publicAssignment = z.strictObject({
  runId: id,
  attempt: id,
  runnerId: id,
});
type Assignment = z.infer<typeof publicAssignment>;
type GitHubRead = (path: string) => Promise<unknown>;

export const publicStagingGroup = "ci-public-boundary-staging";
const smokeStep = "Verify disposable runner identity and restrictions";

export async function publicSmokeBlob(alternate = false) {
  const template = await readFile(
    new URL(
      alternate
        ? "../../../config/self-hosted-ci-public-alternate.example.yml"
        : "../../../config/self-hosted-ci-public-boundary.example.yml",
      import.meta.url,
    ),
  );
  // Compare the Git blob ID, including the Git object header, with the pinned tree.
  return createHash("sha1")
    .update("blob " + template.length + "\0")
    .update(template)
    .digest("hex");
}

const completed = z.object({
  status: z.literal("completed"),
  conclusion: z.literal("success"),
});
export const publicRunIdentity = z.object({
  id,
  run_attempt: id,
  event: z.literal("workflow_dispatch"),
  head_sha: z.string(),
  head_branch: z.string(),
  path: z.string(),
  repository: z.object({ id, private: z.literal(false) }),
  head_repository: z.object({ id, private: z.literal(false) }),
  pull_requests: z.tuple([]),
});
const run = publicRunIdentity.extend(completed.shape);
const jobs = z.object({
  total_count: z.literal(1),
  jobs: z.tuple([
    completed.extend({
      id,
      name: z.literal("staging"),
      run_id: id,
      run_attempt: id.optional(),
      head_sha: z.string(),
      head_branch: z.string(),
      runner_id: id,
      started_at: z.unknown().optional(),
      runner_group_id: id,
      runner_group_name: z.literal(publicStagingGroup),
      labels: z.array(z.string()).max(100),
      steps: z
        .array(
          z.object({
            name: z.string(),
            status: z.string(),
            conclusion: z.string().nullable(),
          }),
        )
        .max(100),
    }),
  ]),
});

export function matchesPublicRunIdentity(
  data: z.infer<typeof publicRunIdentity> | undefined,
  expected: { repositoryId: number; commit: string; workflow: string },
  selection: { runId: number; attempt: number },
  branch: string,
) {
  return (
    data?.id === selection.runId &&
    data.run_attempt === selection.attempt &&
    data.path === expected.workflow &&
    data.head_sha === expected.commit &&
    data.head_branch === branch &&
    data.repository.id === expected.repositoryId &&
    data.head_repository.id === expected.repositoryId
  );
}

export function matchesPublicRun(
  value: unknown,
  expected: { repositoryId: number; commit: string; workflow: string },
  assignment: Assignment,
  branch: string,
) {
  return matchesPublicRunIdentity(
    run.safeParse(value).data,
    expected,
    assignment,
    branch,
  );
}

export function assignedPublicSmoke(
  value: unknown,
  expected: { groupId: number; commit: string },
  assignment: Assignment,
  branch: string,
) {
  const job = jobs.safeParse(value).data?.jobs[0];
  if (!job) return;
  const steps = job.steps.filter(({ name }) => name === smokeStep);
  const labels = job.labels.map((label) => label.toLowerCase());
  if (
    job.run_id === assignment.runId &&
    (job.run_attempt === undefined || job.run_attempt === assignment.attempt) &&
    job.head_sha === expected.commit &&
    job.head_branch === branch &&
    job.runner_id === assignment.runnerId &&
    job.runner_group_id === expected.groupId &&
    labels.includes("self-hosted") &&
    labels.includes("linux") &&
    steps.length === 1 &&
    steps[0]?.status === "completed" &&
    steps[0].conclusion === "success"
  )
    return {
      id: job.id,
      startedAt: z.iso.datetime().safeParse(job.started_at).data,
    };
}

const inventory = z.object({
  total_count: z.number().int().min(0).max(10000),
  runners: z.array(z.object({ id })).max(100),
});

/** Count distinct IDs across every page so a rename or short page cannot hide the runner. */
export async function runnerHasDeregistered(
  get: GitHubRead,
  org: string,
  runnerId: number,
) {
  let total: number | undefined;
  const seen = new Set<number>();
  for (let page = 1; page <= 100; page++) {
    const list = inventory.safeParse(
      await get("/orgs/" + org + "/actions/runners?per_page=100&page=" + page),
    ).data;
    if (!list || (total !== undefined && list.total_count !== total))
      return false;
    total = list.total_count;
    if (list.runners.length !== Math.min(100, total - seen.size)) return false;
    for (const runner of list.runners) {
      if (runner.id === runnerId || seen.has(runner.id)) return false;
      seen.add(runner.id);
    }
    if (seen.size === total) return true;
  }
  return false;
}
