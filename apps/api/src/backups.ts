import { spawn } from "node:child_process";
import {
  mkdir,
  lstat,
  writeFile,
  open,
  appendFile,
  unlink,
  stat,
} from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { resolve, join } from "node:path";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { pipeline } from "node:stream/promises";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { ormFor, schema, transaction, type DB } from "@self-hosted-ci/database";

const records = schema.backupRecords,
  tasks = schema.operationalTasks;
import { audit } from "./queue.js";
import { s3Target, uploadS3 } from "./s3.js";
function pgEnvironment(url: string) {
  const u = new URL(url);
  if (!["postgresql:", "postgres:"].includes(u.protocol))
    throw new Error("Invalid database URL");
  return {
    ...process.env,
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
    PGSSLMODE:
      u.searchParams.get("sslmode") ?? process.env.PGSSLMODE ?? "prefer",
    PGCONNECT_TIMEOUT: "10",
  };
}
function child(binary: string, args: string[], url: string) {
  const command = process.env.PG_BIN_DIRECTORY
    ? join(
        process.env.PG_BIN_DIRECTORY,
        binary + (process.platform === "win32" ? ".exe" : ""),
      )
    : binary;
  const processChild = spawn(command, args, {
    env: pgEnvironment(url),
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    timeout: 300000,
  });
  const complete = new Promise<void>((resolve, reject) => {
    processChild.once("error", () =>
      reject(new Error("PostgreSQL utility unavailable")),
    );
    processChild.once("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error("PostgreSQL backup utility failed")),
    );
  });
  // Mark rejection handled immediately; callers still await it together with their stream.
  void complete.catch(() => {});
  return { processChild, complete };
}
async function checksum(path: string) {
  const digest = createHash("sha256");
  for await (const part of createReadStream(path)) digest.update(part);
  return digest.digest("hex");
}
async function ensureStorage() {
  const configured = process.env.BACKUP_DIRECTORY,
    key = process.env.BACKUP_ENCRYPTION_KEY;
  if (!configured || !key || !/^[a-f0-9]{64}$/i.test(key))
    throw new Error("Protected backup directory and 32-byte hex key required");
  const directory = resolve(configured);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const st = await lstat(directory);
  if (
    !st.isDirectory() ||
    st.isSymbolicLink() ||
    (process.platform === "linux" && (st.mode & 0o077) !== 0)
  )
    throw new Error("Backup storage must be private and regular");
  return { directory, key: Buffer.from(key, "hex") };
}
async function removeRegular(path: string) {
  try {
    const s = await lstat(path);
    if (!s.isFile() || s.isSymbolicLink())
      throw new Error("Unexpected backup artifact");
    await unlink(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
/** Keeps the newest BACKUP_RETENTION_COUNT local snapshots; records are retained for history. */
async function pruneLocal(db: DB, directory: string) {
  const keep = Math.max(
    1,
    Number(process.env.BACKUP_RETENTION_COUNT ?? 14) || 14,
  );
  const old = await db.orm
    .select({ id: records.id })
    .from(records)
    .where(eq(records.state, "completed"))
    .orderBy(desc(records.createdAt))
    .offset(keep);
  for (const r of old) {
    await removeRegular(join(directory, r.id + ".dump.enc"));
    await db.orm
      .update(records)
      .set({ state: "pruned" })
      .where(eq(records.id, r.id));
  }
}
export function validateRestoreTarget(source: string, target: string) {
  const s = new URL(source),
    t = new URL(target);
  if (
    !decodeURIComponent(t.pathname).endsWith("_restore_test") ||
    (s.hostname === t.hostname &&
      (s.port || "5432") === (t.port || "5432") &&
      s.pathname === t.pathname)
  )
    throw new Error(
      "Restore validation requires a separate *_restore_test database",
    );
}
export async function runOperationalTasks(db: DB) {
  const leader = await db.pool.connect();
  const orm = ormFor(leader);
  const finish = (
    id: string,
    state: "completed" | "failed",
    error: string | null,
  ) =>
    orm
      .update(tasks)
      .set({ state, error, updatedAt: sql`now()` })
      .where(eq(tasks.id, id));
  let locked = false;
  try {
    locked = (
      await leader.query("SELECT pg_try_advisory_lock(192734,4) AS locked")
    ).rows[0].locked;
    if (!locked) return;
    // A running task can only be abandoned while this session lock is free.
    await orm
      .update(tasks)
      .set({ state: "pending", updatedAt: sql`now()` })
      .where(eq(tasks.state, "running"));
    const settings = await orm.query.systemSettings.findFirst({
      where: eq(schema.systemSettings.key, "backups"),
    });
    const schedule = settings?.value as
      | { enabled?: boolean; intervalHours?: number; lastRun?: number }
      | undefined;
    if (
      schedule?.enabled &&
      Date.now() - Number(schedule.lastRun ?? 0) >=
        Number(schedule.intervalHours) * 3600000
    ) {
      await transaction(db, async (_c, tx) => {
        const open = await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            and(
              eq(tasks.type, "backup"),
              inArray(tasks.state, ["pending", "running"]),
            ),
          )
          .limit(1);
        if (!open.length) {
          const id = randomUUID();
          await tx
            .insert(records)
            .values({ id, kind: "postgresql", location: id + ".dump.enc" });
          await tx
            .insert(tasks)
            .values({ id: randomUUID(), type: "backup", referenceId: id });
        }
        await tx
          .update(schema.systemSettings)
          .set({
            value: sql`jsonb_set(${schema.systemSettings.value}, '{lastRun}', to_jsonb(${Date.now()}::bigint))`,
          })
          .where(eq(schema.systemSettings.key, "backups"));
      });
    }
    // Claim the oldest pending task. Only the advisory-lock holder runs tasks, so a plain
    // atomic UPDATE ... WHERE id = (subquery) is sufficient.
    const oldest = orm
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.state, "pending"))
      .orderBy(tasks.createdAt)
      .limit(1);
    const [task] = await orm
      .update(tasks)
      .set({ state: "running", updatedAt: sql`now()` })
      .where(eq(tasks.id, sql`(${oldest})`))
      .returning({
        id: tasks.id,
        type: tasks.type,
        referenceId: tasks.referenceId,
      });
    if (!task) return;
    const reference = task.referenceId;
    if (!reference) {
      await finish(task.id, "failed", "Task has no backup reference");
      return;
    }
    let temporary: string | undefined;
    try {
      const storage = await ensureStorage(),
        file = join(storage.directory, reference + ".dump.enc");
      if (task.type === "backup") {
        await removeRegular(file);
        const iv = randomBytes(12);
        await writeFile(file, iv, { mode: 0o600, flag: "wx" });
        const encryption = createCipheriv("aes-256-gcm", storage.key, iv),
          command = child(
            "pg_dump",
            ["--format=custom", "--no-owner", "--no-acl"],
            db.pool.options.connectionString!,
          );
        try {
          await Promise.all([
            pipeline(
              command.processChild.stdout!,
              encryption,
              createWriteStream(file, { flags: "a" }),
            ),
            command.complete,
          ]);
        } catch (e) {
          command.processChild.kill();
          throw e;
        }
        await appendFile(file, encryption.getAuthTag());
        const digest = await checksum(file),
          bytes = (await stat(file)).size;
        // Optional off-host copy of the already encrypted artifact; the encryption key never leaves the API.
        const remote = s3Target();
        const remoteLocation = remote
          ? await uploadS3(remote, file, reference + ".dump.enc")
          : null;
        await transaction(db, async (c, tx) => {
          await tx
            .update(records)
            .set({
              state: "completed",
              checksum: digest,
              bytes,
              remoteLocation,
            })
            .where(eq(records.id, reference));
          await audit(c, "backup-worker", "backup.completed", reference, {
            bytes,
            offHost: !!remoteLocation,
          });
        });
        await pruneLocal(db, storage.directory);
      } else {
        const target = process.env.RESTORE_VALIDATION_DATABASE_URL;
        if (!target)
          throw new Error("Restore validation database not configured");
        validateRestoreTarget(db.pool.options.connectionString!, target);
        const [record] = await orm
          .select({ state: records.state, checksum: records.checksum })
          .from(records)
          .where(eq(records.id, reference));
        if (
          !record ||
          record.state !== "completed" ||
          (await checksum(file)) !== record.checksum
        )
          throw new Error("Backup checksum rejected");
        const handle = await open(file, "r"),
          size = (await handle.stat()).size,
          iv = Buffer.alloc(12),
          tag = Buffer.alloc(16);
        try {
          await handle.read(iv, 0, 12, 0);
          await handle.read(tag, 0, 16, size - 16);
        } finally {
          await handle.close();
        }
        temporary = join(storage.directory, task.id + ".validation.dump");
        await removeRegular(temporary);
        const decryption = createDecipheriv("aes-256-gcm", storage.key, iv);
        decryption.setAuthTag(tag);
        await pipeline(
          createReadStream(file, { start: 12, end: size - 17 }),
          decryption,
          createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
        );
        const command = child(
          "pg_restore",
          [
            "--exit-on-error",
            "--clean",
            "--if-exists",
            "--no-owner",
            "--no-acl",
            "--dbname",
            decodeURIComponent(new URL(target).pathname.slice(1)),
            temporary,
          ],
          target,
        );
        command.processChild.stdout!.resume();
        await command.complete;
        await transaction(db, async (c, tx) => {
          await tx
            .update(records)
            .set({ verifiedAt: sql`now()` })
            .where(eq(records.id, reference));
          await audit(c, "backup-worker", "backup.verified", reference);
        });
      }
      await finish(task.id, "completed", null);
    } catch {
      // Error details stay out of the database; they may contain paths or connection data.
      await finish(
        task.id,
        "failed",
        "Backup or restore verification failed; inspect private storage, key, utility version and database connectivity",
      );
      if (task.type === "backup")
        await orm
          .update(records)
          .set({ state: "failed" })
          .where(eq(records.id, reference));
    } finally {
      if (temporary) await removeRegular(temporary);
    }
  } finally {
    if (locked)
      await leader.query("SELECT pg_advisory_unlock(192734,4)").catch(() => {});
    leader.release();
  }
}
