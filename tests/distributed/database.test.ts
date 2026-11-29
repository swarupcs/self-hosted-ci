import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  database,
  schema,
  storedColumns,
  transaction,
  type DB,
} from "../../packages/database/src/index.js";
import { migrate } from "../../packages/database/src/migrations.js";
import { audit, claimCommands, enqueue } from "../../apps/api/src/queue.js";
import { cipher } from "../../apps/api/src/crypto.js";

// Disposable PostgreSQL only; one throwaway schema per run.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)(
  "Drizzle data access, constraints and concurrency",
  () => {
    const name = "ci_db_" + randomUUID().replaceAll("-", "");
    const admin = url ? database(url) : undefined;
    const scoped = new URL(url ?? "postgresql://localhost/unused");
    scoped.searchParams.set("options", `-csearch_path=${name}`);
    const db: DB = database(scoped.toString());
    const crypt = cipher("cd".repeat(32));
    const serverId = randomUUID(),
      profileId = randomUUID();

    beforeAll(async () => {
      await admin!.pool.query(`CREATE SCHEMA ${name}`);
      await migrate(db);
      await db.orm.insert(schema.servers).values({
        id: serverId,
        name: "test-worker",
        mode: "dedicated",
        configuration: { maximum: 2 },
        state: "active",
      });
      await db.orm.insert(schema.repositories).values({
        id: 7,
        name: "acme/app",
        eligible: true,
        metadata: {},
      });
      await db.orm.insert(schema.workflowRuns).values({
        id: 70,
        repoId: 7,
        attempt: 1,
        status: "queued",
        event: "push",
        metadata: {},
      });
      await db.orm.insert(schema.jobs).values(
        [700, 701].map((id) => ({
          id,
          repoId: 7,
          runId: 70,
          attempt: 1,
          status: "queued",
          labels: ["self-hosted"],
          metadata: {},
        })),
      );
      await db.orm.insert(schema.runnerProfiles).values({
        id: profileId,
        name: "node",
        architecture: "amd64",
        image: "ghcr.io/example/node@sha256:" + "a".repeat(64),
        cpu: 1,
        memoryMb: 1024,
        diskGb: 5,
        timeoutMinutes: 30,
        approved: true,
      });
    }, 30000);

    afterAll(async () => {
      await db.pool.end();
      await admin!.pool.query(`DROP SCHEMA ${name} CASCADE`);
      await admin!.pool.end();
    });

    const runner = (runnerName: string, jobId: number, state = "reserved") => ({
      name: runnerName,
      serverId,
      repoId: 7,
      jobId,
      profileId,
      state: state as (typeof schema.runnerStates)[number],
      cpu: 1,
      memoryMb: 1024,
      diskGb: 5,
    });

    it("round-trips typed rows with defaults, JSONB and bigint identifiers", async () => {
      const repo = await db.orm.query.repositories.findFirst({
        where: eq(schema.repositories.id, 7),
      });
      expect(repo).toMatchObject({
        id: 7,
        policy: { trusted: false, enabled: false, maximum: 1 },
      });
      expect(repo?.nextPollAt).toBeInstanceOf(Date);
      const server = await db.orm.query.servers.findFirst({
        where: eq(schema.servers.id, serverId),
      });
      expect(server).toMatchObject({ generation: 1, priority: 100 });
      // Snake-case select keeps the API's JSON contract.
      const [stored] = await db.orm
        .select(storedColumns(schema.servers, ["credential_hash"]))
        .from(schema.servers);
      expect(Object.keys(stored!)).toContain("heartbeat_at");
      expect(Object.keys(stored!)).not.toContain("credential_hash");
    });

    it("maintains attempt history through the custom SQL triggers", async () => {
      await db.orm
        .update(schema.jobs)
        .set({ status: "in_progress" })
        .where(eq(schema.jobs.id, 700));
      const history = await db.orm
        .select({ status: schema.jobStatusEvents.status })
        .from(schema.jobStatusEvents)
        .where(eq(schema.jobStatusEvents.jobId, 700))
        .orderBy(schema.jobStatusEvents.id);
      expect(history.map((h) => h.status)).toEqual(["queued", "in_progress"]);
      await db.orm
        .update(schema.jobs)
        .set({ status: "queued" })
        .where(eq(schema.jobs.id, 700));
    });

    it("enforces check, foreign key, unique and singleton constraints", async () => {
      await expect(
        db.orm.insert(schema.servers).values({
          id: randomUUID(),
          name: "x",
          mode: "dedicated",
          configuration: {},
          priority: 5000,
        }),
      ).rejects.toMatchObject({ cause: { code: "23514" } });
      await expect(
        db.orm.insert(schema.jobs).values({
          id: 799,
          repoId: 999,
          runId: 70,
          attempt: 1,
          status: "queued",
          labels: [],
          metadata: {},
        }),
      ).rejects.toMatchObject({ cause: { code: "23503" } });
      await expect(
        db.orm.insert(schema.runnerProfiles).values({
          id: randomUUID(),
          name: "node",
          architecture: "amd64",
          image: "x",
          cpu: 1,
          memoryMb: 1024,
          diskGb: 5,
          timeoutMinutes: 30,
        }),
      ).rejects.toMatchObject({ cause: { code: "23505" } });
      await expect(
        db.orm
          .insert(schema.notificationPreferences)
          .values({ id: 2, enabled: true }),
      ).rejects.toMatchObject({ cause: { code: "23514" } });
      await expect(
        db.orm.insert(schema.runnerProfiles).values({
          id: randomUUID(),
          name: "tiny",
          architecture: "amd64",
          image: "x",
          cpu: 1,
          memoryMb: 128,
          diskGb: 5,
          timeoutMinutes: 30,
        }),
      ).rejects.toMatchObject({ cause: { code: "23514" } });
    });

    it("rolls back ORM and raw SQL together when a transaction fails", async () => {
      await expect(
        transaction(db, async (c, tx) => {
          await audit(c, "tester", "rollback.probe");
          await tx
            .update(schema.servers)
            .set({ name: "renamed" })
            .where(eq(schema.servers.id, serverId));
          await c.query("SELECT 1/0");
        }),
      ).rejects.toThrow();
      const probe = await db.orm
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.action, "rollback.probe"));
      expect(probe).toHaveLength(0);
      const server = await db.orm.query.servers.findFirst({
        columns: { name: true },
        where: eq(schema.servers.id, serverId),
      });
      expect(server?.name).toBe("test-worker");
    });

    it("queues notifications only for subscribed events", async () => {
      await db.orm
        .update(schema.notificationPreferences)
        .set({ enabled: true, events: ["runner.failed"] });
      await transaction(db, async (c) => {
        await audit(c, "tester", "runner.failed", "r1", { code: 1 });
        await audit(c, "tester", "runner.started", "r1");
      });
      const queued = await db.orm.select().from(schema.notifications);
      expect(queued.map((n) => n.event)).toEqual(["runner.failed"]);
      await db.orm
        .update(schema.notificationPreferences)
        .set({ enabled: false });
    });

    it("allows exactly one concurrent reservation per job", async () => {
      await db.orm
        .insert(schema.runnerInstances)
        .values([runner("ci-a", 701, "failed"), runner("ci-b", 701, "failed")]);
      const attempts = await Promise.allSettled(
        ["ci-a", "ci-b"].map((runnerName) =>
          transaction(db, (_c, tx) =>
            tx
              .insert(schema.jobReservations)
              .values({ jobId: 701, runnerName, serverId }),
          ),
        ),
      );
      expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
      expect(attempts.find((a) => a.status === "rejected")).toMatchObject({
        reason: { cause: { code: "23505" } },
      });
    });

    it("prevents two live runners for one job but allows re-provisioning after release", async () => {
      await db.orm
        .insert(schema.runnerInstances)
        .values(runner("ci-live", 700));
      await expect(
        db.orm.insert(schema.runnerInstances).values(runner("ci-dup", 700)),
      ).rejects.toMatchObject({ cause: { code: "23505" } });
      await db.orm
        .update(schema.runnerInstances)
        .set({ state: "orphaned" })
        .where(eq(schema.runnerInstances.name, "ci-live"));
      await db.orm.insert(schema.runnerInstances).values(runner("ci-new", 700));
    });

    it("allows only one pending server switch", async () => {
      const op = (state: (typeof schema.switchOperationStates)[number]) => ({
        id: randomUUID(),
        targetId: serverId,
        state,
        deadline: new Date(Date.now() + 60000),
      });
      await db.orm.insert(schema.serverSwitchOperations).values(op("draining"));
      await expect(
        db.orm.insert(schema.serverSwitchOperations).values(op("requested")),
      ).rejects.toMatchObject({ cause: { code: "23505" } });
      await db.orm
        .insert(schema.serverSwitchOperations)
        .values(op("completed"));
      await expect(
        db.orm
          .insert(schema.serverSwitchOperations)
          .values({ ...op("completed"), state: "bogus" as "completed" }),
      ).rejects.toMatchObject({ cause: { code: "23514" } });
    });

    it("claims commands disjointly under concurrency and honours fencing", async () => {
      await transaction(db, async (c) => {
        for (let i = 0; i < 15; i++)
          await enqueue(c, crypt, serverId, 1, { type: "RUN_DIAGNOSTICS" });
        // Issued for an older generation: must never be delivered.
        await enqueue(c, crypt, serverId, 0, { type: "RUN_DIAGNOSTICS" });
      });
      const server = { id: serverId, generation: 1, state: "active" };
      const batches = await Promise.all(
        [1, 2, 3].map(() =>
          transaction(db, (c) => claimCommands(c, server, true)),
        ),
      );
      const ids = batches.flat().map((r) => r.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(15);
      expect(batches.flat().every((r) => r.generation === 1)).toBe(true);
      // Redelivery is rate limited, so an immediate poll returns nothing.
      expect(
        await transaction(db, (c) => claimCommands(c, server, true)),
      ).toEqual([]);
      const stale = await db.orm
        .select({ state: schema.agentCommands.state })
        .from(schema.agentCommands)
        .where(
          and(
            eq(schema.agentCommands.serverId, serverId),
            eq(schema.agentCommands.generation, 0),
          ),
        );
      expect(stale).toEqual([{ state: "pending" }]);
      // Payloads are sealed at rest.
      const [raw] = await db.orm
        .select({ payload: schema.agentCommands.payload })
        .from(schema.agentCommands)
        .limit(1);
      expect(raw!.payload).not.toContain("RUN_DIAGNOSTICS");
    });

    it("accounts reserved resources per server with an aggregate query", async () => {
      const ri = schema.runnerInstances,
        jr = schema.jobReservations;
      const [usage] = await db.orm
        .select({
          count: sql<number>`count(*)::int`,
          cpu: sql<number>`coalesce(sum(${ri.cpu}),0)::real`,
        })
        .from(jr)
        .innerJoin(ri, eq(ri.name, jr.runnerName))
        .where(eq(jr.serverId, serverId));
      expect(usage).toEqual({ count: 1, cpu: 1 });
    });
  },
);
