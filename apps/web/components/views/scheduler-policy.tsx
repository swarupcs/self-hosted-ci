"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { Confirm, Editor } from "../ui";

type Settings = Record<string, unknown>;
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
  const query = useQuery({
    queryKey: ["scheduler-policy-proposals"],
    queryFn: () =>
      request<{
        enforced: boolean;
        user: string;
        current: Settings;
        proposals: Proposal[];
      }>("planning/policies"),
    refetchInterval: 20_000,
  });
  return (
    <section className="panel">
      <h2>Scheduler policy reviews</h2>
      <p>
        Preview a policy change against the current fleet. A second
        administrator must approve each proposal, including rollbacks.
      </p>
      {query.error && <p role="alert">{query.error.message}</p>}
      {query.data && (
        <>
          <p>
            {query.data.enforced
              ? "Direct scheduler edits are disabled."
              : "Direct scheduler edits are enabled."}
          </p>
          <Editor
            title="Preview a scheduler policy"
            label="Preview change"
            jsonFields={["change"]}
            initial={{ change: {} }}
            description='Enter the scheduler settings to change as JSON, for example {"maximum":4}.'
            submit={async ({ change }) =>
              setPreview(
                await request("planning/policies/preview", "POST", change),
              )
            }
          />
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
          <ul className="list">
            {query.data.proposals.map((proposal) => (
              <li key={proposal.id}>
                <strong>{proposal.reason}</strong> · {proposal.status}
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
                  <dt>{key}</dt>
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
