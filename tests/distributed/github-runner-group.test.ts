import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";
import {
  publicAssignment,
  runnerHasDeregistered,
} from "../../apps/api/src/github-public-assignment.js";
import {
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

function github(
  change?: (path: string, response: unknown, count: number) => unknown,
  assignment?: typeof assigned,
) {
  const reads = new Map<string, number>();
  const responses = new Map<string, unknown>([
    [groupPath, assignment ? { ...group, name: stagingGroup } : group],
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
      verifyRunnerGroup({ ...expected, assignment }, token, transport),
    reads,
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
