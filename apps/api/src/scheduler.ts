import { QueuedWorkflowCompatibility } from "./queued-workflow-compatibility.js";
import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { DB } from "@self-hosted-ci/database";
import { transaction } from "@self-hosted-ci/database";
import {
  capabilitiesSchema,
  serverConfigSchema,
  policySchema,
  schedulerSettingsSchema,
  selectCandidates,
  compatible,
  fits,
  hostResourcesSchema,
  pendingSwitchStates,
  cancellableSwitchStates,
  type CandidateServer,
  type SchedulerSettings,
} from "@self-hosted-ci/shared";
import type { GitHub } from "@self-hosted-ci/engine/github/github.client";
import type { cipher } from "./crypto.js";
import {
  privateAdmission,
  repositorySecurityInvalidated,
  runAfterRepositoryReview,
} from "./repository-policy.js";
import { desiredRouting } from "./runner-routing.js";
import { switchPreview } from "./switching.js";
import { enqueue, audit } from "./queue.js";
import { conflict } from "./errors.js";
import { priorityScore, queueAge } from "./job-priority.js";
import {
  priorHostResources,
  resourceAdmission,
  resourcePolicy,
  resourcePolicyKey,
} from "./resource-policy.js";

type Row = Record<string, any>;
const pending = pendingSwitchStates.map((s) => `'${s}'`).join(",");

export function readSettings(value: unknown): SchedulerSettings {
  const parsed = schedulerSettingsSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  // Unknown or legacy keys never enable scheduling implicitly.
  const v = (value ?? {}) as Row;
  return schedulerSettingsSchema.parse({
    paused: true,
    mode: ["single", "automatic", "repository"].includes(v.mode)
      ? v.mode
      : "single",
    activeServerId:
      typeof v.activeServerId === "string" ? v.activeServerId : null,
    maximum: Number.isInteger(v.maximum)
      ? Math.min(64, Math.max(1, v.maximum))
      : 1,
  });
}

type WorkerReport = {
  heartbeat_at?: string | Date | null;
  credential_expires_at?: string | Date | null;
  capabilities?: unknown;
};

function freshHeartbeat(
  worker: WorkerReport | null | undefined,
  offlineSeconds: number,
  now = Date.now(),
) {
  return (
    !!worker?.heartbeat_at &&
    now - new Date(worker.heartbeat_at).getTime() < offlineSeconds * 1000
  );
}

export function workerHealth(worker: WorkerReport, offlineSeconds: number) {
  const now = Date.now();
  const report = capabilitiesSchema.safeParse(worker.capabilities);
  const issues: string[] = [];
  if (!freshHeartbeat(worker, offlineSeconds, now))
    issues.push("No recent heartbeat");
  if (!report.success) issues.push("No valid capability report");
  else {
    const recovery = report.data.runtimeStatus?.recovery;
    if (!report.data.verified || (recovery && recovery.phase !== "recovered"))
      issues.push("Runtime or security isolation verification failed");
  }
  if (
    !worker.credential_expires_at ||
    !(new Date(worker.credential_expires_at).getTime() > now)
  )
    issues.push("Agent credential is missing or expired");
  return { capabilities: report.data, issues };
}

export class Scheduler {
  readonly offlineSeconds: number;
  private readonly compatibility: QueuedWorkflowCompatibility;
  constructor(
    readonly db: DB,
    readonly github: GitHub,
    readonly crypt: ReturnType<typeof cipher>,
    options: { offlineSeconds?: number } = {},
  ) {
    this.offlineSeconds = options.offlineSeconds ?? 45;
    this.compatibility = new QueuedWorkflowCompatibility(github);
  }
  get instance() {
    return this.github.c?.instance?.name ?? "personal-ci";
  }
  fresh(s: Row | null | undefined) {
    return freshHeartbeat(s, this.offlineSeconds);
  }
  healthy(s: Row) {
    return workerHealth(s, this.offlineSeconds).issues.length === 0;
  }
  async tick() {
    // A session lock spans GitHub side effects and their durable checkpoints.
    const leader = await this.db.pool.connect();
    try {
      if (
        !(await leader.query("SELECT pg_try_advisory_lock(192734,2) AS leader"))
          .rows[0].leader
      )
        return;
      await this.db.pool.query(
        "INSERT INTO scheduler_state(key,value) VALUES('leader',$1) ON CONFLICT(key) DO UPDATE SET value=$1,updated_at=now()",
        [JSON.stringify({ pid: process.pid, at: Date.now() })],
      );
      await this.reconcile();
      await this.drainIdle();
      await this.switches();
      await this.schedule();
    } finally {
      await leader.query("SELECT pg_advisory_unlock(192734,2)").catch(() => {});
      leader.release();
    }
  }
  async decide(
    jobId: string | number,
    reason: string,
    unschedulable = false,
    serverId: string | null = null,
  ) {
    await this.db.pool.query(
      "INSERT INTO job_scheduling_decisions(job_id,reason,unschedulable,server_id) VALUES($1,$2,$3,$4) ON CONFLICT(job_id) DO UPDATE SET reason=$2,unschedulable=$3,server_id=$4,updated_at=now()",
      [jobId, reason, unschedulable, serverId],
    );
  }
  async schedule() {
    const settings = readSettings(
      (
        await this.db.pool.query(
          "SELECT value FROM system_settings WHERE key='scheduler'",
        )
      ).rows[0]?.value,
    );
    if (settings.paused) {
      await this.db.pool.query(
        "INSERT INTO job_scheduling_decisions(job_id,reason) SELECT id,'Global scheduling is paused' FROM jobs WHERE status='queued' ON CONFLICT(job_id) DO UPDATE SET reason=excluded.reason,unschedulable=false,server_id=NULL,updated_at=now()",
      );
      return;
    }
    const jobs = (
      await this.db.pool.query(
        `SELECT j.*,r.name AS repo_name,r.policy,r.metadata AS repo_metadata,(${privateAdmission} AND ${runAfterRepositoryReview}) AS eligible,wr.workflow_id,wr.branch,wr.event,wr.head_repo_id,wr.metadata AS run_metadata,f.retry_after,f.attempts AS failures FROM jobs j JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs wr ON wr.id=j.run_id LEFT JOIN registration_failures f ON f.job_id=j.id WHERE j.status='queued' AND j.attempt=wr.attempt AND NOT EXISTS(SELECT 1 FROM job_reservations x WHERE x.job_id=j.id) ORDER BY (${priorityScore}) DESC,r.last_served_at NULLS FIRST,(${queueAge}) DESC,j.id LIMIT 100`,
      )
    ).rows;
    if (!jobs.length) return;
    const servers = (
      await this.db.pool.query(
        "SELECT s.*,(SELECT count(*)::int FROM job_reservations x WHERE x.server_id=s.id) AS reserved FROM servers s WHERE state NOT IN ('revoked','decommissioned')",
      )
    ).rows;
    const profiles = (
      await this.db.pool.query("SELECT * FROM runner_profiles WHERE approved")
    ).rows;
    const candidates: CandidateServer[] = servers.map((s) => {
      const cfg = serverConfigSchema.safeParse(s.configuration);
      const cap = capabilitiesSchema.safeParse(s.capabilities).data;
      const limits = cfg.data;
      const load = s.reserved / (limits?.maximum ?? 1);
      return {
        id: s.id,
        name: s.name,
        state: s.state,
        priority: s.priority ?? 100,
        healthy:
          this.healthy(s) &&
          (!s.agent_state?.scheduling ||
            s.agent_state.scheduling === "enabled"),
        architecture: s.capabilities?.architecture ?? null,
        load,
        headroom:
          cap && limits
            ? Math.max(
                0,
                Math.min(
                  1 - load,
                  1 - cap.cpuPercent / 100,
                  (cap.availableMemoryMb - limits.reserveMemoryMb) /
                    cap.memoryMb,
                  (cap.diskGb - limits.minimumFreeDiskGb) /
                    limits.minimumFreeDiskGb,
                ),
              )
            : undefined,
      };
    });
    const served = new Set<string>();
    const workflowBudget = { remaining: 1 };
    const waitingRepos = new Set(jobs.map((j) => String(j.repo_id)));
    for (const job of jobs) {
      try {
        const parsed = policySchema.safeParse(job.policy);
        if (!parsed.success) {
          await this.decide(
            job.id,
            "Repository policy is invalid; review it in the dashboard",
            true,
          );
          continue;
        }
        const policy = parsed.data;
        const reason = !job.eligible
          ? (job.repo_metadata?.eligibility?.[0] ??
            "Repository is blocked by identity, visibility or eligibility policy")
          : !policy.trusted
            ? "Repository is not trusted"
            : !policy.enabled
              ? "CI is disabled for this repository"
              : desiredRouting(
                    policy,
                    job.eligible,
                    job.workflow_id,
                    job.repo_metadata,
                  ) === "github-hosted"
                ? "Routing policy selects GitHub-hosted execution"
                : policy.paused
                  ? "Repository scheduling is paused"
                  : !policy.branches.includes(job.branch)
                    ? `Branch ${job.branch} is not allowed by policy`
                    : !policy.events.includes(job.event)
                      ? `Event ${job.event} is not allowed by policy`
                      : String(job.head_repo_id) !== String(job.repo_id)
                        ? "Run originates from a fork and is never provisioned"
                        : job.failures != null &&
                            job.failures >= (policy.provisionRetries ?? 3)
                          ? "Automatic provisioning retries exhausted or blocked; review diagnostics before retrying"
                          : job.retry_after &&
                              new Date(job.retry_after).getTime() > Date.now()
                            ? "Waiting for registration retry backoff"
                            : null;
        if (reason) {
          await this.decide(job.id, reason, !policy.trusted || !job.eligible);
          continue;
        }
        const queuedAt =
          job.metadata?.queued_at ?? job.run_metadata?.created_at;
        const created = queuedAt ? new Date(queuedAt).getTime() : Date.now();
        if (Date.now() - created > settings.maxQueueAgeHours * 3600000) {
          await this.decide(
            job.id,
            `Queued longer than ${settings.maxQueueAgeHours} hours; not provisioning stale work`,
            true,
          );
          continue;
        }
        const labelled = profiles.filter(
          (p) =>
            (!policy.profile || p.name === policy.profile) &&
            compatible(job.labels, p.name, p.architecture, this.instance),
        );
        if (!labelled.length) {
          await this.decide(
            job.id,
            `No approved runner profile matches labels ${JSON.stringify(job.labels)}`,
            true,
          );
          continue;
        }
        if (
          served.has(String(job.repo_id)) &&
          waitingRepos.size > served.size
        ) {
          await this.decide(
            job.id,
            "Waiting for fair share; other repositories are served first",
          );
          continue;
        }
        const selection = selectCandidates(settings, policy, candidates);
        if (!selection.servers.length) {
          await this.decide(job.id, selection.reason ?? "No server available");
          continue;
        }
        const unsupported = await this.compatibility.check(job, workflowBudget);
        if (unsupported) {
          await this.decide(job.id, unsupported, true);
          continue;
        }
        let last =
          "No candidate server has an approved verified image for these labels";
        let scheduled = false;
        for (const candidate of selection.servers) {
          const server = servers.find((s) => s.id === candidate.id)!;
          const cap = capabilitiesSchema.parse(server.capabilities);
          const p = labelled.find(
            (p) =>
              p.architecture === cap.architecture &&
              cap.images.some((i) => i.verified && i.image === p.image),
          );
          if (!p) continue;
          if (Date.now() < this.github.blockedUntil) {
            last = "Waiting for GitHub API rate limit or connectivity recovery";
            break;
          }
          const outcome = await this.reserve(job, server, p);
          if (typeof outcome === "string") {
            last = `${server.name}: ${outcome}`;
            continue;
          }
          const timeout = Math.min(
            p.timeout_minutes,
            policy.timeoutMinutes ?? 360,
          );
          if (await this.register(job, server, cap, p, outcome, timeout)) {
            served.add(String(job.repo_id));
            const cfg = serverConfigSchema.safeParse(server.configuration).data;
            candidate.load += 1 / (cfg?.maximum ?? 1);
            if (candidate.headroom !== undefined)
              candidate.headroom = Math.max(
                0,
                Math.min(candidate.headroom, 1 - candidate.load),
              );
            await this.decide(
              job.id,
              `Runner provisioning on ${server.name}`,
              false,
              server.id,
            );
          } else
            await this.decide(
              job.id,
              "GitHub runner registration did not complete; review provisioning diagnostics",
            );
          scheduled = true;
          break;
        }
        if (!scheduled) await this.decide(job.id, last);
      } catch {
        // One job never blocks the rest of the queue; the reason is recorded for the dashboard.
        await this.decide(
          job.id,
          "Scheduling attempt failed; it will be retried",
        ).catch(() => {});
      }
    }
  }
  /** Transactionally reserves capacity. Returns the runner name or the reason it was refused. */
  async reserve(
    job: Row,
    server: Row,
    p: Row,
  ): Promise<
    { name: string; cpu: number; memoryMb: number; diskGb: number } | string
  > {
    return transaction(this.db, async (c) => {
      const latest = readSettings(
        (
          await c.query(
            "SELECT value FROM system_settings WHERE key='scheduler' FOR UPDATE",
          )
        ).rows[0].value,
      );
      const s = (
        await c.query("SELECT * FROM servers WHERE id=$1 FOR UPDATE", [
          server.id,
        ])
      ).rows[0];
      if (!s) return "Worker no longer exists";
      const current = (
        await c.query(
          `SELECT (${privateAdmission} AND ${runAfterRepositoryReview}) AS eligible,r.policy,r.metadata AS repo_metadata,wr.workflow_id,wr.branch,wr.event,
                  wr.head_repo_id,j.labels,j.repo_id,r.name AS repo_name,
                  j.metadata,wr.metadata AS run_metadata
             FROM jobs j JOIN repositories r ON r.id=j.repo_id
             JOIN workflow_runs wr ON wr.id=j.run_id
            WHERE j.id=$1 AND j.repo_id=$2 AND j.attempt=$3
              AND j.attempt=wr.attempt AND j.status='queued'
            FOR NO KEY UPDATE OF r FOR SHARE OF j,wr`,
          [job.id, job.repo_id, job.attempt],
        )
      ).rows[0];
      if (!current) return "GitHub job state changed before reservation";
      const unsupported = this.compatibility.known(current);
      if (unsupported) return unsupported;
      const policy = policySchema.safeParse(current.policy);
      if (
        !policy.success ||
        !current.eligible ||
        !policy.data.trusted ||
        !policy.data.enabled ||
        policy.data.paused ||
        desiredRouting(
          policy.data,
          current.eligible,
          current.workflow_id,
          current.repo_metadata,
        ) === "github-hosted" ||
        !policy.data.branches.includes(current.branch) ||
        !policy.data.events.includes(current.event) ||
        String(current.head_repo_id) !== String(job.repo_id)
      )
        return "Repository trust or runner routing changed before reservation";
      const retry = (
        await c.query(
          "SELECT attempts,retry_after FROM registration_failures WHERE job_id=$1",
          [job.id],
        )
      ).rows[0];
      if (
        retry &&
        (retry.attempts >= (policy.data.provisionRetries ?? 3) ||
          new Date(retry.retry_after).getTime() > Date.now())
      )
        return "Automatic provisioning retries are blocked or cooling down";
      if (latest.paused) return "Global scheduling was paused";
      const health = workerHealth(s, this.offlineSeconds);
      const cap = health.capabilities;
      if (!cap || health.issues.length)
        return "Worker runtime readiness changed before reservation";
      if (s.agent_state?.scheduling && s.agent_state.scheduling !== "enabled")
        return "Worker scheduling is paused or draining";
      if (
        cap.architecture !== p.architecture ||
        (policy.data.profile && policy.data.profile !== p.name) ||
        !compatible(current.labels, p.name, p.architecture, this.instance) ||
        !cap.images.some((image) => image.verified && image.image === p.image)
      )
        return "Worker image or architecture changed before reservation";
      if (!["active", "standby"].includes(s.state))
        return `Server is ${s.state}`;
      if (latest.mode === "single" && latest.activeServerId !== s.id) {
        const fallback =
          latest.failover.enabled && latest.failover.fallbackServerId === s.id;
        if (!fallback) return "Server is not the active execution server";
      }
      if (
        !selectCandidates(latest, policy.data, [
          {
            id: s.id,
            name: s.name,
            state: s.state,
            priority: s.priority,
            healthy: true,
            architecture: cap.architecture,
            load: 0,
          },
        ]).servers.length
      )
        return "Repository worker placement changed before reservation";
      const name = `personal-ci-${job.repo_id}-${this.instance}-${cap.architecture}-${randomBytes(6).toString("hex")}`;
      const request = {
        cpu: cap.cpu <= 2 ? Math.min(p.cpu, 1.5) : p.cpu,
        memoryMb: p.memory_mb,
        diskGb: p.disk_gb,
      };
      const global = Number(
        (await c.query("SELECT count(*) FROM job_reservations")).rows[0].count,
      );
      if (global >= latest.maximum) return "Global concurrency limit reached";
      const repoCount = Number(
        (
          await c.query(
            "SELECT count(*) FROM runner_instances WHERE repo_id=$1 AND state NOT IN ('destroyed','failed','orphaned')",
            [job.repo_id],
          )
        ).rows[0].count,
      );
      if (repoCount >= policy.data.maximum)
        return "Repository concurrency limit reached";
      const rows = (
        await c.query(
          "SELECT ri.* FROM runner_instances ri JOIN job_reservations jr ON jr.runner_name=ri.name WHERE ri.server_id=$1",
          [s.id],
        )
      ).rows;
      const used = {
        count: rows.length,
        cpu: rows.reduce((n, r) => n + r.cpu, 0),
        memoryMb: rows.reduce((n, r) => n + r.memory_mb, 0),
        diskGb: rows.reduce((n, r) => n + r.disk_gb, 0),
      };
      const configuration = serverConfigSchema.parse(s.configuration);
      if (!fits(cap, configuration, used, request))
        return cap.pressure
          ? "Resource pressure reported; scheduling suspended"
          : "Insufficient verified capacity or server concurrency limit reached";
      const setting = (
        await c.query("SELECT value FROM system_settings WHERE key=$1", [
          resourcePolicyKey(s.id),
        ])
      ).rows[0];
      if (setting) {
        const resource = resourcePolicy(setting.value);
        if (!resource) return "Worker resource policy is invalid";
        const now = Date.now();
        const current = hostResourcesSchema.safeParse(
          s.agent_state?.hostResources,
        ).data;
        const prior =
          resource.mode === "adaptive" &&
          current &&
          now - current.sampledAt <= 90_000
            ? await priorHostResources(c, s.id, current)
            : undefined;
        const denied = resourceAdmission({
          policy: resource,
          current,
          prior,
          now,
          used,
          request,
          availableMemoryMb: cap.availableMemoryMb,
          limit: Math.min(configuration.maximum, cap.cpu <= 2 ? 1 : 16),
        });
        if (denied) return denied;
      }
      await c.query(
        `INSERT INTO runner_instances(name,server_id,repo_id,job_id,profile_id,state,cpu,memory_mb,disk_gb,image_reference) VALUES($1,$2,$3,$4,$5,'registration_pending',$6,$7,$8,$9)`,
        [
          name,
          s.id,
          job.repo_id,
          job.id,
          p.id,
          request.cpu,
          request.memoryMb,
          request.diskGb,
          p.image,
        ],
      );
      await c.query("INSERT INTO job_reservations VALUES($1,$2,$3)", [
        job.id,
        name,
        s.id,
      ]);
      await c.query(
        "INSERT INTO runner_lifecycle_events(runner_name,state) VALUES($1,'reserved'),($1,'registration_pending')",
        [name],
      );
      await c.query(
        "UPDATE repositories SET last_served_at=now() WHERE id=$1",
        [job.repo_id],
      );
      return { name, ...request };
    });
  }
  async register(
    job: Row,
    server: Row,
    cap: ReturnType<typeof capabilitiesSchema.parse>,
    p: Row,
    r: { name: string; cpu: number; memoryMb: number; diskGb: number },
    timeoutMinutes: number,
  ) {
    const canRegister = (
      await this.db.pool.query(
        `SELECT 1 FROM runner_instances ri JOIN repositories r ON r.id=ri.repo_id
          WHERE ri.name=$1 AND ri.failure_reason IS NULL AND ${privateAdmission}
            AND r.policy->>'trusted'='true' AND r.policy->>'enabled'='true'`,
        [r.name],
      )
    ).rowCount;
    if (!canRegister) return false;
    let jit: { runner: { id: number }; encoded_jit_config: string };
    try {
      // The durable intent exists before GitHub is called. Recovery removes registrations by unique name.
      jit = await this.github.jit(
        job.repo_name,
        r.name,
        [
          "self-hosted",
          "linux",
          this.instance,
          p.name,
          cap.architecture === "amd64" ? "x64" : "arm64",
        ],
        Number(job.repo_id),
      );
    } catch (error) {
      const status =
        typeof error === "object" && error && "status" in error
          ? Number(error.status)
          : undefined;
      const rejected =
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429 &&
        Date.now() >= this.github.blockedUntil;
      if (!rejected) {
        // GitHub may have registered the runner before a network response was lost.
        // Leave the intent reserved for the stale-intent reconciliation path.
        return false;
      }
      await transaction(this.db, async (c) => {
        await this.recordFailure(
          c,
          job.id,
          "GitHub JIT registration rejected",
          false,
        );
        await c.query(
          "UPDATE runner_instances SET state='failed',failure_reason='GitHub JIT registration failed',updated_at=now() WHERE name=$1",
          [r.name],
        );
        await c.query("DELETE FROM job_reservations WHERE runner_name=$1", [
          r.name,
        ]);
        await c.query(
          "INSERT INTO runner_lifecycle_events(runner_name,state) VALUES($1,'failed')",
          [r.name],
        );
      });
      return false;
    }
    return transaction(this.db, async (c) => {
      const current = (
        await c.query(
          `SELECT (${privateAdmission} AND ${runAfterRepositoryReview}) AS eligible,r.policy,r.metadata,wr.workflow_id,
                 wr.branch,wr.event,(j.status='queued' AND j.attempt=wr.attempt AND wr.head_repo_id=r.id) AS permitted_job
           FROM repositories r JOIN jobs j ON j.repo_id=r.id JOIN workflow_runs wr ON wr.id=j.run_id
           WHERE j.id=$1 FOR SHARE OF r`,
          [job.id],
        )
      ).rows[0];
      const intent = (
        await c.query(
          "SELECT failure_reason FROM runner_instances WHERE name=$1 FOR UPDATE",
          [r.name],
        )
      ).rows[0];
      const policy = policySchema.safeParse(current?.policy);
      if (
        !intent ||
        intent.failure_reason ||
        !current?.eligible ||
        !current.permitted_job ||
        !policy.success ||
        !policy.data.trusted ||
        !policy.data.enabled ||
        policy.data.paused ||
        !policy.data.branches.includes(current.branch) ||
        !policy.data.events.includes(current.event) ||
        desiredRouting(
          policy.data,
          true,
          current.workflow_id,
          current.metadata,
        ) !== "self-hosted"
      ) {
        await c.query(
          "UPDATE runner_instances SET github_id=$2,state='cleanup_pending',failure_reason=coalesce(failure_reason,$3),updated_at=now() WHERE name=$1",
          [
            r.name,
            jit.runner.id,
            "Repository or job authorization changed during registration",
          ],
        );
        return false;
      }
      await c.query(
        "UPDATE runner_instances SET github_id=$2,state='command_pending',updated_at=now() WHERE name=$1",
        [r.name, jit.runner.id],
      );
      await c.query(
        "INSERT INTO runner_lifecycle_events(runner_name,state) VALUES($1,'registered'),($1,'command_pending')",
        [r.name],
      );
      await enqueue(
        c,
        this.crypt,
        server.id,
        server.generation,
        {
          type: "PROVISION_RUNNER",
          name: r.name,
          profile: p.name,
          cpu: r.cpu,
          memoryMb: r.memoryMb,
          diskGb: r.diskGb,
          low: cap.cpu <= 2,
          jit: jit.encoded_jit_config,
          timeoutMinutes,
          image: p.image,
        },
        r.name,
      );
      await audit(c, "scheduler", "runner.provision", r.name, {
        jobId: job.id,
        serverId: server.id,
      });
      return true;
    });
  }
  async reconcile() {
    await this.db.pool.query(
      `UPDATE runner_instances ri SET actual_job_id=j.id,state=CASE WHEN j.status='in_progress' THEN 'busy' ELSE ri.state END FROM jobs j WHERE j.runner_id=ri.github_id AND j.repo_id=ri.repo_id AND ri.state IN ('online','busy')`,
    );
    await this.db.pool.query(
      "DELETE FROM job_scheduling_decisions d USING jobs j WHERE j.id=d.job_id AND j.status!='queued'",
    );
    const rows = (
      await this.db.pool.query(
        `SELECT ri.*,r.name AS repo_name,j.status AS job_status,s.heartbeat_at,s.generation,s.state AS server_state FROM runner_instances ri JOIN repositories r ON r.id=ri.repo_id JOIN servers s ON s.id=ri.server_id LEFT JOIN jobs j ON j.id=ri.actual_job_id WHERE ri.state NOT IN ('destroyed','failed') ORDER BY ri.created_at LIMIT 100`,
      )
    ).rows;
    for (const r of rows) {
      if (r.state === "registration_pending") {
        // Only stale intents are abandoned; a fresh one may still be registering in this tick.
        if (Date.now() - new Date(r.updated_at).getTime() < 60000) continue;
        try {
          const remote = (
            await this.github.runners(r.repo_name, Number(r.repo_id))
          ).find((runner) => runner.name === r.name);
          if (remote)
            await this.github.remove(r.repo_name, remote.id, Number(r.repo_id));
        } catch {
          // Retain this reservation when GitHub removal cannot be confirmed.
          continue;
        }
        await transaction(this.db, async (c) => {
          await this.recordFailure(
            c,
            r.job_id,
            "Runner registration was interrupted",
          );
          await c.query(
            "UPDATE runner_instances SET state='failed',failure_reason='Registration interrupted',updated_at=now() WHERE name=$1",
            [r.name],
          );
          await c.query("DELETE FROM job_reservations WHERE runner_name=$1", [
            r.name,
          ]);
          await c.query(
            "INSERT INTO runner_lifecycle_events(runner_name,state) VALUES($1,'failed')",
            [r.name],
          );
        });
      } else if (r.state === "cleanup_pending") {
        // A locally confirmed cleanup can delete the known registration
        // directly. GitHub returns 404 when an ephemeral runner already left.
        try {
          if (r.github_id)
            await this.github.remove(
              r.repo_name,
              Number(r.github_id),
              Number(r.repo_id),
            );
          else {
            const remote = (
              await this.github.runners(r.repo_name, Number(r.repo_id))
            ).find((runner) => runner.name === r.name);
            if (remote)
              await this.github.remove(
                r.repo_name,
                remote.id,
                Number(r.repo_id),
              );
          }
        } catch {
          continue;
        }
        await transaction(this.db, async (c) => {
          if (!r.actual_job_id)
            await this.recordFailure(
              c,
              r.job_id,
              r.failure_reason || "Runner exited without an assigned job",
              !r.failure_reason,
            );
          await c.query(
            "UPDATE runner_instances SET state='destroyed',completed_at=coalesce(completed_at,now()),updated_at=now() WHERE name=$1",
            [r.name],
          );
          await c.query("DELETE FROM job_reservations WHERE runner_name=$1", [
            r.name,
          ]);
          await c.query(
            "INSERT INTO runner_lifecycle_events(runner_name,state) VALUES($1,'destroyed')",
            [r.name],
          );
        });
      } else if (r.state === "orphaned") {
        // Fenced by a forced cutover. Remove the registration when GitHub allows it and
        // terminate the container once the old worker reconnects at its new generation.
        const remote = (
          await this.github
            .runners(r.repo_name, Number(r.repo_id))
            .catch(() => [])
        ).find((x) => x.name === r.name);
        if (remote && !remote.busy)
          await this.github
            .remove(r.repo_name, remote.id, Number(r.repo_id))
            .catch(() => {});
        if (this.fresh(r))
          await transaction(this.db, async (c) => {
            await enqueue(
              c,
              this.crypt,
              r.server_id,
              r.generation,
              { type: "TERMINATE_MANAGED_RUNNER", name: r.name },
              r.name,
            );
            await c.query(
              "UPDATE runner_instances SET state='terminating',updated_at=now() WHERE name=$1 AND state='orphaned'",
              [r.name],
            );
            await c.query(
              "INSERT INTO runner_lifecycle_events(runner_name,state) VALUES($1,'terminating')",
              [r.name],
            );
          });
      } else {
        const expired = (
          await this.db.pool.query(
            "SELECT 1 FROM agent_commands WHERE runner_name=$1 AND type='PROVISION_RUNNER' AND expires_at<now() AND state IN ('pending','delivered')",
            [r.name],
          )
        ).rowCount;
        if (
          (r.job_status === "completed" ||
            expired ||
            r.failure_reason === repositorySecurityInvalidated) &&
          r.state !== "terminating"
        )
          await this.terminate(
            r.name,
            r.server_id,
            r.generation,
            r.failure_reason === repositorySecurityInvalidated
              ? r.failure_reason
              : undefined,
          );
      }
    }
    // Pending cleanup retries are safe and retain reservations until the agent confirms removal.
    await transaction(this.db, async (c) => {
      await c.query(
        "UPDATE agent_commands SET state='expired',payload='' WHERE expires_at<now() AND state IN ('pending','delivered') AND type!='TERMINATE_MANAGED_RUNNER'",
      );
      await c.query(
        "UPDATE agent_commands SET expires_at=now()+interval '5 minutes',attempts=0,state='pending' WHERE type='TERMINATE_MANAGED_RUNNER' AND expires_at<now() AND state IN ('pending','delivered')",
      );
    });
  }
  async terminate(
    name: string,
    serverId: string,
    generation: number,
    securityReason?: string,
  ) {
    await transaction(this.db, async (c) => {
      await enqueue(
        c,
        this.crypt,
        serverId,
        generation,
        { type: "TERMINATE_MANAGED_RUNNER", name },
        name,
      );
      await c.query(
        "UPDATE runner_instances SET state='terminating',updated_at=now() WHERE name=$1",
        [name],
      );
      if (securityReason)
        await audit(
          c,
          "scheduler",
          "runner.terminated-by-repository-policy",
          name,
          { reason: securityReason, serverId },
        );
      await c.query(
        "INSERT INTO runner_lifecycle_events(runner_name,state) VALUES($1,'terminating')",
        [name],
      );
    });
  }
  /**
   * Reconciles pending and idle runners on draining servers. Busy runners are never interrupted.
   * Runners are idle only when GitHub reports them online and not busy after a grace period.
   */
  async drainIdle() {
    const draining = (
      await this.db.pool.query("SELECT id FROM servers WHERE state='draining'")
    ).rows.map((r) => r.id);
    if (!draining.length) return;
    await transaction(this.db, async (c) => {
      const cancelled = await c.query(
        "UPDATE agent_commands SET state='expired',payload='' WHERE server_id=ANY($1) AND type='PROVISION_RUNNER' AND state='pending' AND attempts=0 RETURNING runner_name",
        [draining],
      );
      for (const row of cancelled.rows)
        await c.query(
          "UPDATE runner_instances SET state='cleanup_pending',failure_reason='Cancelled by drain before delivery',updated_at=now() WHERE name=$1 AND state='command_pending'",
          [row.runner_name],
        );
    });
    const idle = (
      await this.db.pool.query(
        "SELECT ri.*,r.name AS repo_name,s.generation FROM runner_instances ri JOIN repositories r ON r.id=ri.repo_id JOIN servers s ON s.id=ri.server_id WHERE ri.server_id=ANY($1) AND ri.state='online' AND ri.actual_job_id IS NULL AND ri.updated_at<now()-interval '2 minutes' LIMIT 10",
        [draining],
      )
    ).rows;
    for (const r of idle) {
      const remote = (
        await this.github.runners(r.repo_name, Number(r.repo_id))
      ).find((x) => x.name === r.name);
      if (remote?.busy) continue;
      await this.terminate(r.name, r.server_id, r.generation);
    }
  }
  async transition(
    c: PoolClient,
    op: Row,
    state: string,
    reason: string | null,
  ) {
    if (op.state === state && op.reason === reason) return op;
    const updated = (
      await c.query(
        "UPDATE server_switch_operations SET state=$2,reason=$3,updated_at=now(),history=history||jsonb_build_array(jsonb_build_object('state',$2::text,'reason',$3::text,'at',now())) WHERE id=$1 RETURNING *",
        [op.id, state, reason],
      )
    ).rows[0];
    if (op.state !== state)
      await audit(c, "scheduler", "server.switch." + state, op.id, { reason });
    return updated;
  }
  /** Advances the single pending switch operation through its durable state machine. */
  async switches() {
    for (let step = 0; step < 6; step++) {
      const changed = await transaction(this.db, async (c) => {
        const op = (
          await c.query(
            `SELECT * FROM server_switch_operations WHERE state IN (${pending}) FOR UPDATE`,
          )
        ).rows[0];
        if (!op) return false;
        const before = op.state;
        const next = await this.advance(c, op);
        return next.state !== before;
      });
      if (!changed) return;
    }
  }
  async advance(c: PoolClient, op: Row): Promise<Row> {
    const source = op.source_id
      ? (
          await c.query("SELECT * FROM servers WHERE id=$1 FOR UPDATE", [
            op.source_id,
          ])
        ).rows[0]
      : null;
    const target = (
      await c.query("SELECT * FROM servers WHERE id=$1 FOR UPDATE", [
        op.target_id,
      ])
    ).rows[0];
    const overdue = new Date(op.deadline).getTime() < Date.now();
    const counts = async () => {
      if (!source) return { active: 0, reserved: 0 };
      const row = (
        await c.query(
          "SELECT count(*) FILTER (WHERE ri.state='busy' OR (ri.state='online' AND ri.actual_job_id IS NOT NULL))::int AS active,(SELECT count(*)::int FROM job_reservations WHERE server_id=$1) AS reserved FROM runner_instances ri WHERE ri.server_id=$1",
          [source.id],
        )
      ).rows[0];
      return { active: row.active, reserved: row.reserved };
    };
    switch (op.state) {
      case "requested":
        return this.transition(c, op, "validating", null);
      case "validating": {
        const preview = await switchPreview(
          this.db,
          op.target_id,
          this.instance,
          this.offlineSeconds,
        );
        if (!preview.canActivate)
          return this.transition(
            c,
            op,
            "failed",
            "Target failed validation: " + preview.blockers.join("; "),
          );
        if (source && source.id !== target.id) {
          await c.query(
            "UPDATE servers SET state='draining' WHERE id=$1 AND state IN ('active','standby','paused')",
            [source.id],
          );
          await enqueue(c, this.crypt, source.id, source.generation, {
            type: "DRAIN",
          });
        }
        await c.query(
          "UPDATE server_switch_operations SET deadline=now()+drain_timeout_minutes*interval '1 minute' WHERE id=$1",
          [op.id],
        );
        return this.transition(
          c,
          op,
          "draining",
          source ? "Stopping new work on the source server" : null,
        );
      }
      case "draining":
      case "waiting_for_cleanup":
      case "blocked": {
        const { active, reserved } = await counts();
        if (active > 0) {
          const reason =
            `${active} running job(s) finishing on ${source!.name}` +
            (overdue ? "; drain timeout exceeded" : "");
          return this.transition(
            c,
            op,
            overdue ? "blocked" : "draining",
            reason,
          );
        }
        if (reserved > 0) {
          const reason = this.fresh(source)
            ? `Waiting for ${reserved} runner cleanup confirmation(s)`
            : `Source unreachable; ${reserved} runner cleanup(s) cannot be confirmed. Forced cutover requires explicit fencing`;
          return this.transition(
            c,
            op,
            overdue || !this.fresh(source) ? "blocked" : "waiting_for_cleanup",
            reason,
          );
        }
        return this.transition(c, op, "activating", null);
      }
      case "activating": {
        const ready =
          this.healthy(target) &&
          ["standby", "active", "draining"].includes(target.state);
        if (!ready)
          return this.transition(
            c,
            op,
            "blocked",
            "Target became unavailable before activation; retry or roll back",
          );
        await c.query(
          "SELECT value FROM system_settings WHERE key='scheduler' FOR UPDATE",
        );
        if (source && source.id !== target.id)
          await c.query(
            "UPDATE servers SET state='standby' WHERE id=$1 AND state='draining'",
            [source.id],
          );
        await c.query("UPDATE servers SET state='active' WHERE id=$1", [
          target.id,
        ]);
        await c.query(
          "UPDATE system_settings SET value=jsonb_set(value,'{activeServerId}',to_jsonb($1::text)) WHERE key='scheduler'",
          [target.id],
        );
        await enqueue(c, this.crypt, target.id, target.generation, {
          type: "RESUME",
        });
        if (
          source &&
          source.id !== target.id &&
          !["revoked", "decommissioned", "maintenance"].includes(source.state)
        )
          await enqueue(c, this.crypt, source.id, source.generation, {
            type: "RESUME",
          });
        return this.transition(
          c,
          op,
          "completed",
          op.forced ? "Completed by fenced forced cutover" : null,
        );
      }
      default:
        return op;
    }
  }
  private async recordFailure(
    c: PoolClient,
    jobId: string,
    error: string,
    retryable = true,
  ) {
    const saved = await c.query(
      `INSERT INTO registration_failures(job_id,attempts,retry_after,last_error)
          SELECT id,CASE WHEN $3::boolean THEN 1 ELSE 3 END,now()+interval '1 minute'+random()*interval '15 seconds',$2
          FROM jobs WHERE id=$1 AND status='queued'
          ON CONFLICT(job_id) DO UPDATE SET attempts=CASE WHEN $3 THEN registration_failures.attempts+1 ELSE 3 END,
          last_error=$2,retry_after=now()+(least(600,power(2,least(registration_failures.attempts,8))*60)+random()*15)*interval '1 second'
          RETURNING attempts,retry_after`,
      [jobId, error, retryable],
    );
    if (saved.rowCount)
      await audit(c, "scheduler", "job.provisioning_retry", jobId, {
        retryable,
        attempts: saved.rows[0].attempts,
        retryAfter: saved.rows[0].retry_after,
      });
  }
  async preview(targetId: string) {
    return switchPreview(this.db, targetId, this.instance, this.offlineSeconds);
  }
  async requestSwitch(
    targetId: string,
    acceptIncompatibleJobs = false,
    actor = "administrator",
    drainTimeoutMinutes = 30,
  ) {
    const preview = await this.preview(targetId);
    if (!preview.canActivate)
      throw conflict("Target is not ready: " + preview.blockers.join("; "));
    if (
      (preview.incompatibleJobs.length || preview.truncated) &&
      !acceptIncompatibleJobs
    )
      throw conflict(
        "Review incompatible queued jobs and explicitly accept them before switching",
      );
    return transaction(this.db, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(192734,2)");
      const cfg = readSettings(
        (
          await c.query(
            "SELECT value FROM system_settings WHERE key='scheduler' FOR UPDATE",
          )
        ).rows[0].value,
      );
      if (cfg.activeServerId === targetId)
        throw conflict("Server already active");
      if (
        (
          await c.query(
            `SELECT 1 FROM server_switch_operations WHERE state IN (${pending})`,
          )
        ).rowCount
      )
        throw conflict("Another server switch is in progress");
      const id = randomUUID();
      await c.query(
        "INSERT INTO server_switch_operations(id,source_id,target_id,state,deadline,previous_policy,drain_timeout_minutes,history) VALUES($1,$2,$3,'requested',now()+$5::int*interval '1 minute',$4,$5,jsonb_build_array(jsonb_build_object('state','requested','at',now())))",
        [
          id,
          cfg.activeServerId,
          targetId,
          JSON.stringify(cfg),
          drainTimeoutMinutes,
        ],
      );
      await audit(c, actor, "server.switch.requested", id, {
        targetId,
        source: cfg.activeServerId,
      });
      return { id };
    });
  }
  async cancelSwitch(id: string, actor: string) {
    return transaction(this.db, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(192734,2)");
      const op = (
        await c.query(
          "SELECT * FROM server_switch_operations WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (
        !op ||
        !(cancellableSwitchStates as readonly string[]).includes(op.state)
      )
        throw conflict(
          "Switch cannot be cancelled after activation has started",
        );
      await this.restoreSource(c, op);
      await this.transition(c, op, "cancelled", "Cancelled by administrator");
      await audit(c, actor, "server.switch.cancelled", op.id);
    });
  }
  async restoreSource(c: PoolClient, op: Row) {
    if (!op.source_id) return;
    const previous = op.previous_policy
      ? readSettings(op.previous_policy)
      : null;
    const source = (
      await c.query(
        "UPDATE servers SET state=$2 WHERE id=$1 AND state='draining' RETURNING *",
        [
          op.source_id,
          previous?.activeServerId === op.source_id ? "active" : "standby",
        ],
      )
    ).rows[0];
    if (source)
      await enqueue(c, this.crypt, source.id, source.generation, {
        type: "RESUME",
      });
  }
  async retrySwitch(id: string, actor: string) {
    return transaction(this.db, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(192734,2)");
      const op = (
        await c.query(
          "SELECT * FROM server_switch_operations WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!op || !["failed", "blocked"].includes(op.state))
        throw conflict("Only failed or blocked switches can be retried");
      if (
        (
          await c.query(
            `SELECT 1 FROM server_switch_operations WHERE id!=$1 AND state IN (${pending})`,
            [id],
          )
        ).rowCount
      )
        throw conflict("Another server switch is in progress");
      await c.query(
        "UPDATE server_switch_operations SET attempts=attempts+1,deadline=now()+drain_timeout_minutes*interval '1 minute' WHERE id=$1",
        [id],
      );
      // Blocked switches keep their drain progress; failed ones revalidate from scratch.
      await this.transition(
        c,
        op,
        op.state === "failed" ? "validating" : "draining",
        "Retried by administrator",
      );
      await audit(c, actor, "server.switch.retried", id);
    });
  }
  /**
   * Before activation, restores the verified previous scheduling policy. After completion,
   * starts a new drained switch back to the previous server.
   */
  async rollbackSwitch(id: string, actor: string) {
    const op = (
      await this.db.pool.query(
        "SELECT * FROM server_switch_operations WHERE id=$1",
        [id],
      )
    ).rows[0];
    if (!op) throw conflict("Unknown switch");
    if (op.state === "completed") {
      if (!op.source_id) throw conflict("No previous server to roll back to");
      const result = await this.requestSwitch(
        op.source_id,
        true,
        actor,
        op.drain_timeout_minutes,
      );
      await transaction(this.db, (c) =>
        audit(c, actor, "server.switch.rollback", id, { switchId: result.id }),
      );
      return result;
    }
    return transaction(this.db, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(192734,2)");
      const locked = (
        await c.query(
          "SELECT * FROM server_switch_operations WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (![...cancellableSwitchStates, "failed"].includes(locked.state))
        throw conflict(
          "Rollback is unavailable while activation is in progress",
        );
      const previous = locked.previous_policy
        ? readSettings(locked.previous_policy)
        : null;
      await c.query(
        "SELECT value FROM system_settings WHERE key='scheduler' FOR UPDATE",
      );
      if (previous)
        await c.query(
          "UPDATE system_settings SET value=jsonb_set(value,'{activeServerId}',to_jsonb($1::text)) WHERE key='scheduler'",
          [previous.activeServerId],
        );
      await this.restoreSource(c, locked);
      await this.transition(
        c,
        locked,
        "rolled_back",
        "Previous scheduling policy restored",
      );
      await audit(c, actor, "server.switch.rollback", id);
      return { id };
    });
  }
  /**
   * Exceptional cutover when the source cannot confirm cleanup. The source is fenced by a new
   * generation and maintenance state; its runners become orphaned and stay tracked until the
   * old worker reconnects or GitHub releases the registrations. Running jobs are not migrated.
   */
  async forceSwitch(id: string, actor: string, evidence: string) {
    return transaction(this.db, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(192734,2)");
      const op = (
        await c.query(
          "SELECT * FROM server_switch_operations WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (
        !op ||
        !["draining", "waiting_for_cleanup", "blocked"].includes(op.state)
      )
        throw conflict(
          "Forced cutover is only available while draining is blocked",
        );
      let fencing: Row = {
        actor,
        evidence,
        at: new Date().toISOString(),
        orphanedRunners: [],
      };
      if (op.source_id) {
        const source = (
          await c.query(
            "UPDATE servers SET generation=generation+1,state='maintenance' WHERE id=$1 RETURNING generation",
            [op.source_id],
          )
        ).rows[0];
        const orphaned = (
          await c.query(
            "UPDATE runner_instances SET state='orphaned',failure_reason='Fenced by forced cutover',updated_at=now() WHERE server_id=$1 AND state NOT IN ('destroyed','failed') RETURNING name",
            [op.source_id],
          )
        ).rows.map((r) => r.name);
        await c.query("DELETE FROM job_reservations WHERE server_id=$1", [
          op.source_id,
        ]);
        await c.query(
          "UPDATE agent_commands SET state='expired',payload='' WHERE server_id=$1 AND state IN ('pending','delivered')",
          [op.source_id],
        );
        for (const name of orphaned)
          await c.query(
            "INSERT INTO runner_lifecycle_events(runner_name,state) VALUES($1,'orphaned')",
            [name],
          );
        fencing = {
          ...fencing,
          generation: source.generation,
          orphanedRunners: orphaned,
        };
      }
      await c.query(
        "UPDATE server_switch_operations SET forced=true,fencing_evidence=$2 WHERE id=$1",
        [id, JSON.stringify(fencing)],
      );
      await this.transition(
        c,
        op,
        "activating",
        "Forced cutover authorized; source fenced",
      );
      await audit(c, actor, "server.switch.forced", id, fencing);
      return { id, fencing };
    });
  }
}
