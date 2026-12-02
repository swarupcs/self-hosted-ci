"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Editor, Failure } from "../ui";
import { request } from "../../lib/api";
import { useServerOptions } from "./repositories";

type Replay = {
  unschedulable: number;
  p50Seconds: number | null;
  p95Seconds: number | null;
  estimatedCost: number;
  unpricedHours: number;
  jobs: { id: string; worker: string | null; waitSeconds: number | null }[];
};
type Report = {
  baseline: Replay;
  proposal: Replay;
  changed: number;
  matched: number;
  excluded: number;
  truncated: boolean;
  workers: { id: string; name: string }[];
  costs: {
    worker: string;
    name: string;
    repository: string;
    profile: string;
    hours: number;
    estimate: number | null;
  }[];
};
const number = (n: number | null) =>
  n === null ? "Unavailable" : n.toFixed(1);

type CapacityForecast = {
  state: "insufficient-data" | "at-limit" | "no-crossing" | "projected";
  expectedAt: string | null;
};
type AutoscaleDecision = {
  action:
    | "park"
    | "resume"
    | "hold"
    | "cloud-create"
    | "cloud-starting"
    | "cloud-stopping";
  worker: string | null;
  reason: string;
  hourlyCents: number;
  budgetCents: number;
  apply: boolean;
  forecasts: {
    worker: string;
    cpu: CapacityForecast;
    memory: CapacityForecast;
  }[];
};
function limitForecast(forecast: CapacityForecast) {
  if (forecast.expectedAt)
    return "limit expected " + new Date(forecast.expectedAt).toLocaleString();
  return {
    "insufficient-data": "needs more data",
    "at-limit": "at limit",
    "no-crossing": "within limit for the next 7 days",
    projected: "limit projected",
  }[forecast.state];
}
const autoscaleAction = {
  park: "Park",
  resume: "Resume",
  "cloud-create": "Provision",
  "cloud-starting": "Boot",
  "cloud-stopping": "Shut down",
} as const;
function AutoScaling() {
  const q = useQuery<{
    configured: boolean;
    decision: AutoscaleDecision | null;
  }>({
    queryKey: ["autoscaling"],
    queryFn: () => request("planning/autoscaling"),
    refetchInterval: 60000,
  });
  const d = q.data?.decision;
  if (q.error) return <Failure error={q.error} retry={() => q.refetch()} />;
  if (!q.data?.configured) return null;
  return (
    <section className="panel">
      <h2>Runner autoscaling</h2>
      {d ? (
        <>
          <p>
            {d.apply ? "Automatic changes enabled" : "Recommendation only"} ·
            Pool cost before decision {d.hourlyCents} of {d.budgetCents}{" "}
            cents/hour.
          </p>
          <p>
            {d.action === "hold"
              ? "Hold capacity"
              : autoscaleAction[d.action] + " " + d.worker}{" "}
            · {d.reason}
          </p>
          {!!d.forecasts?.length && (
            <details>
              <summary>Capacity forecasts</summary>
              <ul className="list">
                {d.forecasts.map((f) => (
                  <li key={f.worker}>
                    {f.worker} · CPU {limitForecast(f.cpu)} · Memory{" "}
                    {limitForecast(f.memory)}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      ) : (
        <p>Waiting for an assessment in automatic scheduling mode.</p>
      )}
    </section>
  );
}
export function Planning() {
  return (
    <>
      <AutoScaling />
      <ScenarioReplay />
    </>
  );
}

function ScenarioReplay() {
  const [report, setReport] = useState<Report>();
  const serverOptions = useServerOptions();
  const workers = serverOptions.serverId ?? [];
  const rateFields = Object.fromEntries(
    workers.map(({ value }) => [value, null]),
  );
  return (
    <section className="panel">
      <div className="section-intro">
        <div>
          <h2>Compare scheduling scenarios</h2>
          <p>
            Replay up to 500 completed jobs from the last seven days using
            today's workers.
          </p>
        </div>
        <Editor
          title="Compare scheduling scenarios"
          label="Run replay"
          submitLabel="Run replay"
          primary
          initial={{
            mode: "",
            strategy: "",
            maximum: null,
            capacity: {
              worker: null,
              cpu: null,
              memoryMb: null,
              slots: null,
              extraWorker: false,
              dedicatedProfile: null,
            },
            ...(workers.length ? { hourlyRates: rateFields } : {}),
          }}
          optionalGroups={["capacity", "hourlyRates"]}
          numberFields={[
            "maximum",
            "cpu",
            "memoryMb",
            "slots",
            ...workers.map(({ value }) => value),
          ]}
          fieldLabels={{
            mode: "Scheduling mode",
            strategy: "Placement strategy",
            capacity: "Optional worker changes",
            worker: "Worker to model",
            cpu: "CPU cores",
            slots: "Runner slots",
            extraWorker: "Model an additional worker",
            dedicatedProfile: "Profile for the additional worker",
            hourlyRates: "Optional hourly rates",
            ...Object.fromEntries(
              workers.map(({ value, label }) => [value, label]),
            ),
          }}
          options={{
            worker: [{ value: "", label: "Keep current workers" }, ...workers],
            dedicatedProfile: [
              { value: "", label: "Any compatible profile" },
              ...(serverOptions.profile ?? []),
            ],
            mode: [
              { value: "", label: "Keep current mode" },
              { value: "single", label: "Single active server" },
              { value: "automatic", label: "Automatic placement" },
              { value: "repository", label: "Repository assignments" },
            ],
            strategy: [
              { value: "", label: "Keep current strategy" },
              { value: "priority", label: "Worker priority" },
              { value: "least-loaded", label: "Least loaded" },
              { value: "headroom", label: "Most available capacity" },
            ],
          }}
          description="Leave fields blank to keep current settings. Enter hourly rates in one currency. Additional workers inherit the selected worker’s verified images."
          submit={async ({
            mode,
            strategy,
            maximum,
            capacity,
            hourlyRates = {},
          }) => {
            setReport(
              await request("planning/replay", "POST", {
                ...capacity,
                mode: mode || undefined,
                strategy: strategy || undefined,
                maximum: maximum ?? undefined,
                hourlyRates: Object.fromEntries(
                  Object.entries(hourlyRates).filter(
                    ([, rate]) => rate !== null,
                  ),
                ),
              }),
            );
          }}
        />
      </div>
      {report && (
        <>
          <p>
            {report.matched} jobs replayed · {report.excluded} lacked usable
            data · {report.changed} changed placement
            {report.truncated ? " · sample capped at 500 jobs" : ""}
          </p>
          <div className="table-wrap">
            <table>
              <caption>Replay comparison</caption>
              <thead>
                <tr>
                  <th>Measure</th>
                  <th>Current</th>
                  <th>Scenario</th>
                </tr>
              </thead>
              <tbody>
                {(
                  [
                    ["Queue wait p50 (s)", "p50Seconds"],
                    ["Queue wait p95 (s)", "p95Seconds"],
                    ["Unschedulable jobs", "unschedulable"],
                    ["Estimated job cost at entered rates", "estimatedCost"],
                    ["Unpriced job hours", "unpricedHours"],
                  ] as const
                ).map(([name, key]) => (
                  <tr key={key}>
                    <th scope="row">{name}</th>
                    <td>{number(report.baseline[key])}</td>
                    <td>{number(report.proposal[key])}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <details>
            <summary>Changed jobs</summary>
            <ul className="list">
              {report.proposal.jobs.map((job) => {
                const previous = report.baseline.jobs.find(
                  (p) => p.id === job.id,
                );
                if (
                  previous?.worker === job.worker &&
                  previous?.waitSeconds === job.waitSeconds
                )
                  return null;
                const label = (id: string | null | undefined) =>
                  report.workers.find((w) => w.id === id)?.name ??
                  "Unschedulable";
                return (
                  <li key={job.id}>
                    {job.id} · {label(previous?.worker)} → {label(job.worker)} ·{" "}
                    {number(previous?.waitSeconds ?? null)} →{" "}
                    {number(job.waitSeconds)} s
                  </li>
                );
              })}
            </ul>
          </details>
          {!!report.costs.length && (
            <div className="table-wrap">
              <table>
                <caption>Recorded allocation hours and estimated cost</caption>
                <thead>
                  <tr>
                    <th>Repository</th>
                    <th>Profile</th>
                    <th>Worker</th>
                    <th>Hours</th>
                    <th>Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {report.costs.map((row) => (
                    <tr
                      key={JSON.stringify([
                        row.worker,
                        row.repository,
                        row.profile,
                      ])}
                    >
                      <td>{row.repository}</td>
                      <td>{row.profile}</td>
                      <td>{row.name}</td>
                      <td>{number(row.hours)}</td>
                      <td>{number(row.estimate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
