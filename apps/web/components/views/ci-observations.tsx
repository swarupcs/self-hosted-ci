"use client";

import { useEffect, useState } from "react";
import { request } from "../../lib/api";

type Log = { id: string; source: string; text: string; created_at: string };
type Report = {
  source: string;
  total: number;
  failed: number;
  skipped: number;
  failures: {
    id: string;
    name: string;
    suspectedFlaky: boolean;
    observations: number;
  }[];
};
type Page = { logs: Log[]; reports?: Report[]; cursor: string };

export function CiObservations({
  id,
  attempt,
  active,
  scope = "run",
}: {
  id: string;
  attempt: number;
  active: boolean;
  scope?: "run" | "job";
}) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ logs: Log[]; reports: Report[] }>({
    logs: [],
    reports: [],
  });
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!open) return;
    let stopped = false;
    let cursor = "0";
    let delay: ReturnType<typeof setTimeout> | undefined;
    let logs: Log[] = [];
    const update = async () => {
      try {
        const page = await request<Page>(
          `${scope === "job" ? "jobs" : "runs"}/${id}/observations?attempt=${attempt}&after=${cursor}`,
        );
        if (stopped) return;
        cursor = page.cursor;
        logs = [...logs, ...page.logs].slice(-160);
        setData({ logs, reports: page.reports ?? [] });
        setError(false);
        if (page.logs.length === 25 || active)
          delay = setTimeout(
            () => void update(),
            page.logs.length === 25 ? 0 : 2500,
          );
      } catch {
        if (stopped) return;
        if (scope === "job") {
          logs = [];
          cursor = "0";
          setData({ logs, reports: [] });
        }
        setError(true);
        if (active) delay = setTimeout(() => void update(), 5000);
      }
    };
    void update();
    return () => {
      stopped = true;
      clearTimeout(delay);
    };
  }, [open, id, attempt, active, scope]);
  return (
    <details
      onToggle={(e) => {
        const visible = e.currentTarget.open;
        setOpen(visible);
        if (!visible && scope === "job") {
          setData({ logs: [], reports: [] });
          setError(false);
        }
      }}
    >
      <summary>
        {scope === "job"
          ? "Streamed job output"
          : "Streamed step output and JUnit results"}
      </summary>
      <p className="muted">
        Shows output from workflow steps using the observation action.
      </p>
      {error && <p role="alert">Could not read CI observations.</p>}
      {!!data.logs.length && (
        <pre>
          {data.logs.map((log) => `[${log.source}] ${log.text}`).join("\n")}
        </pre>
      )}
      {data.reports.map((report, index) => (
        <article key={`${report.source}-${index}`}>
          <h3>{report.source}</h3>
          <p>
            {report.total} tests · {report.failed} failed · {report.skipped}{" "}
            skipped
          </p>
          <ul className="list">
            {report.failures.map((test) => (
              <li key={test.id}>
                {test.name}
                {test.suspectedFlaky &&
                  ` · Suspected flaky (${test.observations} same-commit observations)`}
              </li>
            ))}
          </ul>
        </article>
      ))}
      {!data.logs.length && !data.reports.length && !error && (
        <p>No observations recorded for this attempt.</p>
      )}
    </details>
  );
}
