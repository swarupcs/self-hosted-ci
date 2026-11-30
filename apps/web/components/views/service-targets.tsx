"use client";

import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { Badge, Confirm, Editor, Empty, Loading } from "../ui";
import { useServerOptions } from "./repositories";

const example = {
  id: "",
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

type TargetResponse = {
  targets: Target[];
  status: { targets: Record<string, State[]> } | null;
};

export function ServiceTargets() {
  const query = useQuery({
    queryKey: ["service-targets"],
    queryFn: () => request<TargetResponse>("planning/targets"),
    refetchInterval: 60_000,
  });
  const repositories = useQuery({
    queryKey: ["target-repositories"],
    queryFn: () =>
      request<{ items: { id: string | number; name: string }[] }>(
        "repositories?size=200",
      ),
  });
  const profiles = useServerOptions().profile ?? [];
  const repoOptions = (repositories.data?.items ?? []).map(({ id, name }) => ({
    value: String(id),
    label: name,
  }));
  const scopedOptions = (
    first: string,
    options: typeof repoOptions,
    current?: string | null,
  ) => [
    { value: "", label: first },
    ...options,
    ...(current && !options.some(({ value }) => current === value)
      ? [{ value: current, label: current }]
      : []),
  ];
  const update = async (transform: (current: Target[]) => Target[]) => {
    const latest = await request<TargetResponse>("planning/targets");
    return request("planning/targets", "PATCH", transform(latest.targets));
  };
  const editor = (target?: Target) => {
    const initial = target
      ? Object.fromEntries(
          Object.entries(target).filter(([key]) => key !== "id"),
        )
      : example;
    return (
      <Editor
        title={target ? "Edit latency target" : "Add latency target"}
        label={target ? "Edit target" : "Add target"}
        primary={!target}
        initial={initial}
        numberFields={["queueSeconds", "provisionSeconds"]}
        fieldLabels={{
          id: "Target name",
          repositoryId: "Repository",
          queueSeconds: "Queue wait limit (seconds)",
          provisionSeconds: "Provisioning limit (seconds)",
          windowMinutes: "Window (minutes)",
          minSamples: "Minimum jobs per window",
        }}
        options={{
          repositoryId: scopedOptions(
            "All repositories",
            repoOptions,
            target?.repositoryId,
          ),
          profile: scopedOptions("All profiles", profiles, target?.profile),
        }}
        description="Use a short name with lowercase letters, numbers, and hyphens. Leave a latency limit blank to skip that measurement."
        submit={async (values) => {
          const id =
            target?.id ?? values.id.trim().toLowerCase().replace(/\s+/g, "-");
          await update((current) => {
            if (!target && current.some((entry) => entry.id === id))
              throw new Error("A target with this name already exists.");
            if (target && !current.some((entry) => entry.id === id))
              throw new Error("This target has been removed.");
            const next = { ...values, id };
            return target
              ? current.map((entry) => (entry.id === id ? next : entry))
              : [...current, next];
          });
        }}
      />
    );
  };
  return (
    <section className="panel">
      <div className="section-intro">
        <div>
          <h2>Latency targets</h2>
          <p>
            Raise an alert when queue wait or provisioning exceeds its limit for
            two complete windows.
          </p>
        </div>
        {query.data && editor()}
      </div>
      {query.error && <p role="alert">{query.error.message}</p>}
      {query.isLoading && <Loading label="Loading latency targets" />}
      {query.data?.targets.length === 0 && (
        <Empty title="No latency targets">
          Add a target for all workers or for a specific repository or profile.
        </Empty>
      )}
      {!!query.data?.targets.length && (
        <ul className="list">
          {query.data.targets.map((target) => (
            <li key={target.id}>
              <div className="section-intro">
                <div>
                  <strong>{target.id}</strong>
                  <p className="muted">
                    {target.repositoryId
                      ? (repoOptions.find(
                          ({ value }) => value === target.repositoryId,
                        )?.label ?? target.repositoryId)
                      : "All repositories"}{" "}
                    · {target.profile ?? "All profiles"}
                  </p>
                </div>
                <div className="actions">
                  {editor(target)}
                  <Confirm
                    label="Remove target"
                    detail={`Stop monitoring latency for ${target.id}.`}
                    danger
                    run={() =>
                      update((current) =>
                        current.filter(({ id }) => id !== target.id),
                      )
                    }
                  />
                </div>
              </div>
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
                    {metric === "queue" ? "Queue wait" : "Provisioning"} · limit{" "}
                    {goal}s ·{" "}
                    {sufficient
                      ? `p95 ${state.current.p95?.toFixed(1)}s (${state.current.count} samples)`
                      : "Waiting for samples"}
                    {state?.active && (
                      <>
                        {" "}
                        <Badge value="Alert open" tone="failed" />
                      </>
                    )}
                  </div>
                );
              })}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
