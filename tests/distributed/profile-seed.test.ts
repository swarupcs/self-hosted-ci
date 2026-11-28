import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  database,
  schema,
  type DB,
} from "../../packages/database/src/index.js";
import { migrate } from "../../packages/database/src/migrations.js";
import {
  amd64Profiles,
  applySeed,
  planSeed,
  workerImages,
  workerProfilesFromYaml,
} from "../../apps/api/src/profile-seed.js";

// Disposable PostgreSQL only; one throwaway schema per run.
const url = process.env.TEST_DATABASE_URL;
const workerYaml = `
version: 1
github: { owner: example-owner, installation_id: 1 }
profiles:
${amd64Profiles
  .filter((p) => p.name !== "express")
  .map(
    (p) =>
      `  ${p.name}: { image: "${p.image}", cpu: ${p.cpu}, memory_mb: ${p.memoryMb}, disk_gb: ${p.diskGb}, timeout_minutes: ${p.timeoutMinutes} }`,
  )
  .join("\n")}
`;

describe.skipIf(!url)("approved AMD64 runner profile seed", () => {
  const name = "ci_seed_" + randomUUID().replaceAll("-", "");
  const admin = url ? database(url) : undefined;
  const scoped = new URL(url ?? "postgresql://localhost/unused");
  scoped.searchParams.set("options", `-csearch_path=${name}`);
  const db: DB = database(scoped.toString());
  const workerProfiles = workerProfilesFromYaml(workerYaml);
  const images = [...new Set(amd64Profiles.map((p) => p.image))];
  const rows = () =>
    db.orm
      .select()
      .from(schema.runnerProfiles)
      .orderBy(schema.runnerProfiles.name);

  beforeAll(async () => {
    await admin!.pool.query(`CREATE SCHEMA ${name}`);
    await migrate(db);
    await db.orm.insert(schema.servers).values({
      id: randomUUID(),
      name: "worker-a",
      mode: "shared",
      state: "standby",
      configuration: {},
      capabilities: {
        architecture: "amd64",
        images: images.map((image) => ({ image, verified: true })),
      },
    });
  });
  afterAll(async () => {
    await db.pool.end();
    await admin!.pool.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
    await admin!.pool.end();
  });

  it("dry run writes nothing and reports unverified profiles as inserts", async () => {
    const plan = await planSeed(db);
    expect(plan.map((o) => o.kind)).toEqual(Array(6).fill("insert"));
    expect(await rows()).toHaveLength(0);
  });

  it("refuses to apply without both worker checks", async () => {
    await expect(applySeed(db, { workerProfiles })).rejects.toThrow(
      /server name/,
    );
    expect(await rows()).toHaveLength(0);
  });

  it("preserves a matching row and leaves a conflicting row intact", async () => {
    const monorepo = amd64Profiles.find((p) => p.name === "monorepo")!;
    const keepId = randomUUID(),
      conflictId = randomUUID();
    await db.orm.insert(schema.runnerProfiles).values([
      {
        id: keepId,
        name: monorepo.name,
        architecture: monorepo.architecture,
        image: monorepo.image,
        cpu: monorepo.cpu,
        memoryMb: monorepo.memoryMb,
        diskGb: monorepo.diskGb,
        timeoutMinutes: monorepo.timeoutMinutes,
        approved: true,
      },
      {
        id: conflictId,
        name: "playwright",
        architecture: "amd64",
        image: monorepo.image,
        cpu: 2,
        memoryMb: 3072,
        diskGb: 8,
        timeoutMinutes: 60,
        approved: false,
      },
    ]);
    const worker = await workerImages(db, "worker-a");
    const result = await applySeed(db, { workerProfiles, worker });
    const by = Object.fromEntries(result.map((o) => [o.profile.name, o]));
    expect(by.monorepo).toMatchObject({ kind: "match", id: keepId });
    expect(by.playwright!.kind).toBe("conflict");
    if (by.playwright!.kind === "conflict")
      expect(by.playwright!.differences.join(" ")).toMatch(
        /image.*memory MB: stored 3072, seed 4096.*approved: stored false/,
      );
    expect(by.express).toMatchObject({
      kind: "skip",
      reasons: ["not approved in the worker configuration"],
    });
    for (const n of ["node", "light", "nextjs"])
      expect(by[n]!.kind).toBe("insert");

    const stored = await rows();
    expect(stored.map((r) => r.name)).toEqual([
      "light",
      "monorepo",
      "nextjs",
      "node",
      "playwright",
    ]);
    const kept = stored.find((r) => r.name === "playwright")!;
    expect(kept).toMatchObject({
      id: conflictId,
      memoryMb: 3072,
      approved: false,
      image: monorepo.image,
    });
    expect(stored.find((r) => r.name === "monorepo")!.id).toBe(keepId);
    expect(
      stored.filter((r) => r.name !== "playwright").every((r) => r.approved),
    ).toBe(true);
    const node = stored.find((r) => r.name === "node")!;
    expect(node).toMatchObject({
      cpu: 1.5,
      memoryMb: 2048,
      diskGb: 8,
      timeoutMinutes: 30,
    });
    const audited = await db.orm
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "profile.seeded"));
    expect(audited.map((a) => a.target).sort()).toEqual([
      "light",
      "nextjs",
      "node",
    ]);
  });

  it("is idempotent: a second run inserts nothing", async () => {
    const before = await rows();
    const worker = await workerImages(db, "worker-a");
    const again = await applySeed(db, { workerProfiles, worker });
    expect(again.some((o) => o.kind === "insert")).toBe(false);
    expect(again.filter((o) => o.kind === "match")).toHaveLength(4);
    expect(await rows()).toEqual(before);
  });

  it("skips profiles the worker would refuse", async () => {
    await db.orm.delete(schema.runnerProfiles);
    const strict = workerProfilesFromYaml(
      workerYaml
        .replace(/(node: \{[^}]*memory_mb: )2048/, "$13072")
        .replace(/(nextjs: \{[^}]*cpu: )2/, "$11.5"),
    );
    const worker = await workerImages(db, "worker-a");
    worker.verified.delete(
      amd64Profiles.find((p) => p.name === "playwright")!.image,
    );
    const plan = await planSeed(db, { workerProfiles: strict, worker });
    const by = Object.fromEntries(plan.map((o) => [o.profile.name, o]));
    expect(by.node).toMatchObject({ kind: "skip" });
    expect(JSON.stringify(by.node)).toContain("worker memory is 3072 MB");
    expect(JSON.stringify(by.nextjs)).toContain("exceeds worker limit 1.5");
    expect(JSON.stringify(by.playwright)).toContain(
      "not verified on server worker-a",
    );
    expect(by.monorepo!.kind).toBe("insert");
    await expect(workerImages(db, "missing")).rejects.toThrow(
      /No active server/,
    );
  });
});
