"use client";

import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { Editor } from "../ui";

const example = {
  id: "fleet",
  repositoryId: null,
  profile: null,
  queueSeconds: 120,
  provisionSeconds: 90,
  windowMinutes: 60,
  minSamples: 20,
};
type Target = Omit<
  typeof example,
  "repositoryId" | "profile" | "queueSeconds" | "provisionSeconds"
> & {
  repositoryId: string | null;
  profile: string | null;
  queueSeconds: number | null;
  provisionSeconds: number | null;
};
type State = {
  metric: "queue" | "provision";
  active: boolean;
  current: { count: number; p95: number | null };
};

export function ServiceTargets() {
  const query = useQuery({
    queryKey: ["service-targets"],
    queryFn: () =>
      request<{
        targets: Target[];
        status: { targets: Record<string, State[]> } | null;
      }>("planning/targets"),
    refetchInterval: 60_000,
  });
  return (
    <section className="panel">
      <h2>Latency targets</h2>
      <p>
        An alert opens after two complete windows exceed the p95 target with
        enough samples. Subscribe under Notifications to receive alerts and
        recovery events.
      </p>
      {query.error && <p role="alert">{query.error.message}</p>}
      {query.data && (
        <>
          <Editor
            title="Edit latency targets"
            jsonFields={["targets"]}
            initial={{
              targets: query.data.targets.length
                ? query.data.targets
                : [example],
            }}
            description="Leave repositoryId and profile null for fleet-wide targets. Set a threshold to null to disable that metric. Enter an empty array to remove all targets."
            submit={({ targets }) =>
              request("planning/targets", "PATCH", targets)
            }
          />
          {query.data.targets.length === 0 && (
            <p>No latency targets configured.</p>
          )}
          <ul className="list">
            {query.data.targets.map((target) => (
              <li key={target.id}>
                <strong>{target.id}</strong> ·{" "}
                {target.repositoryId ?? "All repositories"} ·{" "}
                {target.profile ?? "All profiles"}
                {(["queue", "provision"] as const).map((metric) => {
                  const goal =
                    metric === "queue"
                      ? target.queueSeconds
                      : target.provisionSeconds;
                  if (goal === null) return null;
                  const state = query.data?.status?.targets[target.id]?.find(
                    (state) => state.metric === metric,
                  );
                  const sufficient =
                    state &&
                    state.current.count >= target.minSamples &&
                    state.current.p95 !== null;
                  return (
                    <div key={metric}>
                      {metric === "queue" ? "Queue" : "Provisioning"} · target{" "}
                      {goal}s ·{" "}
                      {sufficient
                        ? `p95 ${state.current.p95?.toFixed(1)}s (${state.current.count} samples)`
                        : "Insufficient samples"}
                      {state?.active && " · Alert open"}
                    </div>
                  );
                })}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
