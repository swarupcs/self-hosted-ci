import { it, expect } from "vitest";
import { inspectWorkflow } from "../../apps/api/src/inventory.js";
import { stackEvidence } from "../../apps/api/src/repository-stack.js";
import { inspectActionManifest } from "../../apps/api/src/action-manifest.js";

it("reports Docker actions and extracts only the references of composite steps", () => {
  expect(
    inspectActionManifest("runs: {using: docker, image: Dockerfile}"),
  ).toEqual({
    runtime: "docker",
    references: [],
  });
  expect(
    inspectActionManifest(`runs:
  using: composite
  steps:
    - uses: ./.github/actions/child
    - run: example`),
  ).toEqual({
    runtime: "composite",
    references: ["./.github/actions/child"],
  });
  expect(() => inspectActionManifest("runs: {using: composite}")).toThrow();
  expect(() => inspectActionManifest("runs: {using: unknown}")).toThrow();
});
it("distinguishes portable labels from unsupported containers and hosted jobs", () => {
  const inventory = inspectWorkflow(`jobs:
  native:
    runs-on: [self-hosted, linux, personal-ci, node]
    steps: [{run: pnpm test}]
  hosted:
    runs-on: ubuntu-latest
  nested:
    runs-on: [self-hosted, linux, personal-ci, node, x64]
    services: {db: {image: postgres}}
    steps: [{run: sudo apt-get update}]
`);
  expect(inventory[0]?.architecture).toBe("portable");
  expect(inventory[0]?.status).toBe("labels-compatible");
  expect(inventory[1]?.status).toBe("requires-review");
  expect(inventory[2]?.reasons).toContain("Service containers are unsupported");
});

it("reports bounded YAML locations and prevents browser system installs from becoming migration candidates", () => {
  const [job] = inspectWorkflow(`on: push
jobs:
  browser:
    runs-on: ubuntu-latest
    strategy: {matrix: {node: [22, 24]}}
    steps:
      - run: pnpm exec playwright install --with-deps
      - uses: actions/upload-artifact@v4
      - null
`);
  expect(job).toMatchObject({
    line: 4,
    features: {
      matrix: true,
      browser: true,
      browserSystemInstall: true,
      artifacts: true,
    },
  });
  expect(job?.migrationFallback).toBeUndefined();
});

it("reports technology evidence without inferring infrastructure from database client packages", () => {
  const evidence = stackEvidence(
    ["package.json", "pnpm-workspace.yaml", "turbo.json"],
    {
      packageManager: "pnpm@10",
      dependencies: { next: "15", pg: "8", ioredis: "5" },
    },
  );
  expect(evidence).toContainEqual({
    technology: "PostgreSQL client",
    source: "package.json dependency pg",
    confidence: "medium",
  });
  expect(evidence.map(({ technology }) => technology)).toEqual(
    expect.arrayContaining([
      "Next.js",
      "Turborepo",
      "pnpm workspaces",
      "Redis client",
    ]),
  );
  expect(evidence.some(({ technology }) => technology === "PostgreSQL")).toBe(
    false,
  );
});

it("traverses local reusable workflows once and excludes unreviewed external references", async () => {
  const { inspectWorkflowDependencies, reviewedWorkflowCatalog } =
    await import("../../apps/api/src/workflow-dependencies.js");
  const root = inspectWorkflow(`jobs:
  call:
    uses: ./.github/workflows/child.yml
`);
  expect(root[0]?.features.reusable).toBe(true);
  const calls: string[] = [];
  const result = await inspectWorkflowDependencies(
    { owner: "example", repo: "sample", ref: "main" },
    [
      {
        job: "local",
        reference: "./.github/workflows/child.yml",
        revision: null,
        pinned: false,
      },
      {
        job: "remote",
        reference: "other/repo/.github/workflows/ci.yml@main",
        revision: "main",
        pinned: false,
      },
    ],
    async (target) => {
      calls.push(target.path);
      return `on: workflow_call
jobs:
  circular:
    uses: ./.github/workflows/child.yml
`;
    },
    "personal-ci",
  );
  expect(calls).toEqual([".github/workflows/child.yml"]);
  expect(result.complete).toBe(false);
  expect(result.dependencies.map(({ status }) => status)).toEqual([
    "inspected",
    "untrusted-reference",
  ]);
  expect(reviewedWorkflowCatalog("main")).toEqual([]);
  expect(
    reviewedWorkflowCatalog("a".repeat(40)).every(({ reference }) =>
      reference.endsWith("a".repeat(40)),
    ),
  ).toBe(true);
});
