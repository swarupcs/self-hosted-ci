import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { database } from "@self-hosted-ci/database";
import {
  amd64Profiles,
  applySeed,
  planSeed,
  workerImages,
  workerProfilesFromYaml,
  type Outcome,
} from "./profile-seed.js";

// Dry run by default. --apply needs both worker checks, so nothing unverified is approved.
const { values } = parseArgs({
  options: {
    apply: { type: "boolean", default: false },
    "worker-config": { type: "string" },
    server: { type: "string" },
  },
});
if (values.apply && (!values["worker-config"] || !values.server)) {
  console.error(
    "Usage: seed:profiles [--apply] --worker-config <profiles.yaml> --server <name>\n" +
      "--apply requires both: the worker's profiles block and the enrolled server's name.",
  );
  process.exit(1);
}
const workerProfiles = values["worker-config"]
  ? workerProfilesFromYaml(readFileSync(values["worker-config"], "utf8"))
  : undefined;

const db = database();
try {
  const worker = values.server
    ? await workerImages(db, values.server)
    : undefined;
  const options = { profiles: amd64Profiles, workerProfiles, worker };
  const outcomes = values.apply
    ? await applySeed(db, options)
    : await planSeed(db, options);
  console.log(
    `${values.apply ? "Applied" : "Dry run (nothing written)"}: AMD64 runner profiles`,
  );
  if (!workerProfiles)
    console.log("  Worker profile configuration not checked (--worker-config)");
  if (!worker) console.log("  Verified worker images not checked (--server)");
  for (const o of outcomes) console.log("  " + describe(o, values.apply));
  const blocked = outcomes.filter(
    (o) => o.kind === "conflict" || (o.kind === "skip" && o.profile.required),
  );
  if (blocked.length) {
    console.log(
      `${blocked.length} profile(s) need review; existing rows were left unchanged.`,
    );
    process.exitCode = 2;
  }
} finally {
  await db.pool.end();
}

function describe(o: Outcome, applied: boolean) {
  const p = o.profile,
    id = `${p.name}/${p.architecture}`;
  switch (o.kind) {
    case "insert":
      return `${applied ? "inserted" : "would insert"}  ${id}  cpu ${p.cpu}, ${p.memoryMb} MB, ${p.diskGb} GB, ${p.timeoutMinutes} min, ${p.image}`;
    case "match":
      return `preserved     ${id}  existing row matches (id ${o.id})`;
    case "conflict":
      return `conflict      ${id}  left unchanged: ${o.differences.join("; ")}`;
    case "skip":
      return `skipped       ${id}  ${p.required ? "required; " : ""}${o.reasons.join("; ")}`;
  }
}
