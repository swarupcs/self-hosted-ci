import { and, eq, exists, lte, ne, sql } from "drizzle-orm";
import { ormFor, schema, transaction, type DB } from "@self-hosted-ci/database";
import { policySchema } from "@self-hosted-ci/shared";
import {
  reconcileRepositoryRouting,
  saveRoutingReport,
} from "./runner-routing.js";
import { sanitizeLog } from "./failure-evidence.js";
import { workflowJobCheckRunId } from "./github-check-run.js";
import { jobStage } from "./github-hints.js";
import { audit } from "./queue.js";
import {
  effectiveRepositoryPolicy,
  invalidateRepositoryExecution,
  lockRepositoryPolicy,
  materializePolicy,
  observedVisibility,
  readRepositorySettings,
  repositorySecurityInvalidated,
} from "./repository-policy.js";
import { notifyQueue } from "./queue-signals.js";
import { GitHub } from "@self-hosted-ci/engine/github/github.client";
/** Reasons a discovered repository may not execute on self-hosted infrastructure. */
export function eligibilityReasons(
  r: {
    private: boolean;
    visibility?: string;
    fork: boolean;
    archived?: boolean;
    disabled?: boolean;
    name: string;
    owner: { login: string };
  },
  owner: string,
  management = process.env.MANAGEMENT_REPOSITORY ?? "self-hosted-ci",
  privateOnly = true,
) {
  const reasons: string[] = [];
  if (r.visibility === "internal")
    reasons.push("Internal repositories are rejected");
  else if (privateOnly && !r.private)
    reasons.push("Public repositories are rejected");
  if (r.fork) reasons.push("Forks are rejected");
  if (r.archived) reasons.push("Archived repositories are rejected");
  if (r.disabled) reasons.push("Disabled repositories are rejected");
  if (r.owner.login.toLowerCase() !== owner.toLowerCase())
    reasons.push("Repository belongs to another account");
  if (
    management &&
    r.name.toLowerCase() === management.toLowerCase() &&
    process.env.ALLOW_MANAGEMENT_REPOSITORY !== "true"
  )
    reasons.push(
      "The control-plane repository is excluded from self-hosted execution",
    );
  return reasons;
}
type GithubRun = Awaited<
  ReturnType<GitHub["api"]["rest"]["actions"]["getWorkflowRun"]>
>["data"];
type WorkflowRun = Pick<
  GithubRun,
  | "run_attempt"
  | "status"
  | "conclusion"
  | "head_branch"
  | "event"
  | "html_url"
  | "name"
  | "created_at"
  | "updated_at"
  | "head_sha"
> & {
  id: number | bigint;
  workflow_id: number | bigint;
  path?: string;
  head_repository?: { id: number | bigint } | null;
};
type GithubJob = Awaited<
  ReturnType<GitHub["api"]["rest"]["actions"]["getJobForWorkflowRun"]>
>["data"];
type WorkflowJob = Pick<
  GithubJob,
  | "name"
  | "html_url"
  | "created_at"
  | "started_at"
  | "completed_at"
  | "run_attempt"
  | "status"
  | "conclusion"
  | "labels"
  | "steps"
> & {
  id: number | bigint;
  check_run_url?: string;
  runner_id?: number | bigint | null;
  runner_group_name?: string | null;
};
const statusStage = (
  column: typeof schema.jobs.status | typeof schema.workflowRuns.status,
) =>
  sql`CASE ${column} WHEN 'completed' THEN 3 WHEN 'in_progress' THEN 2 WHEN 'queued' THEN 1 ELSE 0 END`;

export class GitHubSync {
  constructor(
    readonly db: DB,
    readonly github: GitHub,
    readonly options = { activeSeconds: 30, idleSeconds: 300, hintBatch: 8 },
  ) {}
  async persistRun(repoId: number, run: WorkflowRun) {
    const table = schema.workflowRuns;
    const values = {
      attempt: run.run_attempt ?? 1,
      status: run.status ?? "unknown",
      conclusion: run.conclusion,
      branch: run.head_branch,
      event: run.event,
      headRepoId:
        run.head_repository?.id == null ? null : Number(run.head_repository.id),
      metadata: {
        html_url: run.html_url,
        name: run.name,
        created_at: run.created_at,
        updated_at: run.updated_at,
        head_sha: run.head_sha,
        path: run.path,
      },
    };
    await this.db.orm
      .insert(table)
      .values({
        id: Number(run.id),
        repoId,
        workflowId: Number(run.workflow_id),
        ...values,
      })
      .onConflictDoUpdate({
        target: table.id,
        set: { ...values, updatedAt: sql`now()` },
        setWhere: sql`${table.repoId}=${repoId} AND
        (${table.attempt}<${values.attempt} OR (${table.attempt}=${values.attempt}
          AND ${statusStage(table.status)}<=${jobStage(values.status)}))`,
      });
  }

  async persistJob(
    repoId: number,
    runId: number,
    runAttempt: number,
    job: WorkflowJob,
    webhookAt?: Date | null,
    visibility: "public" | "private" = "private",
  ) {
    const table = schema.jobs;
    const metadata = {
      name: sanitizeLog(job.name).slice(0, 255),
      html_url: job.html_url,
      check_run_id: workflowJobCheckRunId(job.check_run_url),
      execution_visibility: visibility,
      github_hosted:
        job.runner_group_name === "GitHub Actions" &&
        !job.labels.includes("self-hosted"),
      ...(job.steps
        ? {
            steps: job.steps.slice(0, 100).map((step) => ({
              name: sanitizeLog(step.name).slice(0, 240),
              number: step.number,
              status: step.status,
              conclusion: step.conclusion,
              started_at: step.started_at,
              completed_at: step.completed_at,
            })),
          }
        : {}),
      queued_at: job.created_at ?? null,
      started_at: jobStage(job.status) >= 2 ? job.started_at : null,
      completed_at: job.completed_at,
      ...(webhookAt ? { queued_webhook_at: webhookAt.toISOString() } : {}),
    };
    const values = {
      attempt: job.run_attempt ?? runAttempt,
      status: job.status,
      conclusion: job.conclusion,
      labels: job.labels,
      runnerId: job.runner_id ? Number(job.runner_id) : null,
    };
    const save = (orm: Pick<DB["orm"], "insert">) =>
      orm
        .insert(table)
        .values({
          id: Number(job.id),
          repoId,
          runId,
          ...values,
          metadata: { ...metadata, discovered_at: new Date().toISOString() },
        })
        .onConflictDoUpdate({
          target: table.id,
          set: {
            ...values,
            metadata: sql`(CASE WHEN ${table.attempt}=${values.attempt} THEN ${table.metadata}
              ELSE ${table.metadata}-'check_run_id' END) || jsonb_strip_nulls(${JSON.stringify(metadata)}::jsonb)
              || CASE WHEN ${table.attempt}=${values.attempt} AND ${table.metadata} ? 'execution_visibility'
                 THEN jsonb_build_object('execution_visibility',${table.metadata}->'execution_visibility') ELSE '{}'::jsonb END`,
            updatedAt: sql`now()`,
          },
          setWhere: sql`${table.repoId}=${repoId} AND ${table.runId}=${runId} AND
          (${table.attempt}<${values.attempt} OR (${table.attempt}=${values.attempt}
            AND ${statusStage(table.status)}<=${jobStage(values.status)}))`,
        })
        .returning({ id: table.id });
    if (webhookAt === undefined) {
      await save(this.db.orm);
    } else {
      await transaction(this.db, async (c, tx) => {
        if ((await save(tx)).length) await notifyQueue(c, "scheduler");
      });
    }
  }

  /** Pull authenticated job/run details without scanning workflows or changing repository routing. */
  async syncHints() {
    if (Date.now() < this.github.blockedUntil) return;
    const lease = await this.db.pool.connect();
    let leader = false;
    try {
      leader = (
        await lease.query("SELECT pg_try_advisory_lock(192734,6) AS locked")
      ).rows[0].locked;
      if (!leader) return;
      const rows = (
        await lease.query<{
          job_id: string;
          repo_id: string;
          run_id: string;
          delivery_id: string;
          stage: number;
          attempts: number;
          name: string;
          eligible: boolean;
          queued_webhook_at: Date | null;
        }>(
          `SELECT h.*,r.name,r.eligible FROM github_job_hints h
         JOIN repositories r ON r.id=h.repo_id
         WHERE h.next_attempt_at<=now()
         ORDER BY h.next_attempt_at,h.job_id LIMIT $1`,
          [this.options.hintBatch],
        )
      ).rows;
      for (const hint of rows) {
        if (Date.now() < this.github.blockedUntil) break;
        const done = () =>
          lease.query(
            "DELETE FROM github_job_hints WHERE job_id=$1 AND delivery_id=$2",
            [hint.job_id, hint.delivery_id],
          );
        if (!hint.eligible) {
          await done();
          continue;
        }
        try {
          const base = { owner: this.github.c.github.owner, repo: hint.name };
          const [jobResult, runResult] = await Promise.all([
            this.github.api.request(
              "GET /repos/{owner}/{repo}/actions/jobs/{job_id}",
              { ...base, job_id: Number(hint.job_id) },
            ),
            this.github.api.request(
              "GET /repos/{owner}/{repo}/actions/runs/{run_id}",
              { ...base, run_id: Number(hint.run_id) },
            ),
          ]);
          const job = jobResult.data,
            run = runResult.data;
          if (
            job.id !== Number(hint.job_id) ||
            job.run_id !== Number(hint.run_id) ||
            run.id !== Number(hint.run_id) ||
            run.repository.id !== Number(hint.repo_id) ||
            eligibilityReasons(run.repository, base.owner).length
          ) {
            await done();
            continue;
          }
          if (jobStage(job.status) < hint.stage)
            throw new Error("GitHub state has not caught up");
          await this.persistRun(Number(hint.repo_id), run);
          await this.persistJob(
            Number(hint.repo_id),
            run.id,
            run.run_attempt ?? 1,
            job,
            hint.queued_webhook_at,
          );
          await done();
        } catch {
          if (hint.attempts >= 5) {
            // Ordinary reconciliation can still discover this job.
            await done();
          } else {
            await lease.query(
              `UPDATE github_job_hints SET attempts=attempts+1,
                next_attempt_at=greatest(now()+$3::int*interval '1 second',to_timestamp($4::double precision/1000))
                WHERE job_id=$1 AND delivery_id=$2`,
              [
                hint.job_id,
                hint.delivery_id,
                2 ** hint.attempts,
                this.github.blockedUntil || 0,
              ],
            );
          }
        }
      }
    } finally {
      if (leader)
        await lease
          .query("SELECT pg_advisory_unlock(192734,6)")
          .catch(() => {});
      lease.release();
    }
  }

  async sync(force = false) {
    const lease = await this.db.pool.connect();
    const orm = ormFor(lease);
    const state = schema.githubSyncState;
    const putState = (key: string, value: unknown) =>
      orm
        .insert(state)
        .values({ key, value })
        .onConflictDoUpdate({
          target: state.key,
          set: { value, updatedAt: sql`now()` },
        });
    let leader = false;
    try {
      // Session-level lock: only one API replica synchronizes at a time.
      leader = (
        await lease.query("SELECT pg_try_advisory_lock(192734,5) AS locked")
      ).rows[0].locked;
      if (!leader) return;
      const discovery = await orm.query.githubSyncState.findFirst({
        columns: { updatedAt: true },
        where: eq(state.key, "discovery"),
      });
      if (
        force ||
        !discovery ||
        Date.now() - discovery.updatedAt.getTime() > 300000
      ) {
        const revision = await orm.query.githubSyncState.findFirst({
          where: eq(state.key, "repository-events"),
        });
        const installation = (
          await this.github.api.request(
            "GET /app/installations/{installation_id}",
            {
              installation_id: this.github.c.github.installation_id,
            },
          )
        ).data;
        await putState("permissions", installation.permissions ?? {});
        await putState("installation", {
          suspended: !!installation.suspended_at,
          account:
            installation.account && "login" in installation.account
              ? installation.account.login
              : null,
          repositorySelection: installation.repository_selection,
        });
        if (
          installation.suspended_at ||
          (installation.account &&
            "login" in installation.account &&
            installation.account.login.toLowerCase() !==
              this.github.c.github.owner.toLowerCase())
        ) {
          await transaction(this.db, async (c) => {
            await lockRepositoryPolicy(c);
            const changed = await c.query(
              `UPDATE repositories SET eligible=false,
                  metadata=metadata || '{"installed":false,"visibilityPending":true,"policyEligible":false}'::jsonb,
                  policy=(policy - 'publicTrust') || '{"trusted":false,"enabled":false}'::jsonb,
                  updated_at=now()
                WHERE metadata->>'installed' IS DISTINCT FROM 'false' RETURNING id`,
            );
            for (const { id } of changed.rows)
              await invalidateRepositoryExecution(
                c,
                Number(id),
                repositorySecurityInvalidated,
              );
          });
          throw new Error(
            "GitHub App installation was suspended or transferred",
          );
        }
        await this.github.checkInstallation();
        const repos = await this.github.api.paginate(
          "GET /installation/repositories",
          { per_page: 100 },
        );
        await transaction(this.db, async (c, tx) => {
          await lockRepositoryPolicy(c);
          const latestRevision = await tx.query.githubSyncState.findFirst({
            where: eq(state.key, "repository-events"),
          });
          if (latestRevision?.value !== revision?.value) return;
          const settings = await readRepositorySettings(tx);
          const t = schema.repositories;
          const history = schema.repositoryTrustHistory;
          const trustHistory = tx
            .select({ repoId: history.repoId })
            .from(history)
            .where(eq(history.repoId, t.id));
          const known = new Map(
            (
              await tx
                .select({
                  repository: t,
                  hasTrustHistory: sql<boolean>`${exists(trustHistory)}`,
                })
                .from(t)
            ).map(({ repository, hasTrustHistory }) => [
              repository.id,
              { ...repository, hasTrustHistory },
            ]),
          );
          for (const r of repos) {
            const previous = known.get(r.id);
            if (!previous && !settings.automaticRepositoryDiscovery && !force)
              continue;
            known.delete(r.id);
            const visibility =
              r.visibility ?? (r.private ? "private" : "public");
            const identityReasons = eligibilityReasons(
              r,
              this.github.c.github.owner,
              undefined,
              false,
            );
            const metadata = {
              full_name: r.full_name,
              ownerId: r.owner.id,
              private: r.private,
              archived: r.archived,
              fork: r.fork,
              default_branch: r.default_branch,
              html_url: r.html_url,
              disabled: r.disabled,
              visibility,
              installed: true,
              identityReasons,
              ...(previous?.metadata.trustInvalidatedAt
                ? { trustInvalidatedAt: previous.metadata.trustInvalidatedAt }
                : {}),
            };
            const previousVisibility = previous && observedVisibility(previous);
            const identityChanged =
              previous &&
              ((previousVisibility !== "unknown" &&
                previousVisibility !== visibility) ||
                (previous.metadata.ownerId !== undefined &&
                  previous.metadata.ownerId !== r.owner.id) ||
                (previous.metadata.installed !== false &&
                  identityReasons.length > 0 &&
                  previous.eligible));
            let policy: typeof t.$inferSelect.policy =
              previous?.policy ?? schema.defaultRepositoryPolicy;
            if (identityChanged) {
              policy = { ...previous.policy, trusted: false, enabled: false };
              delete policy.publicTrust;
            }
            const discovered = { id: r.id, eligible: false, metadata, policy };
            let enrolled = false;
            if (
              settings.automaticPrivateRepositoryEnrollment &&
              r.private &&
              visibility === "private" &&
              !identityChanged &&
              !previous?.hasTrustHistory &&
              previous?.metadata.installed !== false &&
              !previous?.metadata.visibilityPending &&
              !previous?.metadata.trustInvalidatedAt &&
              policy.trusted === false &&
              policy.enabled === false &&
              !policy.paused
            ) {
              const effective = effectiveRepositoryPolicy(discovered, settings);
              if (
                effective.admissionEligible &&
                effective.desiredRunner === "self-hosted"
              ) {
                const proposed = policySchema.safeParse({
                  ...policy,
                  trusted: true,
                  enabled: true,
                  branches: [r.default_branch],
                });
                if (proposed.success) {
                  policy = proposed.data;
                  enrolled = true;
                }
              }
            }
            const result = materializePolicy(
              { ...discovered, policy },
              settings,
            );
            await tx
              .insert(t)
              .values({ id: r.id, name: r.name, ...result, policy })
              .onConflictDoUpdate({
                target: t.id,
                set: {
                  name: r.name,
                  ...result,
                  policy,
                  updatedAt: sql`now()`,
                  nextPollAt:
                    identityChanged || enrolled ? sql`now()` : undefined,
                },
                setWhere: sql`${t.name} IS DISTINCT FROM ${r.name}
                  OR ${t.metadata} IS DISTINCT FROM ${JSON.stringify(result.metadata)}::jsonb
                  OR ${t.eligible} IS DISTINCT FROM ${result.eligible}
                  OR ${t.policy} IS DISTINCT FROM ${JSON.stringify(policy)}::jsonb`,
              });
            if (enrolled) {
              await tx.insert(history).values({ repoId: r.id, policy });
              await audit(
                c,
                "github",
                "repository.auto-enrolled",
                String(r.id),
                { branch: r.default_branch },
              );
            }
            if (identityChanged) {
              await invalidateRepositoryExecution(
                c,
                r.id,
                repositorySecurityInvalidated,
              );
              await audit(
                c,
                "github",
                "repository.identity.changed",
                String(r.id),
                {
                  previousVisibility,
                  visibility,
                  previousOwnerId: previous.metadata.ownerId,
                  ownerId: r.owner.id,
                  reasons: identityReasons,
                },
              );
            }
          }
          for (const row of known.values()) {
            if (row.metadata.installed === false) continue;
            const policy: typeof row.policy = {
              ...row.policy,
              trusted: false,
              enabled: false,
            };
            delete policy.publicTrust;
            const result = materializePolicy(
              {
                ...row,
                policy,
                metadata: { ...row.metadata, installed: false },
              },
              settings,
            );
            await tx
              .update(t)
              .set({ ...result, policy, updatedAt: sql`now()` })
              .where(eq(t.id, row.id));
            await invalidateRepositoryExecution(
              c,
              row.id,
              repositorySecurityInvalidated,
            );
            await audit(
              c,
              "github",
              "repository.installation-access.removed",
              String(row.id),
            );
          }
          await tx
            .insert(state)
            .values({ key: "discovery", value: true })
            .onConflictDoUpdate({
              target: state.key,
              set: { updatedAt: sql`now()` },
            });
        });
      }
      const settings = await readRepositorySettings(orm);
      const repositories = schema.repositories;
      const rows = await this.db.orm
        .select({
          id: repositories.id,
          name: repositories.name,
          eligible: repositories.eligible,
          metadata: repositories.metadata,
          policy: repositories.policy,
        })
        .from(repositories)
        .where(
          and(
            sql`(${repositories.eligible} OR (${repositories.metadata}->>'installed' = 'true'
              AND coalesce(${repositories.metadata}->'identityReasons', ${repositories.metadata}->'eligibility')
                IN ('[]'::jsonb, '["Public repositories are rejected"]'::jsonb)
              AND NOT coalesce((${repositories.metadata}->>'visibilityPending')::boolean,false)))`,
            force ? undefined : lte(repositories.nextPollAt, sql`now()`),
          ),
        )
        .orderBy(repositories.nextPollAt, repositories.id)
        .limit(25);
      const pollIn = (id: number, seconds: number, preserveRequest = false) =>
        this.db.orm
          .update(repositories)
          .set({
            nextPollAt: sql`now() + ${seconds}::int * interval '1 second'`,
          })
          .where(
            and(
              eq(repositories.id, id),
              preserveRequest
                ? sql`${repositories.nextPollAt} > now()`
                : undefined,
            ),
          );
      for (const r of rows) {
        await pollIn(r.id, 60);
        const base = {
          owner: this.github.c.github.owner,
          repo: r.name,
          per_page: 100,
        };
        try {
          const workflows = await this.github.api.paginate(
            "GET /repos/{owner}/{repo}/actions/workflows",
            base,
          );
          for (const w of workflows)
            await this.db.orm
              .insert(schema.workflows)
              .values({
                id: w.id,
                repoId: r.id,
                name: w.name,
                path: w.path,
                state: w.state,
              })
              .onConflictDoUpdate({
                target: schema.workflows.id,
                set: { name: w.name, path: w.path, state: w.state },
              });
          await reconcileRepositoryRouting(this.db, this.github, r, workflows, {
            force,
            settings,
          });
        } catch {
          await saveRoutingReport(this.db, r.id, {
            checkedAt: new Date().toISOString(),
            error:
              "Workflow synchronization failed. Check GitHub App installation access and Actions read permission.",
          });
          continue;
        }
        if (!r.eligible) {
          await pollIn(r.id, 300, true);
          const effective = effectiveRepositoryPolicy(r, settings);
          if (
            effective.visibility === "public" &&
            effective.visibilityEligible
          ) {
            const { data } = await this.github.api.request(
              "GET /repos/{owner}/{repo}/actions/runs",
              { ...base, status: "completed", per_page: 10 },
            );
            for (const run of data.workflow_runs) {
              if (
                run.repository.id !== r.id ||
                run.repository.private ||
                run.status !== "completed"
              )
                continue;
              await this.persistRun(r.id, run);
              const jobs = await this.github.api.paginate(
                this.github.api.rest.actions.listJobsForWorkflowRun,
                { ...base, run_id: Number(run.id) },
              );
              for (const job of jobs)
                if (job.status === "completed")
                  await this.persistJob(
                    r.id,
                    Number(run.id),
                    run.run_attempt ?? 1,
                    job,
                    undefined,
                    "public",
                  );
            }
          }
          continue;
        }
        // Include recent completed runs so outcomes do not remain stuck in progress.
        const recent = (
          await this.github.api.request(
            "GET /repos/{owner}/{repo}/actions/runs",
            { ...base, per_page: 30 },
          )
        ).data.workflow_runs;
        const live = await this.github.api.paginate(
          "GET /repos/{owner}/{repo}/actions/runs",
          { ...base, status: "in_progress" },
        );
        const queued = await this.github.api.paginate(
          "GET /repos/{owner}/{repo}/actions/runs",
          { ...base, status: "queued" },
        );
        const runsTable = schema.workflowRuns;
        const unfinished = await this.db.orm
          .select({ id: runsTable.id })
          .from(runsTable)
          .where(
            and(eq(runsTable.repoId, r.id), ne(runsTable.status, "completed")),
          )
          .orderBy(runsTable.updatedAt)
          .limit(100);
        const runs = new Map(
          [...recent, ...live, ...queued].map((run) => [String(run.id), run]),
        );
        for (const old of unfinished)
          if (!runs.has(String(old.id))) {
            const run = (
              await this.github.api.request(
                "GET /repos/{owner}/{repo}/actions/runs/{run_id}",
                { ...base, run_id: old.id },
              )
            ).data;
            runs.set(String(run.id), run);
          }
        for (const run of runs.values()) {
          if (
            run.repository &&
            (run.repository.id !== r.id ||
              eligibilityReasons(run.repository, base.owner).length)
          )
            continue;
          const runId = Number(run.id);
          await this.persistRun(r.id, run);
          const attempts = schema.workflowRunAttempts;
          const known = new Set(
            (
              await this.db.orm
                .select({ attempt: attempts.attempt })
                .from(attempts)
                .where(eq(attempts.runId, runId))
            ).map((a) => a.attempt),
          );
          let loaded = 0;
          for (
            let attempt = 1;
            attempt < (run.run_attempt ?? 1) && loaded < 5;
            attempt++
          )
            if (!known.has(attempt)) {
              const historical = (
                await this.github.api.request(
                  "GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}",
                  { ...base, run_id: Number(run.id), attempt_number: attempt },
                )
              ).data;
              await this.db.orm
                .insert(attempts)
                .values({
                  runId,
                  attempt,
                  status: historical.status ?? "unknown",
                  conclusion: historical.conclusion,
                  metadata: {
                    created_at: historical.created_at,
                    updated_at: historical.updated_at,
                    html_url: historical.html_url,
                  },
                })
                .onConflictDoNothing();
              loaded++;
            }
          const jobs = await this.github.api.paginate(
            this.github.api.rest.actions.listJobsForWorkflowRun,
            {
              owner: this.github.c.github.owner,
              repo: String(r.name),
              per_page: 100,
              run_id: runId,
              filter: "all" as const,
            },
          );
          for (const job of jobs)
            await this.persistJob(r.id, runId, run.run_attempt ?? 1, job);
        }
        const active = [...runs.values()].some(
          (run) => run.status !== "completed",
        );
        await pollIn(
          r.id,
          active ? this.options.activeSeconds : this.options.idleSeconds,
          true,
        );
      }
      const [count] = await orm
        .select({ n: sql<number>`count(*)::int` })
        .from(repositories);
      await putState("health", {
        ok: true,
        lastSuccess: Date.now(),
        repositories: count?.n ?? 0,
      });
    } finally {
      if (leader)
        await lease
          .query("SELECT pg_advisory_unlock(192734,5)")
          .catch(() => {});
      lease.release();
    }
  }
}
