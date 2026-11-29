import { describe, expect, it } from "vitest";
import {
  inspectRunnerRouting,
  routingMigration,
} from "../../apps/api/src/inventory.js";

import { guardedWorkflow } from "../fixtures/runner-routing.js";

describe("workflow runner routing inspection", () => {
  const source = guardedWorkflow("PROJECT_SELF_HOSTED_CI");
  it("recognizes a guarded hosted/self-hosted push pair", () => {
    expect(inspectRunnerRouting(source, "personal-ci").switches).toEqual([
      {
        variable: "PROJECT_SELF_HOSTED_CI",
        branch: "main",
        labels: ["self-hosted", "linux", "personal-ci", "monorepo"],
        dispatchSelfHosted: true,
      },
    ]);
  });
  it.each([
    source.replace("workflow_dispatch:", "pull_request_target:"),
    source.replace("personal-ci", "other-instance"),
    source.replace("branches: [main]", "branches: [main, development]"),
    source.replace(
      "github.event_name == 'workflow_dispatch' || ",
      "github.event_name == 'pull_request' || ",
    ),
    source + "env:\n  EXTRA: ${{ vars.PROJECT_SELF_HOSTED_CI }}\n",
  ])("leaves an unsafe or ambiguous flag unmanaged", (workflow) => {
    expect(inspectRunnerRouting(workflow, "personal-ci").switches).toEqual([]);
  });
  it("generates a reviewed change for a static Ubuntu job and recognizes it on the next scan", () => {
    const job = inspectRunnerRouting(
      "on: push\njobs: {check: {runs-on: ubuntu-latest}}",
      "personal-ci",
    ).jobs[0]!;
    const replacement = routingMigration(
      job,
      99,
      "main",
      "personal-ci",
      "node",
    );
    const reviewed =
      "on: [push, pull_request]\njobs:\n  check:\n    " + replacement;
    expect(
      inspectRunnerRouting(reviewed, "personal-ci").switches[0],
    ).toMatchObject({
      variable: "CI_SELF_HOSTED_99_CHECK",
      branch: "main",
      labels: ["self-hosted", "linux", "personal-ci", "node"],
      dispatchSelfHosted: false,
    });
  });
  it("suggests a reviewed migration for the guarded legacy VPS selector", () => {
    const legacy =
      "on: push\njobs:\n  check:\n    runs-on: ${{ (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && startsWith(vars.CI_RUNNER, 'vps-linux') && 'vps-linux' || 'ubuntu-latest' }}";
    const report = inspectRunnerRouting(legacy, "personal-ci");
    expect(report.switches).toEqual([]);
    expect(
      routingMigration(report.jobs[0]!, 42, "main", "personal-ci", "node"),
    ).toContain("CI_SELF_HOSTED_42_CHECK");
  });
  it("leaves a dynamic legacy runner selector unmanaged", () => {
    const legacy =
      "on: push\njobs:\n  check:\n    runs-on: ${{ startsWith(vars.CI_RUNNER, 'vps-linux') && 'vps-linux' || 'ubuntu-latest' }}";
    const report = inspectRunnerRouting(legacy, "personal-ci");
    expect(report.switches).toEqual([]);
    expect(report.references).toEqual(["CI_RUNNER"]);
  });
});
