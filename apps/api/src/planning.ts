import express from "express";
import { z } from "zod";
import type { DB } from "@self-hosted-ci/database";
import {
  capabilitiesSchema,
  compatible,
  fits,
  policySchema,
  selectCandidates,
  serverConfigSchema,
  type CandidateServer,
  type RepositoryPolicy,
  type SchedulerSettings,
} from "@self-hosted-ci/shared";
import type { Environment } from "./config.js";
import {
  privateAdmission,
  runAfterRepositoryReview,
} from "./repository-policy.js";
import { readSettings, workerHealth } from "./scheduler.js";
import { priorityLabel } from "./job-priority.js";
import { desiredRouting } from "./runner-routing.js";
import { conflict } from "./errors.js";

type Capacity = z.infer<typeof capabilitiesSchema>;
type Config = z.infer<typeof serverConfigSchema>;
type Resources = { cpu: number; memoryMb: number; diskGb: number };
type Worker = CandidateServer & {
  capacity: Capacity;
  configuration: Config;
  dedicatedProfile?: string;
};
type Job = {
  id: string;
  repo: string;
  policy: RepositoryPolicy;
  labels: string[];
  queued: number;
  duration: number;
  priority: number;
  eligible: boolean;
};
type Profile = Resources & {
  name: string;
  architecture: string;
  image: string;
};
type Placement = Resources & { worker: string; repo: string; end: number };
const empty = { cpu: 0, memoryMb: 0, diskGb: 0, count: 0 };

export function replaySchedule(
  settings: SchedulerSettings,
  workers: Worker[],
  profiles: Profile[],
  jobs: Job[],
  instance: string,
) {
  const arrivals = [...jobs].sort(
    (a, b) => a.queued - b.queued || a.id.localeCompare(b.id),
  );
  const queue: Job[] = [];
  let active: Placement[] = [],
    cursor = 0;
  const results: {
    id: string;
    worker: string | null;
    waitSeconds: number | null;
  }[] = [];
  let now = arrivals[0]?.queued ?? 0;
  while (cursor < arrivals.length || queue.length) {
    while (cursor < arrivals.length && arrivals[cursor]!.queued <= now)
      queue.push(arrivals[cursor++]!);
    active = active.filter((placement) => placement.end > now);
    queue.sort(
      (a, b) =>
        b.priority +
          Math.floor((now - b.queued) / 600_000) -
          (a.priority + Math.floor((now - a.queued) / 600_000)) ||
        a.queued - b.queued,
    );
    const served = new Set<string>();
    for (const job of [...queue]) {
      if (
        served.has(job.repo) &&
        queue.some(
          (waiting) => waiting.repo !== job.repo && !served.has(waiting.repo),
        )
      )
        continue;
      const base =
        settings.paused ||
        !job.eligible ||
        now - job.queued >= settings.maxQueueAgeHours * 3_600_000
          ? []
          : selectCandidates(
              settings,
              job.policy,
              workers.map((worker) => {
                const load =
                  active.filter((p) => p.worker === worker.id).length /
                  worker.configuration.maximum;
                return {
                  ...worker,
                  load,
                  headroom: Math.min(
                    1 - load,
                    1 - worker.capacity.cpuPercent / 100,
                    (worker.capacity.availableMemoryMb -
                      worker.configuration.reserveMemoryMb) /
                      worker.capacity.memoryMb,
                    (worker.capacity.diskGb -
                      worker.configuration.minimumFreeDiskGb) /
                      Math.max(1, worker.configuration.minimumFreeDiskGb),
                  ),
                };
              }),
            ).servers;
      const possible = base
        .flatMap((worker) => {
          const spec = workers.find((candidate) => candidate.id === worker.id)!;
          const profile = profiles.find(
            (p) =>
              p.architecture === worker.architecture &&
              (!job.policy.profile || job.policy.profile === p.name) &&
              (!spec.dedicatedProfile || spec.dedicatedProfile === p.name) &&
              compatible(job.labels, p.name, p.architecture, instance) &&
              spec.capacity.images.some(
                (image) => image.verified && image.image === p.image,
              ),
          );
          if (!profile) return [];
          const demand = {
            cpu:
              spec.capacity.cpu <= 2 ? Math.min(profile.cpu, 1.5) : profile.cpu,
            memoryMb: profile.memoryMb,
            diskGb: profile.diskGb,
          };
          return fits(spec.capacity, spec.configuration, empty, demand)
            ? [{ spec, demand }]
            : [];
        })
        .sort(
          (a, b) =>
            Number(!!b.spec.dedicatedProfile) -
            Number(!!a.spec.dedicatedProfile),
        );
      if (!possible.length) {
        results.push({ id: job.id, worker: null, waitSeconds: null });
        queue.splice(queue.indexOf(job), 1);
        continue;
      }
      if (
        active.length >= settings.maximum ||
        active.filter((p) => p.repo === job.repo).length >= job.policy.maximum
      )
        continue;
      const selected = possible.find(({ spec, demand }) => {
        const reserved = active
          .filter((p) => p.worker === spec.id)
          .reduce(
            (sum, p) => ({
              cpu: sum.cpu + p.cpu,
              memoryMb: sum.memoryMb + p.memoryMb,
              diskGb: sum.diskGb + p.diskGb,
              count: sum.count + 1,
            }),
            empty,
          );
        return fits(spec.capacity, spec.configuration, reserved, demand);
      });
      if (!selected) continue;
      active.push({
        ...selected.demand,
        worker: selected.spec.id,
        repo: job.repo,
        end: now + job.duration,
      });
      results.push({
        id: job.id,
        worker: selected.spec.id,
        waitSeconds: (now - job.queued) / 1000,
      });
      served.add(job.repo);
      queue.splice(queue.indexOf(job), 1);
    }
    const next = Math.min(
      arrivals[cursor]?.queued ?? Infinity,
      ...active.map((p) => p.end),
    );
    if (!Number.isFinite(next)) {
      results.push(
        ...queue.map((job) => ({
          id: job.id,
          worker: null,
          waitSeconds: null,
        })),
      );
      break;
    }
    now = next;
  }
  const waits = results
    .flatMap((r) => (r.waitSeconds === null ? [] : [r.waitSeconds]))
    .sort((a, b) => a - b);
  return {
    jobs: results,
    unschedulable: results.length - waits.length,
    p50Seconds: waits.length
      ? waits[Math.floor((waits.length - 1) / 2)]!
      : null,
    p95Seconds:
      waits.length >= 20 ? waits[Math.ceil(waits.length * 0.95) - 1]! : null,
  };
}

const scenarioSchema = z.strictObject({
  strategy: z.enum(["priority", "least-loaded", "headroom"]).optional(),
  mode: z.enum(["single", "automatic", "repository"]).optional(),
  maximum: z.number().int().min(1).max(64).optional(),
  worker: z.uuid().nullable().optional(),
  cpu: z.number().positive().max(128).nullable().optional(),
  memoryMb: z.number().int().min(512).max(1048576).nullable().optional(),
  slots: z.number().int().min(1).max(16).nullable().optional(),
  extraWorker: z.boolean().optional(),
  dedicatedProfile: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,23}$/)
    .nullable()
    .optional(),
  hourlyRates: z
    .record(z.string().max(80), z.number().min(0).max(10000))
    .refine((r) => Object.keys(r).length <= 100)
    .default({}),
});

export function planningRoutes(
  db: DB,
  env: Environment,
  instance: string,
): express.Router {
  const router = express.Router();
  router.post("/planning/replay", async (req, res) => {
    const input = scenarioSchema.parse(req.body);
    if (
      !input.worker &&
      (input.cpu ||
        input.memoryMb ||
        input.slots ||
        input.extraWorker ||
        input.dedicatedProfile)
    )
      throw conflict("Select a worker before changing capacity");
    if (input.dedicatedProfile && !input.extraWorker)
      throw conflict(
        "Enable the additional worker to select its dedicated profile",
      );
    const [settings, fleet, profiles, history, costs] = await Promise.all([
      db.pool.query("SELECT value FROM system_settings WHERE key='scheduler'"),
      db.pool.query(
        "SELECT * FROM servers WHERE state IN ('active','standby') ORDER BY priority,id LIMIT 100",
      ),
      db.pool.query<Profile>(
        'SELECT name,architecture,image,cpu,memory_mb AS "memoryMb",disk_gb AS "diskGb" FROM runner_profiles WHERE approved ORDER BY name,id',
      ),
      db.pool
        .query(`SELECT j.id::text,j.repo_id::text AS repo,j.labels,j.metadata,r.policy,r.metadata AS repo_metadata,
        (${privateAdmission} AND ${runAfterRepositoryReview}) AS eligible,wr.branch,wr.event,wr.workflow_id,wr.head_repo_id::text,
        ${priorityLabel} AS priority
        FROM jobs j JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs wr ON wr.id=j.run_id
        WHERE j.status='completed' AND j.updated_at>=now()-interval '7 days' AND EXISTS(
          SELECT 1 FROM runner_instances ri WHERE ri.actual_job_id=j.id AND ri.github_id=j.runner_id)
        ORDER BY j.updated_at DESC,j.id DESC LIMIT 501`),
      db.pool
        .query(`SELECT s.id AS worker,s.name,r.name AS repository,p.name AS profile,
        (sum(extract(epoch FROM least(coalesce(ri.completed_at,ri.updated_at),now()) - greatest(ri.created_at,now()-interval '7 days')))/3600)::float8 AS hours
        FROM runner_instances ri JOIN repositories r ON r.id=ri.repo_id JOIN runner_profiles p ON p.id=ri.profile_id JOIN servers s ON s.id=ri.server_id
        WHERE coalesce(ri.completed_at,ri.updated_at)>now()-interval '7 days' AND coalesce(ri.completed_at,ri.updated_at)>ri.created_at
        GROUP BY s.id,s.name,r.name,p.name ORDER BY hours DESC LIMIT 500`),
    ]);
    const baseline = readSettings(settings.rows[0]?.value);
    const workers: Worker[] = fleet.rows.flatMap((row) => {
      const health = workerHealth(row, env.AGENT_OFFLINE_THRESHOLD_SECONDS);
      const cap = health.capabilities,
        cfg = serverConfigSchema.safeParse(row.configuration).data;
      if (!cap || !cfg) return [];
      return [
        {
          id: row.id,
          name: row.name,
          state: row.state,
          priority: row.priority,
          architecture: cap.architecture,
          load: 0,
          healthy:
            !health.issues.length &&
            (!row.agent_state?.scheduling ||
              row.agent_state.scheduling === "enabled"),
          capacity: cap,
          configuration: cfg,
        },
      ];
    });
    const selected = workers.find((w) => w.id === input.worker);
    if (input.worker && !selected)
      throw conflict("Select a worker with recorded capacity");
    const proposed = [...workers];
    if (selected) {
      const memoryMb = input.memoryMb ?? selected.capacity.memoryMb;
      const size = {
        ...selected,
        capacity: {
          ...selected.capacity,
          cpu: input.cpu ?? selected.capacity.cpu,
          memoryMb,
          availableMemoryMb: Math.max(
            0,
            memoryMb -
              (selected.capacity.memoryMb -
                selected.capacity.availableMemoryMb),
          ),
        },
        configuration: {
          ...selected.configuration,
          maximum: input.slots ?? selected.configuration.maximum,
        },
      };
      if (input.extraWorker)
        proposed.push({
          ...size,
          id: "scenario-clone",
          name: selected.name + " (additional)",
          dedicatedProfile: input.dedicatedProfile ?? undefined,
        });
      else proposed[proposed.indexOf(selected)] = size;
    }
    const jobs: Job[] = history.rows.slice(0, 500).flatMap((row) => {
      const policy = policySchema.safeParse(row.policy).data;
      const queued = Date.parse(row.metadata.queued_at),
        started = Date.parse(row.metadata.started_at),
        ended = Date.parse(row.metadata.completed_at);
      if (
        !policy ||
        !Array.isArray(row.labels) ||
        !row.labels.every((value: unknown) => typeof value === "string") ||
        !(queued <= started && started < ended)
      )
        return [];
      const priority =
        ({ low: 0, normal: 1, high: 2, critical: 3 } as Record<string, number>)[
          String(row.priority)
        ] ?? 1;
      return [
        {
          id: row.id,
          repo: row.repo,
          policy,
          labels: row.labels,
          queued,
          duration: ended - started,
          priority,
          eligible:
            row.eligible &&
            policy.trusted &&
            policy.enabled &&
            !policy.paused &&
            row.head_repo_id === row.repo &&
            policy.branches.includes(row.branch) &&
            policy.events.includes(row.event) &&
            desiredRouting(
              row.policy,
              row.eligible,
              row.workflow_id,
              row.repo_metadata,
            ) === "self-hosted",
        },
      ];
    });
    const current = replaySchedule(
      baseline,
      workers,
      profiles.rows,
      jobs,
      instance,
    );
    const proposal = replaySchedule(
      {
        ...baseline,
        mode: input.mode ?? baseline.mode,
        placementStrategy: input.strategy ?? baseline.placementStrategy,
        maximum: input.maximum ?? baseline.maximum,
      },
      proposed,
      profiles.rows,
      jobs,
      instance,
    );
    const changed = proposal.jobs.filter(
      (job) =>
        current.jobs.find((row) => row.id === job.id)?.worker !== job.worker,
    ).length;
    const estimate = (results: typeof current) => {
      const runs = new Map(jobs.map((job) => [job.id, job.duration / 3600000]));
      const billable = results.jobs.flatMap((job) =>
        !job.worker
          ? []
          : [
              {
                hours: runs.get(job.id)!,
                rate:
                  input.hourlyRates[job.worker] ??
                  (job.worker === "scenario-clone" && selected
                    ? input.hourlyRates[selected.id]
                    : undefined),
              },
            ],
      );
      return {
        estimatedCost: billable
          .filter((row) => row.rate !== undefined)
          .reduce((sum, row) => sum + row.hours * row.rate!, 0),
        unpricedHours: billable
          .filter((row) => row.rate === undefined)
          .reduce((sum, row) => sum + row.hours, 0),
      };
    };
    res.json({
      baseline: { ...current, ...estimate(current) },
      proposal: { ...proposal, ...estimate(proposal) },
      changed,
      matched: jobs.length,
      excluded: Math.min(500, history.rows.length) - jobs.length,
      truncated: history.rows.length > 500,
      workers: proposed.map(({ id, name }) => ({ id, name })),
      costs: costs.rows.map((row) => ({
        ...row,
        estimate:
          input.hourlyRates[row.worker] === undefined
            ? null
            : row.hours * input.hourlyRates[row.worker]!,
      })),
    });
  });
  return router;
}
