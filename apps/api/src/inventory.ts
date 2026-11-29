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
    migrationFallback:
      typeof job["runs-on"] === "string" &&
      hostedLabel.test(job["runs-on"]) &&
      reasons.length === 1
        ? job["runs-on"]
        : undefined,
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
      "The scheduler provisions only push and workflow_dispatch; pull request routing requires separate review",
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

const variablePattern = "[A-Z][A-Z0-9_]{0,99}";
const branchPattern = "[A-Za-z0-9_./-]+";
const hostedLabel = /^ubuntu-(?:latest|\d{2}\.\d{2})(?:-arm)?$/;
const hostedGuard = new RegExp(
  "^(?:github.event_name == 'pull_request' \\|\\| )?\\(github.event_name == 'push' && vars\\.(" +
    variablePattern +
    ") != 'true'\\)$",
);
const nativeGuard = new RegExp(
  "^github.ref == 'refs/heads/(" +
    branchPattern +
    ")' && \\(" +
    "(?:github.event_name == 'workflow_dispatch' \\|\\| )?" +
    "\\(github.event_name == 'push' && vars\\.(" +
    variablePattern +
    ") == 'true'\\)\\)$",
);
const nativeSelector = new RegExp(
  "^github.event_name == 'push' && github.ref == 'refs/heads/(" +
    branchPattern +
    ")' && vars\\.(" +
    variablePattern +
    ") == 'true' && fromJSON\\('([^']+)'\\) \\|\\| '(ubuntu-[^']+)'$",
);
const legacySelector =
  /^\(github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.head\.repo\.full_name == github\.repository\) && startsWith\(vars\.[A-Z][A-Z0-9_]*, '(vps-linux)'\) && '\1' \|\| '(ubuntu-[^']+)'$/;
function expression(value: unknown) {
  return typeof value === "string"
    ? value
        .trim()
        .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
        .replace(/\s+/g, " ")
    : "";
}

export function inspectRunnerRouting(source: string, instance: string) {
  const inspection = inspectWorkflowFile(source, instance);
  const yaml = parse(source, { maxAliasCount: 50 }) as {
    jobs?: Record<string, Job>;
    on?: { push?: { branches?: string[] } };
  } | null;
  // Include bracket access in unrecognized references so a shared variable is never silently changed.
  const references = Array.from(
    source.matchAll(
      /\bvars\s*(?:\.\s*([a-z][a-z0-9_]*)|\[\s*['"]([a-z][a-z0-9_]*)['"]\s*\])/gi,
    ),
    (m) => (m[1] ?? m[2]!).toUpperCase(),
  );
  const jobs = Object.entries(yaml?.jobs ?? {});
  const flags = new Map<
    string,
    {
      branch: string;
      labels: string[];
      occurrences: number;
      dispatchSelfHosted: boolean;
    }
  >();
  for (const [name, job] of jobs) {
    if (!job) continue;
    const guard = nativeGuard.exec(expression(job.if));
    const selector = nativeSelector.exec(expression(job["runs-on"]));
    if (selector) {
      const [, branch, variable, raw, fallback] = selector;
      try {
        const labels: unknown = JSON.parse(raw!);
        if (
          hostedLabel.test(fallback!) &&
          Array.isArray(labels) &&
          labels.every((label) => typeof label === "string") &&
          inspectJob(name, { ...job, "runs-on": labels }, instance).status ===
            "labels-compatible"
        )
          flags.set(variable!, {
            branch: branch!,
            labels,
            occurrences: 1,
            dispatchSelfHosted: false,
          });
      } catch {
        // An unresolved expression is left for manual review.
      }
    } else if (guard) {
      const [, branch, variable] = guard;
      const branches = yaml?.on?.push?.branches;
      if (
        !Array.isArray(branches) ||
        branches.length !== 1 ||
        branches[0] !== branch
      )
        continue;
      const hosted = jobs.filter(
        ([, candidate]) =>
          candidate &&
          typeof candidate["runs-on"] === "string" &&
          hostedLabel.test(candidate["runs-on"]) &&
          hostedGuard.exec(expression(candidate.if))?.[1] === variable,
      );
      const inspected = inspectJob(name, job, instance);
      if (hosted.length === 1 && inspected.status === "labels-compatible")
        flags.set(variable!, {
          branch: branch!,
          labels: inspected.labels,
          occurrences: 2,
          dispatchSelfHosted: expression(job.if).includes(
            "'workflow_dispatch'",
          ),
        });
    }
  }
  // A shared flag inside a file needs one unambiguous supported selector or job pair.
  const switches = [...flags]
    .filter(
      ([variable, value]) =>
        references.filter((reference) => reference === variable).length ===
        value.occurrences,
    )
    .map(([variable, { branch, labels, dispatchSelfHosted }]) => ({
      variable,
      branch,
      labels,
      dispatchSelfHosted,
    }));
  const dynamicReference = /\bvars\s*\[\s*[^'"\s]/i.test(source);
  return {
    ...inspection,
    jobs: inspection.jobs.map((item) => {
      const job = yaml?.jobs?.[item.name];
      const legacy = legacySelector.exec(expression(job?.["runs-on"]));
      if (!job || !legacy || !hostedLabel.test(legacy[2]!)) return item;
      const hosted = inspectJob(
        item.name,
        { ...job, "runs-on": legacy[2] },
        instance,
      );
      return {
        ...item,
        migrationFallback: hosted.migrationFallback,
        reasons: [
          ...item.reasons,
          `Legacy runner label ${legacy[1]} must be replaced in a reviewed workflow change`,
        ],
      };
    }),
    dynamicReference,
    switches: inspection.triggers.some((t) => unsafeEvents.includes(t))
      ? []
      : switches,
    references: [...new Set(references)],
  };
}

export function routingMigration(
  job: ReturnType<typeof inspectJob>,
  workflowId: number,
  branch: unknown,
  instance: string,
  profile: string,
) {
  if (
    !job.migrationFallback ||
    typeof branch !== "string" ||
    !new RegExp("^" + branchPattern + "$").test(branch) ||
    !/^[a-z0-9-]+$/.test(instance) ||
    !/^[a-z0-9-]+$/.test(profile)
  )
    return undefined;
  const variable =
    "CI_SELF_HOSTED_" +
    workflowId +
    "_" +
    job.name
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "_")
      .slice(0, 65);
  const labels = JSON.stringify(["self-hosted", "linux", instance, profile]);
  return `runs-on: \${{ github.event_name == 'push' && github.ref == 'refs/heads/${branch}' && vars.${variable} == 'true' && fromJSON('${labels}') || '${job.migrationFallback}' }}`;
}
