"use client";
import { SetupChecklist } from "./ci-readiness";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import dynamic from "next/dynamic";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { explainWait } from "../job-waiting";
import { Badge, Failure, Loading, Stat, timeAgo, value } from "../ui";

const Chart = dynamic(() => import("../chart"), {
  ssr: false,
  loading: () => <p className="muted">Loading chart…</p>,
});
export function Overview() {
  const q = useQuery({
    queryKey: ["overview"],
    queryFn: () => request("overview"),
    refetchInterval: 15000,
  });
  if (q.isLoading) return <Loading />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const d = q.data;
  return (
    <>
      <nav className="quick-links" aria-label="Common tasks">
        <Link className="button" href="/runs">
          View workflow runs <ArrowUpRight size={15} aria-hidden />
        </Link>
        <Link className="button" href="/repositories">
          Manage repositories <ArrowUpRight size={15} aria-hidden />
        </Link>
        <Link className="button" href="/servers">
          Manage servers <ArrowUpRight size={15} aria-hidden />
        </Link>
      </nav>
      <SetupChecklist />
      {d.attention && (
        <section className="panel" aria-labelledby="attention-title">
          <h2 id="attention-title">Needs attention</h2>
          {!d.attention.blockedJobs.length &&
            !d.attention.workers.length &&
            !d.attention.policyReviews.length && (
              <p className="muted">
                No blocked jobs, unhealthy workers, or pending policy reviews.
              </p>
            )}
          <div className="attention-groups">
            {!!d.attention.blockedJobs.length && (
              <section>
                <h3>Blocked jobs</h3>
                <ul className="list">
                  {d.attention.blockedJobs.map(
                    (job: {
                      id: string;
                      repository: string;
                      name: string | null;
                      reason: string;
                    }) => (
                      <li key={job.id}>
                        <Link href={`/jobs/${job.id}`}>
                          {job.repository} · {job.name ?? job.id}
                        </Link>
                        <p>{explainWait(job.reason).text}</p>
                      </li>
                    ),
                  )}
                </ul>
                <Link href="/scheduling?tab=queue&queue=blocked">
                  View blocked jobs
                </Link>
              </section>
            )}
            {!!d.attention.workers.length && (
              <section>
                <h3>Unhealthy workers</h3>
                <ul className="list">
                  {d.attention.workers.map(
                    (worker: {
                      id: string;
                      name: string;
                      issues: string[];
                    }) => (
                      <li key={worker.id}>
                        <Link href={`/servers/${worker.id}?tab=health`}>
                          {worker.name}
                        </Link>
                        <p>{worker.issues[0]}</p>
                      </li>
                    ),
                  )}
                </ul>
                <Link href="/servers">View all servers</Link>
              </section>
            )}
            {!!d.attention.policyReviews.length && (
              <section>
                <h3>Policy changes awaiting review</h3>
                <ul className="list">
                  {d.attention.policyReviews.map(
                    (proposal: { id: string; reason: string }) => (
                      <li key={proposal.id}>
                        <Link
                          href={`/planning?tab=policy-reviews&proposal=${encodeURIComponent(proposal.id)}`}
                        >
                          {proposal.reason}
                        </Link>
                      </li>
                    ),
                  )}
                </ul>
                <Link href="/planning?tab=policy-reviews">
                  View policy reviews
                </Link>
              </section>
            )}
          </div>
        </section>
      )}
      <div className="stats">
        <Stat
          label="Repositories"
          hint={`${d.repositories.eligible} eligible · ${d.repositories.needs_review} need review · ${d.repositories.enabled} enabled`}
        >
          {d.repositories.total}
        </Stat>
        <Stat
          label="Servers online"
          hint={`${d.servers.total} enrolled · ${d.servers.standby} standby · ${d.runners.active} active runners`}
        >
          {d.servers.online}
        </Stat>
        <Stat label="Running jobs" hint={`${d.jobs.queued} queued`}>
          {d.jobs.running}
        </Stat>
        <Stat label="Failed (24h)" hint={`${d.jobs.succeeded_24h} succeeded`}>
          {d.jobs.failed_24h}
        </Stat>
      </div>
      <div className="grid">
        <article className="panel">
          <h2>Active execution server</h2>
          {d.servers.active ? (
            <>
              <p>
                <Link href={`/servers/${d.servers.active.id}`}>
                  <strong>{d.servers.active.name}</strong>
                </Link>{" "}
                <Badge value={d.servers.active.connection} />{" "}
                <Badge value={d.servers.active.architecture} tone="neutral" />
              </p>
            </>
          ) : (
            <p>No server selected</p>
          )}
          <p>
            <Badge value={d.scheduler.paused ? "Paused" : "Enabled"} />{" "}
            {d.scheduler.mode} mode · maximum {d.scheduler.maximum} concurrent
            runners
          </p>
          <p className="muted">
            {d.capacity.available} of {d.capacity.globalMaximum} runner slots
            available
          </p>
          <Link href="/scheduling">View scheduling</Link>
        </article>
        <article className="panel">
          <h2>Health</h2>
          <p>
            GitHub API:{" "}
            {d.github ? (
              <Badge value={d.github.value.ok ? "healthy" : "attention"} />
            ) : (
              <span className="muted">No synchronization recorded</span>
            )}{" "}
            <span className="muted">
              {d.github ? timeAgo(d.github.updated_at) : ""}
            </span>
          </p>
          <p>
            Runtime:{" "}
            {d.runtimeHealth ? (
              <Badge value={d.runtimeHealth} />
            ) : (
              <span className="muted">No online workers</span>
            )}
          </p>
          {d.githubPermissionGaps?.length > 0 && (
            <p className="notice">
              GitHub App lacks permissions for:{" "}
              {d.githubPermissionGaps.map((g: any) => g.operation).join(", ")}
            </p>
          )}
          <Link href="/security">Security details</Link>
        </article>
      </div>
      <div className="grid">
        <article className="panel">
          <h2>Job outcomes (24h)</h2>
          {d.charts.jobs.length ? (
            <Chart
              label="Completed jobs per hour"
              stacked
              data={d.charts.jobs}
              series={[
                { key: "success", name: "Success", color: "var(--chart-ok)" },
                { key: "failure", name: "Failure", color: "var(--chart-bad)" },
                { key: "other", name: "Other", color: "var(--chart-other)" },
              ]}
            />
          ) : (
            <p className="muted">
              No completed jobs recorded in the last 24 hours.
            </p>
          )}
        </article>
        <article className="panel">
          <h2>Worker utilization (24h)</h2>
          {d.charts.utilization.length ? (
            <Chart
              kind="line"
              unit="%"
              label="Average CPU and memory utilization"
              data={d.charts.utilization}
              series={[
                { key: "cpu", name: "CPU", color: "var(--chart-1)" },
                { key: "memory", name: "Memory", color: "var(--chart-2)" },
              ]}
            />
          ) : (
            <p className="muted">No telemetry recorded.</p>
          )}
        </article>
      </div>
      <div className="grid">
        <article className="panel">
          <h2>Recent workflow runs</h2>
          {d.recentRuns.length ? (
            <ul className="list">
              {d.recentRuns.map((r: any) => (
                <li key={r.id}>
                  <Link href={`/runs/${r.id}`}>
                    {r.repository} · {r.name ?? r.id}
                  </Link>{" "}
                  <Badge value={r.conclusion ?? r.status} />{" "}
                  <span className="muted">
                    {r.branch} · {timeAgo(r.updated_at)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No runs synchronized yet.</p>
          )}
        </article>
        <article className="panel">
          <h2>Infrastructure events</h2>
          {d.recentEvents.length ? (
            <ul className="list">
              {d.recentEvents.map((e: any) => (
                <li key={e.id}>
                  <code>{e.type}</code>{" "}
                  <span className="muted">{timeAgo(e.created_at)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No events recorded.</p>
          )}
          <h3>Administrative actions</h3>
          {d.recentAdministration.length ? (
            <ul className="list">
              {d.recentAdministration.map((e: any) => (
                <li key={e.id}>
                  <code>{e.action}</code>{" "}
                  {e.target && <span className="muted">{e.target}</span>}{" "}
                  <span className="muted">{timeAgo(e.created_at)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No administrative actions recorded.</p>
          )}
        </article>
      </div>
      <p className="muted">
        Available capacity: {value(d.capacity.available)} runner slots ·
        reserved {d.capacity.reserved}
      </p>
    </>
  );
}
