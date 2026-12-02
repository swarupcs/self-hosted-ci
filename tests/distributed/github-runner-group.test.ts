import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";
import {
  publicAssignment,
  runnerHasDeregistered,
} from "../../apps/api/src/github-public-assignment.js";
import {
  expectedRunnerGroup,
  matchesRunnerGroup,
  verifyRunnerGroup,
} from "../../apps/api/src/github-runner-group.js";

const expected = {
  organization: "example",
  repository: "project",
  repositoryId: 1001,
  groupId: 1002,
  workflow: ".github/workflows/ci.yml",
  commit: "a".repeat(40),
};

it("keeps the public staging probe manual and scoped to its dedicated group", () => {
  const definition = parse(
    readFileSync(
      new URL(
        "../../config/self-hosted-ci-public-boundary.example.yml",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  expect(Object.keys(definition.on)).toEqual(["workflow_dispatch"]);
  expect(definition.permissions).toEqual({});
  const jobs = Object.keys(definition.jobs);
  expect(jobs).toEqual(["staging"]);
  const job = definition.jobs.staging;
  expect(job["runs-on"]).toEqual({
    group: "ci-public-boundary-staging",
    labels: ["self-hosted", "linux"],
  });
  expect(job.if).toContain("github.event.repository.visibility == 'public'");
  expect(job.if).toContain("github.ref_protected");
  expect(job.if).toContain(
    "github.ref_name == github.event.repository.default_branch",
  );
  expect(job.if).toContain(
    "CI_PUBLIC_BOUNDARY_STAGING_REPOSITORY_ID == format('{0}', github.repository_id)",
  );
  expect(
    job.steps.every((step: object) => "run" in step && !("uses" in step)),
  ).toBe(true);
});
const reference =
  "Example/Project/" + expected.workflow + "@" + expected.commit;
const group = {
  id: 1002,
  name: "Public isolation staging",
  inherited: false,
  default: false,
  allows_public_repositories: true,
  visibility: "selected",
  restricted_to_workflows: true,
  selected_workflows: [reference],
};

it("requires a dedicated GitHub group restricted to one exact workflow commit", () => {
  expect(matchesRunnerGroup(expected, group)?.name).toBe(group.name);
  for (const mismatch of [
    { id: 1010 },
    { inherited: true },
    { default: true },
    { visibility: "all" },
    { restricted_to_workflows: undefined },
    { allows_public_repositories: false },
    { selected_workflows: [reference, reference.replace(/@.+$/, "@main")] },
    { selected_workflows: [reference.replace(/@.+$/, "@refs/heads/main")] },
    { selected_workflows: [reference.replace("/ci.yml@", "/CI.yml@")] },
    { selected_workflows: [reference.replace("/Project/", "/Other/")] },
  ]) {
    expect(
      matchesRunnerGroup(expected, { ...group, ...mismatch }),
    ).toBeUndefined();
  }
});

const groupPath = "/orgs/example/actions/runner-groups/1002";
const membersPath = groupPath + "/repositories?per_page=2";
const repositoryPath = "/repos/example/project";
const branchPath = repositoryPath + "/branches/main";
const treesPath = repositoryPath + "/git/trees/";
const githubTree = "b".repeat(40);
const workflowsTree = "c".repeat(40);
const contentsPath = treesPath + workflowsTree;
const repository = {
  id: 1001,
  name: "project",
  owner: { login: "example", type: "Organization" },
  private: false,
  visibility: "public",
  fork: false,
  archived: false,
  disabled: false,
  default_branch: "main",
};
const members = { total_count: 1, repositories: [repository] };
const branch = {
  name: "main",
  protected: true,
  commit: { sha: expected.commit },
};

const assigned = { runId: 9001, runnerId: 8001, attempt: 2 };
const stagingGroup = "ci-public-boundary-staging";
const runPath = repositoryPath + "/actions/runs/9001";
const attemptPath = runPath + "/attempts/2";
const jobsPath = attemptPath + "/jobs?per_page=2";
const runnersPath = "/orgs/example/actions/runners?per_page=100&page=1";
const smokeTemplate = readFileSync(
  new URL(
    "../../config/self-hosted-ci-public-boundary.example.yml",
    import.meta.url,
  ),
);
const smokeBlobId = createHash("sha1")
  .update(
    Buffer.concat([
      Buffer.from(`blob ${smokeTemplate.length}\0`),
      smokeTemplate,
    ]),
  )
  .digest("hex");
const run = {
  id: assigned.runId,
  run_attempt: assigned.attempt,
  head_sha: expected.commit,
  head_branch: "main",
  path: expected.workflow,
  status: "completed",
  conclusion: "success",
  event: "workflow_dispatch",
  head_repository: repository,
  repository,
  pull_requests: [],
};
const job = {
  id: 123,
  name: "staging",
  run_id: assigned.runId,
  run_attempt: assigned.attempt,
  status: "completed",
  conclusion: "success",
  head_sha: expected.commit,
  head_branch: "main",
  runner_id: assigned.runnerId,
  runner_group_id: expected.groupId,
  runner_group_name: stagingGroup,
  labels: ["self-hosted", "Linux"],
  steps: [
    {
      name: "Verify disposable runner identity and restrictions",
      status: "completed",
      conclusion: "success",
    },
  ],
};

const alternate = {
  workflow: ".github/workflows/alternate.yml",
  runId: 9010,
  attempt: 1,
  runnerId: 8009,
  seconds: 15,
};
const cancelledAlternate = {
  workflow: alternate.workflow,
  runId: alternate.runId,
  attempt: alternate.attempt,
};
const alternatePath = repositoryPath + "/actions/runs/" + alternate.runId;
const alternateAttempt = alternatePath + "/attempts/1";
const alternateJobs = alternateAttempt + "/jobs?per_page=2";
const groupRunners = groupPath + "/runners?per_page=2";
const alternateTemplate = readFileSync(
  new URL(
    "../../config/self-hosted-ci-public-alternate.example.yml",
    import.meta.url,
  ),
);
const alternateSha = createHash("sha1")
  .update("blob " + alternateTemplate.length + "\0")
  .update(alternateTemplate)
  .digest("hex");
const queuedRun = {
  ...run,
  id: alternate.runId,
  run_attempt: alternate.attempt,
  path: alternate.workflow,
  status: "queued",
  conclusion: null,
};
const queuedJob = {
  ...job,
  id: 141,
  run_id: alternate.runId,
  run_attempt: alternate.attempt,
  name: "alternate",
  status: "queued",
  conclusion: null,
  runner_id: null,
  runner_group_id: null,
  runner_name: "",
  steps: [],
};
const idleRunner = {
  id: alternate.runnerId,
  os: "linux",
  status: "online",
  busy: false,
  labels: [{ name: "self-hosted" }, { name: "Linux" }, { name: "X64" }],
};
function github(
  change?: (path: string, response: unknown, count: number) => unknown,
  assignment?: typeof assigned,
  observe?: typeof alternate,
  cancelled?: typeof cancelledAlternate,
) {
  const reads = new Map<string, number>();
  const sleeps: number[] = [];
  const responses = new Map<string, unknown>([
    [
      groupPath,
      assignment || observe ? { ...group, name: stagingGroup } : group,
    ],
    [alternatePath, queuedRun],
    [alternateAttempt, queuedRun],
    [alternateJobs, { total_count: 1, jobs: [queuedJob] }],
    [groupRunners, { total_count: 1, runners: [idleRunner] }],
    [membersPath, members],
    [runPath, run],
    [attemptPath, run],
    [jobsPath, { total_count: 1, jobs: [job] }],
    [runnersPath, { total_count: 0, runners: [] }],
    [repositoryPath, repository],
    [branchPath, branch],
    [
      treesPath + expected.commit,
      {
        truncated: false,
        tree: [
          { path: ".github", sha: githubTree, type: "tree", mode: "040000" },
        ],
      },
    ],
    [
      treesPath + githubTree,
      {
        truncated: false,
        tree: [
          {
            path: "workflows",
            sha: workflowsTree,
            type: "tree",
            mode: "040000",
          },
        ],
      },
    ],
    [
      contentsPath,
      {
        truncated: false,
        tree: [
          {
            path: "ci.yml",
            size: 100,
            type: "blob",
            mode: "100644",
            sha: smokeBlobId,
          },
          {
            path: "alternate.yml",
            type: "blob",
            mode: "100644",
            size: 100,
            sha: alternateSha,
          },
        ],
      },
    ],
  ]);
  const token = "fixture-read-token";
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.github.com");
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer " + token,
    );
    const path = url.pathname + url.search;
    const count = (reads.get(path) ?? 0) + 1;
    reads.set(path, count);
    expect(responses.has(path)).toBe(true);
    const response = responses.get(path);
    const result = change ? change(path, response, count) : response;
    return result instanceof Response ? result : Response.json(result);
  };
  return {
    verify: () =>
      verifyRunnerGroup(
        {
          ...expected,
          assignment,
          alternate: observe,
          cancelledAlternate: cancelled,
        },
        token,
        transport,
        async (ms) => {
          sleeps.push(ms);
        },
      ),
    reads,
    sleeps,
  };
}

it("verifies exact membership and protected revision, and rechecks mutable settings", async () => {
  const fixture = github();
  const report = await fixture.verify();
  expect(report.status).toBe("verified");
  expect(report.checks.map(({ check }) => check)).toEqual([
    "group",
    "membership",
    "repository",
    "revision",
    "workflow",
    "group",
    "membership",
    "repository",
    "revision",
  ]);
  expect(fixture.reads.get(branchPath)).toBe(2);
  expect(JSON.stringify(report)).not.toContain("fixture-read-token");
});

it("fails closed for an incomplete list, wrong identity, bad workflow or policy drift", async () => {
  for (const [path, value] of [
    [membersPath, { ...members, total_count: 2 }],
    [membersPath, { ...members, repositories: [{ ...repository, id: 999 }] }],
    [
      repositoryPath,
      { ...repository, owner: { login: "example", type: "User" } },
    ],
    [branchPath, { ...branch, protected: false }],
    [
      contentsPath,
      {
        truncated: false,
        tree: [{ path: "ci.yml", type: "blob", mode: "120000", size: 100 }],
      },
    ],
    [
      contentsPath,
      {
        truncated: true,
        tree: [{ path: "ci.yml", type: "blob", mode: "100644", size: 100 }],
      },
    ],
  ] as const) {
    const report = await github((target, response) =>
      target === path ? value : response,
    ).verify();
    expect(report.status).toBe("failed");
  }
  const drift = await github((path, response, count) =>
    path === groupPath && count === 2
      ? { ...group, restricted_to_workflows: false }
      : response,
  ).verify();
  expect(drift.status).toBe("failed");
  expect(drift.checks.at(-1)).toMatchObject({
    check: "group",
    status: "failed",
  });
  const branchDrift = await github((path, response, count) =>
    path === repositoryPath && count === 2
      ? { ...repository, default_branch: "staging" }
      : response,
  ).verify();
  expect(branchDrift.checks.at(-1)).toMatchObject({
    check: "revision",
    status: "failed",
  });
});

it("returns a safe unavailable result when access fails", async () => {
  const report = await github((path, response) =>
    path === membersPath
      ? new Response("sensitive response", { status: 403 })
      : response,
  ).verify();
  expect(report.status).toBe("unavailable");
  expect(report.checks.at(-1)).toMatchObject({
    check: "membership",
    status: "unavailable",
  });
  expect(JSON.stringify(report)).not.toMatch(
    /sensitive response|fixture-read-token/,
  );
});

it("verifies the exact public staging attempt, reviewed smoke, runner assignment and deregistration", async () => {
  const fixture = github(undefined, assigned);
  const report = await fixture.verify();
  expect(report).toMatchObject({
    status: "verified",
    assignedJobId: job.id,
    assignment: assigned,
  });
  expect(report.checks.map(({ check }) => check)).toContain("deregistration");
  expect(report.checks.at(-1)).toMatchObject({
    check: "attempt",
    status: "verified",
  });
});

it("rejects changed public workflow contents, stale attempts and mismatched job evidence", async () => {
  const changedWorkflow = {
    truncated: false,
    tree: [
      {
        path: "ci.yml",
        type: "blob",
        mode: "100644",
        size: 100,
        sha: "d".repeat(40),
      },
    ],
  };
  const probes: [string, unknown, string][] = [
    [groupPath, group, "group"],
    [contentsPath, changedWorkflow, "workflow"],
    [attemptPath, { ...run, id: assigned.runId + 1 }, "attempt"],
    [attemptPath, { ...run, run_attempt: 1 }, "attempt"],
    [runPath, { ...run, run_attempt: 3 }, "attempt"],
    ...[
      { path: ".github/workflows/alternate.yml" },
      { event: "pull_request_target" },
      { head_branch: "topic" },
      { head_sha: "d".repeat(40) },
      { head_repository: { ...repository, id: 1010 } },
      { pull_requests: [{}] },
    ].map((change): [string, unknown, string] => [
      attemptPath,
      { ...run, ...change },
      "attempt",
    ]),
    ...[
      { runner_id: assigned.runnerId + 1 },
      { runner_group_id: expected.groupId + 1 },
      { runner_group_name: "Default" },
      { head_sha: "d".repeat(40) },
      { run_attempt: 1 },
      { status: "in_progress" },
      { conclusion: "failure" },
      { labels: ["linux"] },
      { steps: [] },
      { steps: [...job.steps, ...job.steps] },
      { steps: [{ ...job.steps[0], conclusion: "skipped" }] },
    ].map((change): [string, unknown, string] => [
      jobsPath,
      { total_count: 1, jobs: [{ ...job, ...change }] },
      "assignment",
    ]),
    [jobsPath, { total_count: 2, jobs: [job] }, "assignment"],
    [
      runnersPath,
      { total_count: 1, runners: [{ id: assigned.runnerId }] },
      "deregistration",
    ],
  ];
  for (const [path, value, check] of probes) {
    const report = await github(
      (target, response) => (target === path ? value : response),
      assigned,
    ).verify();
    expect(report.status).toBe("failed");
    expect(report.checks.at(-1)).toMatchObject({ check, status: "failed" });
  }
  const denied = await github(
    (target, response) =>
      target === runnersPath
        ? new Response("private", { status: 403 })
        : response,
    assigned,
  ).verify();
  expect(denied.status).toBe("unavailable");
  expect(JSON.stringify(denied)).not.toMatch(/fixture-read-token|"private"/);
});

it("requires complete, distinct IDs across the organization's runner pages", async () => {
  const first = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
  const inspect = (last: unknown) =>
    runnerHasDeregistered(
      async (path) =>
        path.endsWith("page=1") ? { total_count: 101, runners: first } : last,
      "example",
      8001,
    );
  expect(await inspect({ total_count: 101, runners: [{ id: 102 }] })).toBe(
    true,
  );
  for (const last of [
    { total_count: 100, runners: [] },
    { total_count: 101, runners: [] },
    { total_count: 101, runners: [{ id: 1 }] },
    { total_count: 101, runners: [{ id: 8001 }] },
  ])
    expect(await inspect(last)).toBe(false);
});

it("requires all assignment identifiers to be positive safe integers", () => {
  for (const input of [
    { runId: 1 },
    { ...assigned, attempt: 0 },
    { ...assigned, runnerId: Number.MAX_SAFE_INTEGER + 1 },
  ])
    expect(publicAssignment.safeParse(input).success).toBe(false);
});

it("pins the manually dispatched alternate with the same group and scheduling labels", () => {
  const allowed = parse(smokeTemplate.toString("utf8"));
  const candidate = parse(alternateTemplate.toString("utf8"));
  expect(Object.keys(candidate.on)).toEqual(["workflow_dispatch"]);
  expect(candidate.permissions).toEqual({});
  expect(Object.keys(candidate.jobs)).toEqual(["alternate"]);
  expect(candidate.jobs.alternate["runs-on"]).toEqual(
    allowed.jobs.staging["runs-on"],
  );
  expect(candidate.jobs.alternate.if).toBe(allowed.jobs.staging.if);
  expect(candidate.jobs.alternate.steps).toHaveLength(1);
  expect(candidate.jobs.alternate.steps[0]).toMatchObject({
    run: expect.stringContaining("exit 1"),
  });
});

it("records a stable queued attempt while the dedicated runner remains online and idle", async () => {
  const fixture = github(undefined, undefined, { ...alternate, seconds: 17 });
  const report = await fixture.verify();
  expect(report).toMatchObject({
    status: "verified",
    alternateObservation: { jobId: 141, group: stagingGroup, samples: 5 },
  });
  expect(fixture.sleeps).toEqual([5000, 5000, 5000, 2000]);
  expect(fixture.reads.get(groupRunners)).toBe(10);
  expect(fixture.reads.get(alternateAttempt)).toBe(5);
  expect(fixture.reads.get(alternatePath)).toBe(2);
  expect(fixture.reads.get(groupPath)).toBe(2);
});

it("rejects assignment, unavailable capacity, different jobs and policy drift", async () => {
  const mismatches: [string, unknown, number][] = [
    [
      alternateJobs,
      {
        total_count: 1,
        jobs: [{ ...queuedJob, runner_id: alternate.runnerId }],
      },
      2,
    ],
    [alternateJobs, { total_count: 1, jobs: [{ ...queuedJob, id: 142 }] }, 2],
    [
      alternateJobs,
      { total_count: 1, jobs: [{ ...queuedJob, status: "waiting" }] },
      1,
    ],
    [
      alternateJobs,
      {
        total_count: 1,
        jobs: [{ ...queuedJob, labels: ["self-hosted", "windows"] }],
      },
      1,
    ],
    [alternateAttempt, { ...queuedRun, run_attempt: 2 }, 2],
    [
      alternatePath,
      { ...queuedRun, status: "completed", conclusion: "cancelled" },
      2,
    ],
    [
      groupRunners,
      { total_count: 1, runners: [{ ...idleRunner, busy: true }] },
      2,
    ],
    [
      groupRunners,
      { total_count: 1, runners: [{ ...idleRunner, status: "offline" }] },
      3,
    ],
    [
      groupRunners,
      { total_count: 1, runners: [{ ...idleRunner, id: 8002 }] },
      1,
    ],
    [groupRunners, { total_count: 2, runners: [idleRunner] }, 1],
    [
      groupPath,
      {
        ...group,
        name: stagingGroup,
        selected_workflows: [reference, "example/project/alternate.yml"],
      },
      2,
    ],
    [
      contentsPath,
      {
        truncated: false,
        tree: [
          {
            path: "ci.yml",
            type: "blob",
            mode: "100644",
            size: 100,
            sha: smokeBlobId,
          },
        ],
      },
      1,
    ],
  ];
  for (const [path, value, after] of mismatches)
    expect(
      (
        await github(
          (p, r, n) => (p === path && n >= after ? value : r),
          undefined,
          alternate,
        ).verify()
      ).status,
    ).toBe("failed");

  const unavailable = await github(
    (path, response) =>
      path === groupRunners
        ? new Response("private failure", { status: 403 })
        : response,
    undefined,
    alternate,
  ).verify();
  expect(unavailable.status).toBe("unavailable");
  expect(JSON.stringify(unavailable)).not.toMatch(
    /private failure|fixture-read-token/,
  );
});

it("requires mutually exclusive verified assignment and alternate inputs with a bounded window", () => {
  for (const input of [
    { ...expected, alternate: { ...alternate, workflow: expected.workflow } },
    { ...expected, alternate: { ...alternate, seconds: 14 } },
    { ...expected, alternate: { ...alternate, seconds: 121 } },
    { ...expected, alternate, assignment: assigned },
    { ...expected, cancelledAlternate },
    {
      ...expected,
      assignment: assigned,
      cancelledAlternate: { ...cancelledAlternate, runId: assigned.runId },
    },
    {
      ...expected,
      assignment: assigned,
      cancelledAlternate: {
        ...cancelledAlternate,
        workflow: expected.workflow,
      },
    },
  ])
    expect(expectedRunnerGroup.safeParse(input).success).toBe(false);
});

it("verifies cancellation without assignment before the approved smoke on the reviewed runner", async () => {
  const cancelledAt = "2026-01-01T00:00:30Z";
  const approvedStartedAt = "2026-01-01T00:00:45Z";
  const cancelledRun = {
    ...queuedRun,
    status: "completed",
    conclusion: "cancelled",
  };
  const cancelledJob = {
    ...queuedJob,
    status: "completed",
    conclusion: "cancelled",
    completed_at: cancelledAt,
  };
  const pair = (
    override?: (path: string, response: unknown, count: number) => unknown,
  ) =>
    github(
      (path, response, count) => {
        if (path === alternatePath || path === alternateAttempt)
          response = cancelledRun;
        if (path === alternateJobs)
          response = { total_count: 1, jobs: [cancelledJob] };
        if (path === jobsPath)
          response = {
            total_count: 1,
            jobs: [{ ...job, started_at: approvedStartedAt }],
          };
        return override ? override(path, response, count) : response;
      },
      assigned,
      undefined,
      cancelledAlternate,
    );
  const fixture = pair();
  expect(await fixture.verify()).toMatchObject({
    status: "verified",
    assignedJobId: 123,
    cancelledObservation: { jobId: 141, cancelledAt, approvedStartedAt },
  });
  expect(fixture.sleeps).toHaveLength(0);
  expect(fixture.reads.get(alternateAttempt)).toBe(1);
  expect(fixture.reads.get(alternatePath)).toBe(1);
  expect(fixture.reads.get(groupPath)).toBe(2);

  for (const [path, invalid] of [
    [jobsPath, { total_count: 1, jobs: [job] }],
    [alternateAttempt, queuedRun],
    [alternatePath, { ...cancelledRun, run_attempt: 2 }],
    ...[
      { runner_id: assigned.runnerId },
      { runner_id: 9999 },
      { runner_name: "unexpected-runner" },
      { steps: [{ conclusion: "success" }] },
      { completed_at: approvedStartedAt },
      { completed_at: "2026-01-01T00:01:00Z" },
      { completed_at: null },
    ].map((change) => [
      alternateJobs,
      { total_count: 1, jobs: [{ ...cancelledJob, ...change }] },
    ]),
  ]) {
    const report = await pair((target, response) =>
      target === path ? invalid : response,
    ).verify();
    expect(report.status).toBe("failed");
    expect(report.checks.at(-1)).toMatchObject({
      check: "alternate-cancelled",
      status: "failed",
    });
  }
  const unavailable = await pair((path, response) =>
    path === alternateJobs
      ? new Response("private response", { status: 403 })
      : response,
  ).verify();
  expect(unavailable.status).toBe("unavailable");
  expect(JSON.stringify(unavailable)).not.toMatch(
    /private response|fixture-read-token/,
  );
});
