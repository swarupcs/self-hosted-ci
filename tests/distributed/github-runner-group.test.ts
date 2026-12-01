import { expect, it } from "vitest";
import { matchesRunnerGroup } from "../../apps/api/src/github-runner-group.js";

const expected = {
  organization: "example",
  repository: "project",
  repositoryId: 1001,
  groupId: 1002,
  workflow: ".github/workflows/ci.yml",
  commit: "a".repeat(40),
};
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
