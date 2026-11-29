"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { Badge, Confirm, Editor, Failure, Loading, timeAgo } from "../ui";

type Reviewer = { id: string; email: string };
type Item = {
  id: string;
  repository: string | null;
  observedAt: string;
  detail: {
    categories?: { workflowId: number; changed: string[] }[];
    defaultBranch?: boolean;
    branchChange?: { before: string; after: string };
    revisions?: { workflowId: number; before: string; after: string }[];
  };
  review: { state: string; assignee: string | null } | null;
};

function WorkflowDiff({
  event,
  workflowId,
}: {
  event: string;
  workflowId: number;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string>();
  const path = `workflow-drift/${event}/${workflowId}`;
  const q = useQuery({
    queryKey: [path],
    queryFn: () =>
      request<{
        observed: string;
        repair: string | null;
        fingerprint: string | null;
      }>(path + "/diff"),
    enabled: open,
    retry: false,
  });
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Workflow {workflowId} diff</summary>
      {q.isLoading && <Loading />}
      {q.error && <Failure error={q.error} retry={() => q.refetch()} />}
      {q.data && (
        <>
          <h4>Observed change</h4>
          <pre>{q.data.observed}</pre>
          {q.data.repair && (
            <>
              <h4>Proposed restore</h4>
              <pre>{q.data.repair}</pre>
              <Confirm
                label="Open draft restore PR"
                detail="Restore the recorded source on a dedicated branch and open a draft for review."
                run={async () => {
                  const result = await request(path + "/fix", "POST", {
                    confirmed: true,
                    fingerprint: q.data!.fingerprint,
                  });
                  setDraft(result.url);
                }}
              />
            </>
          )}
          {!q.data.repair && (
            <p>
              A restore draft is unavailable for the current branch revision or
              policy.
            </p>
          )}
          {draft && (
            <p>
              <a href={draft} target="_blank" rel="noreferrer">
                Open draft on GitHub
              </a>
            </p>
          )}
        </>
      )}
    </details>
  );
}

export function DriftInbox() {
  const q = useQuery({
    queryKey: ["workflow-drift"],
    queryFn: () =>
      request<{ items: Item[]; reviewers: Reviewer[] }>("workflow-drift"),
  });
  if (q.isLoading) return <Loading />;
  if (q.error) return <Failure error={q.error} retry={() => q.refetch()} />;
  const reviewers = q.data?.reviewers ?? [];
  return (
    <section className="panel">
      <h2>Workflow drift inbox</h2>
      {!q.data?.items.length && <p>No workflow drift has been recorded.</p>}
      {q.data?.items.map((item) => (
        <article className="notice" key={item.id}>
          <h3>{item.repository ?? "Unavailable repository"}</h3>
          <p>
            <Badge value={item.review?.state ?? "open"} /> ·{" "}
            {reviewers.find((r) => r.id === item.review?.assignee)?.email ??
              "Unassigned"}{" "}
            · {timeAgo(item.observedAt)}
          </p>
          {item.detail.defaultBranch && (
            <p>
              Default branch changed
              {item.detail.branchChange && (
                <>
                  {" "}
                  · {item.detail.branchChange.before} →{" "}
                  {item.detail.branchChange.after}
                </>
              )}
            </p>
          )}
          {item.detail.categories?.map((change) => (
            <p key={change.workflowId}>
              Workflow {change.workflowId} · {change.changed.join(", ")}
            </p>
          ))}
          {!item.detail.revisions?.length && (
            <p>Exact source revisions are unavailable for this event.</p>
          )}
          {item.detail.revisions?.map((revision) => (
            <WorkflowDiff
              key={revision.workflowId}
              event={item.id}
              workflowId={revision.workflowId}
            />
          ))}
          <Editor
            title="Edit review"
            initial={{
              state: item.review?.state ?? "open",
              assignee: item.review?.assignee ?? "",
            }}
            options={{
              state: ["open", "in-review", "resolved", "dismissed"].map(
                (value) => ({ value, label: value }),
              ),
              assignee: [
                { value: "", label: "Unassigned" },
                ...reviewers.map((r) => ({ value: r.id, label: r.email })),
              ],
            }}
            submit={async (values) => {
              await request("workflow-drift/" + item.id, "PATCH", {
                ...values,
                assignee: values.assignee || null,
              });
              await q.refetch();
            }}
          />
        </article>
      ))}
    </section>
  );
}
