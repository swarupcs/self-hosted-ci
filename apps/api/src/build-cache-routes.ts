import express, { type Request } from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import { BuildCache, MiB } from "./build-cache.js";
import { HttpError, notFound } from "./errors.js";
import { audit } from "./queue.js";

const repoId = z.string().regex(/^[1-9][0-9]{0,17}$/);
const taskKey = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

function token(req: Request) {
  const match = /^Bearer ([\w.-]{1,12000})$/i.exec(
    req.get("authorization") ?? "",
  );
  if (!match) throw new HttpError(401, "A bearer credential is required");
  return match[1]!;
}

export function cacheTransfers(cache: BuildCache): express.Router {
  const route = express.Router();
  route.post("/api/v1/build-cache/token", async (req, res) => {
    const claims = await cache.credentials.github(token(req));
    const row = await cache.authorize(
      {
        repo: claims.repository_id,
        ref: claims.ref,
        event: claims.event_name,
        exp: claims.exp,
      },
      false,
      undefined,
      claims.iat,
    );
    if (
      (row.full_name &&
        claims.repository.toLowerCase() !==
          String(row.full_name).toLowerCase()) ||
      claims.repository.split("/").length !== 2 ||
      claims.repository.split("/")[1]!.toLowerCase() !==
        String(row.name).toLowerCase()
    )
      throw new HttpError(403, "GitHub repository identity does not match");
    res.json({
      token: cache.credentials.mint(
        claims.repository_id,
        claims.ref,
        claims.event_name,
        row.trust_epoch ?? undefined,
      ),
      expiresIn: 3600,
    });
  });
  route.get("/v8/artifacts/status", async (req, res) => {
    await cache.authorize(cache.credentials.read(token(req)));
    res.json({ status: "enabled" });
  });
  // Turbo's optional analytics endpoint acknowledges requests without retaining
  // caller-supplied telemetry. Local hit and miss totals come from reads.
  route.post("/v8/artifacts/events", async (req, res) => {
    await cache.authorize(cache.credentials.read(token(req)));
    res.sendStatus(204);
  });
  const download = async (req: Request, res: express.Response) => {
    const access = cache.credentials.read(token(req));
    await cache.authorize(access);
    const sent = await cache.send(
      access,
      taskKey.parse(req.params.hash),
      req.method === "HEAD",
      res,
      (artifact) => {
        res.set("Content-Type", "application/octet-stream");
        res.set("Content-Length", String(artifact.size));
        if (artifact.tag) res.set("x-artifact-tag", artifact.tag);
        if (artifact.duration !== null)
          res.set("x-artifact-duration", String(artifact.duration));
      },
    );
    if (!sent) res.sendStatus(404);
  };
  route.head("/v8/artifacts/:hash", download);
  route.get("/v8/artifacts/:hash", download);
  route.put("/v8/artifacts/:hash", async (req, res) => {
    const access = cache.credentials.read(token(req));
    await cache.authorize(access, true);
    const length = req.get("content-length");
    const bytes =
      length === undefined
        ? cache.maxArtifact
        : z.coerce.number().int().positive().parse(length);
    if (bytes > cache.maxArtifact)
      throw new HttpError(413, "Artifact exceeds the single-upload limit");
    const tag = z
      .string()
      .regex(/^[A-Za-z0-9+/=_-]{1,512}$/)
      .optional()
      .parse(req.get("x-artifact-tag"));
    const duration = z.coerce
      .number()
      .int()
      .min(0)
      .max(2_147_483_647)
      .optional()
      .parse(req.get("x-artifact-duration"));
    await cache.put(
      access,
      taskKey.parse(req.params.hash),
      req,
      bytes,
      tag ?? null,
      duration ?? null,
    );
    res.sendStatus(200);
  });
  return route;
}

export function cacheAdministration(
  db: DB,
  cache: BuildCache | undefined,
  recent: express.RequestHandler,
): express.Router {
  const route = express.Router();
  route.get("/build-cache/storage", async (_req, res) => {
    res.json(
      cache
        ? { configured: true, ...(await cache.storageReport()) }
        : { configured: false },
    );
  });
  route.post("/build-cache/storage/trim", recent, async (req, res) => {
    z.strictObject({ confirmed: z.literal(true) }).parse(req.body);
    if (!cache)
      throw new HttpError(503, "Build cache storage is not configured");
    const removed = await cache.clean();
    await transaction(db, (client) =>
      audit(
        client,
        res.locals.session.userId,
        "build_cache.trim_expired",
        undefined,
        { removed },
      ),
    );
    res.json({ removed });
  });
  route.get("/repositories/:id/build-cache", async (req, res) => {
    const id = repoId.parse(req.params.id);
    if (!cache) {
      res.json({ configured: false });
      return;
    }
    const [summary, objects, leases, entries] = await Promise.all([
      db.pool.query("SELECT * FROM build_cache_namespaces WHERE repo_id=$1", [
        id,
      ]),
      db.pool.query(
        "SELECT count(*)::int AS objects,coalesce(sum(size),0)::bigint AS bytes FROM build_cache_objects WHERE repo_id=$1",
        [id],
      ),
      db.pool.query(
        "SELECT count(*)::int AS active,coalesce(sum(reserved_bytes),0)::bigint AS reserved FROM build_cache_leases WHERE repo_id=$1 AND expires_at>now()",
        [id],
      ),
      db.pool.query(
        `SELECT e.key,e.created_at,e.accessed_at,o.size FROM build_cache_entries e
          JOIN build_cache_objects o ON o.repo_id=e.repo_id AND o.digest=e.digest
          WHERE e.repo_id=$1 ORDER BY e.accessed_at DESC LIMIT 50`,
        [id],
      ),
    ]);
    res.json({
      configured: true,
      policy: summary.rows[0] ?? null,
      usage: objects.rows[0],
      leases: leases.rows[0],
      entries: entries.rows,
      globalQuotaBytes: cache.quota,
      maxArtifactBytes: cache.maxArtifact,
    });
  });
  route.patch("/repositories/:id/build-cache", recent, async (req, res) => {
    const id = repoId.parse(req.params.id);
    if (!cache)
      throw new HttpError(503, "Build cache storage is not configured");
    const values = z
      .strictObject({
        enabled: z.boolean(),
        writable: z.boolean(),
        quotaMb: z
          .number()
          .int()
          .min(1)
          .max(cache.quota / MiB),
        retentionDays: z.number().int().min(1).max(90),
      })
      .parse(req.body);
    await transaction(db, async (client) => {
      const row = (
        await client.query("SELECT eligible FROM repositories WHERE id=$1", [
          id,
        ])
      ).rows[0];
      if (!row) throw notFound("Repository not found");
      if (values.enabled && !row.eligible)
        throw new HttpError(
          409,
          "Only eligible repositories may enable build cache",
        );
      await client.query(
        `INSERT INTO build_cache_namespaces(repo_id,enabled,writable,quota_bytes,retention_days)
         VALUES($1,$2,$3,$4,$5) ON CONFLICT(repo_id) DO UPDATE SET enabled=excluded.enabled,writable=excluded.writable,
         quota_bytes=excluded.quota_bytes,retention_days=excluded.retention_days`,
        [
          id,
          values.enabled,
          values.writable,
          values.quotaMb * MiB,
          values.retentionDays,
        ],
      );
      await audit(
        client,
        res.locals.session.userId,
        "build_cache.configure",
        id,
        values,
      );
    });
    res.sendStatus(204);
  });
  route.post(
    "/repositories/:id/build-cache/evict",
    recent,
    async (req, res) => {
      const id = repoId.parse(req.params.id);
      if (!cache)
        throw new HttpError(503, "Build cache storage is not configured");
      const { expiredOnly } = z
        .strictObject({ expiredOnly: z.boolean() })
        .parse(req.body);
      const removed = await cache.clean(id, expiredOnly);
      await transaction(db, (client) =>
        audit(client, res.locals.session.userId, "build_cache.evict", id, {
          expiredOnly,
          removed,
        }),
      );
      res.json({ removed });
    },
  );
  return route;
}
