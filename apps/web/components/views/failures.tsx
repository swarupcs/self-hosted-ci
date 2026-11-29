"use client";

import Link from "next/link";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, request } from "../../lib/api";
import {
  Badge,
  Confirm,
  Editor,
  Empty,
  Failure,
  Loading,
  timeAgo,
} from "../ui";

export function FailureIntelligence() {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const input = new URLSearchParams({ q: search, category });
  const q = useQuery({
    queryKey: ["failures", search, category],
    queryFn: () => request(`failures?${input}`),
    refetchInterval: 30_000,
  });
  const ai = useQuery({
    queryKey: ["failure-ai-settings"],
    queryFn: () => request("failure-ai/settings"),
  });
  return (
    <>
      <section className="panel">
        <h2>Failure analysis</h2>
        <p className="muted">
          Counts use indexed failures from the past 30 days.
        </p>
        <ul className="list">
          {q.data?.categories.map((item: any) => (
            <li key={item.category}>
              {item.category.replaceAll("_", " ")} · {item.count}
            </li>
          ))}
        </ul>
        <div className="actions">
          <label>
            Search{" "}
            <input
              value={search}
              maxLength={100}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <label>
            Category{" "}
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              <option value="">All categories</option>
              {q.data?.categories.map((item: any) => (
                <option key={item.category} value={item.category}>
                  {item.category.replaceAll("_", " ")}
                </option>
              ))}
            </select>
          </label>
        </div>
        {q.isLoading ? (
          <Loading />
        ) : q.isError ? (
          <Failure error={q.error} retry={() => q.refetch()} />
        ) : q.data?.rows.length ? (
          <ul className="list">
            {q.data.rows.map((row: any) => (
              <li key={`${row.job_id}-${row.attempt}`}>
                <Link href={`/jobs/${row.job_id}`}>
                  {row.repository} · {row.job ?? row.job_id}
                </Link>{" "}
                <Badge value={row.state} /> {row.title} · {row.occurrences}{" "}
                occurrence{row.occurrences === 1 ? "" : "s"} ·{" "}
                {timeAgo(row.created_at)}
              </li>
            ))}
          </ul>
        ) : (
          <Empty title="No matching failures" />
        )}
      </section>
      {ai.data && (
        <section className="panel">
          <h2>AI analysis</h2>
          {ai.data.enabled ? (
            <p>
              {ai.data.provider} · {ai.data.model} · {ai.data.usage} of{" "}
              {ai.data.monthlyRequests} requests this month
            </p>
          ) : (
            <p>Disabled. Deterministic reports are available.</p>
          )}
          <p className="muted">
            Provider credentials are configured on the API. Manual analysis
            sends only the fields shown in its preview.
          </p>
        </section>
      )}
    </>
  );
}

export function JobIntelligence({
  id,
  status,
}: {
  id: string;
  status: string;
}) {
  const endpoint = `jobs/${id}/intelligence`;
  const [logs, setLogs] = useState<string | null>(null);
  const [find, setFind] = useState("");
  const [loading, setLoading] = useState(false);
  const q = useQuery({
    queryKey: ["job-intelligence", id],
    queryFn: () => request(endpoint),
    refetchInterval: status === "completed" ? 30_000 : 10_000,
  });
  const failure = q.data?.failure;
  const ai = useQuery({
    queryKey: ["job-ai", id],
    queryFn: () => request(`${endpoint}/ai`),
    enabled: !!failure,
  });
  const display = logs ?? failure?.log_excerpt;
  const lines =
    typeof display === "string"
      ? display
          .split("\n")
          .filter((line) => line.toLowerCase().includes(find.toLowerCase()))
      : [];
  const report = `${api}/api/v1/${endpoint}/report`;
  const loadLogs = async () => {
    setLoading(true);
    try {
      const data = await request(`${endpoint}/logs`, "POST", {});
      setLogs(data.logs);
      await q.refetch();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Log collection failed",
      );
    } finally {
      setLoading(false);
    }
  };
  if (q.isLoading || q.isError || !q.data) return null;
  return (
    <section className="panel" aria-label="Job diagnosis">
      <h3>Job diagnosis</h3>
      {failure && (
        <>
          <h4>{failure.title}</h4>
          <p>{failure.next_action}</p>
          {q.data.context.failedStep && (
            <p>Failed step · {q.data.context.failedStep}</p>
          )}
          {failure.evidence && <pre>{failure.evidence}</pre>}
          <div className="actions">
            <button
              onClick={() =>
                void navigator.clipboard.writeText(q.data.codexPrompt).then(
                  () => toast.success("Codex prompt copied"),
                  () => toast.error("Clipboard access unavailable"),
                )
              }
            >
              Copy Codex prompt
            </button>
            <Editor
              title="Update failure resolution"
              label="Update resolution"
              initial={{
                state: failure.state,
                notes: failure.notes ?? "",
                fixingCommit: failure.fixing_commit ?? "",
                resolutionUrl: failure.resolution_url ?? "",
              }}
              submit={async (input) => {
                await request(endpoint, "PATCH", {
                  state: input.state,
                  notes: input.notes,
                  ...(input.fixingCommit
                    ? { fixingCommit: input.fixingCommit }
                    : {}),
                  ...(input.resolutionUrl
                    ? { resolutionUrl: input.resolutionUrl }
                    : {}),
                });
                await q.refetch();
              }}
            />
          </div>
          {q.data.suspectedFlaky && (
            <p>
              Suspected intermittent test failure ·{" "}
              {q.data.sameCommitExecutions.length} other same-commit executions
              observed.
            </p>
          )}
          {!!q.data.similar.length && (
            <ul className="list">
              {q.data.similar.map((entry: any) => (
                <li key={`${entry.job_id}-${entry.attempt}`}>
                  <Link href={`/jobs/${entry.job_id}`}>
                    Similar job {entry.job_id}
                  </Link>{" "}
                  · {entry.state}
                </li>
              ))}
            </ul>
          )}
          {ai.data?.enabled && (
            <details>
              <summary>Optional AI analysis</summary>
              <pre>{JSON.stringify(ai.data.preview, null, 2)}</pre>
              <Confirm
                label="Analyze failure"
                detail="Send the displayed structured diagnostic fields to the configured AI provider."
                run={async () => {
                  await request(`${endpoint}/ai`, "POST", { confirmed: true });
                  await ai.refetch();
                }}
              />
              {ai.data.history.map((item: any) => (
                <div key={item.id}>
                  <Badge value={item.state} />
                  {item.result && <pre>{item.result}</pre>}
                </div>
              ))}
            </details>
          )}
        </>
      )}
      {!!q.data.context.steps.length && (
        <details>
          <summary>GitHub steps</summary>
          <ul className="list">
            {q.data.context.steps.map((step: any) => (
              <li key={step.number}>
                <strong>{step.name}</strong>{" "}
                <Badge value={step.conclusion ?? step.status} />
                {step.startedAt && (
                  <time dateTime={step.startedAt}>
                    {" "}
                    · {new Date(step.startedAt).toLocaleString()}
                  </time>
                )}
                {step.startedAt &&
                  step.completedAt &&
                  ` · ${Math.max(0, (Date.parse(step.completedAt) - Date.parse(step.startedAt)) / 1000)} s`}
              </li>
            ))}
          </ul>
        </details>
      )}
      {q.data.context.usage && (
        <details>
          <summary>Observed runner resources</summary>
          <p>
            {q.data.context.usage.samples} samples · peak memory{" "}
            {Math.round(q.data.context.usage.peakMemoryMb)} MB · average CPU{" "}
            {Math.round(q.data.context.usage.averageCpuPercent)}%
          </p>
          {q.data.context.usage.io && (
            <ul className="list">
              {Object.entries(
                q.data.context.usage.io as Record<string, number>,
              ).map(([name, count]) => (
                <li key={name}>
                  {(
                    {
                      receivedBytes: "Network received (bytes)",
                      sentBytes: "Network sent (bytes)",
                      diskReadBytes: "Disk read (bytes)",
                      diskWrittenBytes: "Disk written (bytes)",
                      throttledPeriods: "CPU throttled periods",
                      throttledMicros: "CPU throttled time (µs)",
                    } as Record<string, string>
                  )[name] ?? name}{" "}
                  · {Intl.NumberFormat().format(count)}
                </li>
              ))}
            </ul>
          )}
          {q.data.context.usage.memoryConcern && (
            <p>
              Sampled memory approached this runner profile’s limit. Review peak
              usage before changing limits.
            </p>
          )}
        </details>
      )}
      {q.data.provisioningRetry && (
        <div className="actions">
          <p>
            Last provisioning failure · {q.data.provisioningRetry.last_error}
          </p>
          {status === "queued" && q.data.provisioningRetry.attempts < 3 && (
            <Confirm
              label="Stop provisioning retries"
              detail="Pause automatic retries for this queued job. The job remains queued on GitHub."
              run={async () => {
                await request(`jobs/${id}/provision-retries/stop`, "POST", {});
                await q.refetch();
              }}
            />
          )}
        </div>
      )}
      {q.data.context.workerHealth && (
        <details>
          <summary>Worker at last heartbeat</summary>
          <p>
            {q.data.context.worker} · {q.data.context.architecture} ·{" "}
            {q.data.context.workerHealth.os} ·{" "}
            {q.data.context.workerHealth.state}
          </p>
          <p>
            Runtime{" "}
            {q.data.context.workerHealth.verified ? "verified" : "unverified"} ·{" "}
            {q.data.context.workerHealth.issue ?? "No issue reported"}
          </p>
        </details>
      )}
      {!!q.data.runnerLogs.length && (
        <details>
          <summary>Runner diagnostics</summary>
          {q.data.runnerLogs.map((item: any) => (
            <pre key={item.sequence}>
              {new Date(item.created_at).toLocaleString()}
              {"\n"}
              {item.text}
            </pre>
          ))}
        </details>
      )}
      <div className="actions">
        {status === "completed" && (
          <button disabled={loading} onClick={() => void loadLogs()}>
            {loading ? "Fetching logs…" : "View sanitized GitHub logs"}
          </button>
        )}
        <a href={report}>Download diagnostic JSON</a>
        <a href={report + "?format=text&logs=true"}>
          Download text with stored evidence
        </a>
      </div>
      {display && (
        <details open>
          <summary>GitHub job log excerpt</summary>
          <label>
            Search logs{" "}
            <input value={find} onChange={(e) => setFind(e.target.value)} />
          </label>
          <pre>
            {lines.map((line, index) =>
              /\b(?:error|failed|warning)\b/i.test(line) ? (
                <mark key={index}>
                  {line}
                  {"\n"}
                </mark>
              ) : (
                line + "\n"
              ),
            )}
          </pre>
        </details>
      )}
    </section>
  );
}
