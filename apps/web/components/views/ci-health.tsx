"use client";

import { useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, request } from "../../lib/api";
import { Failure, Loading, duration } from "../ui";

type Trend = {
  repository: string;
  workflow: string;
  repositoryId: string;
  workflowId: string;
  currentRuns: number;
  previousRuns: number;
  currentSuccesses: number;
  previousSuccesses: number;
  currentDuration: number | null;
  previousDuration: number | null;
  currentQueue: number | null;
  previousQueue: number | null;
};
type Flake = {
  repository: string;
  workflow: string;
  source: string;
  name: string;
  occurrences: number;
  runId: string;
  failedAttempt: number;
  passedAttempt: number;
};
type Report = {
  trends: { workflows: Trend[]; capped: boolean };
  flakes: { tests: Flake[]; capped: boolean };
};

function rate(count: number, total: number) {
  return total ? `${Math.round((count / total) * 100)}%` : "No data";
}
const compare = (before: string, after: string) => `${before} → ${after}`;
function WorkflowTrends({ data }: { data: Report["trends"] }) {
  return (
    <section className="panel">
      <h3>Workflow trends</h3>
      <p>
        Previous period → current period for completed default-branch push runs.
      </p>
      {data.capped && (
        <p>Showing up to 50 workflows from the latest 5,000 observed runs.</p>
      )}
      {data.workflows.length ? (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Workflow trends</caption>
            <thead>
              <tr>
                <th>Workflow</th>
                <th>Completed runs</th>
                <th>Success rate</th>
                <th>Median job span</th>
                <th>Median queue time</th>
              </tr>
            </thead>
            <tbody>
              {data.workflows.map((w) => (
                <tr key={w.repositoryId + ":" + w.workflowId}>
                  <th scope="row">
                    {w.repository} · {w.workflow}
                  </th>
                  <td>
                    {compare(String(w.previousRuns), String(w.currentRuns))}
                  </td>
                  <td>
                    {compare(
                      rate(w.previousSuccesses, w.previousRuns),
                      rate(w.currentSuccesses, w.currentRuns),
                    )}
                  </td>
                  <td>
                    {compare(
                      duration(w.previousDuration),
                      duration(w.currentDuration),
                    )}
                  </td>
                  <td>
                    {compare(
                      duration(w.previousQueue),
                      duration(w.currentQueue),
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>
          No completed default-branch pushes were observed in these periods.
        </p>
      )}
    </section>
  );
}

function FlakyTests({ data }: { data: Report["flakes"] }) {
  return (
    <section className="panel">
      <h3>Flaky-test evidence</h3>
      <p>
        Shows JUnit tests that failed and later passed on a separate attempt of
        the same run.
      </p>
      {data.capped && (
        <p>
          Showing up to 50 tests from the latest 120 eligible JUnit reports.
        </p>
      )}
      {data.tests.length ? (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Flaky-test evidence</caption>
            <thead>
              <tr>
                <th>Test</th>
                <th>Workflow</th>
                <th>Affected runs</th>
                <th>Latest evidence</th>
              </tr>
            </thead>
            <tbody>
              {data.tests.map((t, i) => (
                <tr key={t.runId + ":" + t.source + ":" + i}>
                  <th scope="row">
                    {t.name}
                    <p className="muted">{t.source}</p>
                  </th>
                  <td>
                    {t.repository} · {t.workflow}
                  </td>
                  <td>{t.occurrences}</td>
                  <td>
                    <Link href={`/runs/${t.runId}?tab=attempts`}>
                      Run #{t.runId}
                    </Link>{" "}
                    · failed on attempt {t.failedAttempt}, passed on{" "}
                    {t.passedAttempt}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>No retry-confirmed test failures were found in these reports.</p>
      )}
    </section>
  );
}

type Usage = {
  architecture: string;
  jobs: number;
  measured: number;
  seconds: number;
};

function RunnerCost({ days }: { days: number }) {
  const [hourly, setHourly] = useState("");
  const [minute, setMinute] = useState("");
  const [currency, setCurrency] = useState("USD");
  const q = useQuery<{ usage: Usage[] }>({
    queryKey: ["ci-cost", days],
    queryFn: () => request(`analytics/ci-cost?days=${days}`),
  });
  const usage = q.data?.usage ?? [];
  const seconds = usage.reduce((sum, line) => sum + line.seconds, 0);
  const measured = usage.reduce((sum, line) => sum + line.measured, 0);
  const missing = usage.reduce(
    (sum, line) => sum + line.jobs - line.measured,
    0,
  );
  const validRate = (value: string) =>
    value.trim() !== "" &&
    Number.isFinite(Number(value)) &&
    Number(value) >= 0 &&
    Number(value) <= 1_000_000;
  const costs =
    validRate(hourly) && validRate(minute) && measured > 0
      ? {
          worker: (Number(hourly) * seconds) / 3600,
          github: (Number(minute) * seconds) / 60,
        }
      : null;
  const money = (value: number) =>
    new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
      maximumFractionDigits: 4,
    }).format(value);
  return (
    <section className="panel">
      <h3>Runner cost comparison</h3>
      <p>
        Compare the same measured job time at your own rates. Estimates use
        active job time and exclude idle capacity and billing adjustments.
      </p>
      {q.isLoading && <Loading />}
      {q.error && <Failure error={q.error} retry={() => q.refetch()} />}
      {q.data && !usage.length && (
        <p>
          No completed jobs with confirmed managed runners were found in this
          period.
        </p>
      )}
      {usage.length > 0 && (
        <>
          <ul className="list">
            {usage.map((u) => (
              <li key={u.architecture}>
                {u.architecture} · {duration(u.seconds)} measured across{" "}
                {u.measured} jobs
              </li>
            ))}
          </ul>
          {missing > 0 && (
            <p>
              {missing} completed jobs lacked usable timing and were excluded
              from estimates.
            </p>
          )}
          <div className="toolbar">
            <label>
              Currency{" "}
              <select
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
              >
                {["USD", "EUR", "GBP", "INR", "CAD", "AUD"].map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </label>
            <label>
              Self-hosted rate per hour{" "}
              <input
                type="number"
                min="0"
                max="1000000"
                step="any"
                value={hourly}
                onChange={(e) => setHourly(e.target.value)}
              />
            </label>
            <label>
              GitHub-hosted rate per minute{" "}
              <input
                type="number"
                min="0"
                max="1000000"
                step="any"
                value={minute}
                onChange={(e) => setMinute(e.target.value)}
              />
            </label>
          </div>
          {costs ? (
            <dl>
              <dt>Estimated self-hosted cost</dt>
              <dd>{money(costs.worker)}</dd>
              <dt>Estimated GitHub-hosted cost for the same work</dt>
              <dd>{money(costs.github)}</dd>
              <dt>Estimated savings</dt>
              <dd>{money(costs.github - costs.worker)}</dd>
            </dl>
          ) : (
            measured > 0 && (
              <p>Enter both rates as nonnegative numbers to compare costs.</p>
            )
          )}
        </>
      )}
    </section>
  );
}

function WeeklyDownload() {
  const download = useMutation({
    mutationFn: async () => {
      const response = await fetch(
        api + "/api/v1/analytics/ci-health/weekly.md",
        { credentials: "include", cache: "no-store" },
      );
      if (!response.ok) throw new Error("Weekly summary download failed");
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download =
        response.headers
          .get("content-disposition")
          ?.match(/ci-weekly-\d{4}-\d{2}-\d{2}\.md/)?.[0] ?? "ci-weekly.md";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    onError: (error) => toast.error(error.message),
  });
  return (
    <button
      type="button"
      disabled={download.isPending}
      onClick={() => download.mutate()}
    >
      Download weekly summary
    </button>
  );
}

export function CiHealth() {
  const [days, setDays] = useState(7);
  const q = useQuery<Report>({
    queryKey: ["ci-health", days],
    queryFn: () => request(`analytics/ci-health?days=${days}`),
  });
  return (
    <>
      <div className="toolbar">
        <label>
          Report period{" "}
          <select
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
          </select>
        </label>
        <WeeklyDownload />
      </div>
      {q.isLoading && <Loading />}
      {q.error && <Failure error={q.error} retry={() => q.refetch()} />}
      {q.data && (
        <>
          <WorkflowTrends data={q.data.trends} />
          <FlakyTests data={q.data.flakes} />
        </>
      )}
      <RunnerCost days={days} />
    </>
  );
}
