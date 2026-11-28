import { it, expect } from "vitest";
import { inspectWorkflow } from "../../apps/api/src/inventory.js";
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
