"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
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
      </div>
      {q.isLoading && <Loading />}
      {q.error && <Failure error={q.error} retry={() => q.refetch()} />}
      {q.data && (
        <>
          <WorkflowTrends data={q.data.trends} />
          <FlakyTests data={q.data.flakes} />
        </>
      )}
    </>
  );
}
