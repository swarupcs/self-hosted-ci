import { z } from "zod";
import { verify } from "node:crypto";
export const maxWorkerArtifactBytes = 100 * 1024 * 1024;

const clockTime = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/);
const windowSchema = z
  .strictObject({ start: clockTime, end: clockTime })
  .refine(
    ({ start, end }) => start !== end,
    "Window start and end must differ",
  );

export const workerRolloutPolicy = z.strictObject({
  concurrency: z.number().int().min(1).max(10).default(1),
  window: windowSchema.optional(),
});

export const workerBuild = z.strictObject({
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  architecture: z.enum(["amd64", "arm64"]),
  nodeMajor: z.literal(24),
  nodeAbi: z.number().int().positive(),
  glibc: z.string().regex(/^2\.\d+$/),
});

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
  build: workerBuild.optional(),
  artifactSource: z.literal("control-plane").optional(),
  artifactBytes: z
    .number()
    .int()
    .positive()
    .max(maxWorkerArtifactBytes)
    .optional(),
});
export const releaseEnvelope = z.strictObject({
  document: releaseDocument,
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});
function compatibleBuild(
  build: z.infer<typeof workerBuild>,
  architecture: string,
) {
  const glibc: unknown = Reflect.get(
    process.report.getReport() as object,
    "header",
  );
  const runtimeVersion =
    typeof glibc === "object" && glibc !== null
      ? Reflect.get(glibc, "glibcVersionRuntime")
      : undefined;
  return (
    process.platform === "linux" &&
    typeof runtimeVersion === "string" &&
    /^2\.\d+$/.test(runtimeVersion) &&
    Number(runtimeVersion.split(".")[1]) >= Number(build.glibc.split(".")[1]) &&
    build.architecture === architecture &&
    build.nodeAbi === Number(process.versions.modules) &&
    build.nodeMajor === Number(process.versions.node.split(".")[0])
  );
}

export function verifyReleaseSignature(raw: unknown, publicKey: string) {
  const release = releaseEnvelope.parse(raw);
  if (
    !verify(
      null,
      Buffer.from(JSON.stringify(release.document)),
      publicKey,
      Buffer.from(release.signature, "base64"),
    )
  )
    throw new Error("Release signature rejected");
  return release;
}

export function verifyRelease(raw: unknown, publicKey: string, arch: string) {
  const release = verifyReleaseSignature(raw, publicKey);
  if (
    release.document.architecture !== arch ||
    (release.document.build && !compatibleBuild(release.document.build, arch))
  )
    throw new Error("Native release compatibility rejected");
  return release;
}
