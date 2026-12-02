import { z } from "zod";
import { stagingIsolationStep } from "./staging-acceptance.js";

export const stagingRepositoryName = z
  .string()
  .max(140)
  .regex(/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/)
  .refine(
    (name) =>
      ![".", ".."].includes(name.split("/")[1] ?? "") && !name.includes("\n"),
  );
const githubId = z.number().int().positive();
const repository = z.object({ id: githubId, private: z.literal(true) });
const jobTiming = z.object({
  started_at: z.iso.datetime(),
  completed_at: z.iso.datetime(),
});
const job = z.object({
  id: githubId,
  run_id: githubId,
  run_attempt: githubId.optional(),
  head_sha: z.string(),
  runner_id: githubId,
  status: z.literal("completed"),
  conclusion: z.literal("success"),
  started_at: z.unknown().optional(),
  completed_at: z.unknown().optional(),
  steps: z
    .array(
      z.object({
        name: z.string(),
        status: z.string(),
        conclusion: z.string().nullable(),
      }),
    )
    .max(100)
    .optional(),
});
const jobs = z.object({
  total_count: z.number().int().min(1).max(2),
  jobs: z
    .array(z.object({ id: githubId }).passthrough())
    .min(1)
    .max(2),
});
const runnerList = z.object({
  total_count: z.number().int().nonnegative(),
  runners: z.array(z.object({ id: githubId })).max(100),
});

type CompletedSmoke = {
  repository: string;
  run: string;
  attempt: number;
  commit: string;
  jobId: string;
  githubRunnerId: string;
  isolationVerified?: true;
};

export async function verifyStagingOnGitHub(
  evidence: CompletedSmoke,
  repositoryName: string,
  token: string,
  transport = fetch,
) {
  const name = stagingRepositoryName.parse(repositoryName);
  const base = "https://api.github.com/repos/" + name;
  const get = async (path: string): Promise<unknown> => {
    const response = await transport(base + path, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + token,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok) throw new Error("GitHub verification request failed");
    return response.json();
  };
  const repo = repository.safeParse(await get(""));
  if (!repo.success || String(repo.data.id) !== evidence.repository)
    return {
      status: "failed" as const,
      reason: "GitHub did not return the expected private staging repository",
    };

  const attempt = jobs.safeParse(
    await get(
      "/actions/runs/" +
        encodeURIComponent(evidence.run) +
        "/attempts/" +
        evidence.attempt +
        "/jobs?per_page=100",
    ),
  );
  const returnedJobs = attempt.data?.jobs ?? [];
  const assigned = job.safeParse(
    returnedJobs.find(({ id }) => String(id) === evidence.jobId),
  ).data;
  if (
    !assigned ||
    returnedJobs.length !== attempt.data?.total_count ||
    String(assigned.id) !== evidence.jobId ||
    String(assigned.run_id) !== evidence.run ||
    (assigned.run_attempt !== undefined &&
      assigned.run_attempt !== evidence.attempt) ||
    assigned.head_sha !== evidence.commit ||
    String(assigned.runner_id) !== evidence.githubRunnerId
  )
    return {
      status: "failed" as const,
      reason:
        "GitHub did not confirm the recorded job, commit, attempt and runner assignment",
    };
  if (evidence.isolationVerified) {
    const steps = assigned.steps?.filter(
      ({ name }) => name === stagingIsolationStep,
    );
    if (
      steps?.length !== 1 ||
      steps[0]?.status !== "completed" ||
      steps[0].conclusion !== "success"
    )
      return {
        status: "failed" as const,
        reason: "GitHub did not confirm a successful runner isolation step",
      };
  }

  const { total_count, runners } = runnerList.parse(
    await get("/actions/runners?per_page=100"),
  );
  if (
    total_count !== new Set(runners.map((runner) => runner.id)).size ||
    total_count !== runners.length
  )
    return {
      status: "failed" as const,
      reason:
        "GitHub returned an incomplete runner inventory for the staging repository",
    };
  if (runners.some((runner) => String(runner.id) === evidence.githubRunnerId))
    return {
      status: "pending" as const,
      reason: "The assigned runner is still registered in GitHub",
    };
  const timing = jobTiming.safeParse(assigned).data;
  return {
    status: "passed" as const,
    githubVerified: true as const,
    ...(timing &&
    Date.parse(timing.started_at) <= Date.parse(timing.completed_at)
      ? {
          githubJobTiming: {
            startedAt: timing.started_at,
            completedAt: timing.completed_at,
          },
        }
      : {}),
  };
}
