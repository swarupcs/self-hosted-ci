import { z } from "zod";
import { verify } from "node:crypto";
export const releaseDocument = z.strictObject({
  id: z.uuid(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  sequence: z.number().int().positive(),
  architecture: z.enum(["amd64", "arm64"]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  artifactUrl: z.url().refine((v) => {
    const u = new URL(v);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      u.hostname === "github.com" &&
      /^\/[^/]+\/[^/]+\/releases\/download\//.test(u.pathname)
    );
  }, "Use a reviewed GitHub release artifact URL"),
});
export const releaseEnvelope = z.strictObject({
  document: releaseDocument,
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});
export function verifyRelease(raw: unknown, publicKey: string, arch: string) {
  const v = releaseEnvelope.parse(raw);
  if (
    v.document.architecture !== arch ||
    !verify(
      null,
      Buffer.from(JSON.stringify(v.document)),
      publicKey,
      Buffer.from(v.signature, "base64"),
    )
  )
    throw new Error("Release signature or native architecture rejected");
  return v;
}
