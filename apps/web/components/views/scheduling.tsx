"use client";
import { QueueTriage } from "./ci-readiness";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { updateViewParams, useViewParams } from "../../lib/view-params";
import { JobWaiting } from "../job-waiting";
import {
  Badge,
  Editor,
  Empty,
  Failure,
  Loading,
  MoreActions,
  Stat,
  Tabs,
  timeAgo,
  value,
} from "../ui";
import { SwitchOperations, WorkerRollout } from "./servers";
import { useServerOptions } from "./repositories";
import { WorkerInsights } from "./worker-insights";

export function Scheduling() {
  const q = useQuery({
    queryKey: ["scheduling"],
    queryFn: () => request("scheduling"),
    refetchInterval: 10000,
  });
  const options = useServerOptions();
  const queueParam = useViewParams().get("queue");
  const queue =
    queueParam === "blocked" || queueParam === "waiting" ? queueParam : "";
  if (q.isLoading) return <Loading />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const d = q.data,
    s = d.settings;
  const queued =
    queue === "blocked"
      ? d.unschedulable
      : queue === "waiting"
        ? d.waiting
        : [...d.unschedulable, ...d.waiting];
  const active = d.capacity.find((c: any) => c.id === s.activeServerId);
  return (
    <>
      <div className="stats">
        <Stat label="Scheduling" hint={`${s.mode} mode`}>
          <Badge value={s.paused ? "Paused" : "Enabled"} />
        </Stat>
        <Stat
          label="Active server"
          hint={active ? active.connection : undefined}
        >
          {active ? active.name : "None"}
        </Stat>
        <Stat label="Reserved runners" hint={`Global maximum ${s.maximum}`}>
          {d.globalReserved}
        </Stat>
        <Stat
          label="Blocked jobs"
          hint={`${d.waiting.length} other jobs in the queue`}
        >
          {d.unschedulable.length}
        </Stat>
      </div>
      <Tabs
        label="Scheduling sections"
        tabs={[
          [
            "Job queue",
            <>
              <QueueTriage />
              <article className="panel">
                <div className="section-intro">
                  <div>
                    <h2>Why jobs are waiting</h2>
                    <p>See what each job needs before it can start.</p>
                  </div>
                  <label className="queue-filter">
                    Show jobs
                    <select
                      value={queue}
                      onChange={(event) =>
                        updateViewParams({ queue: event.target.value })
                      }
                    >
                      <option value="">All queued jobs</option>
                      <option value="blocked">Blocked jobs</option>
                      <option value="waiting">Other waiting jobs</option>
                    </select>
                  </label>
                </div>
                {queued.length ? (
                  <ul className="list attention-list">
                    {queued.map((job: any) => (
                      <li key={job.job_id}>
                        <div className="section-intro">
                          <div>
                            <Link href={`/jobs/${job.job_id}`}>
                              <strong>
                                {job.repository} · {job.job_name ?? job.job_id}
                              </strong>
                            </Link>{" "}
                            <Badge
                              value={job.unschedulable ? "Blocked" : "Waiting"}
                            />{" "}
                            <span className="muted">
                              {job.waiting_minutes} min waiting
                            </span>
                          </div>
                          <MoreActions>
                            <Editor
                              title="Change job priority"
                              label="Change priority"
                              initial={{ priority: job.priority }}
                              options={{
                                priority: [
                                  "inherit",
                                  "low",
                                  "normal",
                                  "high",
                                  "critical",
                                ].map((value) => ({
                                  value,
                                  label:
                                    value === "inherit"
                                      ? "Use repository priority"
                                      : value[0]!.toUpperCase() +
                                        value.slice(1),
                                })),
                              }}
                              submit={(input) =>
                                request(
                                  `jobs/${job.job_id}/priority`,
                                  "PATCH",
                                  {
                                    priority:
                                      input.priority === "inherit"
                                        ? null
                                        : input.priority,
                                  },
                                )
                              }
                            />
                          </MoreActions>
                        </div>
                        <JobWaiting
                          reason={job.reason}
                          repositoryId={job.repo_id}
                        />
                        <details>
                          <summary>Advanced</summary>
                          <p>{job.reason}</p>
                          <p>
                            Priority {job.priority} · score {job.priority_score}{" "}
                            · checked {timeAgo(job.updated_at)}
                          </p>
                        </details>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Empty
                    title={
                      queue === "blocked"
                        ? "No blocked jobs"
                        : "No waiting jobs"
                    }
                  >
                    {queue
                      ? "Choose All queued jobs to see the rest of the queue."
                      : "Queued jobs with a scheduling decision will appear here."}
                  </Empty>
                )}
              </article>
              <details className="panel">
                <summary>Runner reservations</summary>
                {d.reservations.length ? (
                  <ul className="list">
                    {d.reservations.map((r: any) => (
                      <li key={r.runner_name}>
                        <Link
                          href={`/runners/${encodeURIComponent(r.runner_name)}`}
                        >
                          {r.runner_name}
                        </Link>{" "}
                        <Badge value={r.state} /> on {r.server_name} · {r.cpu}{" "}
                        CPU · {r.memory_mb} MB
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">No active reservations.</p>
                )}
              </details>
            </>,
            "queue",
          ],
          [
            "Capacity",
            <>
              {" "}
              <article className="panel">
                <h2>Global policy</h2>
                <p className="muted">
                  Choose how the scheduler places new jobs. Use Planning to
                  preview a change or request approval.
                </p>
                <Editor
                  primary
                  title="Scheduling policy"
                  label="Edit scheduler settings"
                  controlId="scheduler-settings"
                  reviewChanges
                  fieldLabels={{ maximum: "Maximum concurrent runners" }}
                  optionalGroups={["failover"]}
                  initial={{
                    paused: s.paused,
                    mode: s.mode,
                    placementStrategy: s.placementStrategy ?? "priority",
                    maximum: s.maximum,
                    failover: s.failover,
                    defaultProfile: s.defaultProfile,
                    maxQueueAgeHours: s.maxQueueAgeHours,
                  }}
                  options={{
                    ...options,
                    placementStrategy: [
                      { value: "priority", label: "Configured priority" },
                      { value: "least-loaded", label: "Least reserved" },
                      { value: "headroom", label: "Most resource headroom" },
                    ],
                  }}
                  description="Automatic failover is off by default. When enabled in single-active mode, work moves to the fallback server only while the active server is unhealthy."
                  submit={(v) => request("scheduling", "PATCH", v)}
                />
                <details>
                  <summary>Advanced scheduling rules</summary>
                  <ol>
                    {d.precedence.map((p: string) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ol>
                </details>
                <p className="muted">
                  Scheduler leader:{" "}
                  {d.leader
                    ? `heartbeat ${timeAgo(d.leader.updated_at)}`
                    : "No leader recorded yet"}
                </p>
              </article>
              <article className="panel">
                <h2>Execution capacity</h2>
                <WorkerInsights />
                {d.capacity.some((c: any) => c.recommendations?.length) && (
                  <details>
                    <summary>Capacity recommendations</summary>
                    <ul className="list">
                      {d.capacity.flatMap((c: any) =>
                        (c.recommendations ?? []).map((message: string) => (
                          <li key={`${c.id}:${message}`}>
                            <strong>{c.name}</strong> · {message}
                            {c.measured && (
                              <small>
                                {" "}
                                · {c.measured.hours} hourly samples in the last
                                seven days
                              </small>
                            )}
                          </li>
                        )),
                      )}
                    </ul>
                  </details>
                )}
                {d.capacity.length ? (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Server</th>
                          <th>State</th>
                          <th>Priority</th>
                          <th>Arch</th>
                          <th>Runners</th>
                          <th>Free CPU</th>
                          <th>Free memory</th>
                        </tr>
                      </thead>
                      <tbody>
                        {d.capacity.map((c: any) => (
                          <tr key={c.id}>
                            <td>
                              <Link href={`/servers/${c.id}`}>{c.name}</Link>{" "}
                              {c.id === s.activeServerId && (
                                <Badge value="active" />
                              )}
                            </td>
                            <td>
                              <Badge value={c.state} />{" "}
                              <Badge value={c.connection} />{" "}
                              {c.pressure && (
                                <Badge value="pressure" tone="revoked" />
                              )}
                            </td>
                            <td>{c.priority}</td>
                            <td>{value(c.architecture)}</td>
                            <td>
                              {c.reserved} / {value(c.maximum)}
                            </td>
                            <td>
                              {c.availableCpu === null
                                ? value(null)
                                : c.availableCpu.toFixed(2)}
                            </td>
                            <td>
                              {c.availableMemoryMb === null
                                ? value(null)
                                : `${c.availableMemoryMb} MB`}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <Empty title="No servers enrolled" />
                )}
              </article>
            </>,
          ],
          [
            "Worker upgrades",
            <article className="panel">
              <WorkerRollout />
            </article>,
          ],
          [
            "Server switches",
            <article className="panel">
              <SwitchOperations />
            </article>,
          ],
        ]}
      />
    </>
  );
}
