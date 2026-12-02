"use client";
import { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { request } from "../../lib/api";
import { Badge, Failure, Loading, duration } from "../ui";

type Attempt = {
  id: string;
  attempt: number;
  branch: string | null;
  status: string;
  conclusion: string | null;
};
type Job = {
  outcome: string;
  queueSeconds: number | null;
  runSeconds: number | null;
};
type Comparison = {
  current: Attempt & { count: number };
  baseline: Attempt & { count: number };
  capped: boolean;
  unnamed: number;
  rows: {
    name: string;
    match: "matched" | "added" | "removed" | "ambiguous";
    current: Job | null;
    baseline: Job | null;
  }[];
};

const key = (item: Attempt) => item.id + ":" + item.attempt;
const delta = (before: number | null, after: number | null) => {
  if (before === null || after === null) return "No data";
  const difference = after - before;
  return difference === 0
    ? "0s"
    : (difference > 0 ? "+" : "−") + duration(Math.abs(difference));
};

export function RunComparison({
  id,
  attempt,
}: {
  id: string;
  attempt: number;
}) {
  const [selected, setSelected] = useState(attempt);
  const [baselineKey, setBaselineKey] = useState("");
  const [changesOnly, setChangesOnly] = useState(false);
  const options = useQuery<{ attempts: Attempt[] }>({
    queryKey: ["comparison-options", id],
    queryFn: () => request(`runs/${id}/comparison/options`),
  });
  const current = options.data?.attempts.find(
    (a) => a.id === id && a.attempt === selected,
  );
  const candidates =
    options.data?.attempts.filter((a) => !current || key(a) !== key(current)) ??
    [];
  const baseline = candidates.find((a) => key(a) === baselineKey);
  const comparison = useQuery<Comparison>({
    queryKey: [
      "comparison",
      id,
      current?.attempt,
      baseline?.id,
      baseline?.attempt,
    ],
    queryFn: () =>
      request(
        `runs/${id}/comparison?attempt=${current!.attempt}&baseline=${baseline!.id}&baselineAttempt=${baseline!.attempt}`,
      ),
    enabled: !!(current && baseline),
  });
  const data = comparison.data;
  const rows = data?.rows.filter(
    (row) =>
      !changesOnly ||
      row.match !== "matched" ||
      row.current?.outcome !== row.baseline?.outcome ||
      row.current?.queueSeconds !== row.baseline?.queueSeconds ||
      row.current?.runSeconds !== row.baseline?.runSeconds,
  );
  return (
    <section className="panel">
      <h3>Compare workflow attempts</h3>
      {options.isLoading && <Loading />}
      {options.error && (
        <Failure error={options.error} retry={() => options.refetch()} />
      )}
      {options.data &&
        (candidates.length && current ? (
          <div className="toolbar">
            <label>
              Current attempt{" "}
              <select
                value={selected}
                onChange={(e) => setSelected(Number(e.target.value))}
              >
                {options.data.attempts
                  .filter((a) => a.id === id)
                  .map((a) => (
                    <option key={key(a)} value={a.attempt}>
                      {a.attempt} · {a.conclusion ?? a.status}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Compare with{" "}
              <select
                value={baseline?.id ? baselineKey : ""}
                onChange={(e) => setBaselineKey(e.target.value)}
              >
                <option value="">Select an attempt</option>
                {candidates.map((a) => (
                  <option key={key(a)} value={key(a)}>
                    #{a.id} · attempt {a.attempt} ·{" "}
                    {a.branch ?? "Unknown branch"} · {a.conclusion ?? a.status}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : (
          <p>
            Another synchronized attempt of this workflow is needed for
            comparison.
          </p>
        ))}
      {comparison.isFetching && !data && <Loading />}
      {comparison.error && (
        <Failure error={comparison.error} retry={() => comparison.refetch()} />
      )}
      {data && (
        <>
          <p>
            <Link href={`/runs/${data.baseline.id}`}>
              Baseline #{data.baseline.id}
            </Link>{" "}
            · {data.baseline.count} jobs ·{" "}
            <Badge value={data.baseline.conclusion ?? data.baseline.status} /> →{" "}
            <Link href={`/runs/${data.current.id}`}>
              Current #{data.current.id}
            </Link>{" "}
            · {data.current.count} jobs ·{" "}
            <Badge value={data.current.conclusion ?? data.current.status} />
          </p>
          {data.capped ? (
            <p>
              Job comparison is available for attempts with up to 500 jobs each.
            </p>
          ) : (
            <>
              {data.unnamed > 0 && (
                <p>{data.unnamed} jobs without names could not be matched.</p>
              )}
              <label>
                <input
                  type="checkbox"
                  checked={changesOnly}
                  onChange={(e) => setChangesOnly(e.target.checked)}
                />{" "}
                Show changes only
              </label>
              {rows?.length ? (
                <div className="table-wrap">
                  <table>
                    <caption>Job changes from baseline to current</caption>
                    <thead>
                      <tr>
                        <th>Job</th>
                        <th>Outcome</th>
                        <th>Queue time change</th>
                        <th>Run time change</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => (
                        <tr key={row.name}>
                          <th scope="row">{row.name}</th>
                          <td>
                            {row.match === "matched"
                              ? `${row.baseline!.outcome} → ${row.current!.outcome}`
                              : row.match === "ambiguous"
                                ? "Repeated job name"
                                : `${row.match} · ${(row.current ?? row.baseline)?.outcome}`}
                          </td>
                          <td>
                            {delta(
                              row.baseline?.queueSeconds ?? null,
                              row.current?.queueSeconds ?? null,
                            )}
                          </td>
                          <td>
                            {delta(
                              row.baseline?.runSeconds ?? null,
                              row.current?.runSeconds ?? null,
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p>
                  {changesOnly
                    ? "No changes in the synchronized job outcomes or timings."
                    : "No named jobs are synchronized for these attempts."}
                </p>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

type SavedRun = {
  id: string;
  repository: string;
  name: string | null;
  branch: string | null;
  status: string;
  conclusion: string | null;
};
const savedRunsKey = ["saved-runs"] as const;
function useSavedRuns() {
  return useQuery<{ runs: SavedRun[]; limit: number }>({
    queryKey: savedRunsKey,
    queryFn: () => request("saved-runs"),
  });
}

export function SavedRunButton({ id }: { id: string }) {
  const q = useSavedRuns();
  const client = useQueryClient();
  const saved = !!q.data?.runs.some((run) => run.id === id);
  const mutation = useMutation({
    mutationFn: () => request(`saved-runs/${id}`, saved ? "DELETE" : "PUT"),
    onSuccess: () => client.invalidateQueries({ queryKey: savedRunsKey }),
    onError: (error) => toast.error(error.message),
  });
  if (q.error && !q.data)
    return (
      <button type="button" onClick={() => q.refetch()}>
        Retry loading saved runs
      </button>
    );
  return (
    <button
      type="button"
      disabled={q.isLoading || mutation.isPending}
      aria-pressed={saved}
      onClick={() => mutation.mutate()}
    >
      {saved ? "Remove saved run" : "Save run"}
    </button>
  );
}

export function SavedRuns() {
  const q = useSavedRuns();
  return (
    <details className="panel">
      <summary>Saved runs{q.data ? ` · ${q.data.runs.length}` : ""}</summary>
      {q.isLoading && <Loading />}
      {q.error && !q.data && (
        <Failure error={q.error} retry={() => q.refetch()} />
      )}
      {q.data &&
        (q.data.runs.length ? (
          <ul className="list">
            {q.data.runs.map((run) => (
              <li key={run.id}>
                <Link href={`/runs/${run.id}`}>
                  {run.repository} · {run.name ?? run.id}
                </Link>{" "}
                <Badge value={run.conclusion ?? run.status} />{" "}
                {run.branch && <span className="muted">{run.branch}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p>Open a workflow run and select Save run to keep it here.</p>
        ))}
    </details>
  );
}
