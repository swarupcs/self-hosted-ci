"use client";

import Link from "next/link";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { useViewParams } from "../../lib/view-params";
import { Badge, Confirm, Editor, Empty, Loading } from "../ui";
import { useServerOptions } from "./repositories";

type Settings = Record<string, unknown> & {
  activeServerId: string | null;
  paused: boolean;
  mode: string;
  maximum: number;
  placementStrategy?: string;
  defaultProfile: string | null;
  maxQueueAgeHours: number;
  failover: { enabled: boolean; fallbackServerId: string | null };
};
const policyLabels: Record<string, string> = {
  mode: "Scheduling mode",
  placementStrategy: "Placement strategy",
  maximum: "Maximum concurrent runners",
  paused: "Pause new jobs",
  failover: "Automatic failover",
  enabled: "Enable failover",
  fallbackServerId: "Backup server",
  maxQueueAgeHours: "Maximum queue age (hours)",
};
const modes = [
  { value: "single", label: "Single active server" },
  { value: "automatic", label: "Automatic placement" },
  { value: "repository", label: "Repository assignments" },
];
const strategies = [
  { value: "priority", label: "Worker priority" },
  { value: "least-loaded", label: "Least loaded" },
  { value: "headroom", label: "Most available capacity" },
];
type Proposal = {
  id: string;
  proposer: string;
  reviewedBy?: string;
  reason: string;
  before: Settings;
  after: Settings;
  reverts?: string;
  status: "pending" | "applied" | "rejected";
};
type Preview = {
  before: Settings;
  after: Settings;
  impact: {
    beforeRepositories: number;
    afterRepositories: number;
    beforeWorkers: string[];
    afterWorkers: string[];
    changed: number;
    examples: { repository: string; before: string[]; after: string[] }[];
  };
};

export function SchedulerPolicy() {
  const [preview, setPreview] = useState<Preview>();
  const options = useServerOptions();
  const proposalId = useViewParams().get("proposal");
  const selected =
    proposalId &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(proposalId)
      ? proposalId
      : null;
  const query = useQuery({
    queryKey: ["scheduler-policy-proposals", selected],
    queryFn: () =>
      request<{
        enforced: boolean;
        user: string;
        current: Settings;
        proposals: Proposal[];
      }>(
        selected
          ? `planning/policies?proposal=${encodeURIComponent(selected)}`
          : "planning/policies",
      ),
    refetchInterval: 20_000,
  });
  const proposals = query.data?.proposals.filter(
    (proposal) => !selected || proposal.id === selected,
  );
  return (
    <section className="panel">
      <div className="section-intro">
        <div>
          <h2>Scheduler policy reviews</h2>
          <p>
            A second administrator approves proposed policy changes and
            rollbacks.
          </p>
        </div>
        {query.data && !selected && (
          <Editor
            title="Preview a scheduler policy"
            label="Preview change"
            submitLabel="Preview changes"
            primary={!preview}
            initial={{
              mode: query.data.current.mode,
              placementStrategy:
                query.data.current.placementStrategy ?? "priority",
              maximum: query.data.current.maximum,
              paused: query.data.current.paused,
              defaultProfile: query.data.current.defaultProfile,
              maxQueueAgeHours: query.data.current.maxQueueAgeHours,
              failover: query.data.current.failover,
            }}
            fieldLabels={policyLabels}
            optionalGroups={["failover"]}
            options={{ ...options, mode: modes, placementStrategy: strategies }}
            description="Adjust the settings you want to change. The next screen shows the effect on eligible repositories and workers."
            submit={async (change) =>
              setPreview(
                await request("planning/policies/preview", "POST", change),
              )
            }
          />
        )}
      </div>
      {query.error && <p role="alert">{query.error.message}</p>}
      {query.isLoading && <Loading label="Loading policy reviews" />}
      {query.data && (
        <>
          <p className="muted">
            {query.data.enforced
              ? "Approval is required for scheduler changes."
              : "Direct scheduler edits are also available."}
          </p>
          {preview && (
            <>
              <p>
                {preview.impact.beforeRepositories} →{" "}
                {preview.impact.afterRepositories} repositories with candidate
                workers. {preview.impact.changed} repository candidate lists
                changed.
              </p>
              <p>
                Workers {preview.impact.beforeWorkers.join(", ") || "None"} →{" "}
                {preview.impact.afterWorkers.join(", ") || "None"}
              </p>
              <PolicyDiff before={preview.before} after={preview.after} />
              {preview.impact.examples.length > 0 && (
                <details>
                  <summary>Changed repositories (up to 100)</summary>
                  <ul>
                    {preview.impact.examples.map((row) => (
                      <li key={row.repository}>
                        {row.repository} · {row.before.join(", ") || "None"} →{" "}
                        {row.after.join(", ") || "None"}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <Editor
                title="Request scheduler policy review"
                label="Request review"
                primary
                initial={{ reason: "" }}
                submit={async ({ reason }) => {
                  const change = Object.fromEntries(
                    Object.entries(preview.after).filter(
                      ([key, value]) =>
                        key !== "activeServerId" &&
                        JSON.stringify(value) !==
                          JSON.stringify(preview.before[key]),
                    ),
                  );
                  if (
                    preview.before.placementStrategy &&
                    !preview.after.placementStrategy
                  )
                    change.placementStrategy = "priority";
                  await request("planning/policies", "POST", {
                    change,
                    reason,
                    expectedBefore: preview.before,
                  });
                  setPreview(undefined);
                }}
              />
            </>
          )}
          {selected && (
            <p>
              <Link href="/planning?tab=policy-reviews">
                All policy proposals
              </Link>
            </p>
          )}
          {proposals?.length === 0 && !preview && (
            <Empty
              title={
                selected ? "Policy proposal not found" : "No policy proposals"
              }
            >
              {selected
                ? "Check the link or return to all policy proposals."
                : "Preview a change to start a review."}
            </Empty>
          )}
          <ul className="list">
            {proposals?.map((proposal) => (
              <li key={proposal.id}>
                <strong>{proposal.reason}</strong>{" "}
                <Badge
                  value={
                    proposal.status === "pending"
                      ? "Awaiting review"
                      : proposal.status
                  }
                />
                {proposal.reverts && (
                  <span> · Rollback of {proposal.reverts}</span>
                )}
                <p>
                  Requested by {proposal.proposer}
                  {proposal.reviewedBy &&
                    ` · Reviewed by ${proposal.reviewedBy}`}
                </p>
                <PolicyDiff before={proposal.before} after={proposal.after} />
                {proposal.status === "pending" && (
                  <div className="actions">
                    {proposal.proposer !== query.data?.user && (
                      <Confirm
                        label="Approve and apply"
                        primary={!!selected}
                        detail="Apply the reviewed settings to the scheduler immediately."
                        run={() =>
                          request(
                            `planning/policies/${proposal.id}/review`,
                            "POST",
                            { approve: true },
                          )
                        }
                      />
                    )}
                    <Confirm
                      label="Close proposal"
                      detail="Close this proposal without applying its changes."
                      run={() =>
                        request(
                          `planning/policies/${proposal.id}/review`,
                          "POST",
                          { approve: false },
                        )
                      }
                    />
                  </div>
                )}
                {proposal.status === "applied" && (
                  <Editor
                    title="Request a rollback"
                    label="Propose rollback"
                    initial={{ reason: "" }}
                    submit={({ reason }) =>
                      request(
                        `planning/policies/${proposal.id}/rollback`,
                        "POST",
                        { reason },
                      )
                    }
                  />
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function PolicyDiff({ before, after }: { before: Settings; after: Settings }) {
  return (
    <dl className="kv">
      {[...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(
        (key) => {
          const previous = JSON.stringify(before[key]),
            next = JSON.stringify(after[key]);
          return previous === next
            ? []
            : [
                <div key={key}>
                  <dt>
                    {policyLabels[key] ??
                      (key === "defaultProfile"
                        ? "Default runner profile"
                        : key)}
                  </dt>
                  <dd>
                    {previous ?? "Default"} → {next ?? "Default"}
                  </dd>
                </div>,
              ];
        },
      )}
    </dl>
  );
}
