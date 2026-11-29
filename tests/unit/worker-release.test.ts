import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { releaseDocument, verifyRelease } from "../../src/security/releases.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const trusted = publicKey.export({ type: "spki", format: "pem" }).toString();
const base = {
  id: "eb362562-3e06-4cbe-b8b6-978d98ba9e9e",
  version: "0.1.0",
  sequence: 1,
  architecture: "amd64",
  sha256: "1".repeat(64),
  artifactUrl:
    "https://github.com/example/ci/releases/download/v1/worker.tar.gz",
};
const build = {
  commit: "2".repeat(40),
  architecture: "amd64",
  nodeMajor: 24,
  nodeAbi: Number(process.versions.modules),
  glibc: "2.0",
};

function envelope(input: unknown) {
  const document = releaseDocument.parse(input);
  return {
    document,
    signature: sign(
      null,
      Buffer.from(JSON.stringify(document)),
      privateKey,
    ).toString("base64"),
  };
}

describe("signed worker manifests", () => {
  it("accepts the original manifest without changing its signed representation", () => {
    expect(verifyRelease(envelope(base), trusted, "amd64").document).toEqual(
      base,
    );
  });

  it.skipIf(process.platform !== "linux")(
    "binds the commit, native build metadata and exact size to the signature",
    () => {
      const release = envelope({ ...base, build, artifactBytes: 1234 });
      expect(verifyRelease(release, trusted, "amd64")).toEqual(release);
      expect(() =>
        verifyRelease(
          {
            ...release,
            document: { ...release.document, artifactBytes: 1235 },
          },
          trusted,
          "amd64",
        ),
      ).toThrow();
    },
  );

  it("rejects a signed incompatible ABI, a mismatched architecture and an unknown signer", () => {
    expect(() =>
      verifyRelease(
        envelope({ ...base, build: { ...build, nodeAbi: 1 } }),
        trusted,
        "amd64",
      ),
    ).toThrow();
    expect(() => verifyRelease(envelope(base), trusted, "arm64")).toThrow();
    const unknown = generateKeyPairSync("ed25519").publicKey;
    expect(() =>
      verifyRelease(
        envelope(base),
        unknown.export({ type: "spki", format: "pem" }).toString(),
        "amd64",
      ),
    ).toThrow();
  });
});
