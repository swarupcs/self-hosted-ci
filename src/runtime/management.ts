import { verify } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
} from "node:fs";
import { z } from "zod";
import type { Config } from "../config/config.schema.js";
import { policyEnvelope } from "./management.schema.js";
const trustSchema = z.strictObject({
  serverId: z.uuid(),
  publicKey: z.string().min(32).max(2048),
  imageRepositories: z
    .array(z.string().regex(/^[a-z0-9./:_-]+$/))
    .min(1)
    .max(100),
});
export function validateManagement(
  raw: unknown,
  trust: z.infer<typeof trustSchema>,
  base: Config,
  arch: string,
) {
  const envelope = policyEnvelope.parse(raw),
    d = envelope.document;
  if (
    d.serverId !== trust.serverId ||
    d.architecture !== arch ||
    !verify(
      null,
      Buffer.from(JSON.stringify(d)),
      trust.publicKey,
      Buffer.from(envelope.signature, "base64"),
    )
  )
    throw new Error("Policy identity or signature rejected");
  if (
    d.maximum > base.scheduler.maximum ||
    d.resources.reserve_cpu < base.resources.reserve_cpu ||
    d.resources.reserve_memory_mb < base.resources.reserve_memory_mb ||
    d.resources.minimum_free_disk_gb < base.resources.minimum_free_disk_gb ||
    d.resources.max_cpu_percent > base.resources.max_cpu_percent ||
    d.resources.max_memory_percent > base.resources.max_memory_percent
  )
    throw new Error("Policy exceeds root-approved host safety envelope");
  for (const [name, p] of Object.entries(d.profiles)) {
    const ceiling = base.profiles[name];
    if (
      !ceiling ||
      p.cpu > ceiling.cpu ||
      p.memory_mb > ceiling.memory_mb ||
      p.disk_gb > ceiling.disk_gb ||
      p.timeout_minutes > ceiling.timeout_minutes ||
      !trust.imageRepositories.includes(p.image.split("@")[0]!)
    )
      throw new Error("Profile exceeds root-approved safety envelope");
  }
  return envelope;
}
export class Management {
  readonly base: Config;
  constructor(
    readonly config: Config,
    readonly arch: string,
    readonly trustFile = "/etc/self-hosted-ci/control-plane-trust.json",
    readonly stateFile = "/var/lib/self-hosted-ci-runtime/policy.json",
  ) {
    this.base = structuredClone(config);
    if (existsSync(stateFile)) {
      const p = this.validate(JSON.parse(readFileSync(stateFile, "utf8")));
      this.activate(p);
    }
  }
  validate(value: unknown) {
    const st = lstatSync(this.trustFile);
    if (
      !st.isFile() ||
      st.isSymbolicLink() ||
      (process.platform === "linux" &&
        (st.uid !== 0 || (st.mode & 0o022) !== 0))
    )
      throw new Error(
        "Management trust must be root-owned and immutable to service users",
      );
    return validateManagement(
      value,
      trustSchema.parse(JSON.parse(readFileSync(this.trustFile, "utf8"))),
      this.base,
      this.arch,
    );
  }
  activate(envelope: z.infer<typeof policyEnvelope>) {
    this.config.profiles = envelope.document.profiles;
    this.config.resources = envelope.document.resources;
    this.config.scheduler.maximum = envelope.document.maximum;
  }
  current() {
    return {
      profiles: this.config.profiles,
      resources: this.config.resources,
      maximum: this.config.scheduler.maximum,
      version: existsSync(this.stateFile)
        ? policyEnvelope.parse(JSON.parse(readFileSync(this.stateFile, "utf8")))
            .document.version
        : 0,
    };
  }
  apply(raw: unknown) {
    const value = this.validate(raw),
      old = existsSync(this.stateFile)
        ? policyEnvelope.parse(JSON.parse(readFileSync(this.stateFile, "utf8")))
        : undefined;
    if (
      old &&
      (value.document.version < old.document.version ||
        (value.document.version === old.document.version &&
          JSON.stringify(old) !== JSON.stringify(value)))
    )
      throw new Error("Stale policy version");
    writeFileSync(this.stateFile + ".new", JSON.stringify(value), {
      mode: 0o600,
    });
    renameSync(this.stateFile + ".new", this.stateFile);
    this.activate(value);
    return this.current();
  }
}
