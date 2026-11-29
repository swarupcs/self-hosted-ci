"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { Failure, Loading, KeyValues } from "../ui";

type Forecast = {
  state: "insufficient-data" | "projected" | "at-limit" | "no-crossing";
  latest: number | null;
  limit: number;
  samples: number;
  expectedAt: string | null;
};
type Worker = {
  id: string;
  name: string;
  architecture: string | null;
  forecasts: { cpu: Forecast; memory: Forecast; disk: Forecast } | null;
  profiles: {
    name: string;
    allocations: number;
    cpuHours: number;
    memoryGibHours: number;
    diskGibHours: number;
  }[];
  reliability: {
    attempts: number;
    provisioningFailures: number;
    queueSamples: number;
    queueP50Seconds: number | null;
    queueP95Seconds: number | null;
    pressureSamples: number;
    samples: number;
    recoveredEpisodes: number;
    recoveryP50Seconds: number | null;
  };
};

const seconds = (value: number | null) =>
  value == null ? "Unavailable" : `${Math.round(value)} s`;
const summary = (value: Forecast, unit: string) => {
  const state =
    value.state === "projected" && value.expectedAt
      ? new Date(value.expectedAt).toLocaleString()
      : {
          "at-limit": "Limit reached",
          "no-crossing": "No crossing projected in seven days",
          "insufficient-data": "Insufficient recent history",
          projected: "Unavailable",
        }[value.state];
  const latest =
    value.latest === null
      ? "No measurement"
      : `Last measured ${value.latest.toFixed(1)} ${unit}`;
  return `${state} · ${latest} · limit ${value.limit} ${unit} · ${value.samples} hourly samples`;
};

export function WorkerInsights() {
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: ["worker-insights"],
    queryFn: () => request<{ workers: Worker[] }>("scheduling/worker-insights"),
    enabled: open,
    staleTime: 60_000,
  });
  return (
    <details
      className="panel"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Worker forecasts and reliability</summary>
      <p className="muted">
        The last seven days of observations. Forecasts project recent hourly
        trends against configured limits.
      </p>
      {q.isLoading && <Loading />}
      {q.error && <Failure error={q.error} retry={() => q.refetch()} />}
      {q.data?.workers.map((worker) => (
        <article key={worker.id}>
          <h3>
            {worker.name} · {worker.architecture ?? "Architecture unavailable"}
          </h3>
          {worker.forecasts && (
            <KeyValues
              entries={[
                ["CPU ceiling", summary(worker.forecasts.cpu, "%")],
                ["Memory ceiling", summary(worker.forecasts.memory, "%")],
                ["Disk floor", summary(worker.forecasts.disk, "GiB")],
              ]}
            />
          )}
          <KeyValues
            entries={[
              [
                "Queue wait p50 / p95",
                `${seconds(worker.reliability.queueP50Seconds)} / ${seconds(worker.reliability.queueP95Seconds)} (${worker.reliability.queueSamples} observed jobs)`,
              ],
              [
                "Provisioning failures",
                `${worker.reliability.provisioningFailures} / ${worker.reliability.attempts} attempts`,
              ],
              [
                "Pressure samples",
                `${worker.reliability.pressureSamples} / ${worker.reliability.samples}`,
              ],
              [
                "Pressure recovery p50",
                `${seconds(worker.reliability.recoveryP50Seconds)} (${worker.reliability.recoveredEpisodes} observed episodes)`,
              ],
            ]}
          />
          {!!worker.profiles.length && (
            <div className="table-wrap">
              <table>
                <caption>Reserved profile demand</caption>
                <thead>
                  <tr>
                    <th>Profile</th>
                    <th>Allocations</th>
                    <th>CPU-hours</th>
                    <th>Memory GiB-hours</th>
                    <th>Disk GiB-hours</th>
                  </tr>
                </thead>
                <tbody>
                  {[...worker.profiles]
                    .sort((a, b) => b.cpuHours - a.cpuHours)
                    .map((profile) => (
                      <tr key={profile.name}>
                        <th scope="row">{profile.name}</th>
                        <td>{profile.allocations}</td>
                        <td>{profile.cpuHours.toFixed(1)}</td>
                        <td>{profile.memoryGibHours.toFixed(1)}</td>
                        <td>{profile.diskGibHours.toFixed(1)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}
        </article>
      ))}
      {q.data?.workers.length === 0 && <p>No enrolled workers.</p>}
    </details>
  );
}
