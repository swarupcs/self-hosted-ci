import { setTimeout as wait } from "node:timers/promises";
import type { GitHub } from "@self-hosted-ci/engine/github/github.client";
import { parseDocument } from "yaml";
import { z } from "zod";
import { sanitizeLog } from "./failure-evidence.js";
import {
  inspectWorkflowActions,
  readActionContent,
  type ActionUsage,
} from "./workflow-actions.js";

const path = z
  .string()
  .regex(/^\.github\/workflows\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,240}\.ya?ml$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const image = z
  .union([
    z.string(),
    z.object({ image: z.string() }).transform((value) => value.image),
  ])
  .refine((value) => value.trim().length > 0 && !value.includes("${{"));
const skipped = "The queued workflow requires";
const reasons = {
  container:
    skipped +
    " a job container. Use the workflow’s GitHub-hosted route for this job.",
  services:
    skipped +
    " service containers. Use the workflow’s GitHub-hosted route for this job.",
  action:
    skipped +
    " a Docker action. Use the workflow’s GitHub-hosted route for this job.",
};
const job = z.object({
  name: z.string().optional(),
  uses: z.unknown().optional(),
  strategy: z.unknown().optional(),
  container: z.unknown().optional(),
  services: z.record(z.string(), z.unknown()).optional(),
  steps: z.array(z.unknown()).max(250).optional(),
});
const definition = z.object({
  jobs: z.record(z.string(), job),
});
const actionStep = z.object({
  uses: z.string().min(1),
  if: z.undefined().optional(),
});

export function inspectQueuedWorkflow(source: string, workflow: string) {
  const requirements = new Map<string, string>();
  const actions: ActionUsage[] = [];
  const result = { requirements, actions };
  const document = parseDocument(source);
  if (document.errors.length) return result;
  const parsed = definition.safeParse(
    document.toJS({ maxAliasCount: 50 }),
  ).data;
  if (!parsed) return result;
  const jobs = Object.entries(parsed.jobs);
  if (
    jobs.length > 250 ||
    jobs.some(
      ([, job]) => job.uses || job.strategy || job.name?.includes("${{"),
    )
  )
    return result;
  const names = jobs.map(([key, job]) => job.name ?? key);
  // GitHub job inventory displays a bounded, sanitized label. A changed label
  // cannot be used as evidence for another job in the same workflow.
  const displayed = names.map((name) => sanitizeLog(name).slice(0, 255));
  for (const [index, [, job]] of jobs.entries()) {
    const name = names[index]!;
    if (
      !name ||
      name !== displayed[index] ||
      displayed.indexOf(name) !== index ||
      displayed.lastIndexOf(name) !== index
    )
      continue;
    const references = (job.steps ?? []).flatMap((step) => {
      const action = actionStep.safeParse(step).data;
      return action ? [action.uses] : [];
    });
    const reason = image.safeParse(job.container).success
      ? reasons.container
      : Object.values(job.services ?? {}).some(
            (value) => image.safeParse(value).success,
          )
        ? reasons.services
        : references.some((ref) => /^docker:\/\/\S+$/.test(ref))
          ? reasons.action
          : undefined;
    if (reason) requirements.set(name, reason);
    else
      actions.push(
        ...references.map((reference) => ({ workflow, job: name, reference })),
      );
  }
  return result;
}

type KnownJob = {
  repo_id: string | number;
  repo_name: string;
  run_metadata?: unknown;
  metadata?: unknown;
};
const revision = z.object({ head_sha: commit, path });
const display = z.object({ name: z.string().min(1).max(255) });

function identify(row: KnownJob) {
  const source = revision.safeParse(row.run_metadata).data;
  const name = display.safeParse(row.metadata).data?.name;
  const id = Number(row.repo_id);
  if (
    !source ||
    !name ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/.test(row.repo_name)
  )
    return;
  return {
    key: JSON.stringify([id, row.repo_name, source.head_sha, source.path]),
    id,
    source,
    name,
  };
}

export class QueuedWorkflowCompatibility {
  private cache = new Map<
    string,
    { until: number; requirements?: Map<string, string> }
  >();
  private busy = false;

  constructor(readonly github: GitHub) {}

  known(row: KnownJob) {
    const candidate = identify(row);
    if (!candidate) return;
    const entry = this.cache.get(candidate.key);
    if (entry && Date.now() < entry.until)
      return entry.requirements?.get(candidate.name);
  }

  async check(row: KnownJob, budget: { remaining: number }) {
    const candidate = identify(row);
    if (!candidate) return;
    const entry = this.cache.get(candidate.key);
    if (entry && Date.now() < entry.until)
      return entry.requirements?.get(candidate.name);
    if (
      budget.remaining <= 0 ||
      this.busy ||
      Date.now() < this.github.blockedUntil
    )
      return;
    budget.remaining--;
    this.busy = true;
    const signal = AbortSignal.timeout(2_000);
    let requirements: Map<string, string> | undefined;
    const load = async () => {
      let complete = false;
      try {
        const auth = await this.github.repositoryAuthorization(candidate.id, {
          contents: "read",
        });
        if (auth && !signal.aborted) {
          const repository = {
            owner: this.github.c.github.owner,
            repo: row.repo_name,
            ref: candidate.source.head_sha,
          };
          const read = async (path: string, ref: string) => {
            signal.throwIfAborted();
            const content = await readActionContent(() =>
              this.github.api.rest.repos.getContent({
                ...repository,
                ref,
                path,
                ...auth,
                request: { ...auth.request, signal },
              }),
            );
            signal.throwIfAborted();
            return content;
          };
          const source = await read(candidate.source.path, repository.ref);
          if (source !== undefined) {
            const definition = inspectQueuedWorkflow(
              source,
              candidate.source.path,
            );
            requirements = definition.requirements;
            const scan = await inspectWorkflowActions(
              repository,
              definition.actions,
              read,
              { queued: true },
            );
            for (const finding of scan.findings) {
              if (finding.status === "docker")
                requirements.set(finding.job, reasons.action);
            }
            complete = scan.complete;
          }
        }
      } catch {
        // A missing or ambiguous definition does not change existing scheduling.
      } finally {
        this.cache.delete(candidate.key);
        this.cache.set(candidate.key, {
          until: Date.now() + (complete ? 15 * 60_000 : 30_000),
          requirements,
        });
        if (this.cache.size > 128)
          this.cache.delete(this.cache.keys().next().value!);
        this.busy = false;
      }
      return requirements?.get(candidate.name);
    };
    return Promise.race([
      load(),
      wait(2_000, undefined, { ref: false }).then(() =>
        requirements?.get(candidate.name),
      ),
    ]);
  }
}
