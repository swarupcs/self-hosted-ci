import {
  createHash,
  createPublicKey,
  verify,
  type KeyObject,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import express from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import type { PoolClient } from "pg";
import { recentAuth } from "./routes/auth.js";
import { signedLocation } from "./actions.js";
import { audit } from "./queue.js";
import { privateAdmission } from "./repository-policy.js";
import { githubChecksum } from "./provenance.js";
import { conflict, HttpError, notFound } from "./errors.js";
import type { GitHubSync } from "./github.js";
import type { Environment } from "./config.js";

const id = z.string().regex(/^[1-9]\d{0,17}$/);
const signatureSchema = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const positiveAttempt = z.number().int().positive().max(2147483647);
const sha = /^[a-f0-9]{40}$/i;
const reportPrefix = "release-proof:";
const maxUpload = 64 * 1024 * 1024;
const maxArchive = 256 * 1024 * 1024;
type Artifact = {
  id: string;
  name: string;
  digest: string | null;
  expired: boolean;
};
type Run = {
  id: string;
  repoId: string;
  repo: string;
  attempt: number;
  source: string;
  candidate: boolean;
  artifacts: Artifact[];
};
type Attestation = {
  repoId: string;
  id: string;
  attempt: number;
  source: string;
  artifact: string;
  digest: string;
};
type Proof = {
  signature: string;
  digest: string;
  source: string;
  keyId: string;
  verifiedAt: string;
  promotedAt?: string;
};

export function releaseStatement(data: Attestation) {
  return JSON.stringify([
    "self-hosted-ci.release.v1",
    data.repoId,
    data.id,
    data.attempt,
    data.source.toLowerCase(),
    data.artifact,
    data.digest.toLowerCase(),
  ]);
}

export function verifiesRelease(
  data: Attestation,
  signature: string,
  key: KeyObject,
) {
  return (
    key.asymmetricKeyType === "ed25519" &&
    signatureSchema.safeParse(signature).success &&
    verify(
      null,
      Buffer.from(releaseStatement(data)),
      key,
      Buffer.from(signature, "base64url"),
    )
  );
}

async function trustedKey(env: Environment) {
  if (!env.RELEASE_ATTESTATION_PUBLIC_KEY_FILE)
    throw conflict("Configure a trusted release attestation key");
  try {
    const key = createPublicKey(
      await readFile(env.RELEASE_ATTESTATION_PUBLIC_KEY_FILE),
    );
    if (key.asymmetricKeyType !== "ed25519")
      throw new Error("Expected an Ed25519 key");
    return {
      key,
      keyId: createHash("sha256")
        .update(key.export({ type: "spki", format: "der" }))
        .digest("hex"),
    };
  } catch {
    throw conflict(
      "The configured release verification key is unavailable or invalid",
    );
  }
}

async function knownRun(
  client: DB["pool"] | PoolClient,
  run: string,
  lock = false,
) {
  const row = (
    await client.query<Run>(
      `SELECT wr.id::text,r.id::text AS "repoId",r.name AS repo,wr.attempt,
      coalesce(p.evidence->>'sourceCommit','') AS source,
      coalesce((p.evidence->'artifacts'),'[]'::jsonb) AS artifacts,
      coalesce(wr.status='completed' AND wr.conclusion='success'
        AND wr.head_repo_id=r.id AND wr.event IN ('push','workflow_dispatch')
        AND wr.branch=coalesce(r.metadata->>'default_branch','main')
        AND r.policy->>'trusted'='true' AND r.policy->>'enabled'='true'
        AND coalesce(r.policy->>'paused','false')='false'
        AND wr.metadata->>'head_sha'=p.evidence->>'sourceCommit',false) AS candidate
     FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id
     LEFT JOIN run_provenance p ON p.run_id=wr.id AND p.attempt=wr.attempt
     WHERE wr.id=$1 AND ${privateAdmission}${lock ? " FOR SHARE OF wr,r" : ""}`,
      [run],
    )
  ).rows[0];
  if (!row) throw notFound("Private workflow run unavailable");
  return row;
}

function statement(run: Run, artifactId: string): Attestation {
  const artifact = run.artifacts.find((a) => a.id === artifactId);
  const digest = githubChecksum(artifact?.digest);
  if (!run.candidate || !sha.test(run.source))
    throw conflict(
      "A successful default-branch run with recorded source provenance is required",
    );
  if (!digest || artifact?.expired)
    throw conflict(
      "Collect provenance for an available GitHub artifact with a SHA-256 digest",
    );
  return {
    repoId: run.repoId,
    id: run.id,
    attempt: run.attempt,
    source: run.source,
    artifact: artifactId,
    digest,
  };
}

function proofKey(data: Attestation) {
  return [reportPrefix + data.id, data.attempt, data.artifact].join(":");
}

export async function hashReleaseArchive(
  stream: ReadableStream<Uint8Array>,
  limit = maxArchive,
) {
  const reader = stream.getReader();
  const digest = createHash("sha256");
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit)
        throw new HttpError(
          413,
          "Release archive exceeds the verification size limit",
        );
      digest.update(chunk.value);
    }
    return "sha256:" + digest.digest("hex");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function checkArtifact(sync: GitHubSync, run: Run, signed: Attestation) {
  const owner = sync.github.c.github.owner;
  const repo = run.repo;
  const api = sync.github.api.rest;
  const authorization = await sync.github.repositoryAuthorization?.(
    Number(signed.repoId),
    { actions: "read" },
  );
  const { data: repository } = await api.repos.get({
    owner,
    repo,
    ...authorization,
  });
  if (!repository.private || String(repository.id) !== signed.repoId)
    throw conflict("GitHub repository identity changed");
  const { data } = await api.actions.getArtifact({
    owner,
    repo,
    artifact_id: Number(signed.artifact),
    ...authorization,
  });
  if (
    String(data.workflow_run?.id) !== signed.id ||
    String(data.id) !== signed.artifact ||
    data.expired ||
    data.workflow_run?.head_sha !== signed.source ||
    githubChecksum(data.digest) !== signed.digest
  )
    throw conflict(
      "GitHub artifact identity, source, or digest no longer matches the attestation",
    );
  if (data.size_in_bytes > maxArchive)
    throw new HttpError(
      413,
      "Release archive exceeds the verification size limit",
    );
  return {
    owner,
    repo,
    artifact_id: Number(signed.artifact),
    ...authorization,
  };
}

async function archiveStream(
  sync: GitHubSync,
  params: Awaited<ReturnType<typeof checkArtifact>>,
) {
  const location = new URL(
    await signedLocation(
      sync,
      "GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}/{archive_format}",
      { ...params, archive_format: "zip" },
    ),
  );
  if (
    location.protocol !== "https:" ||
    location.username ||
    location.password ||
    location.port ||
    ![
      ".actions.githubusercontent.com",
      ".blob.core.windows.net",
      ".githubusercontent.com",
    ].some((suffix) => location.hostname.endsWith(suffix))
  )
    throw new HttpError(
      502,
      "GitHub returned an unsupported artifact download location",
    );
  const response = await fetch(location, {
    redirect: "error",
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok || !response.body)
    throw new HttpError(502, "GitHub artifact archive is unavailable");
  return response.body;
}

async function archiveDigest(
  sync: GitHubSync,
  params: Awaited<ReturnType<typeof checkArtifact>>,
) {
  return hashReleaseArchive(await archiveStream(sync, params));
}

async function verifiedReleaseBytes(
  stream: ReadableStream<Uint8Array>,
  expected: string,
) {
  const reader = stream.getReader();
  const digest = createHash("sha256");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxUpload)
        throw new HttpError(
          413,
          "Release asset exceeds the 64 MiB publishing limit",
        );
      digest.update(chunk.value);
      chunks.push(chunk.value);
    }
    if ("sha256:" + digest.digest("hex") !== expected)
      throw conflict("Archive bytes no longer match the promoted digest");
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function releaseVerificationRoutes(
  db: DB,
  env: Environment,
  sync?: GitHubSync,
): express.Router {
  const router = express.Router();
  const recent = recentAuth(env);
  const verifying = new Set<string>();
  router.get("/runs/:id/release-verification", async (req, res) => {
    const run = await knownRun(db.pool, id.parse(req.params.id));
    const stored = await db.pool.query<{ key: string; value: Proof }>(
      "SELECT key,value FROM scheduler_state WHERE key LIKE $1",
      [reportPrefix + run.id + ":" + run.attempt + ":%"],
    );
    const proofs = new Map(stored.rows.map(({ key, value }) => [key, value]));
    const trusted = sync ? await trustedKey(env).catch(() => null) : null;
    res.json({
      configured: !!trusted,
      candidate: run.candidate,
      publisherEnabled: !!env.RELEASE_PUBLISH_REPOS?.split(",").includes(
        run.repoId,
      ),
      attempt: run.attempt,
      artifacts: run.artifacts.map((artifact) => {
        const signed =
          run.candidate &&
          sha.test(run.source) &&
          githubChecksum(artifact.digest) &&
          !artifact.expired
            ? statement(run, artifact.id)
            : null;
        const proof = proofs.get(
          [reportPrefix + run.id, run.attempt, artifact.id].join(":"),
        );
        return {
          ...artifact,
          statement: signed ? releaseStatement(signed) : null,
          proof: proof
            ? {
                keyId: proof.keyId,
                usable:
                  !!signed &&
                  !!trusted &&
                  proof.keyId === trusted.keyId &&
                  proof.digest === signed.digest &&
                  proof.source === signed.source &&
                  verifiesRelease(signed, proof.signature, trusted.key),
                verifiedAt: proof.verifiedAt,
                promotedAt: proof.promotedAt,
              }
            : null,
        };
      }),
    });
  });
  router.post("/runs/:id/release-verification", recent, async (req, res) => {
    if (!sync) throw conflict("Configure the GitHub App to verify an artifact");
    const run = await knownRun(db.pool, id.parse(req.params.id));
    const input = z
      .strictObject({
        artifact: id,
        attempt: positiveAttempt,
        signature: signatureSchema,
      })
      .parse(req.body);
    if (run.attempt !== input.attempt) throw conflict("Run attempt changed");
    const signed = statement(run, input.artifact);
    const trusted = await trustedKey(env);
    if (!verifiesRelease(signed, input.signature, trusted.key))
      throw conflict(
        "The signature does not match the recorded source and digest",
      );
    const record = proofKey(signed);
    if (verifying.size)
      throw conflict("Artifact verification is busy. Try again shortly.");
    verifying.add(record);
    try {
      const params = await checkArtifact(sync, run, signed);
      if ((await archiveDigest(sync, params)) !== signed.digest)
        throw conflict(
          "Downloaded artifact bytes do not match the signed SHA-256 digest",
        );
      await transaction(db, async (c) => {
        const latest = statement(
          await knownRun(c, run.id, true),
          input.artifact,
        );
        const current = await trustedKey(env);
        if (
          releaseStatement(latest) !== releaseStatement(signed) ||
          current.keyId !== trusted.keyId
        )
          throw conflict(
            "Provenance or signing key changed while verifying the archive",
          );
        const proof: Proof = {
          signature: input.signature,
          source: signed.source,
          digest: signed.digest,
          keyId: trusted.keyId,
          verifiedAt: new Date().toISOString(),
        };
        await c.query(
          `INSERT INTO scheduler_state(key,value) VALUES($1,$2)
          ON CONFLICT(key) DO UPDATE SET value=scheduler_state.value||excluded.value,updated_at=now()`,
          [record, proof],
        );
        await audit(
          c,
          res.locals.session.userId,
          "release.artifact.verified",
          run.id,
          {
            artifact: signed.artifact,
            attempt: signed.attempt,
            digest: signed.digest,
            keyId: proof.keyId,
          },
        );
      });
      res.sendStatus(204);
    } finally {
      verifying.delete(record);
    }
  });
  router.post(
    "/runs/:id/release-verification/:artifact/promote",
    recent,
    async (req, res) => {
      if (!sync)
        throw conflict("Configure the GitHub App to confirm artifact identity");
      const run = await knownRun(db.pool, id.parse(req.params.id));
      const artifact = id.parse(req.params.artifact);
      const { attempt } = z
        .strictObject({ attempt: positiveAttempt })
        .parse(req.body);
      if (attempt !== run.attempt) throw conflict("Run attempt changed");
      const signed = statement(run, artifact);
      const key = proofKey(signed);
      if (
        !(
          await db.pool.query("SELECT 1 FROM scheduler_state WHERE key=$1", [
            key,
          ])
        ).rowCount
      )
        throw conflict("Verify the signed archive before promotion");
      await checkArtifact(sync, run, signed);
      await transaction(db, async (c) => {
        const latest = statement(await knownRun(c, run.id, true), artifact);
        const trusted = await trustedKey(env);
        const row = (
          await c.query<{ value: Proof }>(
            "SELECT value FROM scheduler_state WHERE key=$1 FOR UPDATE",
            [key],
          )
        ).rows[0];
        const proof = row?.value;
        if (
          !proof ||
          proof.keyId !== trusted.keyId ||
          proof.digest !== latest.digest ||
          proof.source !== latest.source ||
          releaseStatement(latest) !== releaseStatement(signed) ||
          !verifiesRelease(latest, proof.signature, trusted.key)
        )
          throw conflict(
            "Verify the signed archive with the current key and source before promotion",
          );
        if (proof.promotedAt) return;
        await c.query(
          "UPDATE scheduler_state SET value=value||jsonb_build_object('promotedAt',now()),updated_at=now() WHERE key=$1",
          [key],
        );
        await audit(
          c,
          res.locals.session.userId,
          "release.artifact.promoted",
          run.id,
          { artifact, attempt, digest: proof.digest, keyId: proof.keyId },
        );
      });
      res.sendStatus(204);
    },
  );
  router.post(
    "/runs/:id/release-verification/:artifact/publish",
    recent,
    async (req, res) => {
      if (!sync)
        throw conflict("Configure the GitHub App to publish release assets");
      const run = await knownRun(db.pool, id.parse(req.params.id));
      if (!env.RELEASE_PUBLISH_REPOS?.split(",").includes(run.repoId))
        throw conflict("Release publishing is disabled for this repository");
      const input = z
        .strictObject({
          attempt: positiveAttempt,
          releaseId: z.number().int().positive(),
        })
        .parse(req.body);
      if (input.attempt !== run.attempt) throw conflict("Run attempt changed");
      const signed = statement(run, id.parse(req.params.artifact));
      const key = proofKey(signed);
      if (verifying.size >= 2 || verifying.has(key))
        throw conflict(
          "An artifact operation is already in progress. Retry shortly.",
        );
      verifying.add(key);
      try {
        const proof = (
          await db.pool.query<{ value: Proof }>(
            "SELECT value FROM scheduler_state WHERE key=$1",
            [key],
          )
        ).rows[0]?.value;
        const { key: signingKey, keyId } = await trustedKey(env);
        if (
          !proof?.promotedAt ||
          proof.keyId !== keyId ||
          proof.digest !== signed.digest ||
          !verifiesRelease(signed, proof.signature, signingKey)
        )
          throw conflict("Promote this verified artifact before publishing");
        const params = await checkArtifact(sync, run, signed);
        const content = await verifiedReleaseBytes(
          await archiveStream(sync, params),
          signed.digest,
        );
        const api = sync.github.api.rest;
        const authorization = await sync.github.repositoryAuthorization?.(
          Number(run.repoId),
          { contents: "write" },
        );
        const target = {
          owner: params.owner,
          repo: params.repo,
          release_id: input.releaseId,
          ...authorization,
        };
        const latestKey = await trustedKey(env);
        if (latestKey.keyId !== keyId)
          throw conflict("The trusted release key changed");
        const latest = statement(
          await knownRun(db.pool, run.id),
          signed.artifact,
        );
        if (releaseStatement(latest) !== releaseStatement(signed))
          throw conflict("Release candidate changed");
        const { data: release } = await api.repos.getRelease(target);
        if (
          !release.draft ||
          release.target_commitish.toLowerCase() !==
            signed.source.toLowerCase() ||
          !/^v[0-9][A-Za-z0-9._-]{0,62}$/.test(release.tag_name)
        )
          throw conflict(
            "Choose a draft release with a version tag pinned to the verified commit",
          );
        const { data: ref } = await api.git.getRef({
          owner: params.owner,
          repo: params.repo,
          ref: "tags/" + release.tag_name,
          ...authorization,
        });
        if (
          ref.object.type !== "commit" ||
          ref.object.sha.toLowerCase() !== signed.source.toLowerCase()
        )
          throw conflict(
            "The release tag must point directly to the verified commit",
          );
        const name = `ci-run-${run.id}-attempt-${run.attempt}-artifact-${signed.artifact}.zip`;
        const assets = await sync.github.api.paginate(
          api.repos.listReleaseAssets,
          { ...target, per_page: 100 },
        );
        const existing = assets.find((asset) => asset.name === name);
        if (existing && githubChecksum(existing.digest) !== signed.digest)
          throw conflict(
            "A release asset with this name already exists with a different digest",
          );
        const asset =
          existing ??
          (
            await api.repos.uploadReleaseAsset({
              ...target,
              name,
              data: content as unknown as string,
              headers: {
                ...authorization?.headers,
                "content-type": "application/zip",
                "content-length": content.length,
              },
            })
          ).data;
        if (githubChecksum(asset.digest) !== signed.digest)
          throw conflict(
            "GitHub has not confirmed the uploaded digest. Review the release asset.",
          );
        await transaction(db, async (c) => {
          const record = `release-published:${run.id}:${run.attempt}:${signed.artifact}:${input.releaseId}`;
          const inserted = await c.query(
            "INSERT INTO scheduler_state(key,value) VALUES($1,$2) ON CONFLICT DO NOTHING",
            [record, { assetId: asset.id, digest: signed.digest }],
          );
          if (inserted.rowCount)
            await audit(
              c,
              res.locals.session.userId,
              "release.artifact.published",
              run.id,
              {
                releaseId: input.releaseId,
                artifactId: signed.artifact,
                assetId: asset.id,
                digest: signed.digest,
              },
            );
        });
        res.json({ assetId: asset.id, name });
      } finally {
        verifying.delete(key);
      }
    },
  );
  return router;
}
