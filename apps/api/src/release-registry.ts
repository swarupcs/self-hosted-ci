import { createHash } from "node:crypto";
import type { Environment } from "./config.js";
import { HttpError, conflict } from "./errors.js";

const manifestMediaType = "application/vnd.oci.image.manifest.v1+json";
const artifactMediaType = "application/vnd.self-hosted-ci.release.v1";
const digestOf = (data: Buffer) =>
  "sha256:" + createHash("sha256").update(data).digest("hex");

export function registryConfig(env: Environment) {
  if (
    !env.RELEASE_REGISTRY_ORIGIN ||
    !env.RELEASE_REGISTRY_NAMESPACE ||
    !env.RELEASE_REGISTRY_AUTHORIZATION
  )
    return undefined;
  const url = new URL(env.RELEASE_REGISTRY_ORIGIN);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    return undefined;
  return {
    origin: url.origin,
    namespace: env.RELEASE_REGISTRY_NAMESPACE,
    authorization: env.RELEASE_REGISTRY_AUTHORIZATION,
  };
}
type Registry = NonNullable<ReturnType<typeof registryConfig>>;

export async function publishRegistryArchive(
  config: Registry,
  repoId: string,
  source: string,
  content: Buffer,
  expectedDigest: string,
  transport = fetch,
) {
  if (
    !/^[1-9]\d{0,17}$/.test(repoId) ||
    !/^[a-f\d]{40}$/i.test(source) ||
    digestOf(content) !== expectedDigest
  )
    throw conflict(
      "Registry artifact no longer matches its verified repository and digest",
    );
  const repository = `${config.namespace}/repo-${repoId}`;
  const api = `/v2/${repository}`;
  const deadline = AbortSignal.timeout(30_000);
  const request = (
    path: string,
    method: string,
    body?: Buffer,
    contentType = "application/octet-stream",
  ) =>
    transport(config.origin + path, {
      method,
      redirect: "error",
      signal: deadline,
      headers: {
        Authorization: config.authorization,
        ...(method === "HEAD" && path.includes("/manifests/")
          ? { Accept: manifestMediaType }
          : {}),
        ...(body
          ? {
              "Content-Type": contentType,
              "Content-Length": String(body.length),
            }
          : {}),
      },
      body: body ? (body as unknown as BodyInit) : undefined,
    }).catch(() => {
      throw new HttpError(502, "OCI registry request failed");
    });
  const confirm = (response: Response, status: number, digest: string) => {
    if (
      response.status !== status ||
      response.headers.get("Docker-Content-Digest") !== digest
    )
      throw new HttpError(
        502,
        "OCI registry did not confirm the expected digest",
      );
  };
  const putBlob = async (bytes: Buffer, digest: string) => {
    const probe = await request(`${api}/blobs/${digest}`, "HEAD");
    if (probe.status === 200) {
      confirm(probe, 200, digest);
      return;
    }
    if (probe.status !== 404)
      throw new HttpError(502, "OCI registry refused blob lookup");
    const session = await request(`${api}/blobs/uploads/`, "POST");
    const location = session.headers.get("Location");
    if (session.status !== 202 || !location)
      throw new HttpError(502, "OCI registry did not create an upload session");
    const target = new URL(location, config.origin);
    const prefix = `${api}/blobs/uploads/`;
    if (
      target.origin !== config.origin ||
      target.username ||
      target.password ||
      target.hash ||
      !target.pathname.startsWith(prefix) ||
      !/^[A-Za-z0-9_.-]+$/.test(target.pathname.slice(prefix.length))
    )
      throw new HttpError(
        502,
        "OCI registry returned an unsupported upload location",
      );
    target.searchParams.set("digest", digest);
    const committed = await request(
      target.pathname + target.search,
      "PUT",
      bytes,
    );
    confirm(committed, 201, digest);
  };

  const empty = Buffer.from("{}");
  const configuration = {
    mediaType: "application/vnd.oci.empty.v1+json",
    digest: digestOf(empty),
    size: empty.length,
    data: empty.toString("base64"),
  };
  const layer = {
    mediaType: "application/zip",
    digest: expectedDigest,
    size: content.length,
  };
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: manifestMediaType,
      artifactType: artifactMediaType,
      config: configuration,
      layers: [layer],
      annotations: {
        "org.opencontainers.image.revision": source.toLowerCase(),
      },
    }),
  );
  const digest = digestOf(manifest);
  const path = `${api}/manifests/${digest}`;
  const existing = await request(path, "HEAD");
  if (existing.status === 200) confirm(existing, 200, digest);
  else {
    if (existing.status !== 404)
      throw new HttpError(502, "OCI registry refused manifest lookup");
    await putBlob(empty, configuration.digest);
    await putBlob(content, expectedDigest);
    confirm(
      await request(path, "PUT", manifest, manifestMediaType),
      201,
      digest,
    );
  }
  return {
    reference: `${new URL(config.origin).host}/${repository}@${digest}`,
    digest,
  };
}
