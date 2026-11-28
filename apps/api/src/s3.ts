import { createHash, createHmac } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";

export interface S3Target {
  endpoint: URL;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
}
/** Optional S3-compatible off-host copy (AWS S3, Cloudflare R2, MinIO). Path-style addressing. */
export function s3Target(env = process.env): S3Target | null {
  if (!env.BACKUP_S3_BUCKET) return null;
  const endpoint = new URL(
    env.BACKUP_S3_ENDPOINT ??
      `https://s3.${env.BACKUP_S3_REGION ?? "us-east-1"}.amazonaws.com`,
  );
  if (endpoint.protocol !== "https:")
    throw new Error("S3 endpoint must use HTTPS");
  if (!env.BACKUP_S3_ACCESS_KEY_ID || !env.BACKUP_S3_SECRET_ACCESS_KEY)
    throw new Error("S3 credentials are required");
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.BACKUP_S3_BUCKET))
    throw new Error("Invalid S3 bucket name");
  return {
    endpoint,
    bucket: env.BACKUP_S3_BUCKET,
    region: env.BACKUP_S3_REGION ?? "auto",
    accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID,
    secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY,
    prefix: (env.BACKUP_S3_PREFIX ?? "self-hosted-ci/").replace(/^\/+/, ""),
  };
}
const sha = (v: string | Buffer) =>
  createHash("sha256").update(v).digest("hex");
const hmac = (k: Buffer | string, v: string) =>
  createHmac("sha256", k).update(v).digest();
/** AWS Signature Version 4 headers for a single-object request. */
export function signS3(
  t: S3Target,
  method: string,
  key: string,
  payloadHash: string,
  now = new Date(),
  extra: Record<string, string> = {},
) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ""),
    date = amzDate.slice(0, 8);
  const path = `/${t.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const headers: Record<string, string> = {
    host: t.endpoint.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...extra,
  };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names
    .map((n) => `${n}:${String(headers[n]).trim()}\n`)
    .join("");
  const canonical = `${method}\n${path}\n\n${canonicalHeaders}\n${names.join(";")}\n${payloadHash}`;
  const scope = `${date}/${t.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canonical)].join(
    "\n",
  );
  const key4 = hmac(
    hmac(hmac(hmac("AWS4" + t.secretAccessKey, date), t.region), "s3"),
    "aws4_request",
  );
  const signature = createHmac("sha256", key4).update(toSign).digest("hex");
  return {
    url: new URL(path, t.endpoint).href,
    headers: {
      ...headers,
      authorization: `AWS4-HMAC-SHA256 Credential=${t.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
    },
    canonical,
  };
}
export async function uploadS3(
  t: S3Target,
  file: string,
  key: string,
  fetcher: typeof fetch = fetch,
) {
  let digest = createHash("sha256");
  for await (const part of createReadStream(file)) digest = digest.update(part);
  const payloadHash = digest.digest("hex"),
    size = (await stat(file)).size;
  const signed = signS3(t, "PUT", t.prefix + key, payloadHash, new Date(), {
    "content-length": String(size),
  });
  const response = await fetcher(signed.url, {
    method: "PUT",
    headers: signed.headers,
    body: Readable.toWeb(createReadStream(file)) as unknown as BodyInit,
    duplex: "half",
    redirect: "error",
    signal: AbortSignal.timeout(600000),
  } as RequestInit);
  if (!response.ok)
    throw new Error(`Off-host backup upload failed (${response.status})`);
  return `s3://${t.bucket}/${t.prefix}${key}`;
}
