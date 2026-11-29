import { and, eq, lte, ne, sql } from "drizzle-orm";
import { ormFor, schema, transaction, type DB } from "@self-hosted-ci/database";
import {
  reconcileRepositoryRouting,
  saveRoutingReport,
} from "./runner-routing.js";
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
) {
  const reasons: string[] = [];
  if (r.visibility === "internal")
    reasons.push("Internal repositories are rejected");
  else if (!r.private) reasons.push("Public repositories are rejected");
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
export class GitHubSync {
  constructor(
    readonly db: DB,
    readonly github: GitHub,
  ) {}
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
        await this.github.checkInstallation();
        const repos = await this.github.api.paginate(
          "GET /installation/repositories",
          { per_page: 100 },
        );
        await transaction(this.db, async (_c, tx) => {
          const t = schema.repositories;
          // Repositories absent from the installation stay recorded but lose eligibility.
          await tx.update(t).set({
            eligible: false,
            metadata: sql`${t.metadata} || '{"installed":false}'::jsonb`,
          });
          for (const r of repos) {
            const reasons = eligibilityReasons(r, this.github.c.github.owner);
            const metadata = {
              full_name: r.full_name,
              private: r.private,
              archived: r.archived,
              fork: r.fork,
              default_branch: r.default_branch,
              html_url: r.html_url,
              disabled: r.disabled,
              visibility: r.visibility ?? (r.private ? "private" : "public"),
              installed: true,
              eligibility: reasons,
            };
            const eligible = reasons.length === 0;
            // A formerly non-private repository needs a fresh trust review. Routing overrides survive.
            await tx
              .insert(t)
              .values({ id: r.id, name: r.name, eligible, metadata })
              .onConflictDoUpdate({
                target: t.id,
                set: {
                  name: r.name,
                  eligible,
                  metadata,
                  policy: eligible
                    ? sql`CASE WHEN ${t.metadata}->>'visibility' IN ('public','internal')
                        OR ${t.metadata}->>'private' = 'false'
                        THEN ${t.policy} || '{"trusted":false,"enabled":false}'::jsonb ELSE ${t.policy} END`
                    : undefined,
                  updatedAt: sql`now()`,
                },
              });
          }
        });
        await orm
          .insert(state)
          .values({ key: "discovery", value: true })
          .onConflictDoUpdate({
            target: state.key,
            set: { updatedAt: sql`now()` },
          });
      }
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
              AND ${repositories.metadata}->'eligibility' = '["Public repositories are rejected"]'::jsonb))`,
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
          await reconcileRepositoryRouting(this.db, this.github, r, workflows);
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
          const runId = Number(run.id);
          const values = {
            attempt: run.run_attempt ?? 1,
            status: run.status ?? "unknown",
            conclusion: run.conclusion,
            branch: run.head_branch,
            event: run.event,
            headRepoId:
              run.head_repository?.id == null
                ? null
                : Number(run.head_repository.id),
            metadata: {
              html_url: run.html_url,
              name: run.name,
              created_at: run.created_at,
              updated_at: run.updated_at,
            },
          };
          // The run_attempt_history trigger records each attempt as it changes.
          await this.db.orm
            .insert(runsTable)
            .values({
              id: runId,
              repoId: r.id,
              workflowId: run.workflow_id,
              ...values,
            })
            .onConflictDoUpdate({
              target: runsTable.id,
              set: { ...values, updatedAt: sql`now()` },
            });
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
          for (const job of jobs) {
            const values = {
              attempt: job.run_attempt ?? run.run_attempt ?? 1,
              status: job.status,
              conclusion: job.conclusion,
              labels: job.labels,
              runnerId: job.runner_id || null,
              metadata: {
                name: job.name,
                html_url: job.html_url,
                started_at: job.started_at,
                completed_at: job.completed_at,
              },
            };
            await this.db.orm
              .insert(schema.jobs)
              .values({ id: job.id, repoId: r.id, runId, ...values })
              .onConflictDoUpdate({
                target: schema.jobs.id,
                set: { ...values, updatedAt: sql`now()` },
              });
          }
        }
        const active = [...runs.values()].some(
          (run) => run.status !== "completed",
        );
        await pollIn(r.id, active ? 30 : 300, true);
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
