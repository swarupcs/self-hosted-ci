"use client";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { Badge, Failure, Loading, timeAgo } from "../ui";

const steps: Record<string, { label: string; href?: string; action?: string }> =
  {
    schema: {
      label: "Database migrations",
      href: "https://github.com/swarupcs/self-hosted-ci/blob/main/docs/postgresql-setup.md",
      action: "Read the database setup guide",
    },
    account: { label: "Administrator account" },
    github: {
      label: "GitHub App",
      href: "https://github.com/swarupcs/self-hosted-ci/blob/main/docs/github-app-setup.md",
      action: "Read the GitHub App setup guide",
    },
    worker: {
      label: "Verified worker",
      href: "/servers",
      action: "Review servers",
    },
    profile: {
      label: "Runner profile",
      href: "/profiles",
      action: "Review profiles",
    },
    repository: {
      label: "Trusted repository",
      href: "/repositories",
      action: "Review repositories",
    },
    scheduler: {
      label: "Scheduling",
      href: "/scheduling?tab=capacity",
      action: "Open scheduling",
    },
    "first-job": {
      label: "First successful job",
      href: "/runs",
      action: "Open workflow runs",
    },
  };

export function SetupChecklist() {
  const q = useQuery<{
    steps: { id: string; ready: boolean; detail: string }[];
    complete: boolean;
  }>({
    queryKey: ["setup-readiness"],
    queryFn: () => request("setup/readiness"),
    refetchInterval: 30000,
  });
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return null;
  return (
    <details className="panel" open={!q.data.complete}>
      <summary>
        Setup checklist · {q.data.steps.filter((s) => s.ready).length} of{" "}
        {q.data.steps.length} ready
      </summary>
      <ul className="list">
        {q.data.steps.map((s) => {
          const info = steps[s.id];
          return (
            <li key={s.id}>
              <strong>{info?.label ?? s.id}</strong>{" "}
              <Badge
                value={s.ready ? "Ready" : "Needs attention"}
                tone={s.ready ? "trusted" : "neutral"}
              />
              <p>
                {s.detail}{" "}
                {!s.ready && info?.href && (
                  <Link href={info.href}>{info.action}</Link>
                )}
              </p>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

const causes: Record<
  string,
  { label: string; href?: string; action?: string }
> = {
  paused: {
    label: "Scheduling paused",
    href: "/scheduling?tab=capacity",
    action: "Review scheduling",
  },
  pending: { label: "Awaiting scheduler review" },
  profile: {
    label: "Runner profile or image",
    href: "/profiles",
    action: "Review profiles",
  },
  repository: {
    label: "Repository policy or routing",
    href: "/repositories",
    action: "Review repositories",
  },
  registration: { label: "Runner registration" },
  capacity: {
    label: "Capacity or fair share",
    href: "/scheduling?tab=capacity",
    action: "Check runner capacity",
  },
  worker: {
    label: "Worker availability",
    href: "/servers",
    action: "Review servers",
  },
  other: { label: "Other scheduler decisions" },
};
type QueueGroup = {
  cause: string;
  count: number;
  blocked: number;
  oldest: string;
  jobs: {
    id: string;
    repository: string;
    name: string | null;
    since: string;
  }[];
};
export function QueueTriage() {
  const q = useQuery<{ groups: QueueGroup[] }>({
    queryKey: ["queue-triage"],
    queryFn: () => request("scheduling/triage"),
    refetchInterval: 10000,
  });
  return (
    <section className="panel">
      <h2>Queue triage</h2>
      {q.isLoading && <Loading />}
      {q.error && !q.data && (
        <Failure error={q.error} retry={() => q.refetch()} />
      )}
      {q.data &&
        (q.data.groups.length ? (
          q.data.groups.map((g) => {
            const cause = causes[g.cause];
            return (
              <details key={g.cause}>
                <summary>
                  {cause?.label ?? g.cause} · {g.count} queued
                  {g.blocked > 0 && ` · ${g.blocked} blocked`} · oldest{" "}
                  {timeAgo(g.oldest)}
                </summary>
                <ul className="list">
                  {g.jobs.map((j) => (
                    <li key={j.id}>
                      <Link href={`/jobs/${j.id}`}>
                        {j.repository} · {j.name ?? j.id}
                      </Link>{" "}
                      · queued {timeAgo(j.since)}
                    </li>
                  ))}
                </ul>
                {g.count > g.jobs.length && (
                  <p>Showing the {g.jobs.length} oldest jobs in this group.</p>
                )}
                {cause?.href && <Link href={cause.href}>{cause.action}</Link>}
              </details>
            );
          })
        ) : (
          <p>No private self-hosted jobs are waiting for a reservation.</p>
        ))}
    </section>
  );
}
