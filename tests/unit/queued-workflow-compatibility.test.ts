import { expect, it, vi } from "vitest";
import {
  inspectQueuedWorkflow,
  QueuedWorkflowCompatibility,
} from "../../apps/api/src/queued-workflow-compatibility.js";
import type { GitHub } from "../../src/github/github.client.js";
import { inspectWorkflowActions } from "../../apps/api/src/workflow-actions.js";

const requirements = (source: string) =>
  inspectQueuedWorkflow(source, "ci.yml").requirements;

const workflow = `jobs:
  build:
    name: Build image
    container: ubuntu:24.04
  test:
    services:
      db:
        image: postgres:18
  inspect:
    steps:
      - uses: docker://alpine:3
  lint:
    steps:
      - uses: docker://alpine:3
        if: false
  dynamic:
    container: \${{ vars.IMAGE }}
`;

it("finds statically required job containers, services, and Docker actions", () => {
  expect(Object.fromEntries(requirements(workflow))).toEqual({
    "Build image": expect.stringContaining("job container"),
    test: expect.stringContaining("service containers"),
    inspect: expect.stringContaining("Docker action"),
  });
});

it.each([
  "strategy: {matrix: {node: [22, 24]}}",
  "name: 'Test ${{ vars.SUITE }}'",
  "uses: ./.github/workflows/test.yml",
])("leaves workflow labels with %s to normal scheduling", (dynamic) => {
  expect(
    requirements(`jobs:
  build: { container: 'ubuntu:24.04' }
  steps:
    ${dynamic}
`).size,
  ).toBe(0);
});

it("rejects ambiguous display names and invalid YAML", () => {
  expect(
    requirements(`jobs:
  build: { name: Test, container: 'ubuntu:24.04' }
  regular: { name: Test, steps: [{run: 'pnpm check'}] }
`).size,
  ).toBe(0);
  expect(requirements("jobs: [\n").size).toBe(0);
});

it("inspects only unconditional actions for uniquely identified jobs", () => {
  const { actions } = inspectQueuedWorkflow(
    `jobs:
  build:
    steps:
      - uses: owner/app/conditional@main
        if: false
      - uses: owner/app/action@main
  duplicate:
    name: repeat
    steps:
      - uses: owner/app/action@main
  other:
    name: repeat
    steps:
      - run: echo repeat
`,
    "ci.yml",
  );
  expect(actions).toEqual([
    { job: "build", workflow: "ci.yml", reference: "owner/app/action@main" },
  ]);
});

it("keeps cached evidence scoped to the pinned workflow and handles unavailable source", async () => {
  const getContent = vi
    .fn()
    .mockResolvedValueOnce({
      data: {
        type: "file",
        encoding: "base64",
        size: Buffer.byteLength(workflow),
        content: Buffer.from(workflow).toString("base64"),
      },
    })
    .mockRejectedValueOnce({ status: 404 });
  const repositoryAuthorization = vi.fn().mockResolvedValue({});
  const github = {
    c: { github: { owner: "owner" } },
    api: { rest: { repos: { getContent } } },
    blockedUntil: 0,
    repositoryAuthorization,
  } as unknown as GitHub;
  const check = new QueuedWorkflowCompatibility(github);
  const row = {
    repo_id: "10",
    repo_name: "private-repo",
    metadata: { name: "Build image" },
    run_metadata: {
      head_sha: "a".repeat(40),
      path: ".github/workflows/main.yml",
    },
  };
  const next = {
    ...row,
    run_metadata: { ...row.run_metadata, head_sha: "b".repeat(40) },
  };
  const budget = { remaining: 1 };
  expect(await check.check(row, budget)).toContain("job container");
  expect(check.known(row)).toContain("job container");
  expect(check.known(next)).toBeUndefined();
  expect(await check.check(next, budget)).toBeUndefined();
  expect(getContent).toHaveBeenCalledTimes(1);
  expect(await check.check(next, { remaining: 1 })).toBeUndefined();
  expect(await check.check(next, { remaining: 1 })).toBeUndefined();
  expect(check.known(row)).toContain("job container");
  expect(getContent.mock.calls.map(([args]) => args.ref)).toEqual([
    row.run_metadata.head_sha,
    next.run_metadata.head_sha,
  ]);
});

it("does not inspect checkout-relative, conditional, mutable or external action dependencies", async () => {
  const ref = "c".repeat(40);
  const repository = { owner: "owner", repo: "app", ref };
  const read = vi.fn(async (path: string) => {
    if (path === "composite/action.yaml")
      return `runs:
  using: composite
  steps:
    - uses: docker://alpine:3
      if: false
    - uses: owner/app/docker@${ref}
      if: \${{ inputs.enabled }}
    - uses: owner/app/docker@main
    - uses: external/docker@${ref}
    - uses: ./docker
`;
    return undefined;
  });
  const usage = { workflow: "ci.yml", job: "test" };
  const report = await inspectWorkflowActions(
    repository,
    [
      { ...usage, reference: `owner/app/composite@${ref}` },
      { ...usage, reference: `external/docker@${ref}` },
      { ...usage, reference: "owner/app/docker@main" },
      { ...usage, reference: "./docker" },
    ],
    read,
    { queued: true },
  );
  expect(read.mock.calls).toEqual([
    ["composite/action.yml", ref],
    ["composite/action.yaml", ref],
  ]);
  expect(report).toEqual({
    complete: true,
    findings: [
      {
        ...usage,
        reference: `owner/app/composite@${ref}`,
        runtime: "composite",
        status: "inspected",
      },
    ],
  });
});

it("limits missing action manifest reads across a queued workflow", async () => {
  const ref = "d".repeat(40);
  const read = vi.fn(async () => undefined);
  const report = await inspectWorkflowActions(
    { owner: "owner", repo: "app", ref },
    Array.from({ length: 8 }, (_, job) => ({
      workflow: "ci.yml",
      job: String(job),
      reference: `owner/app/job${job}@${ref}`,
    })),
    read,
    { queued: true },
  );
  expect(read).toHaveBeenCalledTimes(6);
  expect(report.complete).toBe(false);
  expect(report.findings.every(({ status }) => status === "unavailable")).toBe(
    true,
  );
});
