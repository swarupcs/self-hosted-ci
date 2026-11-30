"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { Badge, Confirm, Editor, Failure, Loading, timeAgo } from "../ui";

type Grant = {
  githubId: string;
  repositories: string[];
  canRetry: boolean;
  enabled: boolean;
};

export function Operators() {
  const q = useQuery({
    queryKey: ["operator-accounts"],
    queryFn: () => request<{ items: Grant[] }>("operator-accounts"),
  });
  const save = async (initial: Record<string, unknown>) => {
    const { githubId, ...grant } = initial;
    await request(
      "operator-accounts/" + encodeURIComponent(String(githubId)),
      "PUT",
      grant,
    );
    await q.refetch();
  };
  return (
    <section className="panel">
      <h2>Repository operators</h2>
      <Editor
        title="Grant repository access"
        label="Add operator"
        primary
        fieldLabels={{
          githubId: "GitHub account ID",
          repositories: "Repository IDs",
          canRetry: "Can retry eligible jobs",
        }}
        initial={{
          githubId: "",
          repositories: [],
          canRetry: false,
          enabled: true,
        }}
        description="Enter the numeric GitHub account ID and separate repository IDs with commas. The operator signs in with GitHub."
        submit={save}
      />
      {q.isLoading && <Loading />}
      {q.error && <Failure error={q.error} retry={() => q.refetch()} />}
      <ul className="list">
        {q.data?.items.map((account) => (
          <li key={account.githubId}>
            <strong>GitHub account {account.githubId}</strong>{" "}
            <Badge value={account.enabled ? "enabled" : "disabled"} />
            <p>
              {account.repositories.length} scoped repositories ·{" "}
              {account.canRetry ? "May retry eligible jobs" : "Read only"}
            </p>
            <Editor
              title="Edit operator access"
              label="Edit access"
              fieldLabels={{
                repositories: "Repository IDs",
                canRetry: "Can retry eligible jobs",
              }}
              initial={{
                repositories: account.repositories,
                canRetry: account.canRetry,
                enabled: account.enabled,
              }}
              submit={(values) =>
                save({ githubId: account.githubId, ...values })
              }
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

type Job = {
  id: string;
  repository: string;
  name: string | null;
  status: string;
  conclusion: string | null;
  updatedAt: string;
  current: boolean;
};

function OperatorJob({
  job,
  canRetry,
  refresh,
}: {
  job: Job;
  canRetry: boolean;
  refresh: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: ["operator-job", job.id],
    queryFn: () =>
      request<{
        steps?: {
          name: string;
          number: number;
          status?: string;
          conclusion?: string;
        }[];
      }>("operator/jobs/" + job.id),
    enabled: open,
  });
  return (
    <article className="panel">
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>
          {job.repository} · {job.name ?? job.id} ·{" "}
          <Badge value={job.conclusion ?? job.status} />
        </summary>
        <p>Updated {timeAgo(job.updatedAt)}</p>
        {q.isLoading && <Loading />}
        {q.error && <Failure error={q.error} retry={() => q.refetch()} />}
        {Array.isArray(q.data?.steps) && (
          <ol className="list">
            {q.data.steps.map((step, index) => (
              <li key={step.number ?? index}>
                {step.name} · {step.conclusion ?? step.status ?? "unknown"}
              </li>
            ))}
          </ol>
        )}
        {canRetry &&
          job.current &&
          job.status === "completed" &&
          ["failure", "timed_out"].includes(job.conclusion ?? "") && (
            <Confirm
              label="Retry job"
              detail="Retry this job on GitHub if its repository and workflow still satisfy the current CI policy."
              run={async () => {
                await request("operator/jobs/" + job.id + "/rerun", "POST", {});
                await refresh();
              }}
            />
          )}
      </details>
    </article>
  );
}

export function OperatorConsole({ logout }: { logout: () => Promise<void> }) {
  const q = useQuery({
    queryKey: ["operator-jobs"],
    queryFn: () =>
      request<{ items: Job[]; canRetry: boolean }>("operator/jobs"),
    refetchInterval: 30_000,
  });
  return (
    <main className="content operator-console" id="content">
      <div className="page-subheading">
        <h1>Repository CI</h1>
        <button onClick={() => void logout()}>Sign out</button>
      </div>
      <p>
        {q.data?.canRetry
          ? "Inspect jobs and retry eligible failures."
          : "Read-only access to assigned repositories."}
      </p>
      {q.isLoading && <Loading />}
      {q.error && <Failure error={q.error} retry={() => q.refetch()} />}
      {!q.data?.items.length && q.data && (
        <p>No jobs in the assigned repositories.</p>
      )}
      {q.data?.items.map((job) => (
        <OperatorJob
          key={job.id}
          job={job}
          canRetry={q.data.canRetry}
          refresh={q.refetch}
        />
      ))}
    </main>
  );
}
