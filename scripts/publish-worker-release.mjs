import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import {
  releaseEnvelope,
  workerRolloutPolicy,
  verifyReleaseSignature,
} from "../dist/security/releases.js";

const [approvalInput, keyFile, ...archives] = process.argv.slice(2);
const {
  WORKER_ARTIFACT_DIRECTORY: directory,
  WORKER_RELEASE_APPROVAL_FILE: approval,
} = process.env;
if (
  !approvalInput ||
  !keyFile ||
  !directory ||
  !approval ||
  !isAbsolute(directory) ||
  !isAbsolute(approval) ||
  archives.length !== 2
)
  throw new Error(
    "Usage: publish-worker-release.mjs APPROVAL_INPUT PUBLIC_KEY ARCHIVE_AMD64 ARCHIVE_ARM64; set both publication paths",
  );

const input = z
  .strictObject({
    manifests: z.tuple([releaseEnvelope, releaseEnvelope]),
    workers: z
      .array(z.uuid())
      .min(1)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length),
    ...workerRolloutPolicy.shape,
    drainMinutes: z.number().int().min(5).max(120).default(30),
  })
  .parse(JSON.parse(await readFile(approvalInput, "utf8")));
const key = await readFile(keyFile, "utf8");
const [amd, arm] = input.manifests.map(
  (manifest) => verifyReleaseSignature(manifest, key).document,
);
if (
  amd.architecture !== "amd64" ||
  arm.architecture !== "arm64" ||
  amd.build?.architecture !== "amd64" ||
  arm.build?.architecture !== "arm64" ||
  amd.build.commit !== arm.build.commit ||
  amd.sequence !== arm.sequence ||
  amd.artifactSource !== "control-plane" ||
  arm.artifactSource !== "control-plane" ||
  !amd.artifactBytes ||
  !arm.artifactBytes
)
  throw new Error(
    "Publication requires two signed private native packages for the same commit and sequence",
  );

async function check(path, document) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== document.artifactBytes)
      throw new Error("Publication artifact size or file type rejected");
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false }))
      hash.update(chunk);
    if (hash.digest("hex") !== document.sha256)
      throw new Error("Publication artifact checksum rejected");
  } finally {
    await file.close();
  }
}

const prior = await readFile(approval, "utf8").catch((error) => {
  if (error.code !== "ENOENT") throw error;
});
if (prior) {
  const current = releaseEnvelope.parse(
    JSON.parse(prior).manifests[0],
  ).document;
  if (current.build?.commit === amd.build.commit) {
    console.log("Worker commit already published", amd.build.commit);
    process.exit(0);
  }
  if (current.sequence >= amd.sequence)
    throw new Error("Publication sequence would move backwards");
}
const packageStage = await mkdtemp(join(directory, ".publish-"));
let approvalStage;
try {
  for (const [index, document] of [amd, arm].entries()) {
    const cached = join(packageStage, document.sha256);
    const destination = join(directory, document.sha256 + ".tar.gz");
    await copyFile(archives[index], cached, constants.COPYFILE_EXCL);
    await check(cached, document);
    await chmod(cached, 0o640);
    await link(cached, destination).catch(async (error) => {
      if (error.code !== "EEXIST") throw error;
      await check(destination, document);
    });
  }
  approvalStage = await mkdtemp(join(dirname(approval), ".approval-"));
  const pending = join(approvalStage, "approved.json");
  await writeFile(pending, JSON.stringify(input) + "\n", {
    flush: true,
    mode: 0o640,
  });
  await chmod(pending, 0o640);
  // An operator or protected publisher must serialize deployments to this volume.
  await rename(pending, approval);
} finally {
  if (approvalStage) await rm(approvalStage, { recursive: true, force: true });
  await rm(packageStage, { recursive: true, force: true });
}
console.log("Published approved worker release", amd.build.commit);
