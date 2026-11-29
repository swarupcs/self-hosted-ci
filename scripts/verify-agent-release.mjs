import fs from "node:fs";
import { createHash } from "node:crypto";
import {
  maxWorkerArtifactBytes,
  verifyRelease,
} from "../dist/security/releases.js";
import { architecture } from "../dist/hardware/hardware.service.js";
const [archive, manifest, key] = process.argv.slice(2);
if (!archive || !manifest || !key)
  throw new Error(
    "Usage: verify-agent-release.mjs ARCHIVE MANIFEST TRUSTED_PUBLIC_KEY",
  );
const release = verifyRelease(
  JSON.parse(fs.readFileSync(manifest, "utf8")),
  fs.readFileSync(key, "utf8"),
  architecture(),
);
const artifact = fs.lstatSync(archive);
if (
  !artifact.isFile() ||
  artifact.size < 1 ||
  artifact.size > maxWorkerArtifactBytes ||
  (release.document.artifactBytes !== undefined &&
    artifact.size !== release.document.artifactBytes)
)
  throw new Error("Release artifact size or file type rejected");
if (
  createHash("sha256").update(fs.readFileSync(archive)).digest("hex") !==
  release.document.sha256
)
  throw new Error("Artifact checksum rejected");
console.log(`Verified native agent ${release.document.version}`);
