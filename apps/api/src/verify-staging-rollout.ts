import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { database } from "@self-hosted-ci/database";
import { verifyReleaseSignature } from "@self-hosted-ci/engine/security/releases";
import { z } from "zod";
import {
  inspectStagingRollout,
  reviewedStagingReleasePair,
} from "./staging-rollout.js";

const usage = `Usage: pnpm verify:staging-rollout --worker UUID --since UTC_TIMESTAMP
  --release-key PUBLIC_KEY_PEM --upgrade-manifest JSON --rollback-manifest JSON
  [--offline-seconds N]

Set STAGING_DATABASE_URL to a read-only staging database connection.
Use the reviewed Ed25519 public key and the two signed native manifests.
Exit 0 means passed, 1 means failed, 2 means unavailable, and 3 means pending.`;

async function readSmallFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 16_384)
      throw new Error("Expected a small regular file");
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw new Error("Evidence file changed");
    return bytes.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      worker: { type: "string" },
      since: { type: "string" },
      "release-key": { type: "string" },
      "upgrade-manifest": { type: "string" },
      "rollback-manifest": { type: "string" },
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
      "release-key": z.string().min(1),
      "upgrade-manifest": z.string().min(1),
      "rollback-manifest": z.string().min(1),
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
  const args = input.data;
  const [key, from, to] = await Promise.all([
    readSmallFile(args["release-key"]),
    readSmallFile(args["upgrade-manifest"]),
    readSmallFile(args["rollback-manifest"]),
  ]);
  const releases = reviewedStagingReleasePair(
    verifyReleaseSignature(JSON.parse(from), key).document,
    verifyReleaseSignature(JSON.parse(to), key).document,
  );
  if (!releases) {
    console.error(
      "Supply two signed native manifests with distinct commits and a lower rollback sequence for the same architecture.",
    );
    return 2;
  }

  const db = database(url, {
    applicationName: "self-hosted-ci-staging-rollout-verifier",
    max: 1,
    statementTimeoutMs: 5000,
  });
  try {
    const report = await inspectStagingRollout(
      db,
      {
        worker: args.worker,
        since: args.since,
        offlineSeconds: args["offline-seconds"],
      },
      releases,
    );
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
    "Staging rollout verification could not run. Check the options, reviewed release signatures, and read-only database access.",
  );
  process.exitCode = 2;
}
