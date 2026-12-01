import { Octokit } from "octokit";
import { createAppAuth } from "@octokit/auth-app";
import { positiveId, privateKey } from "../config/config.loader.js";
import type { Config } from "../config/config.schema.js";
import {
  eligible,
  trustedRun,
  matchProfile,
} from "../security/repository-policy.js";
import { repositories, jobs } from "../database/schema.js";
import { eq } from "drizzle-orm";
import type { Store } from "../database/client.js";

export class GitHub {
  api: Octokit;
  private readonly appAuthentication: boolean;
  blockedUntil = 0;
  lastSuccess = 0;
  constructor(
    readonly c: Config,
    api?: Octokit,
    rateLimitReserve = 100,
  ) {
    this.appAuthentication = api === undefined;
    this.api =
      api ??
      new Octokit({
        authStrategy: (options: Parameters<typeof createAppAuth>[0]) => {
          const authenticate = createAppAuth(options);
          const appHook = authenticate.hook;
          authenticate.hook = (request, route, parameters) => {
            const endpoint =
              typeof route === "string"
                ? request.endpoint.merge(route, parameters)
                : request.endpoint.merge(route);
            if (
              endpoint.url &&
              endpoint.request?.scopedRepositoryAuthorization &&
              endpoint.headers.authorization
            )
              return request({ ...endpoint, url: endpoint.url });
            return appHook(request, route, parameters);
          };
          return authenticate;
        },
        auth: {
          appId: positiveId(process.env.GITHUB_APP_ID, "GITHUB_APP_ID"),
          installationId: c.github.installation_id,
          privateKey: privateKey(
            process.env.GITHUB_PRIVATE_KEY_PATH ??
              "/etc/self-hosted-ci/github-app.pem",
          ),
        },
        request: { timeout: 30000 },
        headers: { "X-GitHub-Api-Version": "2022-11-28" },
        throttle: { enabled: false },
        retry: { enabled: false },
      });
    this.api.hook.before("request", () => {
      if (Date.now() < this.blockedUntil)
        throw new Error("GitHub API budget temporarily exhausted");
    });
    this.api.hook.after("request", (response) => {
      this.lastSuccess = Date.now();
      if (
        Number(response.headers["x-ratelimit-remaining"] ?? 9999) <
        rateLimitReserve
      )
        this.blockedUntil =
          (Number(response.headers["x-ratelimit-reset"]) * 1000 ||
            Date.now() + 60_000) + 1000;
    });
    this.api.hook.error("request", (error) => {
      const e = error as {
        status?: number;
        response?: {
          headers: Record<string, string>;
          data?: { message?: string };
        };
      };
      const headers = e.response?.headers ?? {};
      if (e.status === 401 || e.status === undefined || e.status >= 500)
        this.blockedUntil = Math.max(
          this.blockedUntil,
          Date.now() + (e.status === 401 ? 60_000 : 15_000),
        );
      if (
        e.status === 429 ||
        (e.status === 403 &&
          (headers["x-ratelimit-remaining"] === "0" ||
            headers["retry-after"] ||
            /secondary rate limit|abuse detection/i.test(
              e.response?.data?.message ?? "",
            )))
      ) {
        this.blockedUntil = Math.max(
          Date.now() + 60000,
          Number(headers["x-ratelimit-reset"] ?? 0) * 1000,
          Date.now() + Number(headers["retry-after"] ?? 60) * 1000,
        );
      }
      throw Object.assign(
        new Error(
          `GitHub request failed (${e.status ?? "network"}); credentials and response body withheld`,
        ),
        { status: e.status },
      );
    });
  }
  async checkInstallation() {
    const { data } = await this.api.request(
      "GET /app/installations/{installation_id}",
      { installation_id: this.c.github.installation_id },
    );
    if (
      !data.account ||
      !("login" in data.account) ||
      data.account.login.toLowerCase() !== this.c.github.owner.toLowerCase() ||
      data.suspended_at ||
      data.permissions.administration !== "write" ||
      !["read", "write"].includes(data.permissions.actions ?? "")
    )
      throw new Error(
        "GitHub App installation owner, status or permissions are invalid",
      );
    await this.api.request("GET /installation/repositories", { per_page: 1 });
  }
  async discover(store: Store) {
    const repos = await this.api.paginate("GET /installation/repositories", {
      per_page: 100,
    });
    store.db.transaction(() => {
      store.db.prepare("UPDATE repositories SET eligible=0").run();
      store.db
        .prepare(
          "DELETE FROM system_state WHERE key LIKE 'repo-installation:%'",
        )
        .run();
      for (const r of repos) {
        const override = store.state(
          `repo-trust:${r.id}:${r.name.toLowerCase()}`,
        );
        const allowed = eligible(
          this.c,
          r,
          override === undefined ? undefined : override === "true",
        )
          ? 1
          : 0;
        const eligibleForApproval = eligible(this.c, r, true);
        store.setState(
          `repo-installation:${r.id}`,
          eligibleForApproval ? "eligible" : "ineligible",
        );
        store.orm
          .insert(repositories)
          .values({
            id: r.id,
            name: r.name,
            eligible: allowed,
          })
          .onConflictDoUpdate({
            target: repositories.id,
            set: { name: r.name, eligible: allowed },
          })
          .run();
      }
    })();
  }
  async scan(store: Store, arch: "amd64" | "arm64", low: boolean) {
    const repos = store.orm
      .select()
      .from(repositories)
      .where(eq(repositories.eligible, 1))
      .all();
    for (const repo of repos) {
      const interval = repo.active
        ? Math.max(low ? 60 : 0, this.c.polling.active_seconds)
        : this.c.polling.idle_seconds;
      if (Date.now() - repo.lastPoll < interval * 1000) continue;
      const found = new Map<number, any>();
      // Query both states: a workflow may be in progress while another job waits.
      for (const status of ["queued", "in_progress"] as const) {
        const runs = await this.api.paginate(
          "GET /repos/{owner}/{repo}/actions/runs",
          {
            owner: this.c.github.owner,
            repo: repo.name,
            status,
            per_page: 100,
          },
        );
        for (const run of runs) {
          if (!trustedRun(this.c, run as any, repo.id)) continue;
          store.db
            .prepare("INSERT OR REPLACE INTO workflow_runs VALUES (?,?,?,?)")
            .run(run.id, repo.id, run.status, Date.now());
          const list = await this.api.paginate(
            "GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs",
            {
              owner: this.c.github.owner,
              repo: repo.name,
              run_id: run.id,
              filter: "latest",
              per_page: 100,
            },
          );
          for (const job of list) found.set(job.id, { ...job, runId: run.id });
        }
      }
      const now = Date.now();
      store.db.transaction(() => {
        store.db
          .prepare(
            "UPDATE jobs SET status='completed',seen=? WHERE repo_id=? AND status IN ('queued','in_progress')",
          )
          .run(now, repo.id);
        for (const job of found.values())
          store.orm
            .insert(jobs)
            .values({
              id: job.id,
              repoId: repo.id,
              runId: job.runId,
              status: job.status,
              profile: matchProfile(this.c, job.labels, arch) ?? null,
              runnerId: job.runner_id,
              created: Date.parse(job.created_at ?? job.started_at) || now,
              seen: now,
            })
            .onConflictDoUpdate({
              target: jobs.id,
              set: {
                status: job.status,
                profile: matchProfile(this.c, job.labels, arch) ?? null,
                runnerId: job.runner_id,
                seen: now,
              },
            })
            .run();
        store.orm
          .update(repositories)
          .set({ lastPoll: now, active: found.size ? 1 : 0 })
          .where(eq(repositories.id, repo.id))
          .run();
      })();
    }
  }
  /** Keep fleet discovery on the installation client and bind runner writes to one repository. */
  async repositoryAuthorization(
    repositoryId: number,
    permissions: {
      administration?: "read" | "write";
      actions?: "read" | "write";
      contents?: "read" | "write";
    },
  ) {
    if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0)
      throw new Error(
        "GitHub authorization requires an immutable repository ID",
      );
    if (!this.appAuthentication) return undefined;
    if (Date.now() < this.blockedUntil)
      throw new Error("GitHub API budget temporarily exhausted");
    try {
      const auth = (await this.api.auth({
        type: "installation",
        repositoryIds: [repositoryId],
        permissions,
      })) as { token?: string };
      if (!auth.token) throw new Error("Installation token unavailable");
      return {
        headers: { authorization: `token ${auth.token}` },
        request: { scopedRepositoryAuthorization: true },
      };
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 429 || status === 403 || status === 401)
        this.blockedUntil = Math.max(this.blockedUntil, Date.now() + 60_000);
      throw Object.assign(new Error("GitHub repository authorization failed"), {
        status,
      });
    }
  }
  async jit(
    repo: string,
    name: string,
    labels: string[],
    repositoryId: number,
  ) {
    const { owner } = this.c.github;
    const authorization = await this.repositoryAuthorization(repositoryId, {
      administration: "write",
    });
    const { data } = await this.api.request("GET /repos/{owner}/{repo}", {
      owner,
      repo,
      ...authorization,
    });
    // Repository-level JIT configuration can take any compatible job. Never register
    // one against a public repository, a reused name, or an unverified GitHub scope.
    if (
      Number(data.id) !== repositoryId ||
      data.private !== true ||
      (data.visibility !== undefined && data.visibility !== "private") ||
      data.fork ||
      data.archived ||
      data.disabled ||
      data.owner.login.toLowerCase() !== owner.toLowerCase()
    )
      throw Object.assign(
        new Error(
          "Repository identity or visibility is not authorized for runner registration",
        ),
        { status: 409 },
      );
    return (
      await this.api.request(
        "POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig",
        {
          owner: this.c.github.owner,
          repo,
          name,
          runner_group_id: 1,
          labels,
          work_folder: "_work",
          ...authorization,
        },
      )
    ).data;
  }
  async runners(repo: string, repositoryId?: number) {
    const authorization =
      repositoryId === undefined
        ? undefined
        : await this.repositoryAuthorization(repositoryId, {
            administration: "read",
          });
    return this.api.paginate("GET /repos/{owner}/{repo}/actions/runners", {
      owner: this.c.github.owner,
      repo,
      per_page: 100,
      ...authorization,
    });
  }
  async remove(repo: string, id: number, repositoryId?: number) {
    const authorization =
      repositoryId === undefined
        ? undefined
        : await this.repositoryAuthorization(repositoryId, {
            administration: "write",
          });
    try {
      await this.api.request(
        "DELETE /repos/{owner}/{repo}/actions/runners/{runner_id}",
        { owner: this.c.github.owner, repo, runner_id: id, ...authorization },
      );
    } catch (e) {
      if ((e as any).status !== 404) throw e;
    }
  }
}
