"use client";

import { useQuery } from "@tanstack/react-query";
import { ApiError, request } from "../../lib/api";
import { Confirm, KeyValues } from "../ui";

type Provenance = {
  attempt: number;
  sourceCommit: string | null;
  runnerImage: string | null;
  runnerImageDigest: string | null;
  workflow: { path: string; blob: string } | null;
  workflowUrl: string | null;
  runUrl: string | null;
  referencedWorkflows: { path: string; sha: string }[];
  artifacts: {
    id: string;
    name: string;
    digest: string | null;
    expired: boolean;
  }[];
  artifactStatus: "available" | "partial" | "unavailable";
  collectedAt: string | null;
  canCollect: boolean;
};

export function BuildProvenance({ id }: { id: string }) {
  const path = `jobs/${id}/provenance`;
  const query = useQuery({
    queryKey: ["build-provenance", id],
    queryFn: () => request<Provenance>(path),
    refetchInterval: 30_000,
    retry: false,
  });
  const data = query.data;
  if (query.error instanceof ApiError && query.error.status === 404)
    return null;
  return (
    <section className="panel">
      <h3>Build provenance</h3>
      {query.error && <p role="alert">{query.error.message}</p>}
      {data && (
        <>
          <KeyValues
            entries={[
              [
                "Run attempt",
                data.runUrl ? (
                  <a href={data.runUrl} target="_blank" rel="noreferrer">
                    GitHub attempt {data.attempt}
                  </a>
                ) : (
                  data.attempt
                ),
              ],
              [
                "Source commit",
                data.sourceCommit && <code>{data.sourceCommit}</code>,
              ],
              [
                "Workflow revision",
                data.workflow && (
                  <>
                    {data.workflowUrl ? (
                      <a
                        href={data.workflowUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {data.workflow.path}
                      </a>
                    ) : (
                      data.workflow.path
                    )}{" "}
                    · <code>{data.workflow.blob}</code>
                  </>
                ),
              ],
              [
                "Runner image digest",
                data.runnerImageDigest && (
                  <code title={data.runnerImage ?? undefined}>
                    {data.runnerImageDigest}
                  </code>
                ),
              ],
              [
                "Last collected",
                data.collectedAt && new Date(data.collectedAt).toLocaleString(),
              ],
            ]}
          />
          {data.canCollect && (
            <Confirm
              label={
                data.collectedAt ? "Refresh provenance" : "Collect provenance"
              }
              detail="Read the completed workflow and its artifact checksums from GitHub."
              run={() => request(path, "POST", { attempt: data.attempt })}
            />
          )}
          {!!data.referencedWorkflows.length && (
            <details>
              <summary>Referenced workflows</summary>
              <ul className="list">
                {data.referencedWorkflows.map((workflow) => (
                  <li key={workflow.path + workflow.sha}>
                    {workflow.path} · <code>{workflow.sha}</code>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <h4>Workflow run artifacts</h4>
          {data.artifactStatus === "unavailable" ? (
            <p>GitHub artifact checksums are unavailable.</p>
          ) : (
            <p>
              Checksums reported by GitHub for the whole run.{" "}
              {data.artifactStatus === "partial"
                ? "Showing up to 100 artifacts."
                : ""}
            </p>
          )}
          {data.artifactStatus === "available" && !data.artifacts.length && (
            <p>No artifacts reported.</p>
          )}
          <ul className="list">
            {data.artifacts.map((artifact) => (
              <li key={artifact.id}>
                {artifact.name}
                {artifact.expired && " (expired)"} ·{" "}
                {artifact.digest ? (
                  <code>{artifact.digest}</code>
                ) : (
                  "Checksum unavailable"
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
