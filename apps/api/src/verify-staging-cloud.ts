import { parseArgs } from "node:util";
import { database } from "@self-hosted-ci/database";
import { z } from "zod";
import { inspectStagingCloudLifecycle } from "./staging-cloud-lifecycle.js";

const usage = `Usage: pnpm verify:staging-cloud --worker UUID --request UUID --instance ID --since UTC_TIMESTAMP

Set STAGING_DATABASE_URL to a read-only staging database connection.
Exit 0 means passed, 1 means conflicting evidence, 2 means unavailable, and 3 means pending.`;

async function main() {
  const { values } = parseArgs({
    options: {
      worker: { type: "string" },
      request: { type: "string" },
      instance: { type: "string" },
      since: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return 0;
  }
  const uuid = z.uuid().transform((value) => value.toLowerCase());
  const input = z
    .object({
      worker: uuid,
      request: uuid,
      instance: z
        .string()
        .regex(/^[1-9][0-9]{0,15}$/)
        .transform(Number)
        .pipe(z.number().int().positive()),
      since: z.iso
        .datetime()
        .refine((value) => Date.parse(value) <= Date.now()),
    })
    .safeParse(values);
  const url = process.env.STAGING_DATABASE_URL;
  if (!input.success || !url) {
    console.error(usage);
    return 2;
  }
  const { worker, request, instance: instanceId, since } = input.data;
  const db = database(url, {
    applicationName: "self-hosted-ci-staging-cloud-verifier",
    max: 1,
    statementTimeoutMs: 5000,
  });
  try {
    const report = await inspectStagingCloudLifecycle(db, {
      worker,
      request,
      instanceId,
      since,
    });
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
    "Staging cloud lifecycle verification could not run. Check its options and read-only database access.",
  );
  process.exitCode = 2;
}
