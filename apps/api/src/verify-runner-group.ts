import { parseArgs } from "node:util";
import {
  expectedRunnerGroup,
  verifyRunnerGroup,
} from "./github-runner-group.js";

const usage = `Usage: pnpm verify:runner-group --organization ORG --repository REPO
  --repository-id ID --group-id ID --workflow .github/workflows/WORKFLOW.yml
  --commit SHA [--run-id ID --attempt N --runner-id ID]
  Or use --alternate-workflow PATH --alternate-run-id ID --alternate-attempt N
  --runner-id ID [--observe-seconds 30] to observe an alternate staging workflow.

Set CI_RUNNER_GROUP_GITHUB_TOKEN in the protected environment.
Output is JSON. Exit 0 means verified, 1 means settings did not match, and
2 means invalid input or unavailable evidence.`;

function githubId(value: string | undefined) {
  return value && /^[1-9][0-9]{0,15}$/.test(value) ? Number(value) : undefined;
}

async function main() {
  const { values } = parseArgs({
    options: {
      organization: { type: "string" },
      repository: { type: "string" },
      "repository-id": { type: "string" },
      "group-id": { type: "string" },
      workflow: { type: "string" },
      commit: { type: "string" },
      "run-id": { type: "string" },
      attempt: { type: "string" },
      "runner-id": { type: "string" },
      "alternate-workflow": { type: "string" },
      "alternate-run-id": { type: "string" },
      "alternate-attempt": { type: "string" },
      "observe-seconds": { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return 0;
  }
  const alternate = [
    values["alternate-workflow"],
    values["alternate-run-id"],
    values["alternate-attempt"],
    values["observe-seconds"],
  ].some((value) => value !== undefined);
  const input = expectedRunnerGroup.safeParse({
    organization: values.organization,
    repository: values.repository,
    repositoryId: githubId(values["repository-id"]),
    groupId: githubId(values["group-id"]),
    workflow: values.workflow,
    commit: values.commit,
    assignment: [
      values["run-id"],
      values.attempt,
      alternate ? undefined : values["runner-id"],
    ].some((v) => v !== undefined)
      ? {
          runId: githubId(values["run-id"]),
          attempt: githubId(values.attempt),
          runnerId: githubId(values["runner-id"]),
        }
      : undefined,
    alternate: alternate
      ? {
          workflow: values["alternate-workflow"],
          runId: githubId(values["alternate-run-id"]),
          attempt: githubId(values["alternate-attempt"]),
          runnerId: githubId(values["runner-id"]),
          seconds:
            values["observe-seconds"] === undefined
              ? undefined
              : /^[1-9][0-9]{0,2}$/.test(values["observe-seconds"])
                ? Number(values["observe-seconds"])
                : NaN,
        }
      : undefined,
  });
  const token = process.env.CI_RUNNER_GROUP_GITHUB_TOKEN;
  if (!input.success || !token || !/^[\x21-\x7e]{1,512}$/.test(token)) {
    console.error(usage);
    return 2;
  }
  const report = await verifyRunnerGroup(input.data, token);
  console.log(JSON.stringify(report, null, 2));
  return report.status === "verified" ? 0 : report.status === "failed" ? 1 : 2;
}

try {
  process.exitCode = await main();
} catch {
  console.error("Could not verify GitHub runner group settings.\n" + usage);
  process.exitCode = 2;
}
