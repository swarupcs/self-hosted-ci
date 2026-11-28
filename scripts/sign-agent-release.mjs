import fs from "node:fs";
import { sign, createHash, randomUUID } from "node:crypto";
import { releaseDocument } from "../dist/security/releases.js";
const [archive, version, architecture, sequence, artifactUrl] =
  process.argv.slice(2);
if (!archive || !process.env.RELEASE_SIGNING_PRIVATE_KEY_PATH)
  throw new Error(
    "Usage: sign-agent-release.mjs ARCHIVE VERSION ARCHITECTURE SEQUENCE GITHUB_RELEASE_URL; configure a private signing-key file",
  );
const document = releaseDocument.parse({
  id: randomUUID(),
  version,
  architecture,
  sequence: Number(sequence),
  artifactUrl,
  sha256: createHash("sha256").update(fs.readFileSync(archive)).digest("hex"),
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
);
console.log("Signed manifest created. Review it before publishing.");
