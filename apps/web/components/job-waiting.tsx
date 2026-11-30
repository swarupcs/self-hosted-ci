import Link from "next/link";

type NextStep = { title: string; href: string };

const profiles = { title: "Review runner profiles", href: "/profiles" };
const workers = { title: "Check worker health", href: "/servers" };
const capacity = { title: "Check capacity", href: "/scheduling?tab=capacity" };

export function explainWait(
  reason: string,
  repositoryId?: string | number | null,
) {
  const repository = {
    title: "Review repository policy",
    href:
      repositoryId == null
        ? "/repositories"
        : `/repositories/${encodeURIComponent(repositoryId)}`,
  };
  const explanation = (text: string, next?: NextStep) => ({ text, next });
  if (reason.startsWith("No approved runner profile matches"))
    return explanation(
      "Waiting for a compatible runner profile. No approved profile matches this job’s labels.",
      profiles,
    );
  if (reason.startsWith("No candidate server has an approved verified image"))
    return explanation(
      "No eligible worker has verified the image needed for this job.",
      { title: "Check verified runner images", href: "/images" },
    );
  if (
    /^(No active execution server|Active server is offline|Dedicated server is offline|No healthy compatible server|No server available)/.test(
      reason,
    )
  )
    return explanation(
      "Waiting for a healthy, compatible worker that can run this job.",
      workers,
    );
  if (
    /^(Repository is not trusted|Repository policy is invalid|Repository is blocked|CI is disabled|Repository scheduling is paused|Branch .* is not allowed|Event .* is not allowed|Repository is dedicated|Active server is outside)/.test(
      reason,
    )
  )
    return explanation(
      reason.startsWith("Repository is not trusted")
        ? "This repository needs to be trusted before its jobs can run here."
        : reason,
      repository,
    );
  if (/^Global scheduling (is|was) paused/.test(reason))
    return explanation(
      "Scheduling is paused. New jobs will wait until it resumes.",
      capacity,
    );
  if (reason.endsWith("concurrency limit reached"))
    return explanation(
      "Waiting for a runner slot to free up.",
      reason.endsWith("Repository concurrency limit reached")
        ? repository
        : capacity,
    );
  if (reason.startsWith("Waiting for fair share"))
    return explanation(
      "Other repositories are taking their turn before this job starts.",
    );
  if (reason.startsWith("Waiting for registration retry backoff"))
    return explanation(
      "The scheduler will try to register a runner again after a short delay.",
    );
  if (reason.startsWith("Routing policy selects GitHub-hosted"))
    return explanation(
      "This workflow is configured to run on GitHub-hosted runners.",
      repository,
    );
  return explanation(reason);
}

export function JobWaiting({
  reason,
  repositoryId,
  technical = false,
  primary = false,
}: {
  reason: string;
  repositoryId?: string | number | null;
  technical?: boolean;
  primary?: boolean;
}) {
  const { text, next } = explainWait(reason, repositoryId);
  return (
    <div className="job-waiting">
      <p>{text}</p>
      {next && (
        <Link
          className={primary ? "button primary" : undefined}
          href={next.href}
        >
          {next.title}
        </Link>
      )}
      {technical && text !== reason && (
        <details>
          <summary>Scheduler details</summary>
          <p>{reason}</p>
        </details>
      )}
    </div>
  );
}
