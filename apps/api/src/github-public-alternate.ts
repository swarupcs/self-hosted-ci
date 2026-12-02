import { z } from "zod";
import {
  matchesPublicRunIdentity,
  publicRunIdentity,
  publicStagingGroup,
} from "./github-public-assignment.js";

const id = z.number().int().positive();
const waiting = z.object({
  status: z.enum(["queued", "in_progress"]),
  conclusion: z.null(),
});
const run = publicRunIdentity.extend(waiting.shape);
const cancelled = {
  status: z.literal("completed"),
  conclusion: z.literal("cancelled"),
};
const cancelledRun = publicRunIdentity.extend(cancelled);
const unassignedJob = z.object({
  id,
  run_id: id,
  run_attempt: id.optional(),
  name: z.literal("alternate"),
  head_sha: z.string(),
  head_branch: z.string(),
  runner_id: z.null(),
  runner_group_id: id.nullable().optional(),
  runner_name: z.union([z.literal(""), z.null()]).optional(),
  labels: z.array(z.string()).length(2),
});
const jobs = z.object({
  total_count: z.literal(1),
  jobs: z.tuple([
    unassignedJob.extend({ status: z.literal("queued"), conclusion: z.null() }),
  ]),
});
const cancelledJobs = z.object({
  total_count: z.literal(1),
  jobs: z.tuple([
    unassignedJob.extend({
      ...cancelled,
      completed_at: z.iso.datetime(),
      steps: z
        .array(
          z.object({
            conclusion: z.literal("skipped"),
            started_at: z.null().optional(),
          }),
        )
        .max(100),
    }),
  ]),
});
const inventory = z.object({
  total_count: z.literal(1),
  runners: z.tuple([
    z.object({
      id,
      os: z.string(),
      status: z.literal("online"),
      busy: z.literal(false),
      labels: z.array(z.object({ name: z.string() })).max(100),
    }),
  ]),
});
const labelsMatch = (labels: string[]) => {
  const lower = labels.map((label) => label.toLowerCase());
  return lower.includes("self-hosted") && lower.includes("linux");
};

export type AlternateRun = {
  workflow: string;
  runId: number;
  attempt: number;
};
export type AlternateObservation = AlternateRun & {
  runnerId: number;
  seconds: number;
};

function matchesAlternateJob(
  job: z.infer<typeof unassignedJob>,
  expected: { groupId: number; commit: string },
  alternate: AlternateRun,
  branch: string,
) {
  return (
    job.run_id === alternate.runId &&
    (job.run_attempt === undefined || job.run_attempt === alternate.attempt) &&
    job.head_sha === expected.commit &&
    job.head_branch === branch &&
    labelsMatch(job.labels) &&
    (job.runner_group_id == null || job.runner_group_id === expected.groupId)
  );
}

export function cancelledRunMatches(
  response: unknown,
  expected: { repositoryId: number; commit: string },
  alternate: AlternateRun,
  branch: string,
) {
  return matchesPublicRunIdentity(
    cancelledRun.safeParse(response).data,
    { ...expected, workflow: alternate.workflow },
    alternate,
    branch,
  );
}

export function cancelledUnassignedJob(
  response: unknown,
  expected: { groupId: number; commit: string },
  alternate: AlternateRun,
  branch: string,
) {
  const job = cancelledJobs.safeParse(response).data?.jobs[0];
  if (job && matchesAlternateJob(job, expected, alternate, branch))
    return { jobId: job.id, cancelledAt: job.completed_at };
}

export function alternateRunMatches(
  response: unknown,
  expected: { repositoryId: number; commit: string },
  alternate: AlternateObservation,
  branch: string,
) {
  const data = run.safeParse(response).data;
  return matchesPublicRunIdentity(
    data,
    { ...expected, workflow: alternate.workflow },
    alternate,
    branch,
  );
}

export async function observeAlternateAssignment(
  get: (path: string) => Promise<unknown>,
  paths: { group: string; runs: string },
  expected: { repositoryId: number; groupId: number; commit: string },
  alternate: AlternateObservation,
  branch: string,
  sleep: (milliseconds: number) => Promise<void>,
) {
  const latestRun = paths.runs + alternate.runId;
  const attempt = latestRun + "/attempts/" + alternate.attempt;
  const runnerPath = paths.group + "/runners?per_page=2";
  const idleRunner = async () => {
    const runner = inventory.safeParse(await get(runnerPath)).data?.runners[0];
    return (
      runner?.id === alternate.runnerId &&
      runner.os.toLowerCase() === "linux" &&
      labelsMatch(runner.labels.map(({ name }) => name))
    );
  };
  if (!alternateRunMatches(await get(latestRun), expected, alternate, branch))
    return;
  const startedAt = new Date().toISOString();
  let jobId: number | undefined;
  for (let elapsed = 0; ; elapsed = Math.min(elapsed + 5, alternate.seconds)) {
    if (
      !(await idleRunner()) ||
      !alternateRunMatches(await get(attempt), expected, alternate, branch)
    )
      return;
    const job = jobs.safeParse(await get(attempt + "/jobs?per_page=2")).data
      ?.jobs[0];
    if (
      !job ||
      !matchesAlternateJob(job, expected, alternate, branch) ||
      (jobId !== undefined && jobId !== job.id) ||
      !(await idleRunner())
    )
      return;
    jobId = job.id;
    if (elapsed === alternate.seconds) break;
    await sleep(Math.min(5, alternate.seconds - elapsed) * 1000);
  }
  return {
    jobId,
    group: publicStagingGroup,
    samples: Math.ceil(alternate.seconds / 5) + 1,
    startedAt,
    endedAt: new Date().toISOString(),
  };
}
