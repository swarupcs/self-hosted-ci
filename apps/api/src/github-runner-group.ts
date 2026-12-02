import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

import {
  assignedPublicSmoke,
  matchesPublicRun,
  publicAssignment,
  publicSmokeBlob,
  publicStagingGroup,
  runnerHasDeregistered,
} from "./github-public-assignment.js";

import {
  alternateRunMatches,
  cancelledRunMatches,
  cancelledUnassignedJob,
  observeAlternateAssignment,
} from "./github-public-alternate.js";

const id = z.number().int().positive();
const slug = z
  .string()
  .max(100)
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const workflow = z
  .string()
  .max(255)
  .regex(/^\.github\/workflows\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.ya?ml$/);
const alternateRun = z.strictObject({ workflow, runId: id, attempt: id });

export const expectedRunnerGroup = z
  .strictObject({
    organization: slug,
    repository: slug,
    repositoryId: id,
    groupId: id,
    workflow,
    commit,
    assignment: publicAssignment.optional(),
    alternate: alternateRun
      .extend({
        runnerId: id,
        seconds: z.number().int().min(15).max(120).default(30),
      })
      .optional(),
    cancelledAlternate: alternateRun.optional(),
  })
  .refine(
    ({ workflow, alternate, assignment }) =>
      !alternate || (!assignment && workflow !== alternate.workflow),
  )
  .refine(
    ({ workflow, alternate, assignment, cancelledAlternate }) =>
      !cancelledAlternate ||
      (!!assignment &&
        !alternate &&
        workflow !== cancelledAlternate.workflow &&
        assignment.runId !== cancelledAlternate.runId),
  );

export type ExpectedRunnerGroup = z.infer<typeof expectedRunnerGroup>;

const runnerGroup = z.object({
  id,
  name: z.string().min(1).max(255),
  inherited: z.literal(false),
  default: z.literal(false),
  allows_public_repositories: z.literal(true),
  visibility: z.literal("selected"),
  restricted_to_workflows: z.literal(true),
  selected_workflows: z.tuple([z.string().max(512)]),
});

const publicRepository = z.object({
  id,
  name: slug,
  owner: z.object({ login: slug, type: z.literal("Organization") }),
  private: z.literal(false),
  visibility: z.literal("public"),
  fork: z.literal(false),
  archived: z.literal(false),
  disabled: z.literal(false),
  default_branch: z.string().min(1).max(255),
});
const membership = z.object({
  total_count: z.literal(1),
  repositories: z.tuple([
    z.object({ id, name: slug, owner: z.object({ login: slug }) }),
  ]),
});
const protectedBranch = z.object({
  name: z.string(),
  protected: z.literal(true),
  commit: z.object({ sha: commit }),
});
const gitTree = z.object({
  truncated: z.literal(false),
  tree: z.array(z.object({ path: z.string() }).passthrough()).max(100_000),
});
const subtree = z.object({
  type: z.literal("tree"),
  mode: z.literal("040000"),
  sha: commit,
});
const regularFile = z.object({
  type: z.literal("blob"),
  mode: z.enum(["100644", "100755"]),
  size: z
    .number()
    .int()
    .positive()
    .max(256 * 1024),
});

export function matchesRunnerGroup(
  expected: ExpectedRunnerGroup,
  response: unknown,
) {
  const group = runnerGroup.safeParse(response).data;
  if (!group || group.id !== expected.groupId) return;
  const [owner, repository, ...workflowPath] =
    group.selected_workflows[0].split("/");
  if (
    owner?.toLowerCase() === expected.organization.toLowerCase() &&
    repository?.toLowerCase() === expected.repository.toLowerCase() &&
    workflowPath.join("/") === expected.workflow + "@" + expected.commit
  )
    return group;
}

type Readout = {
  status: "verified" | "failed" | "unavailable";
  check:
    | "group"
    | "repository"
    | "membership"
    | "revision"
    | "workflow"
    | "attempt"
    | "assignment"
    | "deregistration"
    | "alternate-unassigned"
    | "alternate-cancelled";
  reason?: string;
};

/** Read settings for staging evidence without issuing or authorizing a runner. */
export async function verifyRunnerGroup(
  expected: ExpectedRunnerGroup,
  token: string,
  transport = fetch,
  pause: (milliseconds: number) => Promise<void> = sleep,
) {
  expected = expectedRunnerGroup.parse(expected);
  const readouts: Readout[] = [];
  const { assignment, alternate, cancelledAlternate } = expected;
  const alternateWorkflow = (alternate ?? cancelledAlternate)?.workflow;
  let alternateObservation: Awaited<
    ReturnType<typeof observeAlternateAssignment>
  >;
  let assignedJobId: number | undefined;
  let approvedStartedAt: string | undefined;
  let cancelledObservation:
    | (NonNullable<ReturnType<typeof cancelledUnassignedJob>> & {
        approvedStartedAt: string;
      })
    | undefined;
  const organization = encodeURIComponent(expected.organization);
  const repo = encodeURIComponent(expected.repository);
  const groupPath = `/orgs/${organization}/actions/runner-groups/${expected.groupId}`;
  const repoPath = `/repos/${organization}/${repo}`;
  const sameRepository = (repository: {
    id: number;
    name: string;
    owner: { login: string };
  }) =>
    repository.id === expected.repositoryId &&
    repository.name.toLowerCase() === expected.repository.toLowerCase() &&
    repository.owner.login.toLowerCase() ===
      expected.organization.toLowerCase();
  const get = async (path: string) => {
    const response = await transport("https://api.github.com" + path, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + token,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok) throw new Error("GitHub read failed");
    return response.json() as Promise<unknown>;
  };
  const check = async <T>(
    name: Readout["check"],
    inspect: () => Promise<T | undefined>,
    reason: string,
  ) => {
    try {
      const result = await inspect();
      readouts.push(
        result
          ? { check: name, status: "verified" }
          : { check: name, status: "failed", reason },
      );
      return result;
    } catch {
      readouts.push({
        check: name,
        status: "unavailable",
        reason:
          "Confirm GitHub read permissions, access, and API availability.",
      });
    }
  };
  const group = () =>
    check(
      "group",
      async () => {
        const matched = matchesRunnerGroup(expected, await get(groupPath));
        return (assignment || alternate) && matched?.name !== publicStagingGroup
          ? undefined
          : matched;
      },
      "Use a dedicated, non-inherited group with selected repositories, public access, and only the exact workflow SHA.",
    );
  const repository = () =>
    check(
      "repository",
      async () => {
        const actual = publicRepository.safeParse(await get(repoPath)).data;
        if (actual && sameRepository(actual)) return actual;
      },
      "Confirm the exact active, organization-owned public repository.",
    );
  const members = () =>
    check(
      "membership",
      async () => {
        const list = membership.safeParse(
          await get(groupPath + "/repositories?per_page=2"),
        ).data;
        return !!list && sameRepository(list.repositories[0])
          ? true
          : undefined;
      },
      "Select only the reviewed repository in the runner group.",
    );
  const revision = (branch: string) =>
    check(
      "revision",
      async () => {
        const actual = protectedBranch.safeParse(
          await get(repoPath + "/branches/" + encodeURIComponent(branch)),
        ).data;
        return actual?.name === branch && actual.commit.sha === expected.commit
          ? true
          : undefined;
      },
      "Verify that the protected default branch points to the reviewed commit.",
    );
  const report = () => {
    const status = readouts.some(({ status }) => status === "failed")
      ? ("failed" as const)
      : readouts.some(({ status }) => status === "unavailable")
        ? ("unavailable" as const)
        : ("verified" as const);
    return {
      status,
      ...expected,
      ...(assignedJobId ? { assignedJobId } : {}),
      ...(alternateObservation ? { alternateObservation } : {}),
      ...(cancelledObservation ? { cancelledObservation } : {}),
      checks: readouts,
      checkedAt: new Date().toISOString(),
    };
  };
  if (!(await group())) return report();
  if (!(await members())) return report();
  const actual = await repository();
  if (!actual || !(await revision(actual.default_branch))) return report();
  const pinnedFile = await check(
    "workflow",
    async () => {
      const entry = async (ref: string, path: string) => {
        const entries = gitTree.safeParse(
          await get(repoPath + "/git/trees/" + ref),
        ).data?.tree;
        const matches = entries?.filter((item) => item.path === path);
        return matches?.length === 1 ? matches[0] : undefined;
      };
      const github = subtree.safeParse(
        await entry(expected.commit, ".github"),
      ).data;
      if (!github) return;
      const workflows = subtree.safeParse(
        await entry(github.sha, "workflows"),
      ).data;
      if (!workflows) return;
      const entries = gitTree.safeParse(
        await get(repoPath + "/git/trees/" + workflows.sha),
      ).data?.tree;
      const workflowFile = (path: string) => {
        const matches = entries?.filter(
          ({ path: name }) => name === path.split("/")[2],
        );
        return matches?.length === 1 &&
          regularFile.safeParse(matches[0]).success
          ? matches[0]
          : undefined;
      };
      const file = workflowFile(expected.workflow);
      if (!file) return;
      if ((assignment || alternate) && file.sha !== (await publicSmokeBlob()))
        return;
      if (
        alternateWorkflow &&
        workflowFile(alternateWorkflow)?.sha !== (await publicSmokeBlob(true))
      )
        return;
      return true;
    },
    assignment || alternate
      ? "Copy the supplied staging workflow files byte-for-byte into the reviewed revision."
      : "Confirm the workflow is a regular file in the reviewed commit.",
  );
  if (!pinnedFile) return report();
  const attempt = (
    request: string,
    target: NonNullable<ExpectedRunnerGroup["assignment"]>,
  ) =>
    check(
      "attempt",
      async () =>
        matchesPublicRun(
          await get(request),
          expected,
          target,
          actual.default_branch,
        ) || undefined,
      "Verify the successful manual run and attempt for the same repository, workflow, protected branch and reviewed commit.",
    );
  const runsPath = repoPath + "/actions/runs/";
  if (assignment) {
    const attemptPath =
      runsPath + assignment.runId + "/attempts/" + assignment.attempt;
    if (!(await attempt(attemptPath, assignment))) return report();
    const smoke = await check(
      "assignment",
      async () =>
        assignedPublicSmoke(
          await get(attemptPath + "/jobs?per_page=2"),
          expected,
          assignment,
          actual.default_branch,
        ),
      "Verify the single smoke job passed on the expected runner and group, including its isolation step.",
    );
    if (!smoke) return report();
    assignedJobId = smoke.id;
    approvedStartedAt = smoke.startedAt;
    if (
      !(await check(
        "deregistration",
        async () =>
          (await runnerHasDeregistered(
            get,
            organization,
            assignment.runnerId,
          )) || undefined,
        "Check that the disposable runner has deregistered and the organization runner inventory is complete and stable.",
      ))
    )
      return report();
  }

  if (alternate) {
    alternateObservation = await check(
      "alternate-unassigned",
      () =>
        observeAlternateAssignment(
          get,
          { group: groupPath, runs: runsPath },
          expected,
          alternate,
          actual.default_branch,
          pause,
        ),
      "The alternate run must remain queued and unassigned while its only matching runner is online and idle.",
    );
    if (!alternateObservation) return report();
  }

  if (cancelledAlternate) {
    const path =
      runsPath +
      cancelledAlternate.runId +
      "/attempts/" +
      cancelledAlternate.attempt;
    cancelledObservation = await check(
      "alternate-cancelled",
      async () => {
        if (
          !approvedStartedAt ||
          !cancelledRunMatches(
            await get(path),
            expected,
            cancelledAlternate,
            actual.default_branch,
          )
        )
          return;
        const cancelled = cancelledUnassignedJob(
          await get(path + "/jobs?per_page=2"),
          expected,
          cancelledAlternate,
          actual.default_branch,
        );
        if (
          cancelled &&
          Date.parse(cancelled.cancelledAt) < Date.parse(approvedStartedAt)
        )
          return { ...cancelled, approvedStartedAt };
      },
      "The alternate job must be cancelled without an assignment before the approved smoke job started.",
    );
    if (!cancelledObservation) return report();
  }

  // Re-read mutable policy and the latest attempt before issuing the report.
  if (!(await group()) || !(await members())) return report();
  const current = await repository();
  if (!current) return report();
  if (current.default_branch !== actual.default_branch) {
    readouts.push({
      check: "revision",
      status: "failed",
      reason: "The default branch changed during verification.",
    });
  } else if (await revision(current.default_branch)) {
    if (assignment) await attempt(runsPath + assignment.runId, assignment);
    if (alternate)
      await check(
        "attempt",
        async () =>
          alternateRunMatches(
            await get(runsPath + alternate.runId),
            expected,
            alternate,
            current.default_branch,
          ) || undefined,
        "The same alternate run attempt must remain queued after observing the idle runner.",
      );
    if (cancelledAlternate)
      await check(
        "alternate-cancelled",
        async () =>
          cancelledRunMatches(
            await get(runsPath + cancelledAlternate.runId),
            expected,
            cancelledAlternate,
            current.default_branch,
          ) || undefined,
        "The cancelled alternate attempt must remain the latest attempt of that run.",
      );
  }
  return report();
}
