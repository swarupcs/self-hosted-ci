import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { database } from "@self-hosted-ci/database";
import { z } from "zod";
import {
  inspectStagingRun,
  stagingMatrix,
  stagingRun,
} from "./staging-acceptance.js";

import {
  stagingRepositoryName,
  verifyStagingOnGitHub,
} from "./staging-github.js";
import { inspectStagingSwitch } from "./staging-switch.js";

const usage = `Usage: pnpm verify:staging --repository ID --run ID --attempt N
  --commit SHA --worker UUID --architecture amd64|arm64 [--wait-seconds N]
  [--require-isolation]
  Or: pnpm verify:staging --matrix FILE --repository-name owner/name [--switch UUID] [--wait-seconds N]

Set STAGING_DATABASE_URL to a read-only connection for the staging database.
To check GitHub directly, set STAGING_GITHUB_TOKEN and pass --repository-name owner/name.
--require-isolation requires the current smoke workflow and direct GitHub verification.
The matrix verifies one run per architecture with isolation and direct GitHub checks.
With --switch, the source job must span the switch request and finish before target provisioning.
Output is JSON. Exit 0 means passed, 1 means failed, 2 means the command could
not run, and 3 means evidence was still pending at the deadline.`;

async function readMatrix(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const buffer = Buffer.alloc(4097);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size >= buffer.length)
      throw new Error("Invalid staging matrix file");
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw new Error("Staging matrix file changed");
    return stagingMatrix.parse(
      JSON.parse(buffer.toString("utf8", 0, bytesRead)),
    );
  } finally {
    await file.close();
  }
}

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
      "require-isolation": { type: "boolean", default: false },
      matrix: { type: "string" },
      switch: { type: "string" },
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
    "require-isolation": requireIsolation,
    matrix,
    switch: switchOption,
    ...args
  } = options;
  delete args.help;
  const input = stagingRun.safeParse(args);
  const strict = requireIsolation || matrix !== undefined;
  const operation = z.uuid().optional().safeParse(switchOption);
  const waitSeconds = z
    .string()
    .regex(/^(0|[1-9][0-9]{0,3})$/)
    .transform(Number)
    .pipe(z.number().max(900))
    .safeParse(wait);
  const url = process.env.STAGING_DATABASE_URL;
  const token = process.env.STAGING_GITHUB_TOKEN;
  if (
    (matrix === undefined ? !input.success : Object.keys(args).length > 0) ||
    !waitSeconds.success ||
    !operation.success ||
    (operation.data !== undefined && matrix === undefined) ||
    !url ||
    (strict && (!token || !repositoryName)) ||
    !!token !== !!repositoryName ||
    (repositoryName && !stagingRepositoryName.safeParse(repositoryName).success)
  ) {
    console.error(usage);
    return 2;
  }

  const runs = input.success
    ? [input.data]
    : await readMatrix(matrix!).catch(() => null);
  if (!runs) {
    console.error(
      "Pass a readable JSON matrix with separate AMD64 and ARM64 runs and workers from the same staging repository and commit.",
    );
    return 2;
  }
  const db = database(url, {
    applicationName: "self-hosted-ci-staging-verifier",
    max: 1,
    statementTimeoutMs: 5000,
  });
  try {
    const inspectRun = async (run: z.infer<typeof stagingRun>) => {
      const report = await inspectStagingRun(db, run, strict);
      if (report.status !== "passed" || !repositoryName || !token)
        return report;
      const result = await verifyStagingOnGitHub(report, repositoryName, token);
      return { ...report, ...result };
    };
    const inspect = async () => {
      if (matrix === undefined) return inspectRun(runs[0]!);
      const reports = await Promise.all(runs.map(inspectRun));
      const status = reports.some(({ status }) => status === "failed")
        ? "failed"
        : reports.every(({ status }) => status === "passed")
          ? "passed"
          : "pending";
      if (operation.data && status === "passed") {
        const verified = reports.flatMap((run) =>
          run.status === "passed" &&
          "githubVerified" in run &&
          run.githubVerified
            ? [run]
            : [],
        );
        const cutover =
          verified.length === reports.length
            ? await inspectStagingSwitch(db, operation.data, verified)
            : {
                status: "failed" as const,
                operation: operation.data,
                reason: "Both smoke runs must be verified directly with GitHub",
              };
        return { status: cutover.status, runs: reports, cutover };
      }
      return { status, runs: reports };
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
