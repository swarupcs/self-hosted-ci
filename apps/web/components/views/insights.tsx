"use client";
import { CiHealth } from "./ci-health";
import { queueDuration, queueStages } from "./actions";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import {
  Badge,
  Confirm,
  Editor,
  Empty,
  Failure,
  KeyValues,
  Loading,
  Stat,
  Tabs,
  duration,
  timeAgo,
  value,
} from "../ui";

const Chart = dynamic(() => import("../chart"), {
  ssr: false,
  loading: () => <p className="muted">Loading chart…</p>,
});
const ranges: [string, number][] = [
  ["Last 24 hours", 24],
  ["Last 7 days", 168],
  ["Last 30 days", 720],
];
export function Analytics() {
  return (
    <Tabs
      label="Analytics reports"
      keepMounted
      tabs={[
        ["Performance", <AnalyticsPerformance />],
        ["CI health", <CiHealth />],
      ]}
    />
  );
}
function AnalyticsPerformance() {
  const [hours, setHours] = useState(168),
    [custom, setCustom] = useState<{ from: string; to: string } | null>(null);
  const query = custom
    ? `from=${new Date(custom.from).toISOString()}&to=${new Date(custom.to).toISOString()}`
    : `hours=${hours}`;
  const q = useQuery({
    queryKey: ["analytics", query],
    queryFn: () => request(`analytics?${query}`),
  });
  return (
    <>
      <div className="toolbar">
        <div className="actions" role="group" aria-label="Time range">
          {ranges.map(([label, h]) => (
            <button
              key={h}
              className={!custom && hours === h ? "primary" : ""}
              onClick={() => {
                setCustom(null);
                setHours(h);
              }}
            >
              {label}
            </button>
          ))}
          <Editor
            title="Custom range"
            label="Custom range"
            description="Ranges up to 90 days."
            initial={{
              from: new Date(Date.now() - 7 * 86400000)
                .toISOString()
                .slice(0, 16),
              to: new Date().toISOString().slice(0, 16),
            }}
            submit={async (v) => setCustom(v)}
          />
        </div>
      </div>
      {q.isLoading ? (
        <Loading />
      ) : q.error && !q.data ? (
        <Failure error={q.error} retry={() => q.refetch()} />
      ) : (
        <>
          <AnalyticsBody d={q.data} />
          <PolicyAnalytics range={query} />
          <StepPerformance hours={hours} from={custom?.from} to={custom?.to} />
        </>
      )}
    </>
  );
}
function PolicyAnalytics({ range }: { range: string }) {
  const [filters, setFilters] = useState({
    visibility: "",
    eligibility: "",
    runner: "",
    repositoryId: "",
    workflowId: "",
    workerId: "",
  });
  const query = new URLSearchParams(range);
  for (const [key, value] of Object.entries(filters))
    if (value) query.set(key, value);
  const q = useQuery({
    queryKey: ["analytics-repository-policy", query.toString()],
    queryFn: () => request(`analytics/repository-policy?${query}`),
  });
  return (
    <section className="panel">
      <h2>Repository policy and execution</h2>
      <Editor
        title="Filter repository analytics"
        label="Filter repository analytics"
        initial={filters}
        options={{
          visibility: ["", "private", "public", "internal", "unknown"].map(
            (value) => ({ value, label: value || "All visibilities" }),
          ),
          eligibility: ["", "eligible", "excluded"].map((value) => ({
            value,
            label: value || "All eligibility states",
          })),
          runner: ["", "self-hosted", "github-hosted", "unknown"].map(
            (value) => ({ value, label: value || "All runner types" }),
          ),
        }}
        submit={async (value) => setFilters(value)}
      />
      {q.isLoading && <Loading />}
      {q.error && <Failure error={q.error} retry={() => q.refetch()} />}
      {q.data && (
        <>
          <p className="muted">
            Repository counts reflect current settings. Execution history
            includes observed jobs. Unknown runner types are counted separately.
          </p>
          <ul className="list">
            {q.data.repositories.map((r: any) => (
              <li key={r.visibility}>
                <strong>{r.visibility}</strong> · {r.repositories} repositories
                · {r.eligible} eligible · {r.trusted} approved ·{" "}
                {r.routing_failures} routing failures
              </li>
            ))}
            {q.data.jobs.map((j: any) => (
              <li key={j.visibility + j.runner}>
                <strong>
                  {j.visibility} · {j.runner}
                </strong>{" "}
                · {j.jobs} completed · {Math.round((j.success * 100) / j.jobs)}%
                successful · {duration(j.avg_queue_seconds)} average queue ·{" "}
                {Math.round(j.reserved_cpu_seconds / 60)} reserved CPU minutes ·{" "}
                {Math.round(j.reserved_memory_mb_seconds / 60 / 1024)} reserved
                GB minutes
              </li>
            ))}
            {q.data.blocked.map((j: any) => (
              <li key={j.visibility + j.reason}>
                <strong>{j.visibility}</strong> · {j.jobs} blocked · {j.reason}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
function AnalyticsBody({ d }: { d: any }) {
  const s = d.summary;
  return (
    <>
      <div className="stats">
        <Stat
          label="Completed jobs"
          hint={`${s.success} success · ${s.failure} failed · ${s.cancelled} cancelled`}
        >
          {s.total}
        </Stat>
        <Stat label="Success rate">
          {s.successRate === null
            ? value(null)
            : `${(s.successRate * 100).toFixed(1)}%`}
        </Stat>
        <Stat
          label="Execution time"
          hint={`median ${duration(s.median_seconds)}`}
        >
          {duration(s.avg_seconds)}
        </Stat>
        <Stat
          label="Queue wait"
          hint={`median ${duration(s.median_queue_seconds)}`}
        >
          {duration(s.avg_queue_seconds)}
        </Stat>
        <Stat label="Runner startup / cleanup">
          {duration(s.startup_seconds)} / {duration(s.cleanup_seconds)}
        </Stat>
        <Stat
          label="Self-hosted minutes"
          hint="Jobs assigned to platform runners"
        >
          {s.selfHostedMinutes}
        </Stat>
        <Stat
          label="Provisioning failures"
          hint={`${s.cleanup_issues} cleanup issues · ${s.total} runners`}
        >
          {s.failed}
        </Stat>
        <Stat label="GitHub API failures" hint="Since control plane start">
          {s.githubApiFailures}
        </Stat>
      </div>
      {d.latency?.length > 0 && (
        <section className="panel">
          <h2>Self-hosted job latency</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Stage</th>
                  <th>Samples</th>
                  <th>p50</th>
                  <th>p95</th>
                  <th>p99</th>
                </tr>
              </thead>
              <tbody>
                {d.latency.map(
                  (row: {
                    stage: string;
                    samples: number;
                    p50: number;
                    p95: number | null;
                    p99: number | null;
                  }) => (
                    <tr key={row.stage}>
                      <td>{queueStages[row.stage] ?? row.stage}</td>
                      <td>{row.samples}</td>
                      <td>{queueDuration(row.p50)}</td>
                      <td>{queueDuration(row.p95)}</td>
                      <td>{queueDuration(row.p99)}</td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <div className="grid">
        <article className="panel">
          <h2>Outcomes</h2>
          {d.series.length ? (
            <Chart
              stacked
              label="Job outcomes over time"
              data={d.series}
              series={[
                { key: "success", name: "Success", color: "var(--chart-ok)" },
                { key: "failure", name: "Failure", color: "var(--chart-bad)" },
                {
                  key: "cancelled",
                  name: "Cancelled",
                  color: "var(--chart-other)",
                },
              ]}
            />
          ) : (
            <p className="muted">No completed jobs in this range.</p>
          )}
        </article>
        <article className="panel">
          <h2>Duration and queue time</h2>
          {d.series.length ? (
            <Chart
              kind="line"
              unit="s"
              label="Average execution and queue seconds"
              data={d.series}
              series={[
                {
                  key: "avg_seconds",
                  name: "Execution",
                  color: "var(--chart-1)",
                },
                {
                  key: "queue_seconds",
                  name: "Queue wait",
                  color: "var(--chart-2)",
                },
              ]}
            />
          ) : (
            <p className="muted">No timing data in this range.</p>
          )}
        </article>
      </div>
      <article className="panel">
        <h2>Server utilization</h2>
        {d.utilization.length ? (
          <Chart
            kind="line"
            unit="%"
            label="Average CPU and memory"
            data={d.utilization}
            series={[
              { key: "cpu", name: "CPU", color: "var(--chart-1)" },
              { key: "memory", name: "Memory", color: "var(--chart-2)" },
            ]}
          />
        ) : (
          <p className="muted">No telemetry in this range.</p>
        )}
      </article>
      <div className="grid">
        <UsageTable
          title="Per repository"
          rows={d.repositories}
          columns={[
            ["name", "Repository"],
            ["jobs", "Jobs"],
            ["success", "Succeeded"],
            ["seconds", "Minutes"],
          ]}
        />
        <UsageTable
          title="Per server"
          rows={d.servers}
          columns={[
            ["name", "Server"],
            ["architecture", "Arch"],
            ["jobs", "Jobs"],
            ["seconds", "Minutes"],
          ]}
        />
        <UsageTable
          title="Per profile"
          rows={d.profiles}
          columns={[
            ["name", "Profile"],
            ["architecture", "Arch"],
            ["jobs", "Jobs"],
          ]}
        />
        <UsageTable
          title="Architecture"
          rows={d.architectures}
          columns={[
            ["architecture", "Architecture"],
            ["jobs", "Jobs"],
          ]}
        />
      </div>
      <p className="muted">{d.savings.note}</p>
    </>
  );
}
function UsageTable({
  title,
  rows,
  columns,
}: {
  title: string;
  rows: any[];
  columns: [string, string][];
}) {
  return (
    <article className="panel">
      <h2>{title}</h2>
      {rows.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {columns.map(([, l]) => (
                  <th key={l}>{l}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  {columns.map(([k]) => (
                    <td key={k}>
                      {k === "seconds"
                        ? Math.round(Number(r[k]) / 60)
                        : value(r[k])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">No data in this range.</p>
      )}
    </article>
  );
}
export function Security() {
  const q = useQuery({
    queryKey: ["security"],
    queryFn: () => request("security"),
    refetchInterval: 30000,
  });
  const tokens = useQuery({
    queryKey: ["enrollment-tokens"],
    queryFn: () => request("enrollment/tokens"),
  });
  if (q.isLoading) return <Loading />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const d = q.data;
  return (
    <>
      <div className="stats">
        <Stat label="GitHub App">
          <Badge
            value={
              d.github.healthy
                ? "healthy"
                : d.github.lastSync
                  ? "attention"
                  : "not configured"
            }
          />
        </Stat>
        <Stat
          label="Trusted repositories"
          hint={`${d.repositories.untrusted} untrusted · ${d.repositories.ineligible} ineligible`}
        >
          {d.repositories.trusted}
        </Stat>
        <Stat label="Verified workers">
          {
            d.servers.filter(
              (s: any) => s.runtimeVerified && s.connection === "online",
            ).length
          }{" "}
          / {d.servers.length}
        </Stat>
        <Stat label="Usable enrollment tokens">
          {d.enrollmentTokens.usable}
        </Stat>
      </div>
      <Tabs
        label="Security sections"
        tabs={[
          [
            "Credentials & permissions",
            <>
              <article className="panel">
                <h2>Isolation and credential health</h2>
                <p>{d.credentialIsolation}</p>
                {d.limitations.map((v: string) => (
                  <p className="notice" key={v}>
                    {v}
                  </p>
                ))}
                <KeyValues
                  entries={Object.entries(d.credentialConfigured).map(
                    ([k, v]) => [
                      k.replace(/([A-Z])/g, " $1"),
                      v ? "Configured" : "Not configured",
                    ],
                  )}
                />
              </article>
              <article className="panel">
                <h2>GitHub App permissions</h2>
                {d.github.installation?.suspended && (
                  <p className="notice error">
                    The GitHub App installation is suspended.
                  </p>
                )}
                {d.github.missing === null ? (
                  <p className="muted">
                    Permissions are reported after the first synchronization.
                  </p>
                ) : d.github.missing.length ? (
                  <ul className="list">
                    {d.github.missing.map((m: any) => (
                      <li key={m.operation}>
                        <code>{m.operation}</code> requires {m.permission}:
                        {m.level}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>All dashboard operations are permitted.</p>
                )}
                <p className="muted">
                  Contents write and Workflows write are never requested by
                  default. See docs/github-app-setup.md.
                </p>
              </article>
            </>,
          ],
          [
            "Workers & tokens",
            <>
              <article className="panel">
                <h2>Workers</h2>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Server</th>
                        <th>Connection</th>
                        <th>Runtime</th>
                        <th>Images</th>
                        <th>Credential</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.servers.map((s: any) => (
                        <tr key={s.id}>
                          <td>
                            <Link href={`/servers/${s.id}`}>{s.name}</Link>{" "}
                            <Badge value={s.state} />
                          </td>
                          <td>
                            <Badge value={s.connection} />{" "}
                            <span className="muted">
                              {timeAgo(s.lastHeartbeat)}
                            </span>
                          </td>
                          <td>
                            <Badge
                              value={
                                s.runtimeVerified ? "verified" : "unverified"
                              }
                            />
                          </td>
                          <td>
                            {s.imagesVerified} / {s.imagesTotal}
                          </td>
                          <td>
                            {s.credentialExpiresAt
                              ? new Date(
                                  s.credentialExpiresAt,
                                ).toLocaleDateString()
                              : "—"}{" "}
                            {s.credentialExpiresSoon && (
                              <Badge value="expires soon" tone="draining" />
                            )}{" "}
                            {s.rotationRequested && (
                              <Badge value="rotation pending" tone="draining" />
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </article>
              <article className="panel">
                <h2>Enrollment tokens</h2>
                {tokens.data?.items?.length ? (
                  <ul className="list">
                    {tokens.data.items.map((t: any) => (
                      <li key={t.server_id}>
                        {t.name}{" "}
                        <Badge
                          value={
                            t.usable ? "usable" : t.used_at ? "used" : "expired"
                          }
                        />{" "}
                        <span className="muted">
                          expires {new Date(t.expires_at).toLocaleString()}
                        </span>{" "}
                        {t.usable && (
                          <Confirm
                            label="Revoke token"
                            detail="The pending enrollment token stops working immediately."
                            run={() =>
                              request(
                                `enrollment/tokens/${t.server_id}`,
                                "DELETE",
                              )
                            }
                          />
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">No enrollment tokens.</p>
                )}
              </article>
            </>,
          ],
          [
            "Workflows & failures",
            <>
              <article className="panel">
                <h2>Unsafe workflow events (30 days)</h2>
                {d.unsafeEvents.length ? (
                  <ul className="list">
                    {d.unsafeEvents.map((e: any) => (
                      <li key={e.name + e.event}>
                        {e.name}: <code>{e.event}</code> × {e.runs}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">
                    No risky triggers observed on trusted repositories.
                  </p>
                )}
              </article>
              <article className="panel">
                <h2>Recent security failures</h2>
                {d.recentFailures.length ? (
                  <ul className="list">
                    {d.recentFailures.map((f: any) => (
                      <li key={f.id}>
                        <code>{f.action}</code>{" "}
                        <span className="muted">
                          {f.actor} · {timeAgo(f.created_at)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Empty title="No failures recorded" />
                )}
                <p className="muted">
                  Documentation: {d.documentation.join(", ")}
                </p>
              </article>
            </>,
          ],
        ]}
      />
    </>
  );
}
export function Metrics() {
  const servers = useQuery({
      queryKey: ["servers-metrics"],
      queryFn: () => request("servers?size=200"),
    }),
    [selected, setSelected] = useState(""),
    [hours, setHours] = useState(24);
  const id = selected || servers.data?.items?.[0]?.id;
  const q = useQuery({
    queryKey: ["metric-history", id, hours],
    queryFn: () => request(`servers/${id}/metrics?hours=${hours}`),
    enabled: !!id,
    refetchInterval: 15000,
  });
  return (
    <article className="panel">
      <h2>Worker utilization</h2>
      <div className="actions">
        <label>
          Server
          <select
            value={id ?? ""}
            onChange={(e) => setSelected(e.target.value)}
          >
            <option value="" disabled>
              Select a server
            </option>
            {servers.data?.items?.map((s: any) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Range
          <select
            value={hours}
            onChange={(e) => setHours(Number(e.target.value))}
          >
            <option value={1}>Last hour</option>
            <option value={24}>Last 24 hours</option>
            <option value={168}>Last 7 days</option>
          </select>
        </label>
      </div>
      {q.data?.items?.length ? (
        <Chart
          kind="line"
          unit="%"
          label="CPU and memory utilization"
          data={q.data.items}
          series={[
            { key: "cpu", name: "CPU", color: "var(--chart-1)" },
            { key: "memory", name: "Memory", color: "var(--chart-2)" },
          ]}
        />
      ) : (
        <p className="empty">No telemetry recorded for this server.</p>
      )}
    </article>
  );
}

function StepPerformance({
  hours,
  from,
  to,
}: {
  hours: number;
  from?: string;
  to?: string;
}) {
  const params = new URLSearchParams({ hours: String(hours) });
  if (from && to) {
    params.set("from", new Date(from).toISOString());
    params.set("to", new Date(to).toISOString());
  }
  const [architecture, setArchitecture] = useState("");
  const [repository, setRepository] = useState("");
  if (architecture) params.set("architecture", architecture);
  if (/^\d{1,18}$/.test(repository)) params.set("repo", repository);
  const query = params.toString();
  const q = useQuery({
    queryKey: ["step-performance", query],
    queryFn: () => request(`analytics/steps?${query}`),
  });
  return (
    <section className="panel">
      <h2>Workflow step performance</h2>
      <div className="actions">
        <label>
          Architecture{" "}
          <select
            value={architecture}
            onChange={(event) => setArchitecture(event.target.value)}
          >
            <option value="">All</option>
            <option value="amd64">amd64</option>
            <option value="arm64">arm64</option>
          </select>
        </label>
        <label>
          Repository ID{" "}
          <input
            value={repository}
            inputMode="numeric"
            maxLength={18}
            onChange={(event) => setRepository(event.target.value)}
          />
        </label>
      </div>
      {q.isLoading ? (
        <Loading />
      ) : q.isError ? (
        <Failure error={q.error} retry={() => q.refetch()} />
      ) : q.data?.stages.length ? (
        <>
          <p>
            {q.data.jobs} jobs with observed step timestamps
            {q.data.limited ? " · latest 1,000 only" : ""}.
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Stage</th>
                  <th>Samples</th>
                  <th>p50</th>
                  <th>p95</th>
                  <th>p99</th>
                </tr>
              </thead>
              <tbody>
                {q.data.stages.map((item: any) => (
                  <tr key={item.stage}>
                    <td>{item.stage}</td>
                    <td>{item.samples}</td>
                    <td>{queueDuration(item.p50)}</td>
                    <td>{queueDuration(item.p95)}</td>
                    <td>{queueDuration(item.p99)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <Empty title="No observed step durations" />
      )}
    </section>
  );
}
