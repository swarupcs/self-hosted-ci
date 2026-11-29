import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { sign, createHash, randomUUID } from "node:crypto";
import {
  maxWorkerArtifactBytes,
  releaseDocument,
  workerBuild,
} from "../dist/security/releases.js";
const [archive, version, architecture, sequence, artifactUrl, format] =
  process.argv.slice(2);
if (
  !archive ||
  (format && !["--native", "--private"].includes(format)) ||
  !process.env.RELEASE_SIGNING_PRIVATE_KEY_PATH
)
  throw new Error(
    "Usage: sign-agent-release.mjs ARCHIVE VERSION ARCHITECTURE SEQUENCE GITHUB_RELEASE_URL [--native|--private]; configure a private signing-key file",
  );
const artifact = fs.lstatSync(archive);
if (
  !artifact.isFile() ||
  artifact.size < 1 ||
  artifact.size > maxWorkerArtifactBytes
)
  throw new Error("Release artifact must be regular and within the size limit");
const build = format
  ? workerBuild.parse(
      JSON.parse(
        execFileSync("tar", ["-xOf", archive, "--", "./worker-build.json"], {
          encoding: "utf8",
          maxBuffer: 4096,
          timeout: 15000,
        }),
      ),
    )
  : undefined;
if (build && build.architecture !== architecture)
  throw new Error("Build metadata architecture does not match the release");
const document = releaseDocument.parse({
  id: randomUUID(),
  version,
  architecture,
  sequence: Number(sequence),
  artifactUrl,
  sha256: createHash("sha256").update(fs.readFileSync(archive)).digest("hex"),
  ...(build && { build, artifactBytes: artifact.size }),
  ...(format === "--private" && { artifactSource: "control-plane" }),
});
const key = fs.lstatSync(process.env.RELEASE_SIGNING_PRIVATE_KEY_PATH);
if (!key.isFile() || (process.platform === "linux" && (key.mode & 0o077) !== 0))
  throw new Error("Signing key must be private");
fs.writeFileSync(
  archive + ".manifest.json",
  JSON.stringify(
    {
      document,
      signature: sign(
        null,
        Buffer.from(JSON.stringify(document)),
        fs.readFileSync(process.env.RELEASE_SIGNING_PRIVATE_KEY_PATH),
      ).toString("base64"),
    },
    null,
    2,
  ),
  { flag: "wx" },
);
console.log("Signed manifest created. Review it before publishing.");
