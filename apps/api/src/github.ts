import type { DB } from "@self-hosted-ci/database";
import { transaction } from "@self-hosted-ci/database";
import { GitHub } from "@self-hosted-ci/engine/github/github.client";
/** Reasons a discovered repository may not execute on self-hosted infrastructure. */
export function eligibilityReasons(
  r: {
    private: boolean;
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
  if (!r.private) reasons.push("Public repositories are rejected");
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
    let leader = false;
    try {
      leader = (
        await lease.query("SELECT pg_try_advisory_lock(192734,5) AS locked")
      ).rows[0].locked;
      if (!leader) return;
      const discovery = (
        await lease.query(
          "SELECT updated_at FROM github_sync_state WHERE key='discovery'",
        )
      ).rows[0];
      if (
        force ||
        !discovery ||
        Date.now() - new Date(discovery.updated_at).getTime() > 300000
      ) {
        const installation = (
          await this.github.api.request(
            "GET /app/installations/{installation_id}",
            {
              installation_id: this.github.c.github.installation_id,
            },
          )
        ).data;
        await lease.query(
          "INSERT INTO github_sync_state(key,value) VALUES('permissions',$1) ON CONFLICT(key) DO UPDATE SET value=$1,updated_at=now()",
          [JSON.stringify(installation.permissions ?? {})],
        );
        await lease.query(
          "INSERT INTO github_sync_state(key,value) VALUES('installation',$1) ON CONFLICT(key) DO UPDATE SET value=$1,updated_at=now()",
          [
            JSON.stringify({
              suspended: !!installation.suspended_at,
              account:
                installation.account && "login" in installation.account
                  ? installation.account.login
                  : null,
              repositorySelection: installation.repository_selection,
            }),
          ],
        );
        await this.github.checkInstallation();
        const repos = await this.github.api.paginate(
          "GET /installation/repositories",
          { per_page: 100 },
        );
        await transaction(this.db, async (c) => {
          // Repositories absent from the installation stay recorded but lose eligibility.
          await c.query(
            "UPDATE repositories SET eligible=false,metadata=metadata||'{\"installed\":false}'::jsonb",
          );
          for (const r of repos) {
            const reasons = eligibilityReasons(r, this.github.c.github.owner);
            const allowed = reasons.length === 0;
            await c.query(
              `INSERT INTO repositories(id,name,eligible,metadata) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO UPDATE SET name=$2,eligible=$3,metadata=$4,updated_at=now()`,
              [
                r.id,
                r.name,
                allowed,
                JSON.stringify({
                  full_name: r.full_name,
                  private: r.private,
                  archived: r.archived,
                  fork: r.fork,
                  default_branch: r.default_branch,
                  html_url: r.html_url,
                  disabled: r.disabled,
                  visibility:
                    r.visibility ?? (r.private ? "private" : "public"),
                  installed: true,
                  eligibility: reasons,
                }),
              ],
            );
          }
        });
        await lease.query(
          "INSERT INTO github_sync_state(key,value) VALUES('discovery','true') ON CONFLICT(key) DO UPDATE SET updated_at=now()",
        );
      }
      const rows = await this.db.pool.query(
        "SELECT * FROM repositories WHERE eligible AND ($1::boolean OR next_poll_at<=now()) ORDER BY next_poll_at,id LIMIT 25",
        [force],
      );
      for (const r of rows.rows) {
        await this.db.pool.query(
          "UPDATE repositories SET next_poll_at=now()+interval '60 seconds' WHERE id=$1",
          [r.id],
        );
        const base = {
          owner: this.github.c.github.owner,
          repo: r.name,
          per_page: 100,
        };
        const workflows = await this.github.api.paginate(
          "GET /repos/{owner}/{repo}/actions/workflows",
          base,
        );
        for (const w of workflows)
          await this.db.pool.query(
            "INSERT INTO workflows(id,repo_id,name,path,state) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET name=$3,path=$4,state=$5",
            [w.id, r.id, w.name, w.path, w.state],
          );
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
        const unfinished = await this.db.pool.query(
          "SELECT id FROM workflow_runs WHERE repo_id=$1 AND status!='completed' ORDER BY updated_at LIMIT 100",
          [r.id],
        );
        const runs = new Map(
          [...recent, ...live, ...queued].map((run) => [String(run.id), run]),
        );
        for (const old of unfinished.rows)
          if (!runs.has(String(old.id))) {
            const run = (
              await this.github.api.request(
                "GET /repos/{owner}/{repo}/actions/runs/{run_id}",
                { ...base, run_id: Number(old.id) },
              )
            ).data;
            runs.set(String(run.id), run);
          }
        for (const run of runs.values()) {
          await this.db.pool.query(
            `INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,conclusion,branch,event,head_repo_id,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO UPDATE SET attempt=$4,status=$5,conclusion=$6,branch=$7,event=$8,head_repo_id=$9,metadata=$10,updated_at=now()`,
            [
              run.id,
              r.id,
              run.workflow_id,
              run.run_attempt ?? 1,
              run.status ?? "unknown",
              run.conclusion,
              run.head_branch,
              run.event,
              run.head_repository?.id,
              JSON.stringify({
                html_url: run.html_url,
                name: run.name,
                created_at: run.created_at,
                updated_at: run.updated_at,
              }),
            ],
          );
          const known = new Set(
            (
              await this.db.pool.query(
                "SELECT attempt FROM workflow_run_attempts WHERE run_id=$1",
                [run.id],
              )
            ).rows.map((a) => a.attempt),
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
              await this.db.pool.query(
                "INSERT INTO workflow_run_attempts(run_id,attempt,status,conclusion,metadata) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
                [
                  run.id,
                  attempt,
                  historical.status ?? "unknown",
                  historical.conclusion,
                  JSON.stringify({
                    created_at: historical.created_at,
                    updated_at: historical.updated_at,
                    html_url: historical.html_url,
                  }),
                ],
              );
              loaded++;
            }
          const jobs = await this.github.api.paginate(
            this.github.api.rest.actions.listJobsForWorkflowRun,
            {
              owner: this.github.c.github.owner,
              repo: String(r.name),
              per_page: 100,
              run_id: Number(run.id),
              filter: "all" as const,
            },
          );
          for (const job of jobs)
            await this.db.pool.query(
              `INSERT INTO jobs(id,repo_id,run_id,attempt,status,conclusion,labels,runner_id,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(id) DO UPDATE SET attempt=$4,status=$5,conclusion=$6,labels=$7,runner_id=$8,metadata=$9,updated_at=now()`,
              [
                job.id,
                r.id,
                run.id,
                job.run_attempt ?? run.run_attempt ?? 1,
                job.status,
                job.conclusion,
                JSON.stringify(job.labels),
                job.runner_id || null,
                JSON.stringify({
                  name: job.name,
                  html_url: job.html_url,
                  started_at: job.started_at,
                  completed_at: job.completed_at,
                }),
              ],
            );
        }
        const active = [...runs.values()].some(
          (run) => run.status !== "completed",
        );
        await this.db.pool.query(
          "UPDATE repositories SET next_poll_at=now()+$2::int*interval '1 second' WHERE id=$1",
          [r.id, active ? 30 : 300],
        );
      }
      await this.db.pool.query(
        `INSERT INTO github_sync_state(key,value) VALUES('health',$1) ON CONFLICT(key) DO UPDATE SET value=$1,updated_at=now()`,
        [
          JSON.stringify({
            ok: true,
            lastSuccess: Date.now(),
            repositories: Number(
              (await lease.query("SELECT count(*) FROM repositories")).rows[0]
                .count,
            ),
          }),
        ],
      );
    } finally {
      if (leader)
        await lease
          .query("SELECT pg_advisory_unlock(192734,5)")
          .catch(() => {});
      lease.release();
    }
  }
}
