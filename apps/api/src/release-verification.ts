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
import { publishRegistryArchive, registryConfig } from "./release-registry.js";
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

const releaseIdInput = z.number().int().positive();
const releaseDestination = z.strictObject({
  releaseId: releaseIdInput,
  attempt: positiveAttempt,
});
const versionTag = /^v[0-9][A-Za-z0-9._-]{0,62}$/;

const releaseUploadName = (run: Run, artifact: string) =>
  `ci-run-${run.id}-attempt-${run.attempt}-artifact-${artifact}.zip`;
const uploadedProofKey = (run: Run, artifact: string, releaseId: number) =>
  `release-published:${run.id}:${run.attempt}:${artifact}:${releaseId}`;
const registryRecordKey = (run: Run, artifact: string) =>
  `release-registry:${run.id}:${run.attempt}:${artifact}`;
const finalizationKey = (repoId: string, releaseId: number) =>
  `release-finalization:${repoId}:${releaseId}`;
const allowed = (allowlist: string | undefined, repoId: string) =>
  allowlist?.split(",").includes(repoId) === true;
const canFinalize = (env: Environment, repoId: string) =>
  allowed(env.RELEASE_PUBLISH_REPOS, repoId) &&
  allowed(env.RELEASE_FINALIZE_REPOS, repoId);

async function lockRelease(client: PoolClient, key: string) {
  const lock = (
    await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked",
      [key],
    )
  ).rows[0]?.locked;
  if (!lock)
    throw conflict("Another operation is in progress for this release");
}

async function unlockRelease(client: PoolClient, key: string) {
  try {
    await client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [
      key,
    ]);
    client.release();
  } catch {
    client.release(true);
  }
}

async function releaseTarget(
  sync: GitHubSync,
  run: Run,
  releaseId: number,
  permission: "read" | "write",
) {
  if (!run.candidate || !sha.test(run.source))
    throw conflict("The verified release candidate is no longer eligible");
  const authorization = await sync.github.repositoryAuthorization?.(
    Number(run.repoId),
    { contents: permission },
  );
  const target = {
    owner: sync.github.c.github.owner,
    repo: run.repo,
    ...authorization,
  };
  const api = sync.github.api.rest;
  const { data: repository } = await api.repos.get(target);
  if (!repository.private || String(repository.id) !== run.repoId)
    throw conflict("GitHub repository identity changed");
  const parameters = { ...target, release_id: releaseId };
  const { data: release } = await api.repos.getRelease(parameters);
  if (
    release.id !== releaseId ||
    release.target_commitish.toLowerCase() !== run.source.toLowerCase() ||
    !versionTag.test(release.tag_name)
  )
    throw conflict(
      "Choose a release with a version tag pinned to the verified commit",
    );
  const { data: ref } = await api.git.getRef({
    ...target,
    ref: "tags/" + release.tag_name,
  });
  if (
    ref.object.type !== "commit" ||
    ref.object.sha.toLowerCase() !== run.source.toLowerCase()
  )
    throw conflict(
      "The release tag must point directly to the verified commit",
    );
  return { release, parameters };
}

async function releaseReview(
  client: DB["pool"] | PoolClient,
  env: Environment,
  sync: GitHubSync,
  run: Run,
  releaseId: number,
  permission: "read" | "write",
) {
  const { release, parameters } = await releaseTarget(
    sync,
    run,
    releaseId,
    permission,
  );
  const { data: assets } = await sync.github.api.rest.repos.listReleaseAssets({
    ...parameters,
    per_page: 51,
  });
  if (!assets.length || assets.length > 50)
    throw conflict("Release publication requires one to fifty verified assets");
  const { key, keyId } = await trustedKey(env);
  const artifacts = new Map(
    run.artifacts.map(({ id }) => [releaseUploadName(run, id), id]),
  );
  const matches = assets.map((asset) => {
    const artifact = artifacts.get(asset.name);
    const digest = githubChecksum(asset.digest);
    if (!artifact || !digest || asset.state !== "uploaded")
      throw conflict(
        "Every release asset must come from this verified workflow attempt",
      );
    const signed = statement(run, artifact);
    if (digest !== signed.digest)
      throw conflict("A release asset digest changed");
    return {
      asset: { id: asset.id, name: asset.name, digest },
      signed,
      uploadKey: uploadedProofKey(run, artifact, releaseId),
    };
  });
  if (new Set(matches.map(({ asset }) => asset.name)).size !== matches.length)
    throw conflict("Release contains duplicate asset names");
  const proofRows = await client.query<{ key: string; value: unknown }>(
    "SELECT key,value FROM scheduler_state WHERE key=ANY($1::text[])",
    [matches.flatMap(({ signed, uploadKey }) => [proofKey(signed), uploadKey])],
  );
  const evidence = new Map(
    proofRows.rows.map(({ key, value }) => [key, value]),
  );
  for (const { asset, signed, uploadKey } of matches) {
    const upload = evidence.get(uploadKey) as
      { assetId?: number; digest?: string } | undefined;
    const proof = evidence.get(proofKey(signed)) as Proof | undefined;
    if (
      upload?.assetId !== asset.id ||
      upload.digest !== asset.digest ||
      !proof?.promotedAt ||
      proof.keyId !== keyId ||
      proof.digest !== asset.digest ||
      !verifiesRelease(signed, proof.signature, key)
    )
      throw conflict(
        "Every release asset requires a matching upload and current promotion record",
      );
  }
  const ordered = matches.map(({ asset }) => asset).sort((a, b) => a.id - b.id);
  const review = {
    releaseId,
    tag: release.tag_name,
    source: run.source,
    name: release.name ?? "",
    notes: release.body ?? "",
    prerelease: release.prerelease === true,
    assets: ordered,
  };
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([run.repoId, run.id, run.attempt, review]))
    .digest("hex");
  return {
    review: { ...review, fingerprint },
    parameters,
    draft: release.draft,
    keyId,
  };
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
    const entries = await db.pool.query<{
      key: string;
      value: { reference: string; digest: string };
    }>("SELECT key,value FROM scheduler_state WHERE key=ANY($1::text[])", [
      run.artifacts.map(({ id }) => registryRecordKey(run, id)),
    ]);
    const published = new Map(
      entries.rows.map(({ key, value }) => [key, value.reference]),
    );
    const trusted = sync ? await trustedKey(env).catch(() => null) : null;
    res.json({
      configured: !!trusted,
      candidate: run.candidate,
      publisherEnabled: !!env.RELEASE_PUBLISH_REPOS?.split(",").includes(
        run.repoId,
      ),
      registryEnabled:
        !!registryConfig(env) &&
        allowed(env.RELEASE_REGISTRY_REPOS, run.repoId),
      finalizeEnabled: canFinalize(env, run.repoId),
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
          registryReference: published.get(registryRecordKey(run, artifact.id)),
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
          releaseId: releaseIdInput,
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
      const lockKey = finalizationKey(run.repoId, input.releaseId);
      let releaseLock: PoolClient | undefined;
      let locked = false;
      try {
        releaseLock = await db.pool.connect();
        await lockRelease(releaseLock, lockKey);
        locked = true;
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
        const latestKey = await trustedKey(env);
        if (latestKey.keyId !== keyId)
          throw conflict("The trusted release key changed");
        const latestRun = await knownRun(db.pool, run.id);
        if (
          releaseStatement(statement(latestRun, signed.artifact)) !==
          releaseStatement(signed)
        )
          throw conflict("Release candidate changed");
        const { release, parameters: target } = await releaseTarget(
          sync,
          latestRun,
          input.releaseId,
          "write",
        );
        if (!release.draft)
          throw conflict("Choose a draft release for asset upload");
        const name = releaseUploadName(run, signed.artifact);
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
                ...target.headers,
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
          const record = uploadedProofKey(
            run,
            signed.artifact,
            input.releaseId,
          );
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
        if (releaseLock && locked) await unlockRelease(releaseLock, lockKey);
        else releaseLock?.release();
      }
    },
  );

  router.post(
    "/runs/:id/release-verification/finalize/preview",
    recent,
    async (req, res) => {
      if (!sync) throw conflict("Configure the GitHub App to review a release");
      const run = await knownRun(db.pool, id.parse(req.params.id));
      const input = releaseDestination.parse(req.body);
      if (!canFinalize(env, run.repoId))
        throw conflict("Final publication is disabled for this repository");
      if (input.attempt !== run.attempt) throw conflict("Run attempt changed");
      const { review, draft } = await releaseReview(
        db.pool,
        env,
        sync,
        run,
        input.releaseId,
        "read",
      );
      if (!draft)
        throw conflict("Only draft releases can be reviewed for publication");
      res.json(review);
    },
  );

  router.post(
    "/runs/:id/release-verification/finalize",
    recent,
    async (req, res) => {
      if (!sync)
        throw conflict("Configure the GitHub App to publish a release");
      const runId = id.parse(req.params.id);
      const input = releaseDestination
        .extend({
          fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          confirmation: z.string().regex(versionTag),
        })
        .parse(req.body);
      const initial = await knownRun(db.pool, runId);
      if (!canFinalize(env, initial.repoId))
        throw conflict("Final publication is disabled for this repository");
      const key = finalizationKey(initial.repoId, input.releaseId);
      const client = await db.pool.connect();
      let locked = false;
      try {
        await lockRelease(client, key);
        locked = true;
        const run = await knownRun(client, runId);
        if (initial.repoId !== run.repoId || input.attempt !== run.attempt)
          throw conflict("Release candidate changed");
        const { review, draft, parameters, keyId } = await releaseReview(
          client,
          env,
          sync,
          run,
          input.releaseId,
          "write",
        );
        if (
          input.confirmation !== review.tag ||
          input.fingerprint !== review.fingerprint
        )
          throw conflict(
            "Release changed after review. Review the current release again.",
          );
        const old = (
          await client.query<{
            value: { fingerprint?: string; publishedAt?: string };
          }>("SELECT value FROM scheduler_state WHERE key=$1", [key])
        ).rows[0]?.value;
        if ((old && old.fingerprint !== review.fingerprint) || (!draft && !old))
          throw conflict(
            "Release publication does not match the recorded review",
          );
        if (old?.publishedAt) {
          if (draft)
            throw conflict("A previously published release is now a draft");
          res.json({
            tag: review.tag,
            releaseId: review.releaseId,
            publishedAt: old.publishedAt,
          });
          return;
        }
        // Record the intent before sending the first request so a retry can reconcile an ambiguous response.
        const actor = res.locals.session.userId;
        if (!old)
          await transaction(db, async (c) => {
            await c.query(
              "INSERT INTO scheduler_state(key,value) VALUES($1,$2)",
              [
                key,
                {
                  fingerprint: review.fingerprint,
                  tag: review.tag,
                  runId,
                  requestedBy: actor,
                  requestedAt: new Date().toISOString(),
                },
              ],
            );
            await audit(c, actor, "release.publication.requested", runId, {
              repoId: run.repoId,
              releaseId: review.releaseId,
              tag: review.tag,
              fingerprint: review.fingerprint,
            });
          });
        const publishedAt = await transaction(db, async (c) => {
          if (draft) {
            const latest = await knownRun(c, runId, true);
            const latestKey = await trustedKey(env);
            if (
              !latest.candidate ||
              latest.repoId !== run.repoId ||
              latest.attempt !== run.attempt ||
              latest.source !== run.source ||
              latestKey.keyId !== keyId ||
              JSON.stringify(latest.artifacts) !== JSON.stringify(run.artifacts)
            )
              throw conflict("Release candidate or verification key changed");
            const { data } = await sync.github.api.rest.repos.updateRelease({
              ...parameters,
              draft: false,
            });
            if (
              data.draft ||
              data.id !== review.releaseId ||
              data.tag_name !== review.tag
            )
              throw new HttpError(
                502,
                "GitHub did not confirm release publication",
              );
          }
          const publishedAt = new Date().toISOString();
          await c.query(
            "UPDATE scheduler_state SET value=value||jsonb_build_object('publishedAt',$2::text),updated_at=now() WHERE key=$1",
            [key, publishedAt],
          );
          await audit(
            c,
            res.locals.session.userId,
            "release.published",
            runId,
            {
              repoId: run.repoId,
              releaseId: review.releaseId,
              tag: review.tag,
              source: run.source,
              assets: review.assets,
            },
          );
          return publishedAt;
        });
        res.json({ tag: review.tag, releaseId: review.releaseId, publishedAt });
      } finally {
        if (locked) await unlockRelease(client, key);
        else client.release();
      }
    },
  );
  router.post(
    "/runs/:id/release-verification/:artifact/publish-registry",
    recent,
    async (req, res) => {
      if (!sync)
        throw conflict("Configure the GitHub App to verify release archives");
      const config = registryConfig(env);
      const run = await knownRun(db.pool, id.parse(req.params.id));
      if (!config || !allowed(env.RELEASE_REGISTRY_REPOS, run.repoId))
        throw conflict("OCI publication is disabled for this repository");
      const { attempt } = z
        .strictObject({ attempt: positiveAttempt })
        .parse(req.body);
      if (attempt !== run.attempt) throw conflict("Run attempt changed");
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
        const { key: trusted, keyId } = await trustedKey(env);
        if (
          !proof?.promotedAt ||
          proof.keyId !== keyId ||
          proof.digest !== signed.digest ||
          !verifiesRelease(signed, proof.signature, trusted)
        )
          throw conflict("Promote this verified artifact before publishing");
        const params = await checkArtifact(sync, run, signed);
        const bytes = await verifiedReleaseBytes(
          await archiveStream(sync, params),
          signed.digest,
        );
        const latest = statement(
          await knownRun(db.pool, run.id),
          signed.artifact,
        );
        if (
          releaseStatement(latest) !== releaseStatement(signed) ||
          (await trustedKey(env)).keyId !== keyId
        )
          throw conflict("Release candidate or verification key changed");
        const published = await publishRegistryArchive(
          config,
          run.repoId,
          signed.source,
          bytes,
          signed.digest,
        );
        await transaction(db, async (c) => {
          const inserted = await c.query(
            `INSERT INTO scheduler_state(key,value) VALUES($1,$2)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()
              WHERE scheduler_state.value IS DISTINCT FROM excluded.value`,
            [registryRecordKey(run, signed.artifact), published],
          );
          if (inserted.rowCount)
            await audit(
              c,
              res.locals.session.userId,
              "release.registry.published",
              run.id,
              {
                artifact: signed.artifact,
                attempt,
                archiveDigest: signed.digest,
                ...published,
              },
            );
        });
        res.json(published);
      } finally {
        verifying.delete(key);
      }
    },
  );
  return router;
}
