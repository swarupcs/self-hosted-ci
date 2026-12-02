import { setTimeout as wait } from "node:timers/promises";
import type { GitHub } from "@self-hosted-ci/engine/github/github.client";
import { parseDocument } from "yaml";
import { z } from "zod";
import { sanitizeLog } from "./failure-evidence.js";
import { readActionContent } from "./workflow-actions.js";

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
const dockerStep = z.object({
  uses: z.string().regex(/^docker:\/\/.+/),
  if: z.undefined().optional(),
});

export function knownContainerRequirements(source: string) {
  const document = parseDocument(source);
  if (document.errors.length) return new Map<string, string>();
  const parsed = definition.safeParse(
    document.toJS({ maxAliasCount: 50 }),
  ).data;
  const requirements = new Map<string, string>();
  if (!parsed) return requirements;
  const jobs = Object.entries(parsed.jobs);
  if (
    jobs.length > 250 ||
    jobs.some(
      ([, job]) => job.uses || job.strategy || job.name?.includes("${{"),
    )
  )
    return requirements;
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
    const reason = image.safeParse(job.container).success
      ? reasons.container
      : Object.values(job.services ?? {}).some(
            (value) => image.safeParse(value).success,
          )
        ? reasons.services
        : job.steps?.some((step) => dockerStep.safeParse(step).success)
          ? reasons.action
          : undefined;
    if (reason) requirements.set(name, reason);
  }
  return requirements;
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
    const load = async () => {
      let requirements;
      try {
        const auth = await this.github.repositoryAuthorization(candidate.id, {
          contents: "read",
        });
        if (auth && !signal.aborted) {
          const source = await readActionContent(() =>
            this.github.api.rest.repos.getContent({
              owner: this.github.c.github.owner,
              repo: row.repo_name,
              ref: candidate.source.head_sha,
              path: candidate.source.path,
              ...auth,
              request: { ...auth.request, signal },
            }),
          );
          if (source !== undefined && !signal.aborted)
            requirements = knownContainerRequirements(source);
        }
      } catch {
        // A missing or ambiguous definition does not change existing scheduling.
      } finally {
        this.cache.delete(candidate.key);
        this.cache.set(candidate.key, {
          until: Date.now() + (requirements ? 15 * 60_000 : 30_000),
          requirements,
        });
        if (this.cache.size > 128)
          this.cache.delete(this.cache.keys().next().value!);
        this.busy = false;
      }
      return requirements?.get(candidate.name);
    };
    return Promise.race([load(), wait(2_000, undefined, { ref: false })]);
  }
}
