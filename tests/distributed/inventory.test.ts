import { it, expect } from "vitest";
import { inspectWorkflow } from "../../apps/api/src/inventory.js";
import { stackEvidence } from "../../apps/api/src/repository-stack.js";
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
