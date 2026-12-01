"use client";
import { RunComparison, SavedRunButton } from "./run-investigation";
import Link from "next/link";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { download, request } from "../../lib/api";
import {
  Badge,
  Confirm,
  Editor,
  Empty,
  Failure,
  KeyValues,
  Loading,
  MoreActions,
  Tabs,
  duration,
  timeAgo,
} from "../ui";

import { explainWait, JobWaiting } from "../job-waiting";
import { CiObservations } from "./ci-observations";
import { TestShards } from "./test-shards";
import { RegressionReport, ReleaseVerification } from "./github-insights";
import { JobIntelligence } from "./failures";
import { JobLogPreview } from "./job-log-preview";
import { BuildProvenance } from "./provenance";
import { RepositoryRouting } from "./repositories";

function useOperations(target: string) {
  return useQuery({
    queryKey: ["github-operations", target],
    queryFn: () =>
      request(`github/operations?target=${encodeURIComponent(target)}`),
    refetchInterval: 5000,
  });
}
/** Requested GitHub operations show their real state: pending until GitHub reports the result. */
export function OperationStates({ target }: { target: string }) {
  const q = useOperations(target);
  if (!q.data?.items?.length) return null;
  return (
    <ul className="list operations" aria-label="Requested GitHub operations">
      {q.data.items.slice(0, 5).map((o: any) => (
        <li key={o.id}>
          <code>{o.kind}</code> <Badge value={o.state} />{" "}
          <span className="muted">{timeAgo(o.created_at)}</span>{" "}
          {o.error && <span className="muted">{o.error}</span>}
        </li>
      ))}
    </ul>
  );
}
function PermissionNotice({ operation }: { operation: string }) {
  const q = useQuery({
    queryKey: ["github-permissions"],
    queryFn: () => request("github/permissions"),
    staleTime: 60000,
  });
  const gap = q.data?.missing?.find((m: any) => m.operation === operation);
  return gap ? (
    <p className="notice">
      Requires GitHub App permission {gap.permission}:{gap.level}.
    </p>
  ) : null;
}
export function WorkflowActions({
  row,
  prominent,
}: {
  row: any;
  prominent?: boolean;
}) {
  return (
    <div className="actions">
      <Editor
        title="Dispatch workflow"
        label="Run workflow"
        primary={prominent}
        description="Only workflows with a workflow_dispatch trigger accept dispatch. Inputs must match the workflow definition."
        initial={{ ref: "main", inputs: {} }}
        submit={(v) => request(`workflows/${row.id}/dispatch`, "POST", v)}
      />
      <MoreActions>
        {row.state === "active" ? (
          <Confirm
            label="Disable workflow"
            danger
            detail="Disable this workflow on GitHub. Scheduled and push triggers stop until it is enabled again."
            run={() =>
              request(`workflows/${row.id}/state`, "POST", { enabled: false })
            }
          />
        ) : (
          <Confirm
            label="Enable workflow"
            detail="Enable this workflow on GitHub."
            run={() =>
              request(`workflows/${row.id}/state`, "POST", { enabled: true })
            }
          />
        )}
      </MoreActions>
      <Link href={`/workflows/${row.id}`}>Details</Link>
    </div>
  );
}
export function WorkflowDetail({ id }: { id: string }) {
  const q = useQuery({
    queryKey: ["entity", "workflows", id],
    queryFn: () => request(`entities/workflows/${id}`),
  });
  const inspection = useQuery({
    queryKey: ["compatibility", id],
    queryFn: () => request(`workflows/${id}/compatibility`),
    enabled: false,
  });
  if (q.isLoading) return <Loading />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const w = q.data.record;
  const history = q.data.related ?? [];
  return (
    <>
      <p>
        <Link href="/workflows">← All workflows</Link>
      </p>
      <div className="page-subheading">
        <h2>{w.name}</h2>
        <p>
          <Badge value={w.state} /> <code>{w.path}</code>
        </p>
      </div>
      <WorkflowActions row={w} prominent />
      <PermissionNotice operation="dispatch" />
      <OperationStates target={String(id)} />
      <Tabs
        tabs={[
          [
            "Runs",
            history.length ? (
              <ul className="list" key="r">
                {history.map((r: any) => (
                  <li key={r.id}>
                    <Link href={`/runs/${r.id}`}>#{r.id}</Link>{" "}
                    <Badge value={r.conclusion ?? r.status} />{" "}
                    <span className="muted">
                      {r.branch} · {r.event} · {timeAgo(r.updated_at)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty key="r" title="No synchronized runs" />
            ),
          ],
          [
            "Runner routing",
            <RepositoryRouting
              key="routing"
              id={String(w.repo_id)}
              workflowId={id}
            />,
          ],
          [
            "Compatibility",
            <section key="c">
              <button onClick={() => void inspection.refetch()}>
                Inspect workflow file
              </button>
              {inspection.error && <Failure error={inspection.error} />}
              {inspection.data && (
                <>
                  <p className="muted">
                    Triggers: {inspection.data.triggers.join(", ") || "none"}
                  </p>
                  {inspection.data.warnings.map((x: string) => (
                    <p className="notice" key={x}>
                      {x}
                    </p>
                  ))}
                  <ul className="list">
                    {inspection.data.jobs.map((j: any) => (
                      <li key={j.name}>
                        <strong>{j.name}</strong> <Badge value={j.status} />{" "}
                        <code>{JSON.stringify(j.labels)}</code>
                        {j.reasons.length > 0 && (
                          <ul>
                            {j.reasons.map((x: string) => (
                              <li key={x}>{x}</li>
                            ))}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>,
          ],
        ]}
      />
    </>
  );
}
export function RunActions({
  row,
  prominent,
}: {
  row: any;
  prominent?: boolean;
}) {
  const running = [
    "queued",
    "in_progress",
    "waiting",
    "requested",
    "pending",
  ].includes(row.status);
  const rerun = (
    <Confirm
      label="Rerun all jobs"
      primary={prominent && row.conclusion !== "failure"}
      detail="Ask GitHub to rerun every job in this run."
      run={() => request(`runs/${row.id}/action`, "POST", { action: "rerun" })}
    />
  );
  return (
    <div className="actions">
      {!prominent && <Link href={`/runs/${row.id}`}>View run</Link>}
      {running ? (
        <MoreActions>
          <Confirm
            label="Cancel run"
            danger
            detail="Ask GitHub to cancel this run. The run shows as cancelled only after GitHub reports it."
            run={() =>
              request(`runs/${row.id}/action`, "POST", { action: "cancel" })
            }
          />
        </MoreActions>
      ) : row.conclusion === "failure" ? (
        <>
          <Confirm
            label="Rerun failed jobs"
            primary={prominent}
            detail="Ask GitHub to rerun only the failed jobs."
            run={() =>
              request(`runs/${row.id}/action`, "POST", {
                action: "rerun-failed",
              })
            }
          />
          <MoreActions>{rerun}</MoreActions>
        </>
      ) : (
        rerun
      )}
    </div>
  );
}
export function RunDetail({ id }: { id: string }) {
  const q = useQuery({
    queryKey: ["entity", "runs", id],
    queryFn: () => request(`entities/runs/${id}`),
    refetchInterval: 10000,
  });
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const artifacts = useQuery({
    queryKey: ["artifacts", id],
    queryFn: () => request(`runs/${id}/artifacts`),
    enabled: artifactsOpen,
  });
  if (q.isLoading) return <Loading />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const r = q.data.record,
    m = r.metadata ?? {};
  const list = q.data.related ?? [];
  return (
    <>
      <p>
        <Link href="/runs">← All runs</Link>
      </p>
      <div className="page-subheading">
        <h2>
          {m.name ?? "Run"} #{r.id}
        </h2>
        <p>
          <Badge value={r.conclusion ?? r.status} />{" "}
          <span className="muted">
            {r.branch} · {r.event} · attempt {r.attempt}
          </span>{" "}
          {m.html_url && (
            <a href={m.html_url} target="_blank" rel="noreferrer">
              Open on GitHub
            </a>
          )}
        </p>
      </div>
      <div className="actions">
        <RunActions row={r} prominent />
        {r.investigation_available && <SavedRunButton id={id} />}
      </div>
      <OperationStates target={String(id)} />
      {m.head_sha && <AffectedProjects id={id} />}
      <CiObservations
        key={`${id}-${r.attempt}`}
        id={id}
        attempt={r.attempt}
        active={r.status !== "completed"}
      />
      <Tabs
        tabs={[
          [
            "Jobs",
            list.length ? (
              <ul className="list" key="j">
                {list.map((j: any) => (
                  <li key={j.id}>
                    <Link href={`/jobs/${j.id}`}>{j.name ?? j.id}</Link>{" "}
                    <Badge value={j.conclusion ?? j.status} />{" "}
                    {j.active_step && (
                      <span className="muted">Running {j.active_step} </span>
                    )}
                    {j.server_name && (
                      <span className="muted">on {j.server_name}</span>
                    )}{" "}
                    {j.waiting_reason && (
                      <span className="muted">Waiting: {j.waiting_reason}</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <Empty key="j" title="No jobs synchronized" />
            ),
          ],
          ["Regression report", <RegressionReport id={id} />],
          ...(r.investigation_available
            ? [
                [
                  "Compare runs",
                  <RunComparison
                    key={id + ":" + r.attempt}
                    id={id}
                    attempt={r.attempt}
                  />,
                ] as [string, React.ReactNode],
              ]
            : []),
          ["Test shards", <TestShards id={id} />],
          ["Release verification", <ReleaseVerification id={id} />],
          [
            "Attempts",
            <ul className="list" key="a">
              {q.data.history.map((a: any) => (
                <li key={a.attempt}>
                  Attempt {a.attempt} <Badge value={a.conclusion ?? a.status} />{" "}
                  <span className="muted">{timeAgo(a.updated_at)}</span>
                </li>
              ))}
            </ul>,
          ],
          [
            "Logs and artifacts",
            <section key="l">
              <p className="muted">
                GitHub provides complete logs after jobs finish. Downloads use
                short-lived GitHub links.
              </p>
              <button
                onClick={() =>
                  download(`runs/${id}/logs`).catch((e) =>
                    toast.error(e.message),
                  )
                }
              >
                Download run logs
              </button>
              <button onClick={() => setArtifactsOpen(true)}>
                List artifacts
              </button>
              {artifacts.error && <Failure error={artifacts.error} />}
              {artifacts.data &&
                (artifacts.data.items.length ? (
                  <ul className="list">
                    {artifacts.data.items.map((a: any) => (
                      <li key={a.id}>
                        {a.name}{" "}
                        <span className="muted">
                          {(a.sizeInBytes / 1048576).toFixed(1)} MB
                        </span>{" "}
                        {a.expired ? (
                          <Badge value="expired" />
                        ) : (
                          <button
                            onClick={() =>
                              download(
                                `runs/${id}/artifacts/${a.id}/download`,
                              ).catch((e) => toast.error(e.message))
                            }
                          >
                            Download
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">No artifacts.</p>
                ))}
            </section>,
          ],
        ]}
      />
    </>
  );
}
export const queueStages: Record<string, string> = {
  webhook: "Webhook delivery",
  discovery: "Job discovery",
  scheduler: "Scheduling",
  registration: "JIT registration",
  commandDelivery: "Command delivery",
  containerCreation: "Container creation",
  provisioning: "Runner provisioning",
  githubAssignment: "GitHub assignment",
  queueToStart: "Queue to start",
  cleanup: "Cleanup",
};

export function queueDuration(seconds: number | null) {
  return seconds !== null && seconds < 1
    ? `${Math.round(seconds * 1000)} ms`
    : duration(seconds);
}

export function JobDetail({ id }: { id: string }) {
  const q = useQuery({
    queryKey: ["entity", "jobs", id],
    queryFn: () => request(`entities/jobs/${id}`),
    refetchInterval: 10000,
  });
  const timing = useQuery({
    queryKey: ["job-timing", id],
    queryFn: () =>
      request<{
        stage: string;
        reason: string | null;
        times: Record<string, string | null>;
        seconds: Record<string, number | null>;
      }>(`jobs/${id}/timing`),
    refetchInterval: 5000,
  });
  if (q.isLoading) return <Loading />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const j = q.data.record,
    m = j.metadata ?? {},
    row = q.data.related?.[0];
  const waitingReason = timing.data?.reason ?? row?.waiting_reason;
  const hasNextStep =
    !!waitingReason && !!explainWait(waitingReason, j.repo_id).next;
  const retry = (
    <Confirm
      label="Retry provisioning"
      primary={!hasNextStep}
      detail="Reset bounded infrastructure retries after previous reservations are fully reconciled."
      run={() => request(`jobs/${id}/retry-provision`, "POST", {})}
    />
  );
  const started = m.started_at ? new Date(m.started_at).getTime() : null,
    completed = m.completed_at ? new Date(m.completed_at).getTime() : null;
  return (
    <>
      <p>
        <Link href="/jobs">← All jobs</Link>
      </p>
      <div className="page-subheading">
        <h2>{m.name ?? `Job ${j.id}`}</h2>
        <p>
          <Badge value={j.conclusion ?? j.status} />{" "}
          {m.html_url && (
            <a href={m.html_url} target="_blank" rel="noreferrer">
              Open on GitHub
            </a>
          )}
        </p>
      </div>
      <div className="actions">
        {j.status === "completed" && (
          <Confirm
            label="Rerun job"
            primary
            detail="Ask GitHub to rerun this job."
            run={() => request(`jobs/${id}/rerun`, "POST", {})}
          />
        )}
        {j.status === "completed" && (
          <MoreActions>
            <button
              onClick={() =>
                download(`jobs/${id}/logs`).catch((e) => toast.error(e.message))
              }
            >
              Download job log
            </button>
          </MoreActions>
        )}
        {j.status === "queued" &&
          (hasNextStep ? <MoreActions>{retry}</MoreActions> : retry)}
        <Link href={`/runs/${j.run_id}`}>Workflow run</Link>
        <Link href={`/incidents/${id}`}>Incident timeline</Link>
      </div>
      <OperationStates target={String(j.run_id)} />
      {j.status === "queued" && waitingReason && (
        <section className="panel" aria-label="Why this job is waiting">
          <h3>Why this job is waiting</h3>
          <JobWaiting
            reason={waitingReason}
            repositoryId={j.repo_id}
            technical
            primary
          />
        </section>
      )}
      <KeyValues
        entries={[
          ["Labels", <code key="l">{JSON.stringify(j.labels)}</code>],
          ["Assigned server", row?.server_name],
          [
            "Runner",
            row?.runner_name ? (
              <Link
                key="r"
                href={`/runners/${encodeURIComponent(row.runner_name)}`}
              >
                {row.runner_name}
              </Link>
            ) : null,
          ],
          [
            "Started",
            m.started_at ? new Date(m.started_at).toLocaleString() : null,
          ],
          [
            "Duration",
            started && completed
              ? duration((completed - started) / 1000)
              : null,
          ],
          ["Attempt", j.attempt],
        ]}
      />
      {timing.data && (
        <section className="panel" aria-label="Job timing">
          <h3>Job timing</h3>
          <p>
            <Badge value={timing.data.stage} />
          </p>
          <KeyValues
            entries={Object.entries(timing.data.seconds)
              .filter(([, seconds]) => seconds !== null)
              .map(([key, seconds]) => [
                queueStages[key] ?? key,
                queueDuration(seconds),
              ])}
          />
          <details>
            <summary>Stage timestamps</summary>
            <KeyValues
              entries={Object.entries(timing.data.times)
                .filter(([key, at]) => at && key !== "cleaned")
                .map(([key, at]) => [
                  key.replace(/([a-z])([A-Z])/g, "$1 $2"),
                  new Date(at!).toLocaleString(),
                ])}
            />
          </details>
        </section>
      )}
      {Array.isArray(m.steps) && m.steps.length > 0 && (
        <section className="panel" aria-label="Workflow step progress">
          <h3>Workflow step progress</h3>
          <p className="muted">
            Last synchronized {timeAgo(j.updated_at)}. GitHub provides the
            complete log after the job finishes.
          </p>
          <ol className="list">
            {m.steps.map(
              (step: {
                number: number;
                name: string;
                status: string;
                conclusion?: string;
              }) => (
                <li key={step.number}>
                  {step.name} <Badge value={step.conclusion ?? step.status} />
                </li>
              ),
            )}
          </ol>
        </section>
      )}
      {m.execution_visibility === "private" && m.check_run_id && (
        <CiObservations
          key={`observations:${id}:${j.attempt}`}
          id={id}
          attempt={j.attempt}
          active={j.status === "in_progress"}
          scope="job"
        />
      )}
      {j.status === "completed" && m.execution_visibility !== "public" && (
        <JobLogPreview
          key={`${id}:${j.attempt}`}
          jobId={id}
          attempt={j.attempt}
        />
      )}
      <JobIntelligence id={id} status={j.status} />
      <BuildProvenance id={id} />
      <h3>Status history</h3>
      <ul className="list">
        {q.data.history.map((h: any) => (
          <li key={h.id}>
            <Badge value={h.conclusion ?? h.status} />{" "}
            <span className="muted">
              {new Date(h.created_at).toLocaleString()}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

function AffectedProjects({ id }: { id: string }) {
  const [draft, setDraft] = useState("");
  const [base, setBase] = useState("");
  const query = useQuery({
    queryKey: ["affected-projects", id, base],
    queryFn: () => request(`runs/${id}/affected?base=${base}`),
    enabled: !!base,
    retry: false,
  });
  return (
    <details>
      <summary>Review affected workspaces</summary>
      <form
        className="actions"
        onSubmit={(event) => {
          event.preventDefault();
          setBase(draft.toLowerCase());
        }}
      >
        <label>
          Base commit SHA{" "}
          <input
            value={draft}
            maxLength={40}
            required
            pattern="[a-fA-F0-9]{40}"
            onChange={(e) => setDraft(e.target.value)}
          />
        </label>
        <button type="submit">Compare changes</button>
      </form>
      {query.isFetching ? (
        <Loading />
      ) : query.isError ? (
        <Failure error={query.error} retry={() => query.refetch()} />
      ) : (
        query.data && (
          <section>
            <p>
              {query.data.files} changed paths
              {query.data.limited ? " (GitHub comparison truncated)" : ""}
            </p>
            {!!query.data.workspaces.length && (
              <p>{query.data.workspaces.join(", ")}</p>
            )}
            <ul>
              {query.data.recommendations.map((entry: string) => (
                <li key={entry}>{entry}</li>
              ))}
            </ul>
          </section>
        )
      )}
    </details>
  );
}
