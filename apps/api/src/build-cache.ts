import { privateAdmission } from "./repository-policy.js";
import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, open, realpath, statfs, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Transform, type Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { PoolClient } from "pg";
import { transaction, type DB } from "@self-hosted-ci/database";
import { policySchema } from "@self-hosted-ci/shared";
import { CacheCredentials } from "./cache-auth.js";
import type { Environment } from "./config.js";
import { conflict, HttpError } from "./errors.js";

export const MiB = 1024 * 1024;
const limitTransfers = 32;
const timeout = 50_000;
type Access = ReturnType<CacheCredentials["read"]>;

const lock = (client: PoolClient) =>
  client.query("SELECT pg_advisory_xact_lock(192734,10)");

export function configuredBuildCache(db: DB, env: Environment) {
  if (!env.BUILD_CACHE_DIRECTORY || !env.BUILD_CACHE_TOKEN_KEY || !env.API_URL)
    return;
  const origin = new URL(env.API_URL).origin;
  if (env.NODE_ENV === "production" && !origin.startsWith("https://"))
    throw new Error("Build cache requires a public HTTPS API origin");
  return new BuildCache(
    db,
    env.BUILD_CACHE_DIRECTORY,
    env.BUILD_CACHE_QUOTA_MB * MiB,
    env.BUILD_CACHE_ARTIFACT_MB * MiB,
    new CacheCredentials(
      env.BUILD_CACHE_TOKEN_KEY,
      origin + "/api/v1/build-cache/token",
    ),
  );
}

export class BuildCache {
  constructor(
    readonly db: DB,
    private readonly root: string,
    readonly quota: number,
    readonly maxArtifact: number,
    readonly credentials: CacheCredentials,
  ) {}

  private async checkedRoot() {
    const resolved = resolve(this.root);
    const info = await lstat(resolved).catch(() => null);
    if (
      !info?.isDirectory() ||
      (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid()) ||
      (await realpath(resolved)) !== resolved
    )
      throw new HttpError(
        503,
        "Cache directory must be private, owned by the API user, and free of symlinks",
      );
    return resolved;
  }

  async authorize(
    access: Access,
    write = false,
    client: Pick<PoolClient, "query"> = this.db.pool,
    oidcIssuedAt?: number,
  ) {
    const row = (
      await client.query(
        `SELECT c.*,r.name,(${privateAdmission}) AS eligible,r.policy,r.metadata->>'trustInvalidatedAt' AS trust_epoch,r.metadata->>'full_name' AS full_name FROM build_cache_namespaces c JOIN repositories r ON r.id=c.repo_id WHERE c.repo_id=$1`,
        [access.repo],
      )
    ).rows[0];
    const policy = policySchema.safeParse(row?.policy);
    if (
      !row?.enabled ||
      !row.eligible ||
      (row.trust_epoch &&
        (oidcIssuedAt === undefined
          ? access.trustEpoch !== row.trust_epoch
          : oidcIssuedAt * 1000 <= Date.parse(row.trust_epoch))) ||
      !policy.success ||
      !policy.data.trusted ||
      !policy.data.enabled ||
      policy.data.paused ||
      !policy.data.events.includes(access.event) ||
      !policy.data.branches.includes(access.ref.slice("refs/heads/".length)) ||
      (write && !row.writable)
    )
      throw new HttpError(
        403,
        "Build cache is not permitted for this repository or ref",
      );
    return row;
  }

  private async removeFile(root: string, id: string) {
    if (!/^[a-f\d-]{36}$/i.test(id))
      throw new Error("Invalid cache file identity");
    await unlink(join(root, id)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }

  private async evict(
    client: PoolClient,
    repo: string | null,
    expired: boolean,
    protectedKey?: { repo: string; key: string },
  ) {
    const entry = (
      await client.query(
        `SELECT e.repo_id,e.key,e.digest
       FROM build_cache_entries e JOIN build_cache_namespaces n ON n.repo_id=e.repo_id
       WHERE ($1::bigint IS NULL OR e.repo_id=$1)
         AND ($2::boolean IS FALSE OR e.accessed_at < now()-n.retention_days*interval '1 day')
         AND ($3::bigint IS NULL OR (e.repo_id,e.key)<>($3,$4::text))
         AND NOT EXISTS (SELECT 1 FROM build_cache_leases l WHERE l.repo_id=e.repo_id AND l.digest=e.digest AND l.expires_at>now())
       ORDER BY e.accessed_at,e.repo_id,e.key LIMIT 1`,
        [repo, expired, protectedKey?.repo ?? null, protectedKey?.key ?? null],
      )
    ).rows[0];
    if (!entry) return false;
    await client.query(
      "DELETE FROM build_cache_entries WHERE repo_id=$1 AND key=$2",
      [entry.repo_id, entry.key],
    );
    const object = (
      await client.query(
        `DELETE FROM build_cache_objects o WHERE o.repo_id=$1 AND o.digest=$2
        AND NOT EXISTS (SELECT 1 FROM build_cache_entries e WHERE e.repo_id=o.repo_id AND e.digest=o.digest)
        RETURNING file_id,repo_id,size`,
        [entry.repo_id, entry.digest],
      )
    ).rows[0];
    // Keep the file accounted for until the committed eviction can be
    // collected. A rollback therefore keeps both the object and its file.
    if (object)
      await client.query(
        "INSERT INTO build_cache_leases(id,repo_id,reserved_bytes,expires_at) VALUES($1,$2,$3,now())",
        [object.file_id, object.repo_id, object.size],
      );
    return true;
  }

  private async reapExpired(client: PoolClient, root: string) {
    const stale = (
      await client.query(
        "DELETE FROM build_cache_leases WHERE id IN(SELECT id FROM build_cache_leases WHERE expires_at<=now() ORDER BY expires_at LIMIT 32) RETURNING id,digest",
      )
    ).rows;
    for (const lease of stale)
      if (!lease.digest) await this.removeFile(root, lease.id);
  }

  async clean(repo: string | null = null, expired = true) {
    const root = await this.checkedRoot();
    let removed = 0;
    for (let i = 0; i < 32; i++) {
      const deleted = await transaction(this.db, async (client) => {
        await lock(client);
        await this.reapExpired(client, root);
        return this.evict(client, repo, expired);
      });
      if (!deleted) break;
      removed++;
    }
    return removed;
  }

  async storageReport() {
    const disk = await statfs(await this.checkedRoot(), { bigint: true }).catch(
      () => null,
    );
    const {
      rows: [counts],
    } = await this.db.pool.query(`SELECT
      (SELECT coalesce(sum(size),0)::text FROM build_cache_objects) AS "storedBytes",
      (SELECT coalesce(sum(reserved_bytes),0)::text FROM build_cache_leases) AS "reservedBytes",
      (SELECT count(*)::text FROM build_cache_leases WHERE expires_at>now()) AS "activeLeases",
      (SELECT count(*)::text FROM build_cache_entries e JOIN build_cache_namespaces n ON n.repo_id=e.repo_id
         WHERE e.accessed_at < now()-n.retention_days*interval '1 day'
         AND NOT EXISTS(SELECT 1 FROM build_cache_leases l WHERE l.repo_id=e.repo_id AND l.digest=e.digest AND l.expires_at>now())) AS "expiredEntries"`);
    return {
      ...counts,
      quotaBytes: this.quota,
      filesystem: disk && {
        totalBytes: String(disk.blocks * disk.bsize),
        availableBytes: String(disk.bavail * disk.bsize),
      },
    };
  }

  private async reserve(
    root: string,
    access: Access,
    key: string,
    id: string,
    bytes: number,
  ) {
    const repo = access.repo;
    // Each eviction commits independently. If a later reservation fails or the
    // process crashes, a previous deletion stays durably accounted for.
    for (let step = 0; step < 16; step++) {
      const reserved = await transaction(this.db, async (client) => {
        await lock(client);
        await this.authorize(access, true, client);
        await this.reapExpired(client, root);
        const limits = (
          await client.query(
            `SELECT n.quota_bytes,
            (SELECT count(*) FROM build_cache_entries WHERE repo_id=$1)::int AS entries,
            EXISTS (SELECT 1 FROM build_cache_entries WHERE repo_id=$1 AND key=$2) AS key_exists,
            (SELECT count(*) FROM build_cache_leases WHERE expires_at>now())::int AS transfers,
            (SELECT count(*) FROM build_cache_leases WHERE digest IS NULL AND expires_at>now())::int AS uploads,
            (SELECT coalesce(sum(size),0) FROM build_cache_objects)
              +(SELECT coalesce(sum(reserved_bytes),0) FROM build_cache_leases) AS total,
            (SELECT coalesce(sum(size),0) FROM build_cache_objects WHERE repo_id=$1)
              +(SELECT coalesce(sum(reserved_bytes),0) FROM build_cache_leases WHERE repo_id=$1) AS repo
            FROM build_cache_namespaces n WHERE n.repo_id=$1 AND n.enabled AND n.writable`,
            [repo, key],
          )
        ).rows[0];
        if (!limits)
          throw new HttpError(403, "The build cache is read-only or disabled");
        if (limits.uploads >= 4 || limits.transfers >= limitTransfers)
          throw new HttpError(429, "Cache transfer capacity reached");
        if (bytes > Number(limits.quota_bytes) || bytes > this.quota)
          throw new HttpError(413, "Artifact exceeds available cache quota");
        const repoFull =
          Number(limits.repo) + bytes > Number(limits.quota_bytes);
        const entryLimit = limits.entries >= 10_000 && !limits.key_exists;
        if (
          repoFull ||
          entryLimit ||
          Number(limits.total) + bytes > this.quota
        ) {
          if (
            limits.key_exists ||
            !(await this.evict(
              client,
              repoFull || entryLimit ? repo : null,
              false,
              { repo, key },
            ))
          )
            throw new HttpError(
              507,
              "Cache quota is full or artifacts are leased",
            );
          return false;
        }
        await client.query(
          "INSERT INTO build_cache_leases(id,repo_id,reserved_bytes,expires_at) VALUES($1,$2,$3,now()+interval '2 minutes')",
          [id, repo, bytes],
        );
        return true;
      });
      if (reserved) return;
    }
    throw new HttpError(507, "Cache quota needs maintenance before uploading");
  }

  async put(
    access: Access,
    key: string,
    body: Readable,
    bytes: number,
    tag: string | null,
    duration: number | null,
  ) {
    const root = await this.checkedRoot();
    const id = randomUUID();
    await this.reserve(root, access, key, id, bytes);
    let keep = false;
    try {
      const digest = createHash("sha256");
      let size = 0;
      const guard = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          size += chunk.length;
          if (size > bytes)
            done(new HttpError(413, "Artifact upload exceeds its reservation"));
          else {
            digest.update(chunk);
            done(null, chunk);
          }
        },
      });
      const path = join(root, id);
      await pipeline(
        body,
        guard,
        createWriteStream(path, { flags: "wx", mode: 0o600 }),
        {
          signal: AbortSignal.timeout(timeout),
        },
      );
      if (!size) throw new HttpError(400, "Cache artifacts cannot be empty");
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        await file.sync();
      } finally {
        await file.close();
      }
      // A committed row must reference a file whose directory entry is durable.
      const dir = await open(root, "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
      const checksum = digest.digest("hex");
      keep = await transaction(this.db, async (client) => {
        await lock(client);
        await this.authorize(access, true, client);
        const pending = await client.query(
          `SELECT 1 FROM build_cache_leases l JOIN build_cache_namespaces n ON n.repo_id=l.repo_id
          WHERE l.id=$1 AND l.expires_at>now() AND n.enabled AND n.writable`,
          [id],
        );
        if (!pending.rowCount)
          throw conflict("Cache upload lease expired or writing was disabled");
        const existing = (
          await client.query(
            "SELECT digest FROM build_cache_entries WHERE repo_id=$1 AND key=$2",
            [access.repo, key],
          )
        ).rows[0];
        if (existing) {
          if (existing.digest !== checksum)
            throw conflict(
              "Cache key already contains a different immutable artifact",
            );
          return false;
        }
        const inserted = await client.query(
          `INSERT INTO build_cache_objects(repo_id,digest,file_id,size) VALUES($1,$2,$3,$4)
            ON CONFLICT(repo_id,digest) DO NOTHING RETURNING file_id`,
          [access.repo, checksum, id, size],
        );
        await client.query(
          "INSERT INTO build_cache_entries(repo_id,key,digest,tag,duration) VALUES($1,$2,$3,$4,$5)",
          [access.repo, key, checksum, tag, duration],
        );
        if (inserted.rowCount)
          await client.query("DELETE FROM build_cache_leases WHERE id=$1", [
            id,
          ]);
        return !!inserted.rowCount;
      });
      return { digest: checksum, size };
    } finally {
      if (!keep) {
        // A failed COMMIT can have an unknown outcome after a disconnected
        // session. Recheck under the lock before deleting the staging file.
        await transaction(this.db, async (client) => {
          await lock(client);
          if (
            !(
              await client.query(
                "SELECT 1 FROM build_cache_objects WHERE file_id=$1",
                [id],
              )
            ).rowCount
          )
            await this.removeFile(root, id);
          await client.query("DELETE FROM build_cache_leases WHERE id=$1", [
            id,
          ]);
        }).catch(() => {
          /* Expiry recovers any remaining lease. */
        });
      }
    }
  }

  async send(
    access: Access,
    key: string,
    head: boolean,
    output: Writable,
    headers: (artifact: {
      size: number;
      tag: string | null;
      duration: number | null;
    }) => void,
  ) {
    const root = await this.checkedRoot();
    const lease = randomUUID();
    const artifact = await transaction(this.db, async (client) => {
      await lock(client);
      await this.authorize(access, false, client);
      const row = (
        await client.query(
          `SELECT o.file_id,o.size,o.digest,e.tag,e.duration FROM build_cache_entries e
         JOIN build_cache_objects o ON o.repo_id=e.repo_id AND o.digest=e.digest
         JOIN build_cache_namespaces n ON n.repo_id=e.repo_id
         WHERE e.repo_id=$1 AND e.key=$2 AND n.enabled
           AND e.accessed_at >= now()-n.retention_days*interval '1 day'`,
          [access.repo, key],
        )
      ).rows[0];
      if (!row) {
        await client.query(
          "UPDATE build_cache_namespaces SET misses=misses+1 WHERE repo_id=$1",
          [access.repo],
        );
        return;
      }
      const active = (
        await client.query(
          "SELECT count(*)::int AS count FROM build_cache_leases WHERE expires_at>now()",
        )
      ).rows[0].count;
      if (active >= limitTransfers)
        throw new HttpError(429, "Cache transfer capacity reached");
      await client.query(
        "INSERT INTO build_cache_leases(id,repo_id,digest,expires_at) VALUES($1,$2,$3,now()+interval '2 minutes')",
        [lease, access.repo, row.digest],
      );
      return row;
    });
    if (!artifact) return false;
    const signal = AbortSignal.timeout(timeout);
    try {
      const file = await open(
        join(root, artifact.file_id),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      ).catch(() => {
        throw new HttpError(503, "Cached artifact is unavailable");
      });
      try {
        const info = await file.stat();
        if (
          !info.isFile() ||
          info.nlink !== 1 ||
          info.size !== Number(artifact.size)
        )
          throw new HttpError(
            503,
            "Cached artifact failed integrity verification",
          );
        const digest = createHash("sha256");
        const buffer = Buffer.allocUnsafe(128 * 1024);
        let position = 0;
        while (position < info.size) {
          signal.throwIfAborted();
          const { bytesRead } = await file.read(
            buffer,
            0,
            buffer.length,
            position,
          );
          if (!bytesRead) break;
          digest.update(buffer.subarray(0, bytesRead));
          position += bytesRead;
        }
        if (digest.digest("hex") !== artifact.digest)
          throw new HttpError(
            503,
            "Cached artifact failed integrity verification",
          );
        headers({
          size: info.size,
          tag: artifact.tag,
          duration: artifact.duration,
        });
        if (head) output.end();
        else
          await pipeline(file.createReadStream({ start: 0 }), output, {
            signal,
          });
        await transaction(this.db, async (client) => {
          await client.query(
            "UPDATE build_cache_entries SET accessed_at=now() WHERE repo_id=$1 AND key=$2",
            [access.repo, key],
          );
          await client.query(
            "UPDATE build_cache_namespaces SET hits=hits+1 WHERE repo_id=$1",
            [access.repo],
          );
        });
      } finally {
        await file.close();
      }
      return true;
    } finally {
      await this.db.pool
        .query("DELETE FROM build_cache_leases WHERE id=$1", [lease])
        .catch(() => {});
    }
  }
}
