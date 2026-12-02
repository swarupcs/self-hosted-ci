import { parseArgs } from "node:util";
import { database } from "@self-hosted-ci/database";
import { z } from "zod";
import {
  inspectNetworkRecovery,
  recoveryInput,
} from "./network-recovery-evidence.js";

const usage = `Usage: pnpm verify:staging-network --worker UUID --since UTC_TIMESTAMP
  --input firewall|routes|addresses|dns [--offline-seconds N]

Set STAGING_DATABASE_URL to a read-only staging database connection.
Exit 0 means passed, 1 means conflicting evidence, 2 means unavailable, and 3 means pending.`;

async function main() {
  const { values } = parseArgs({
    options: {
      worker: { type: "string" },
      since: { type: "string" },
      input: { type: "string" },
      "offline-seconds": { type: "string", default: "45" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return 0;
  }
  const input = z
    .object({
      worker: z.uuid().transform((value) => value.toLowerCase()),
      since: z.iso
        .datetime()
        .refine((value) => Date.parse(value) <= Date.now()),
      input: recoveryInput,
      "offline-seconds": z
        .string()
        .regex(/^[1-9][0-9]{0,3}$/)
        .transform(Number)
        .pipe(z.number().max(900)),
    })
    .safeParse(values);
  const url = process.env.STAGING_DATABASE_URL;
  if (!input.success || !url) {
    console.error(usage);
    return 2;
  }
  const {
    worker,
    since,
    input: changedInput,
    "offline-seconds": offlineSeconds,
  } = input.data;
  const db = database(url, {
    applicationName: "self-hosted-ci-staging-network-verifier",
    max: 1,
    statementTimeoutMs: 5000,
  });
  try {
    const report = await inspectNetworkRecovery(db, {
      worker,
      since,
      input: changedInput,
      offlineSeconds,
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
    "Staging network verification could not run. Check its options and read-only database access.",
  );
  process.exitCode = 2;
}
