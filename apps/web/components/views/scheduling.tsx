"use client";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import {
  Badge,
  Editor,
  Empty,
  Failure,
  Loading,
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
  if (q.isLoading) return <Loading />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const d = q.data,
    s = d.settings;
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
        <Stat label="Waiting / unschedulable">
          {d.waiting.length} / {d.unschedulable.length}
        </Stat>
      </div>
      <Tabs
        label="Scheduling sections"
        tabs={[
          [
            "Queue",
            <>
              {" "}
              <article className="panel">
                <h2>Why jobs are waiting</h2>
                {d.waiting.length || d.unschedulable.length ? (
                  <ul className="list">
                    {[...d.unschedulable, ...d.waiting].map((w: any) => (
                      <li key={w.job_id}>
                        <Link href={`/jobs/${w.job_id}`}>
                          {w.repository} · {w.job_name ?? w.job_id}
                        </Link>{" "}
                        {w.unschedulable && (
                          <Badge value="unschedulable" tone="revoked" />
                        )}{" "}
                        <Badge value={w.priority} /> <span>{w.reason}</span>{" "}
                        <span className="muted">
                          Priority score {w.priority_score} ·{" "}
                          {w.waiting_minutes} min waiting
                        </span>{" "}
                        <Editor
                          title="Override queued job priority"
                          label="Change priority"
                          initial={{ priority: w.priority }}
                          submit={(input) =>
                            request(`jobs/${w.job_id}/priority`, "PATCH", {
                              priority:
                                input.priority === "inherit"
                                  ? null
                                  : input.priority,
                            })
                          }
                        />
                        <span className="muted">{timeAgo(w.updated_at)}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">No queued jobs are waiting.</p>
                )}
              </article>
              <article className="panel">
                <h2>Reservations</h2>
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
              </article>
            </>,
          ],
          [
            "Capacity & policy",
            <>
              {" "}
              <article className="panel">
                <h2>Global policy</h2>
                <p className="muted">
                  Choose how the scheduler places new jobs. Use Planning to
                  preview a change or request approval.
                </p>
                <Editor
                  title="Scheduling policy"
                  label="Edit scheduler settings"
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
                  <summary>Policy precedence</summary>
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
            "Worker operations",
            <article className="panel">
              <WorkerRollout />
              <SwitchOperations />
            </article>,
          ],
        ]}
      />
    </>
  );
}
