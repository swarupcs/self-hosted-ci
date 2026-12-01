import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { database } from "@self-hosted-ci/database";
import { z } from "zod";
import { inspectStagingRun, stagingRun } from "./staging-acceptance.js";

import {
  stagingRepositoryName,
  verifyStagingOnGitHub,
} from "./staging-github.js";

const usage = `Usage: pnpm verify:staging --repository ID --run ID --attempt N
  --commit SHA --worker UUID --architecture amd64|arm64 [--wait-seconds N]

Set STAGING_DATABASE_URL to a read-only connection for the staging database.
To check GitHub directly, set STAGING_GITHUB_TOKEN and pass --repository-name owner/name.
Output is JSON. Exit 0 means passed, 1 means failed, 2 means the command could
not run, and 3 means evidence was still pending at the deadline.`;

async function main() {
  const options = parseArgs({
    options: {
      repository: { type: "string" },
      "repository-name": { type: "string" },
      run: { type: "string" },
      attempt: { type: "string" },
      commit: { type: "string" },
      worker: { type: "string" },
      architecture: { type: "string" },
      "wait-seconds": { type: "string", default: "0" },
      help: { type: "boolean" },
    },
  }).values;
  if (options.help) {
    console.log(usage);
    return 0;
  }

  const {
    "wait-seconds": wait,
    "repository-name": repositoryName,
    ...args
  } = options;
  delete args.help;
  const input = stagingRun.safeParse(args);
  const waitSeconds = z
    .string()
    .regex(/^(0|[1-9][0-9]{0,3})$/)
    .transform(Number)
    .pipe(z.number().max(900))
    .safeParse(wait);
  const url = process.env.STAGING_DATABASE_URL;
  const token = process.env.STAGING_GITHUB_TOKEN;
  if (
    !input.success ||
    !waitSeconds.success ||
    !url ||
    !!token !== !!repositoryName ||
    (repositoryName && !stagingRepositoryName.safeParse(repositoryName).success)
  ) {
    console.error(usage);
    return 2;
  }

  const db = database(url, {
    applicationName: "self-hosted-ci-staging-verifier",
    max: 1,
    statementTimeoutMs: 5000,
  });
  try {
    const inspect = async () => {
      const report = await inspectStagingRun(db, input.data);
      if (report.status !== "passed" || !repositoryName || !token)
        return report;
      const result = await verifyStagingOnGitHub(report, repositoryName, token);
      return { ...report, ...result };
    };
    const deadline = performance.now() + waitSeconds.data * 1000;
    let report = await inspect();
    while (report.status === "pending" && performance.now() < deadline) {
      await setTimeout(
        Math.min(5000, Math.max(0, deadline - performance.now())),
      );
      report = await inspect();
    }
    console.log(JSON.stringify(report, null, 2));
    return report.status === "passed" ? 0 : report.status === "failed" ? 1 : 3;
  } finally {
    await db.pool.end();
  }
}

try {
  process.exitCode = await main();
} catch {
  console.error(
    "Staging verification could not run. Check its options, database access, installed schema, and any GitHub read permissions.",
  );
  process.exitCode = 2;
}
