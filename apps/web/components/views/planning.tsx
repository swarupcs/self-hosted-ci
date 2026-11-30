"use client";

import { useState } from "react";
import { Editor } from "../ui";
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

export function Planning() {
  const [report, setReport] = useState<Report>();
  const serverOptions = useServerOptions();
  const options = (entries: string[]) =>
    entries.map((value) => ({ value, label: value || "Keep current" }));
  return (
    <section className="panel">
      <h2>Scheduler and cost planning</h2>
      <p>
        Replay up to 500 completed self-hosted jobs from the last seven days
        against today’s worker inventory. Scenario workers inherit the selected
        worker’s verified images and runtime requirements.
      </p>
      <Editor
        title="Compare scheduling scenario"
        label="Run replay"
        initial={{
          mode: "",
          strategy: "",
          maximum: null,
          worker: null,
          cpu: null,
          memoryMb: null,
          slots: null,
          extraWorker: false,
          dedicatedProfile: null,
          hourlyRates: {},
        }}
        jsonFields={["hourlyRates"]}
        options={{
          ...serverOptions,
          worker: serverOptions.serverId ?? [],
          mode: options(["", "single", "automatic", "repository"]),
          strategy: options(["", "priority", "least-loaded", "headroom"]),
        }}
        description="Enter hourly rates as a JSON object keyed by worker ID in one currency. To model a new dedicated worker, select a template worker, enable the additional worker and enter its profile name. Use automatic mode when comparing a larger fleet."
        submit={async (values) => {
          const {
            mode,
            strategy,
            maximum,
            cpu,
            memoryMb,
            slots,
            worker,
            dedicatedProfile,
            ...scenario
          } = values;
          const parseNumber = (value: unknown, label: string) => {
            if (value === null || value === "") return null;
            const number = Number(value);
            if (!Number.isFinite(number))
              throw new Error(`${label} must be a number`);
            return number;
          };
          setReport(
            await request("planning/replay", "POST", {
              ...scenario,
              mode: mode || undefined,
              strategy: strategy || undefined,
              maximum: parseNumber(maximum, "Maximum concurrency") ?? undefined,
              cpu: parseNumber(cpu, "CPU"),
              memoryMb: parseNumber(memoryMb, "Memory"),
              slots: parseNumber(slots, "Slots"),
              worker: worker || null,
              dedicatedProfile: dedicatedProfile || null,
            }),
          );
        }}
      />
      {!!serverOptions.serverId?.length && (
        <details>
          <summary>Worker IDs for hourly rates</summary>
          <ul className="list">
            {serverOptions.serverId.map(({ value, label }) => (
              <li key={value}>
                {label} · <code>{value}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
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
