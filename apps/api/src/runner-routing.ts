import { eq, sql } from "drizzle-orm";
import { schema, transaction, type DB } from "@self-hosted-ci/database";
import {
  compatible,
  policySchema,
  type RepositorySettings,
} from "@self-hosted-ci/shared";
import type { GitHub } from "@self-hosted-ci/engine/github/github.client";
import { audit } from "./queue.js";
import {
  defaultRepositorySettings,
  effectiveRepositoryPolicy,
} from "./repository-policy.js";
import { inspectRunnerRouting, routingMigration } from "./inventory.js";
import { z } from "zod";
import {
  inspectWorkflowActions,
  readActionContent,
} from "./workflow-actions.js";

export const routingStateKey = (id: number) => "runner-routing:" + id;
export const routingRequestKey = (id: number) => "runner-routing-request:" + id;
export function desiredRouting(
  policy: unknown,
  eligible: boolean,
  workflowId?: number,
  metadata?: Record<string, unknown>,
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
  const preferred =
    metadata?.routingOverridesAllowed !== false &&
    setting &&
    setting !== "default"
      ? setting
      : metadata?.defaultRunner;
  return eligible && preferred !== "github-hosted"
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
  metadata: Record<string, unknown>;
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
  options: { force?: boolean; settings?: RepositorySettings } = {},
) {
  const settings = options.settings ?? defaultRepositorySettings;
  const requested = await db.orm.query.githubSyncState.findFirst({
    where: eq(schema.githubSyncState.key, routingRequestKey(repo.id)),
  });
  const automatic =
    options.force || requested || settings.automaticRoutingReconciliation;
  const policy = policySchema.safeParse(repo.policy);
  const effective = effectiveRepositoryPolicy(repo, settings);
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
  const identityReasons =
    repo.metadata.identityReasons ?? repo.metadata.eligibility;
  const manage =
    repo.metadata.installed !== false &&
    !repo.metadata.visibilityPending &&
    (repo.eligible ||
      (Array.isArray(identityReasons) &&
        identityReasons.every(
          (reason) => reason === "Public repositories are rejected",
        )));
  const branch =
    typeof repo.metadata.default_branch === "string"
      ? repo.metadata.default_branch
      : undefined;
  const readRevision = async () => {
    if (!branch || !workflows.length) return;
    try {
      const { data } = await github.api.rest.repos.getBranch({
        ...base,
        branch,
      });
      if (data.name === branch && /^[a-f0-9]{40}$/i.test(data.commit.sha))
        return data.commit.sha;
    } catch {
      // Unpinned content is still useful for a read-only report.
    }
  };
  const revision = await readRevision();
  const reports = await Promise.all(
    workflows.slice(0, 30).map(async (workflow) => {
      let inspection: Report | undefined;
      let sourceSha: string | undefined;
      let error: string | undefined;
      try {
        if (!workflowPath.test(workflow.path))
          throw new Error("Unsupported workflow path");
        const { data } = await github.api.rest.repos.getContent({
          ...base,
          path: workflow.path,
          ref: revision ?? branch,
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
        sourceSha = data.sha;
      } catch {
        error =
          "Workflow could not be inspected. Check the workflow path and Contents read permission.";
      }
      const effective = effectiveRepositoryPolicy(repo, settings, workflow.id);
      return {
        ...workflow,
        sourceSha,
        effective,
        inspection: inspection && {
          ...inspection,
          switches: inspection.switches.map((entry) => ({
            ...entry,
            matchingProfiles: matchingProfiles(entry.labels),
          })),
        },
        error,
        compatibility: undefined as string | undefined,
        desired: effective.desiredRunner,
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
  const localActionUsages = reports.flatMap((item) => {
    const inspection = item.inspection;
    if (
      !inspection ||
      item.desired !== "self-hosted" ||
      !item.effective.admissionEligible ||
      !policy.data?.trusted ||
      !policy.data.enabled
    )
      return [];
    const guarded = inspection.guardedJobs.filter(
      ({ selfHosted }) => selfHosted,
    );
    const issues = [...new Set(guarded.flatMap((job) => job.issues))];
    if (issues.length) item.compatibility = issues.join(". ") + ".";
    const candidates = new Set([
      ...guarded.map(({ name }) => name),
      ...inspection.jobs
        .filter(
          ({ status, runner }) =>
            status === "labels-compatible" && runner === "platform",
        )
        .map(({ name }) => name),
    ]);
    if (inspection.truncatedActionJobs.some((name) => candidates.has(name)))
      item.compatibility ??=
        "A self-hosted job exceeded the local action inspection limit.";
    return inspection.actionReferences
      .filter(({ job }) => candidates.has(job))
      .map((action) => ({ ...action, workflow: item.path }));
  });
  if (revision && localActionUsages.length) {
    const actions = await inspectWorkflowActions(
      { ...base, ref: revision },
      localActionUsages,
      (path, ref) =>
        readActionContent(() =>
          github.api.rest.repos.getContent({ ...base, path, ref }),
        ),
      { localOnly: true },
    );
    for (const item of reports) {
      if (!localActionUsages.some(({ workflow }) => workflow === item.path))
        continue;
      if (
        actions.findings.some(
          ({ workflow, status }) =>
            workflow === item.path && status === "docker",
        )
      )
        item.compatibility =
          "A self-hosted job uses a Docker action. Use GitHub-hosted routing or replace that dependency.";
      else if (!actions.complete)
        item.compatibility ??=
          "Local action dependencies could not be fully inspected at the reviewed revision.";
    }
  }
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
      item.desired === "self-hosted" &&
      revision &&
      !item.compatibility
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
    const blocked =
      targets.has("self-hosted") &&
      users.some((w) => !w.effective.admissionEligible);
    const shared = reports.some(
      (w) => w.inspection?.references.includes(variable) && !users.includes(w),
    );
    const ready = users.every((w) => {
      const route = w.inspection!.switches.find(
        (entry) => entry.variable === variable,
      )!;
      return (
        policy.success &&
        policy.data.trusted &&
        policy.data.enabled &&
        !policy.data.paused &&
        repo.eligible &&
        w.state === "active" &&
        route.branch === repo.metadata.default_branch &&
        policy.data.branches.includes(route.branch) &&
        policy.data.events.includes("push") &&
        route.matchingProfiles.length > 0
      );
    });
    const wanted = targets.has("self-hosted") ? "true" : "false";
    const compatibility = users.find(
      (item) => item.compatibility,
    )?.compatibility;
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
      else if (blocked)
        synchronization =
          "Self-hosted execution is blocked by repository policy.";
      else if (!revision)
        synchronization =
          "The default branch revision could not be verified. No routing variable was changed.";
      else if (wanted === "true" && compatibility)
        synchronization = compatibility;
      else if (!automatic && !(current?.toLowerCase() === "true" && !ready))
        synchronization =
          "Automatic routing is disabled. Request reconciliation to apply this preference.";
      else if (wanted === "true" && !ready)
        synchronization =
          "Approve and enable the repository, allow pushes on its default branch, and provide a matching approved runner profile.";
      else {
        if (
          current?.toLowerCase() !== wanted &&
          (await readRevision()) !== revision
        )
          synchronization =
            "The default branch changed during inspection. Reconcile again.";
        else if (current?.toLowerCase() !== wanted) {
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
            await audit(
              c,
              "github",
              "repository.routing.reconciled",
              String(repo.id),
              {
                variable,
                previous: current ?? null,
                next: wanted,
                reason: "Compatible workflow routing reconciled",
              },
            );
          });
          current = wanted;
          synchronization = "synchronized";
        } else synchronization = "synchronized";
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
    if (
      item.effective.effectiveRunner === "blocked" &&
      !item.error &&
      !item.effective.admissionEligible
    )
      item.status = "blocked";
    if (!item.routes.length) {
      item.synchronization = item.compatibility;
      continue;
    }
    const actual = new Set(item.routes.map((route) => route.actual));
    item.actual = actual.size > 1 ? "mixed" : item.routes[0]!.actual;
    item.status =
      item.status === "blocked"
        ? "blocked"
        : item.routes.some((route) => route.status === "sync-failed")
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
    defaultBranch: repo.metadata.default_branch,
    revision,
    desired: effective.desiredRunner,
    effective,
    workflows: reports,
    incomplete,
  };
  await saveRoutingReport(db, repo.id, value);
  if (requested && !reports.some((w) => w.status === "sync-failed" || w.error))
    await db.orm
      .delete(schema.githubSyncState)
      .where(
        sql`${schema.githubSyncState.key}=${requested.key} AND value=${JSON.stringify(requested.value)}::jsonb`,
      );
  return value;
}

export async function saveRoutingReport(db: DB, id: number, value: unknown) {
  await transaction(db, async (c, tx) => {
    const key = routingStateKey(id);
    const [existing] = await tx
      .select({ value: schema.githubSyncState.value })
      .from(schema.githubSyncState)
      .where(eq(schema.githubSyncState.key, key))
      .for("update");
    const from = revisionReport.safeParse(existing?.value).data;
    const to = revisionReport.safeParse(value).data;
    if (from?.checkedAt && to?.checkedAt && from.checkedAt > to.checkedAt)
      return;
    const drift = workflowRevisionChanges(from, to);
    if (drift.defaultBranch || drift.workflowIds.length)
      await audit(
        c,
        "inventory",
        "repository.workflow-drift",
        String(id),
        drift,
      );
    await tx
      .insert(schema.githubSyncState)
      .values({ key, value })
      .onConflictDoUpdate({
        target: schema.githubSyncState.key,
        set: { value, updatedAt: sql`now()` },
      });
  });
}

const revisionReport = z.object({
  checkedAt: z.iso.datetime().optional(),
  defaultBranch: z.string().optional(),
  workflows: z
    .array(
      z.object({
        id: z.number(),
        inspection: z
          .object({
            signatures: z
              .object({
                triggers: z.string(),
                permissions: z.string(),
                labels: z.string(),
                dependencies: z.string(),
              })
              .optional(),
          })
          .optional(),
        sourceSha: z
          .string()
          .regex(/^[a-f0-9]{40}$/)
          .optional(),
      }),
    )
    .default([]),
});

function workflowRevisionChanges(
  from?: z.infer<typeof revisionReport>,
  to?: z.infer<typeof revisionReport>,
) {
  const workflowIds: number[] = [];
  const revisions: { workflowId: number; before: string; after: string }[] = [];
  const categories: { workflowId: number; changed: string[] }[] = [];
  if (from && to) {
    const earlier = new Map(from.workflows.map((item) => [item.id, item]));
    for (const { id, sourceSha, inspection } of to.workflows) {
      const previous = earlier.get(id);
      if (
        sourceSha &&
        previous?.sourceSha &&
        previous.sourceSha !== sourceSha
      ) {
        workflowIds.push(id);
        revisions.push({
          workflowId: id,
          before: previous.sourceSha,
          after: sourceSha,
        });
        const prior = previous.inspection?.signatures;
        const current = inspection?.signatures;
        if (prior && current) {
          const changed = (
            Object.keys(current) as (keyof typeof current)[]
          ).filter((key) => current[key] !== prior[key]);
          if (changed.length) categories.push({ workflowId: id, changed });
        }
      }
    }
  }
  const branchChange =
    from?.defaultBranch &&
    to?.defaultBranch &&
    from.defaultBranch !== to.defaultBranch
      ? { before: from.defaultBranch, after: to.defaultBranch }
      : undefined;
  return {
    workflowIds,
    ...(revisions.length ? { revisions } : {}),
    ...(categories.length ? { categories } : {}),
    defaultBranch: Boolean(branchChange),
    ...(branchChange ? { branchChange } : {}),
  };
}
