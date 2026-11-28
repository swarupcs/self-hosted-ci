import { parse } from "yaml";
type Job = Record<string, unknown>;
const unsafeEvents = ["pull_request_target", "workflow_run", "issue_comment"];
function labelsOf(runs: unknown) {
  if (Array.isArray(runs))
    return runs.filter((x): x is string => typeof x === "string");
  if (typeof runs === "string") return [runs];
  if (runs && typeof runs === "object" && "labels" in runs)
    return labelsOf((runs as { labels: unknown }).labels);
  return [];
}
function inspectJob(name: string, job: Job, instance: string) {
  const labels = labelsOf(job["runs-on"]);
  const lower = labels.map((l) => l.toLowerCase());
  const reasons: string[] = [];
  let runner: "github-hosted" | "legacy-self-hosted" | "platform" | "unknown" =
    "unknown";
  if (job.uses) reasons.push("Reusable workflow requires a separate review");
  if (lower.some((l) => /^(windows|macos)/.test(l)))
    reasons.push("Windows and macOS runners are unsupported");
  if (!lower.includes("self-hosted")) {
    if (lower.some((l) => /^ubuntu-|^windows-|^macos-/.test(l)))
      runner = "github-hosted";
    reasons.push("Uses GitHub-hosted or unresolved runner selection");
  } else if (!lower.includes(instance)) {
    runner = "legacy-self-hosted";
    reasons.push(`Self-hosted labels do not include ${instance}`);
  } else runner = "platform";
  if (labels.some((l) => l.includes("${{")))
    reasons.push("Dynamic labels must be resolved manually");
  if (job.container) reasons.push("Job containers are unsupported");
  if (job.services) reasons.push("Service containers are unsupported");
  const steps = Array.isArray(job.steps)
    ? (job.steps as { uses?: string; run?: string }[])
    : [];
  if (steps.some((s) => s.uses?.startsWith("docker://")))
    reasons.push("Docker actions are unsupported");
  if (steps.some((s) => /\bsudo\b/.test(s.run ?? "")))
    reasons.push("Runner workflows cannot require sudo");
  if (
    steps.some((s) =>
      /--privileged|docker\s+run|docker\s+build/.test(s.run ?? ""),
    )
  )
    reasons.push(
      "Docker or privileged execution is unavailable inside runners",
    );
  return {
    name,
    labels,
    runner,
    architecture: lower.includes("x64")
      ? "amd64"
      : lower.includes("arm64")
        ? "arm64"
        : "portable",
    status: reasons.length ? "requires-review" : "labels-compatible",
    reasons,
    notice:
      "Review all referenced actions and workflows; a label match does not establish workload safety.",
  };
}
export function inspectWorkflow(source: string, instance = "personal-ci") {
  return inspectWorkflowFile(source, instance).jobs;
}
/** Static onboarding analysis of one workflow file. It never executes or modifies the workflow. */
export function inspectWorkflowFile(source: string, instance = "personal-ci") {
  if (source.length > 1024 * 1024) throw new Error("Workflow is too large");
  const workflow = parse(source, { maxAliasCount: 50 }) as {
    on?: unknown;
    true?: unknown;
    jobs?: Record<string, Job>;
  } | null;
  // YAML 1.1 parsers may read an unquoted `on:` key as boolean true.
  const on = workflow?.on ?? workflow?.true;
  const triggers =
    typeof on === "string"
      ? [on]
      : Array.isArray(on)
        ? on.map(String)
        : on && typeof on === "object"
          ? Object.keys(on)
          : [];
  const warnings: string[] = [];
  for (const event of triggers.filter((t) => unsafeEvents.includes(t)))
    warnings.push(
      `${event} can run with repository secrets for untrusted input; never route it to self-hosted runners`,
    );
  if (triggers.includes("pull_request"))
    warnings.push(
      "pull_request runs are only provisioned for same-repository branches; fork runs are rejected",
    );
  const jobs = Object.entries(workflow?.jobs ?? {}).map(([name, job]) =>
    inspectJob(name, job ?? {}, instance),
  );
  return { triggers, warnings, jobs };
}
/** Portable runs-on snippet for onboarding; contains no architecture label unless required. */
export function onboardingSnippet(profile: string, instance = "personal-ci") {
  return `runs-on: [self-hosted, linux, ${instance}, ${profile}]`;
}
