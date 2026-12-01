import {
  createHmac,
  createPublicKey,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";
import { z } from "zod";
import { HttpError } from "./errors.js";
import { optionalCheckRunClaim } from "./github-check-run.js";

const issuer = "https://token.actions.githubusercontent.com";
const repoId = z.string().regex(/^[1-9][0-9]{0,17}$/);
const claims = z.object({
  iss: z.literal(issuer),
  aud: z.string(),
  run_id: repoId.optional(),
  check_run_id: optionalCheckRunClaim.optional(),
  run_attempt: z
    .string()
    .regex(/^[1-9]\d{0,3}$/)
    .optional(),
  repository_id: repoId,
  repository: z.string().max(200),
  repository_visibility: z.literal("private"),
  event_name: z.enum(["push", "workflow_dispatch"]),
  ref: z.string().startsWith("refs/heads/").max(255),
  ref_protected: z.union([z.literal(true), z.literal("true")]),
  exp: z.number().int(),
  nbf: z.number().int(),
  iat: z.number().int(),
});
const session = z.object({
  repo: repoId,
  trustEpoch: z.iso.datetime({ offset: true }).optional(),
  ref: z.string().startsWith("refs/heads/").max(255),
  event: z.enum(["push", "workflow_dispatch"]),
  exp: z.number().int(),
});
const authError = () =>
  new HttpError(401, "A valid build-cache credential is required");

function json(token: string) {
  return JSON.parse(
    Buffer.from(token, "base64url").toString("utf8"),
  ) as unknown;
}
function split(token: string, count: number) {
  const parts = token.split(".");
  if (
    token.length > 12000 ||
    parts.length !== count ||
    parts.some((part) => !/^[\w-]+$/.test(part))
  )
    throw authError();
  return parts;
}

export class CacheCredentials {
  private keys = new Map<string, KeyObject>();
  private refresh?: Promise<void>;
  private fetchedAt = 0;
  constructor(
    readonly key: string,
    readonly audience: string,
    readonly fetchKeys = fetch,
  ) {}

  async github(token: string) {
    const [header, payload, signature] = split(token, 3) as [
      string,
      string,
      string,
    ];
    try {
      const { kid } = z
        .object({
          alg: z.literal("RS256"),
          kid: z.string().regex(/^[\w-]{1,128}$/),
        })
        .parse(json(header));
      if (
        Date.now() - this.fetchedAt > 3_600_000 ||
        (!this.keys.has(kid) && Date.now() - this.fetchedAt > 60_000)
      )
        await this.refreshKeys();
      const key = this.keys.get(kid);
      if (
        !key ||
        !verify(
          "RSA-SHA256",
          Buffer.from(header + "." + payload),
          key,
          Buffer.from(signature, "base64url"),
        )
      )
        throw authError();
      const data = claims.parse(json(payload));
      const now = Math.floor(Date.now() / 1000);
      if (
        data.aud !== this.audience ||
        data.exp <= now ||
        data.nbf > now + 10 ||
        data.iat > now + 10 ||
        data.exp - data.iat > 600
      )
        throw authError();
      return data;
    } catch {
      throw authError();
    }
  }

  mint(repo: string, ref: string, event: string, trustEpoch?: string) {
    const value = session.parse({
      repo,
      trustEpoch,
      ref,
      event,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const body = Buffer.from(JSON.stringify(value)).toString("base64url");
    return body + "." + this.sign(body).toString("base64url");
  }

  read(token: string) {
    const [body, sig] = split(token, 2) as [string, string];
    const toCompare = Buffer.from(sig, "base64url");
    const expected = this.sign(body);
    if (
      toCompare.length !== expected.length ||
      !timingSafeEqual(toCompare, expected)
    )
      throw authError();
    try {
      const data = session.parse(json(body));
      if (data.exp <= Math.floor(Date.now() / 1000)) throw authError();
      return data;
    } catch {
      throw authError();
    }
  }

  private sign(body: string) {
    return createHmac("sha256", Buffer.from(this.key, "hex"))
      .update("ci-build-cache-v1.")
      .update(body)
      .digest();
  }

  private async refreshKeys() {
    this.refresh ??= (async () => {
      // Throttle even on failure. Unknown key identifiers cannot trigger one
      // outbound request per incoming token.
      this.fetchedAt = Date.now();
      const response = await this.fetchKeys(issuer + "/.well-known/jwks", {
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw authError();
      const value = z
        .object({
          keys: z
            .array(
              z.object({
                kid: z.string(),
                kty: z.literal("RSA"),
                n: z.string().max(2048),
                e: z.string().max(16),
              }),
            )
            .max(20),
        })
        .parse(await response.json());
      this.keys = new Map(
        value.keys.map((jwk) => [
          jwk.kid,
          createPublicKey({ key: jwk, format: "jwk" }),
        ]),
      );
    })().finally(() => {
      this.refresh = undefined;
    });
    await this.refresh;
  }
}
