"use client";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { Loading, Failure } from "../ui";

type Plan = {
  totalTests: number;
  sampleRuns: number;
  branch: string;
  parallelSeconds: number;
  estimatedSavingsSeconds: number;
  shards: {
    shard: number;
    estimatedSeconds: number;
    tests: { id: string; name: string; seconds: number }[];
  }[];
};
export function TestShards({ id }: { id: string }) {
  const [count, setCount] = useState(4);
  const q = useQuery<Plan>({
    queryKey: ["test-shards", id, count],
    queryFn: () => request(`runs/${id}/test-shards?shards=${count}`),
  });
  return (
    <section className="panel">
      <h3>Plan test shards</h3>
      <label>
        Parallel jobs{" "}
        <select
          value={count}
          onChange={(e) => setCount(Number(e.target.value))}
        >
          {Array.from({ length: 15 }, (_, i) => (
            <option key={i + 2}>{i + 2}</option>
          ))}
        </select>
      </label>
      {q.isLoading && <Loading />}
      {q.error && <Failure error={q.error} retry={() => q.refetch()} />}
      {q.data &&
        (q.data.totalTests ? (
          <>
            <p>
              {q.data.totalTests} tests from {q.data.sampleRuns} successful runs
              on {q.data.branch}. Estimated test time is{" "}
              {Math.ceil(q.data.parallelSeconds)} s, saving{" "}
              {Math.floor(q.data.estimatedSavingsSeconds)} s before setup
              overhead.
            </p>
            <ul className="list">
              {q.data.shards.map((s) => (
                <li key={s.shard}>
                  Shard {s.shard} · {s.tests.length} tests ·{" "}
                  {Math.ceil(s.estimatedSeconds)} s
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => {
                const url = URL.createObjectURL(
                  new Blob([JSON.stringify(q.data, null, 2)], {
                    type: "application/json",
                  }),
                );
                const link = document.createElement("a");
                link.href = url;
                link.download = `run-${id}-shards.json`;
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
              }}
            >
              Download shard plan
            </button>
          </>
        ) : (
          <p>
            Publish JUnit timings from a successful push to {q.data.branch} to
            estimate parallel test time.
          </p>
        ))}
    </section>
  );
}
