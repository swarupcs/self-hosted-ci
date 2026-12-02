import { privateRunAfterReview } from "./repository-policy.js";
import { createHash } from "node:crypto";
import express from "express";
import { SaxesParser } from "saxes";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import { policySchema } from "@self-hosted-ci/shared";
import { CacheCredentials } from "./cache-auth.js";
import type { Environment } from "./config.js";
import { HttpError, notFound } from "./errors.js";
import { sanitizeLog, stripLogControls } from "./failure-evidence.js";

type Case = {
  id: string;
  name: string;
  outcome: "passed" | "failed" | "skipped";
  seconds?: number;
};
const failXml = () =>
  new HttpError(400, "JUnit report is invalid or exceeds its limits");
export function junitCases(xml: string) {
  if (Buffer.byteLength(xml) > 350_000) throw failXml();
  const cases = new Map<string, Case>();
  const parser = new SaxesParser({ xmlns: false });
  const stack: string[] = [];
  const suites: string[] = [];
  let current: Case | undefined;
  parser.on("doctype", () => {
    throw failXml();
  });
  parser.on("error", () => {
    throw failXml();
  });
  parser.on("opentag", (tag) => {
    if (stack.length >= 24) throw failXml();
    if (!stack.length && !["testsuites", "testsuite"].includes(tag.name))
      throw failXml();
    stack.push(tag.name);
    if (tag.name === "testsuite") suites.push(tag.attributes.name ?? "");
    if (tag.name === "testcase") {
      if (current || !tag.attributes.name || cases.size >= 2500)
        throw failXml();
      const classname = tag.attributes.classname ?? suites.at(-1) ?? "";
      // Store names only. Captured output, properties, stack traces and failure
      // bodies can contain secrets and have no role in test identity.
      const name = sanitizeLog(
        [classname, tag.attributes.name].filter(Boolean).join(" · "),
      ).slice(0, 300);
      const id = createHash("sha256")
        .update(JSON.stringify([classname, tag.attributes.name]))
        .digest("hex");
      const seconds = Number(tag.attributes.time);
      current = {
        id,
        name,
        outcome: "passed",
        ...(Number.isFinite(seconds) && seconds >= 0 && seconds <= 604800
          ? { seconds }
          : {}),
      };
    }
    if (current && stack.at(-2) === "testcase") {
      if (tag.name === "failure" || tag.name === "error")
        current.outcome = "failed";
      if (tag.name === "skipped" && current.outcome !== "failed")
        current.outcome = "skipped";
    }
  });
  parser.on("closetag", (tag) => {
    if (tag.name === "testcase" && current) {
      const previous = cases.get(current.id);
      if (previous && previous.outcome !== current.outcome) {
        if (previous.outcome === "failed") current.outcome = "failed";
        else if (previous.outcome === "passed" && current.outcome === "skipped")
          current.outcome = "passed";
      }
      cases.set(current.id, current);
      current = undefined;
    }
    if (tag.name === "testsuite") suites.pop();
    stack.pop();
  });
  try {
    parser.write(xml).close();
  } catch {
    throw failXml();
  }
  return [...cases.values()];
}

const id = z.string().regex(/^[1-9]\d{0,17}$/);
const slug = z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/);
const common = { source: slug, key: slug };
const payload = z.discriminatedUnion("kind", [
  z.strictObject({
    ...common,
    kind: z.literal("junit"),
    xml: z.string().min(1).max(350000),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("log"),
    scope: z.literal("job").optional(),
    text: z.string().min(1).max(8000),
  }),
]);

type ObservationRun = {
  attempt: number;
  branch: string;
  event: string;
  name: string;
  eligible: boolean;
  policy: unknown;
};

function observationPolicy(run: ObservationRun) {
  const policy = policySchema.safeParse(run.policy).data;
  if (
    run.eligible &&
    policy?.trusted &&
    policy.enabled &&
    !policy.paused &&
    policy.branches.includes(run.branch) &&
    policy.events.some((event) => event === run.event)
  )
    return policy;
}

export function observationIngress(db: DB, env: Environment): express.Router {
  const router = express.Router();
  const repos = new Set(
    env.CI_OBSERVATION_REPOS?.split(",").filter(Boolean) ?? [],
  );
  const audience = env.API_URL
    ? new URL(env.API_URL).origin + "/api/v1/ci/observations"
    : null;
  const credentials = audience ? new CacheCredentials("", audience) : null;
  router.post("/api/v1/ci/observations", async (req, res) => {
    if (!credentials || !repos.size)
      throw new HttpError(503, "CI observations are disabled");
    const bearer = /^Bearer ([\w.-]{1,12000})$/i.exec(
      req.get("authorization") ?? "",
    );
    if (!bearer) throw new HttpError(401, "GitHub workflow identity required");
    const claims = await credentials.github(bearer[1]!);
    if (
      !claims.run_id ||
      !claims.run_attempt ||
      !repos.has(claims.repository_id)
    )
      throw new HttpError(403, "Repository is not enabled for CI observations");
    const input = payload.parse(req.body);
    const jobScoped = input.kind === "log" && input.scope === "job";
    if (jobScoped && !claims.check_run_id)
      throw new HttpError(
        403,
        "GitHub job identity is required for scoped observations",
      );
    try {
      await transaction(db, async (client) => {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1,12))",
          [claims.run_id],
        );
        const run = (
          await client.query<ObservationRun>(
            `SELECT wr.attempt,wr.branch,wr.event,r.name,(${privateRunAfterReview}) AS eligible,r.policy
            FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id
            WHERE wr.id=$1 AND wr.repo_id=$2 AND wr.head_repo_id=r.id
            FOR SHARE OF wr,r`,
            [claims.run_id, claims.repository_id],
          )
        ).rows[0];
        if (
          !run ||
          run.attempt !== Number(claims.run_attempt) ||
          claims.repository.split("/")[1]?.toLowerCase() !==
            run.name.toLowerCase() ||
          claims.ref !== "refs/heads/" + run.branch ||
          claims.event_name !== run.event ||
          !observationPolicy(run)
        )
          throw new HttpError(
            403,
            "Workflow run is not authorized for CI observations",
          );
        let jobId: string | undefined;
        if (jobScoped) {
          const jobs = await client.query<{ id: string }>(
            `SELECT id::text FROM jobs WHERE repo_id=$1 AND run_id=$2 AND attempt=$3
            AND metadata->>'execution_visibility'='private'
            AND metadata->>'check_run_id'=$4 LIMIT 2 FOR SHARE`,
            [
              claims.repository_id,
              claims.run_id,
              run.attempt,
              claims.check_run_id,
            ],
          );
          if (jobs.rows.length !== 1)
            throw new HttpError(
              409,
              "Waiting for the exact GitHub job identity",
            );
          jobId = jobs.rows[0]!.id;
        }
        // Colons are excluded from caller-supplied keys, so job streams have their own deduplication namespace.
        const key = jobId ? jobId + ":" + input.key : input.key;
        const previous = await client.query(
          "SELECT 1 FROM ci_observations WHERE run_id=$1 AND attempt=$2 AND kind=$3 AND source=$4 AND key=$5",
          [claims.run_id, run.attempt, input.kind, input.source, key],
        );
        if (previous.rowCount) return;
        const count = (
          await client.query(
            "SELECT count(*)::int AS count FROM ci_observations WHERE run_id=$1 AND attempt=$2 AND kind=$3",
            [claims.run_id, run.attempt, input.kind],
          )
        ).rows[0].count;
        if (count >= (input.kind === "junit" ? 12 : 160))
          throw new HttpError(429, "Workflow observation limit reached");
        const data =
          input.kind === "junit"
            ? { cases: junitCases(input.xml) }
            : {
                text: sanitizeLog(
                  stripLogControls(input.text).replace(
                    /^[ \t]*(?:::add-mask|##\[add-mask)\b[^\n]*/gim,
                    "[mask registered]",
                  ),
                ),
                ...(jobId
                  ? { job_id: jobId, check_run_id: claims.check_run_id }
                  : {}),
              };
        await client.query(
          "INSERT INTO ci_observations(run_id,attempt,kind,source,key,payload) VALUES($1,$2,$3,$4,$5,$6)",
          [
            claims.run_id,
            run.attempt,
            input.kind,
            input.source,
            key,
            JSON.stringify(data),
          ],
        );
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "Workflow observation could not be stored");
    }
    res.sendStatus(204);
  });
  return router;
}

export function observationViews(db: DB): express.Router {
  const router = express.Router();
  router.get("/jobs/:id/observations", async (req, res) => {
    const jobId = id.parse(req.params.id);
    const { attempt, after } = z
      .object({
        attempt: z.coerce.number().int().min(1).max(10_000),
        after: z
          .string()
          .regex(/^\d{1,18}$/)
          .default("0"),
      })
      .parse(req.query);
    const snapshot = (
      await db.pool.query<
        ObservationRun & {
          logs: {
            id: string;
            source: string;
            text: string;
            created_at: string;
          }[];
        }
      >(
        `SELECT j.attempt,wr.branch,wr.event,r.name,r.policy,true AS eligible,
          coalesce(l.logs,'[]'::json) AS logs
        FROM jobs j JOIN workflow_runs wr ON wr.id=j.run_id AND wr.repo_id=j.repo_id AND wr.attempt=j.attempt
        JOIN repositories r ON r.id=j.repo_id AND wr.head_repo_id=r.id
        LEFT JOIN LATERAL (
          SELECT json_agg(batch ORDER BY batch.id::bigint) AS logs FROM (
            SELECT o.id::text,o.source,o.payload->>'text' AS text,o.created_at
            FROM ci_observations o WHERE o.run_id=j.run_id AND o.attempt=j.attempt
              AND o.kind='log' AND o.payload->>'job_id'=j.id::text
              AND o.payload->>'check_run_id'=j.metadata->>'check_run_id' AND o.id>$3
            ORDER BY o.id LIMIT 25
          ) batch
        ) l ON true
        WHERE j.id=$1 AND j.attempt=$2 AND j.metadata->>'execution_visibility'='private'
          AND j.metadata ? 'check_run_id' AND ${privateRunAfterReview}`,
        [jobId, attempt, after],
      )
    ).rows[0];
    if (!snapshot || !observationPolicy(snapshot))
      throw notFound("Job observations are unavailable for this attempt");
    res.set("Cache-Control", "no-store").json({
      attempt,
      logs: snapshot.logs,
      cursor: snapshot.logs.at(-1)?.id ?? after,
    });
  });
  router.get("/runs/:id/observations", async (req, res) => {
    const runId = id.parse(req.params.id);
    const query = z
      .object({
        after: z
          .string()
          .regex(/^\d{1,18}$/)
          .default("0"),
        attempt: z.coerce.number().int().min(1).max(10_000).optional(),
      })
      .parse(req.query);
    const { attempt, commit, logs, reports } = await transaction(
      db,
      async (client) => {
        await client.query(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
        );
        const {
          rows: [run],
        } = await client.query<
          ObservationRun & {
            repo_id: string;
            workflow_id: string | null;
            commit: string | null;
          }
        >(
          `SELECT wr.attempt,wr.repo_id,wr.workflow_id,wr.metadata->>'head_sha' AS commit,
          wr.branch,wr.event,r.name,r.policy,true AS eligible
         FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id
         WHERE wr.id=$1 AND ${privateRunAfterReview}`,
          [runId],
        );
        const policy = run && observationPolicy(run);
        if (
          !policy ||
          !run ||
          (query.attempt !== undefined && query.attempt > run.attempt)
        )
          throw notFound("Run observations are unavailable for this attempt");
        const attempt = query.attempt ?? run.attempt;
        const logs = await client.query(
          "SELECT id,source,payload->>'text' AS text,created_at FROM ci_observations WHERE run_id=$1 AND attempt=$2 AND kind='log' AND NOT (payload ? 'job_id') AND id>$3 ORDER BY id LIMIT 25",
          [runId, attempt, query.after],
        );
        const reports = await client.query<{
          run_id: string;
          attempt: number;
          source: string;
          payload: { cases: Case[] };
        }>(
          `SELECT o.run_id,o.attempt,o.source,o.payload FROM ci_observations o
         JOIN workflow_runs wr ON wr.id=o.run_id JOIN repositories r ON r.id=wr.repo_id
         WHERE wr.repo_id=$1 AND wr.workflow_id IS NOT DISTINCT FROM $2::bigint
           AND ${privateRunAfterReview}
           AND wr.branch=ANY($6::text[]) AND wr.event=ANY($7::text[])
           AND (o.run_id=$3 OR ($4::text IS NOT NULL AND wr.metadata->>'head_sha'=$4)) AND o.kind='junit'
         ORDER BY (o.run_id=$3 AND o.attempt=$5) DESC,o.created_at DESC LIMIT 32`,
          [
            run.repo_id,
            run.workflow_id,
            runId,
            run.commit,
            attempt,
            policy.branches,
            policy.events,
          ],
        );
        return {
          attempt,
          commit: run.commit,
          logs: logs.rows,
          reports: reports.rows,
        };
      },
    );
    const candidates = new Map<string, Map<string, string>>();
    const reportsForAttempt = [];
    for (const report of reports) {
      const { cases } = report.payload;
      if (report.run_id === runId && report.attempt === attempt) {
        reportsForAttempt.push({
          source: report.source,
          total: cases.length,
          failed: cases.filter(({ outcome }) => outcome === "failed").length,
          skipped: cases.filter(({ outcome }) => outcome === "skipped").length,
          failures: cases
            .filter(({ outcome }) => outcome === "failed")
            .slice(0, 50),
        });
      }
      for (const test of cases) {
        const key = report.source + "/" + test.id;
        const attempts = candidates.get(key) ?? new Map<string, string>();
        const keyForAttempt = report.run_id + "/" + report.attempt;
        const prior = attempts.get(keyForAttempt);
        attempts.set(
          keyForAttempt,
          prior === "failed" || test.outcome === "failed"
            ? "failed"
            : prior === "passed" || test.outcome === "passed"
              ? "passed"
              : "skipped",
        );
        candidates.set(key, attempts);
      }
    }
    res.set("Cache-Control", "no-store").json({
      attempt,
      logs,
      cursor: logs.at(-1)?.id ?? query.after,
      reports: reportsForAttempt.map((report) => ({
        ...report,
        failures: report.failures.map((test) => {
          const observations = candidates.get(report.source + "/" + test.id);
          return {
            ...test,
            suspectedFlaky:
              !!commit &&
              [...(observations?.entries() ?? [])].some(
                ([key, outcome]) =>
                  key !== runId + "/" + attempt && outcome === "passed",
              ),
            observations: observations?.size ?? 1,
          };
        }),
      })),
    });
  });
  return router;
}
