import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { parse } from "yaml";
import { z } from "zod";
import { ormFor, schema, transaction, type DB } from "@self-hosted-ci/database";
import { profileSchema } from "@self-hosted-ci/shared";
import { audit } from "./queue.js";

type Profile = z.infer<typeof profileSchema>;
export interface SeedProfile extends Profile {
  /** Required profiles are reported as blocked when they cannot be seeded. */
  required: boolean;
}

const images = {
  monorepo:
    "ghcr.io/swarupcs/self-hosted-ci/monorepo@sha256:65a8a6fdd9d75e21aa3c9997a91a79f3a5cf0c9516f2b98da57749873f1a2764",
  node: "ghcr.io/swarupcs/self-hosted-ci/node@sha256:417435a7d0ac95ae45d843738b777f423fdb4f866f6f7fc099aeda1e94327bcd",
  playwright:
    "ghcr.io/swarupcs/self-hosted-ci/playwright@sha256:cbb5021663e08b1a65c323d1f5013bfc09efb8c73bb4ad842cc746c56390a112",
};
const row = (
  name: string,
  image: string,
  cpu: number,
  memoryMb: number,
  diskGb: number,
  timeoutMinutes: number,
  required: boolean,
): SeedProfile => ({
  ...profileSchema.parse({
    name,
    architecture: "amd64",
    image,
    cpu,
    memoryMb,
    diskGb,
    timeoutMinutes,
  }),
  required,
});
/** Reviewed AMD64 profiles. They match the pinned images in config/config.example.yaml. */
export const amd64Profiles: SeedProfile[] = [
  row("monorepo", images.monorepo, 3, 6144, 12, 90, true),
  row("node", images.node, 1.5, 2048, 8, 30, true),
  row("playwright", images.playwright, 2, 4096, 8, 60, true),
  row("light", images.node, 0.75, 1024, 8, 20, false),
  row("express", images.node, 1.5, 2048, 8, 30, false),
  row("nextjs", images.node, 2, 3072, 8, 45, false),
];

const workerProfile = z.looseObject({
  image: z.string(),
  cpu: z.number(),
  memory_mb: z.number(),
  disk_gb: z.number().default(8),
  timeout_minutes: z.number(),
});
export type WorkerProfiles = Record<string, z.infer<typeof workerProfile>>;
/** Reads only the `profiles:` map from a worker YAML file or a pasted profiles block. */
export function workerProfilesFromYaml(text: string): WorkerProfiles {
  const data = z
    .looseObject({ profiles: z.record(z.string(), workerProfile) })
    .parse(parse(text));
  return data.profiles;
}

export interface WorkerImages {
  server: string;
  architecture: string | null;
  verified: Set<string>;
}
/** Images a named, non-revoked worker reported as verified in its last heartbeat. */
export async function workerImages(
  db: DB,
  name: string,
): Promise<WorkerImages> {
  const rows = await db.orm
    .select({
      name: schema.servers.name,
      capabilities: schema.servers.capabilities,
    })
    .from(schema.servers)
    .where(
      and(
        eq(schema.servers.name, name),
        notInArray(schema.servers.state, ["revoked", "decommissioned"]),
      ),
    );
  if (rows.length !== 1)
    throw new Error(
      rows.length
        ? `More than one active server is named "${name}"`
        : `No active server is named "${name}"`,
    );
  const caps = z
    .looseObject({
      architecture: z.string().optional(),
      images: z
        .array(z.looseObject({ image: z.string(), verified: z.boolean() }))
        .default([]),
    })
    .catch({ images: [] })
    .parse(rows[0]!.capabilities ?? {});
  return {
    server: rows[0]!.name,
    architecture: caps.architecture ?? null,
    verified: new Set(
      caps.images.filter((i) => i.verified).map((i) => i.image),
    ),
  };
}

export type Outcome =
  | { kind: "insert"; profile: SeedProfile }
  | { kind: "match"; profile: SeedProfile; id: string }
  | {
      kind: "conflict";
      profile: SeedProfile;
      id: string;
      differences: string[];
    }
  | { kind: "skip"; profile: SeedProfile; reasons: string[] };

type Stored = typeof schema.runnerProfiles.$inferSelect;
const fields = [
  ["image", "image"],
  ["cpu", "cpu"],
  ["memoryMb", "memory MB"],
  ["diskGb", "disk GB"],
  ["timeoutMinutes", "timeout minutes"],
] as const;
function differences(stored: Stored, wanted: SeedProfile) {
  const out: string[] = fields
    .filter(([key]) => stored[key] !== wanted[key])
    .map(
      ([key, label]) => `${label}: stored ${stored[key]}, seed ${wanted[key]}`,
    );
  if (!stored.approved) out.push("approved: stored false, seed true");
  return out;
}
/** Why the worker would refuse this profile; empty when it is compatible. */
function incompatibility(
  wanted: SeedProfile,
  local: WorkerProfiles | undefined,
  worker: WorkerImages | undefined,
) {
  const reasons: string[] = [];
  if (local) {
    const l = local[wanted.name];
    if (!l) reasons.push("not approved in the worker configuration");
    else {
      if (l.image !== wanted.image) reasons.push(`worker image is ${l.image}`);
      if (l.memory_mb !== wanted.memoryMb)
        reasons.push(
          `worker memory is ${l.memory_mb} MB, seed ${wanted.memoryMb}`,
        );
      if (l.disk_gb !== wanted.diskGb)
        reasons.push(`worker disk is ${l.disk_gb} GB, seed ${wanted.diskGb}`);
      if (wanted.cpu > l.cpu)
        reasons.push(`seed CPU ${wanted.cpu} exceeds worker limit ${l.cpu}`);
      if (wanted.timeoutMinutes > l.timeout_minutes)
        reasons.push(
          `seed timeout ${wanted.timeoutMinutes} exceeds worker limit ${l.timeout_minutes}`,
        );
    }
  }
  if (worker) {
    if (worker.architecture !== wanted.architecture)
      reasons.push(
        `server ${worker.server} reports ${worker.architecture ?? "no"} architecture`,
      );
    if (!worker.verified.has(wanted.image))
      reasons.push(`image is not verified on server ${worker.server}`);
  }
  return reasons;
}

export interface SeedOptions {
  profiles?: SeedProfile[];
  workerProfiles?: WorkerProfiles;
  worker?: WorkerImages;
}
/** Read-only classification of every seed profile against the database and the worker. */
export async function planSeed(db: DB, options: SeedOptions = {}) {
  return classify(db.orm, options);
}
async function classify(
  orm: Pick<DB["orm"], "select">,
  options: SeedOptions,
): Promise<Outcome[]> {
  const { profiles = amd64Profiles } = options;
  const stored = profiles.length
    ? await orm
        .select()
        .from(schema.runnerProfiles)
        .where(
          inArray(
            schema.runnerProfiles.name,
            profiles.map((p) => p.name),
          ),
        )
    : [];
  return classifySeedProfiles(stored, options);
}

export function classifySeedProfiles(
  stored: Stored[],
  { profiles = amd64Profiles, workerProfiles, worker }: SeedOptions,
): Outcome[] {
  return profiles.map((profile) => {
    const existing = stored.find(
      (s) => s.name === profile.name && s.architecture === profile.architecture,
    );
    if (existing) {
      const diff = differences(existing, profile);
      return diff.length
        ? { kind: "conflict", profile, id: existing.id, differences: diff }
        : { kind: "match", profile, id: existing.id };
    }
    const reasons = incompatibility(profile, workerProfiles, worker);
    return reasons.length
      ? { kind: "skip", profile, reasons }
      : { kind: "insert", profile };
  });
}
/**
 * Inserts only new, compatible profiles in one transaction. Existing rows are never changed,
 * so the seed is safe to rerun and never overrides an administrator's edits.
 */
export async function applySeed(db: DB, options: SeedOptions, actor = "cli") {
  return transaction(db, (c) => applySeedInTransaction(c, options, actor));
}

export async function applySeedInTransaction(
  c: PoolClient,
  options: SeedOptions,
  actor: string,
) {
  if (!options.workerProfiles || !options.worker)
    throw new Error(
      "Applying requires the worker profile configuration and a server name",
    );
  const tx = ormFor(c);
  // Serializes concurrent seed runs.
  await c.query("SELECT pg_advisory_xact_lock(192734,4)");
  const outcomes = await classify(tx, options);
  for (const [i, o] of outcomes.entries()) {
    if (o.kind !== "insert") continue;
    const { name, architecture, image, cpu, memoryMb, diskGb } = o.profile;
    const p = {
      name,
      architecture,
      image,
      cpu,
      memoryMb,
      diskGb,
      timeoutMinutes: o.profile.timeoutMinutes,
    };
    const [inserted] = await tx
      .insert(schema.runnerProfiles)
      .values({ id: randomUUID(), ...p, approved: true })
      .onConflictDoNothing({
        target: [
          schema.runnerProfiles.name,
          schema.runnerProfiles.architecture,
        ],
      })
      .returning({ id: schema.runnerProfiles.id });
    if (!inserted) {
      outcomes[i] = {
        kind: "skip",
        profile: o.profile,
        reasons: ["created concurrently; rerun to compare"],
      };
      continue;
    }
    await audit(c, actor, "profile.seeded", p.name, {
      architecture: p.architecture,
      image: p.image,
      approved: true,
    });
  }
  return outcomes;
}
