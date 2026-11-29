import { sql } from "drizzle-orm";
import { schema, transaction, type DB } from "@self-hosted-ci/database";
import { compatible, policySchema } from "@self-hosted-ci/shared";
import type { GitHub } from "@self-hosted-ci/engine/github/github.client";
import { inspectRunnerRouting, routingMigration } from "./inventory.js";

export const routingStateKey = (id: number) => "runner-routing:" + id;
export function desiredRouting(
  policy: unknown,
  eligible: boolean,
  workflowId?: number,
) {
  const parsed = policySchema.safeParse(policy);
  const override =
    workflowId && parsed.success
      ? parsed.data.workflowRouting?.[workflowId]
      : undefined;
  const setting =
    override && override !== "default"
      ? override
      : parsed.success
        ? parsed.data.runnerRouting
        : undefined;
  return eligible && setting !== "github-hosted"
    ? "self-hosted"
    : "github-hosted";
}
const workflowPath = /^\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml$/;
type Report = ReturnType<typeof inspectRunnerRouting>;
type Workflow = { id: number; name: string; path: string; state: string };
type Repository = {
  id: number;
  name: string;
  eligible: boolean;
  policy: unknown;
  metadata: {
    private?: unknown;
    default_branch?: unknown;
    html_url?: unknown;
    eligibility?: unknown;
  };
};
const statusOf = (error: unknown) =>
  (error as { status?: number } | null)?.status;
function errorMessage(error: unknown) {
  return [401, 403, 404].includes(statusOf(error) ?? 0)
    ? "GitHub denied variable access. Check the App Variables read and write grant and installation access."
    : "GitHub variable synchronization failed. The platform will retry.";
}

export async function reconcileRepositoryRouting(
  db: DB,
  github: GitHub,
  repo: Repository,
  workflows: Workflow[],
) {
  const policy = policySchema.safeParse(repo.policy);
  const instance = github.c.instance?.name ?? "personal-ci";
  const base = { owner: github.c.github.owner, repo: repo.name };
  const profiles = await db.orm.select().from(schema.runnerProfiles);
  const matchingProfiles = (labels: string[]) =>
    profiles
      .filter(
        (profile) =>
          policy.success &&
          profile.approved &&
          policy.data.architectures.includes(profile.architecture) &&
          (!policy.data.profile || profile.name === policy.data.profile) &&
          compatible(labels, profile.name, profile.architecture, instance),
      )
      .map(({ name, architecture }) => ({ name, architecture }));
  const defaultProfile =
    policy.success && policy.data.profile ? policy.data.profile : "node";
  const manage =
    repo.eligible ||
    (Array.isArray(repo.metadata.eligibility) &&
      repo.metadata.eligibility.length === 1 &&
      repo.metadata.eligibility[0] === "Public repositories are rejected");
  const reports = await Promise.all(
    workflows.slice(0, 30).map(async (workflow) => {
      let inspection: Report | undefined;
      let error: string | undefined;
      try {
        if (!workflowPath.test(workflow.path))
          throw new Error("Unsupported workflow path");
        const { data } = await github.api.rest.repos.getContent({
          ...base,
          path: workflow.path,
          ref:
            typeof repo.metadata.default_branch === "string"
              ? repo.metadata.default_branch
              : undefined,
        });
        if (
          Array.isArray(data) ||
          !("content" in data) ||
          data.encoding !== "base64"
        )
          throw new Error("Workflow content unavailable");
        inspection = inspectRunnerRouting(
          Buffer.from(data.content, "base64").toString("utf8"),
          instance,
        );
      } catch {
        error =
          "Workflow could not be inspected. Check the workflow path and Contents read permission.";
      }
      return {
        ...workflow,
        inspection: inspection && {
          ...inspection,
          switches: inspection.switches.map((entry) => ({
            ...entry,
            matchingProfiles: matchingProfiles(entry.labels),
          })),
        },
        error,
        desired: desiredRouting(repo.policy, repo.eligible, workflow.id),
        actual: "unknown" as string,
        status: error ? "inspection-failed" : "review-required",
        synchronization: undefined as string | undefined,
        routes: [] as {
          variable: string;
          actual: string;
          status: string;
          synchronization: string;
        }[],
        migration:
          !inspection?.triggers.includes("push") ||
          inspection.warnings.some((warning) => warning.includes("never route"))
            ? []
            : (inspection?.jobs.flatMap((job) => {
                const replacement = routingMigration(
                  job,
                  workflow.id,
                  repo.metadata.default_branch,
                  instance,
                  defaultProfile,
                );
                return replacement ? [{ job: job.name, replacement }] : [];
              }) ?? []),
        reviewUrl:
          typeof repo.metadata.html_url === "string" &&
          typeof repo.metadata.default_branch === "string" &&
          workflowPath.test(workflow.path)
            ? repo.metadata.html_url +
              "/edit/" +
              repo.metadata.default_branch +
              "/" +
              workflow.path
            : undefined,
      };
    }),
  );
  const incomplete =
    workflows.length > reports.length ||
    reports.some((w) => !w.inspection || w.inspection.dynamicReference);
  const groups = new Map<string, typeof reports>();
  for (const item of reports) {
    if (!item.inspection) continue;
    const { jobs, switches } = item.inspection;
    if (jobs.length && jobs.every((job) => job.runner === "platform"))
      item.actual = "self-hosted";
    else if (jobs.length && jobs.every((job) => job.runner === "github-hosted"))
      item.actual = "github-hosted";
    else if (jobs.some((job) => job.runner === "platform"))
      item.actual = "mixed";
    if (
      !switches.length &&
      jobs.length &&
      jobs.every(
        (job) =>
          job.status === "labels-compatible" &&
          matchingProfiles(job.labels).length > 0,
      ) &&
      item.desired === "self-hosted"
    )
      item.status =
        policy.success && policy.data.trusted && policy.data.enabled
          ? "configured"
          : "approval-required";
    for (const { variable } of switches) {
      const users = groups.get(variable) ?? [];
      users.push(item);
      groups.set(variable, users);
    }
  }
  for (const [variable, users] of groups) {
    const targets = new Set(users.map((w) => w.desired));
    const shared = reports.some(
      (w) => w.inspection?.references.includes(variable) && !users.includes(w),
    );
    const wanted = targets.has("self-hosted") ? "true" : "false";
    const ready = users.every((w) => {
      const route = w.inspection!.switches.find(
        (entry) => entry.variable === variable,
      )!;
      return (
        policy.success &&
        policy.data.trusted &&
        policy.data.enabled &&
        w.state === "active" &&
        route.branch === repo.metadata.default_branch &&
        policy.data.branches.includes(route.branch) &&
        policy.data.events.includes("push") &&
        route.matchingProfiles.length > 0
      );
    });
    let current: string | undefined;
    let synchronization: string;
    try {
      const parameters = { ...base, name: variable };
      try {
        current = (
          await github.api.request(
            "GET /repos/{owner}/{repo}/actions/variables/{name}",
            parameters,
          )
        ).data.value;
      } catch (error) {
        if (statusOf(error) !== 404) throw error;
      }
      if (!manage || incomplete || shared || targets.size > 1)
        synchronization =
          "Variable cannot be managed safely because workflow coverage or routing preferences conflict.";
      else if (wanted === "true" && !ready)
        synchronization =
          "Approve and enable the repository, allow pushes on its default branch, and provide a matching approved runner profile.";
      else {
        if (current?.toLowerCase() !== wanted) {
          await transaction(db, async (c) => {
            const unchanged = await c.query(
              "SELECT 1 FROM repositories WHERE id=$1 AND eligible=$2 AND policy=$3::jsonb AND metadata=$4::jsonb FOR SHARE",
              [
                repo.id,
                repo.eligible,
                JSON.stringify(repo.policy),
                JSON.stringify(repo.metadata),
              ],
            );
            if (!unchanged.rowCount)
              throw new Error("Repository changed during reconciliation");
            if (current === undefined)
              await github.api.request(
                "POST /repos/{owner}/{repo}/actions/variables",
                { ...parameters, value: wanted },
              );
            else
              await github.api.request(
                "PATCH /repos/{owner}/{repo}/actions/variables/{name}",
                { ...parameters, value: wanted },
              );
          });
          current = wanted;
        }
        synchronization = "synchronized";
      }
      for (const item of users)
        item.routes.push({
          variable,
          actual:
            current?.toLowerCase() === "true" ? "self-hosted" : "github-hosted",
          status:
            synchronization === "synchronized"
              ? "configured"
              : "review-required",
          synchronization,
        });
    } catch (error) {
      for (const item of users)
        item.routes.push({
          variable,
          actual: "unknown",
          status: "sync-failed",
          synchronization: errorMessage(error),
        });
    }
  }
  for (const item of reports) {
    if (!item.routes.length) continue;
    const actual = new Set(item.routes.map((route) => route.actual));
    item.actual = actual.size > 1 ? "mixed" : item.routes[0]!.actual;
    item.status = item.routes.some((route) => route.status === "sync-failed")
      ? "sync-failed"
      : item.routes.every((route) => route.status === "configured")
        ? "configured"
        : "review-required";
    item.synchronization = [
      ...new Set(item.routes.map((route) => route.synchronization)),
    ].join(" ");
  }
  const value = {
    checkedAt: new Date().toISOString(),
    desired: desiredRouting(repo.policy, repo.eligible),
    workflows: reports,
    incomplete,
  };
  await saveRoutingReport(db, repo.id, value);
  return value;
}

export async function saveRoutingReport(db: DB, id: number, value: unknown) {
  await db.orm
    .insert(schema.githubSyncState)
    .values({ key: routingStateKey(id), value })
    .onConflictDoUpdate({
      target: schema.githubSyncState.key,
      set: { value, updatedAt: sql`now()` },
    });
}
