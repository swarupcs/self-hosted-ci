import { expect, it, vi } from "vitest";
import {
  knownContainerRequirements,
  QueuedWorkflowCompatibility,
} from "../../apps/api/src/queued-workflow-compatibility.js";
import type { GitHub } from "../../src/github/github.client.js";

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
  expect(Object.fromEntries(knownContainerRequirements(workflow))).toEqual({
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
    knownContainerRequirements(`jobs:
  build: { container: 'ubuntu:24.04' }
  steps:
    ${dynamic}
`).size,
  ).toBe(0);
});

it("rejects ambiguous display names and invalid YAML", () => {
  expect(
    knownContainerRequirements(`jobs:
  build: { name: Test, container: 'ubuntu:24.04' }
  regular: { name: Test, steps: [{run: 'pnpm check'}] }
`).size,
  ).toBe(0);
  expect(knownContainerRequirements("jobs: [\n").size).toBe(0);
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
