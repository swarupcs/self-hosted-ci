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
import { type DB, transaction } from "@self-hosted-ci/database";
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
  const old = (
    await db.pool.query(
      "SELECT id FROM backup_records WHERE state='completed' ORDER BY created_at DESC OFFSET $1",
      [keep],
    )
  ).rows;
  for (const r of old) {
    await removeRegular(join(directory, r.id + ".dump.enc"));
    await db.pool.query(
      "UPDATE backup_records SET state='pruned' WHERE id=$1",
      [r.id],
    );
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
  let locked = false;
  try {
    locked = (
      await leader.query("SELECT pg_try_advisory_lock(192734,4) AS locked")
    ).rows[0].locked;
    if (!locked) return;
    // A running task can only be abandoned while this session lock is free.
    await leader.query(
      "UPDATE operational_tasks SET state='pending',updated_at=now() WHERE state='running'",
    );
    const schedule = (
      await leader.query(
        "SELECT value FROM system_settings WHERE key='backups'",
      )
    ).rows[0]?.value;
    if (
      schedule?.enabled &&
      Date.now() - Number(schedule.lastRun ?? 0) >=
        schedule.intervalHours * 3600000
    ) {
      await transaction(db, async (c) => {
        if (
          !(
            await c.query(
              "SELECT 1 FROM operational_tasks WHERE type='backup' AND state IN ('pending','running')",
            )
          ).rowCount
        ) {
          const id = randomUUID();
          await c.query(
            "INSERT INTO backup_records(id,kind,location) VALUES($1,'postgresql',$2)",
            [id, id + ".dump.enc"],
          );
          await c.query(
            "INSERT INTO operational_tasks(id,type,reference_id) VALUES($1,'backup',$2)",
            [randomUUID(), id],
          );
        }
        await c.query(
          "UPDATE system_settings SET value=jsonb_set(value,'{lastRun}',to_jsonb($1::bigint)) WHERE key='backups'",
          [Date.now()],
        );
      });
    }
    const task = (
      await leader.query(
        "UPDATE operational_tasks SET state='running',updated_at=now() WHERE id=(SELECT id FROM operational_tasks WHERE state='pending' ORDER BY created_at LIMIT 1) RETURNING *",
      )
    ).rows[0];
    if (!task) return;
    let temporary: string | undefined;
    try {
      const storage = await ensureStorage(),
        file = join(storage.directory, task.reference_id + ".dump.enc");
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
          ? await uploadS3(remote, file, task.reference_id + ".dump.enc")
          : null;
        await transaction(db, async (c) => {
          await c.query(
            "UPDATE backup_records SET state='completed',checksum=$2,bytes=$3,remote_location=$4 WHERE id=$1",
            [task.reference_id, digest, bytes, remoteLocation],
          );
          await audit(
            c,
            "backup-worker",
            "backup.completed",
            task.reference_id,
            { bytes, offHost: !!remoteLocation },
          );
        });
        await pruneLocal(db, storage.directory);
      } else {
        const target = process.env.RESTORE_VALIDATION_DATABASE_URL;
        if (!target)
          throw new Error("Restore validation database not configured");
        validateRestoreTarget(db.pool.options.connectionString!, target);
        const record = (
          await leader.query("SELECT * FROM backup_records WHERE id=$1", [
            task.reference_id,
          ])
        ).rows[0];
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
        await transaction(db, async (c) => {
          await c.query(
            "UPDATE backup_records SET verified_at=now() WHERE id=$1",
            [task.reference_id],
          );
          await audit(c, "backup-worker", "backup.verified", task.reference_id);
        });
      }
      await leader.query(
        "UPDATE operational_tasks SET state='completed',error=NULL,updated_at=now() WHERE id=$1",
        [task.id],
      );
    } catch {
      await leader.query(
        "UPDATE operational_tasks SET state='failed',error='Backup or restore verification failed; inspect private storage, key, utility version and database connectivity',updated_at=now() WHERE id=$1",
        [task.id],
      );
      if (task.type === "backup")
        await leader.query(
          "UPDATE backup_records SET state='failed' WHERE id=$1",
          [task.reference_id],
        );
    } finally {
      if (temporary) await removeRegular(temporary);
    }
  } finally {
    if (locked)
      await leader.query("SELECT pg_advisory_unlock(192734,4)").catch(() => {});
    leader.release();
  }
}
