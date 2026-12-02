import { isNode, LineCounter, parse, parseDocument } from "yaml";
import { createHash } from "node:crypto";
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
function inspectJob(name: string, job: Job, instance: string, line?: number) {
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
    ? job.steps.slice(0, 250).flatMap((step) => {
        if (!step || typeof step !== "object") return [];
        return [
          {
            uses: typeof step.uses === "string" ? step.uses : "",
            run: typeof step.run === "string" ? step.run : "",
          },
        ];
      })
    : [];
  if (steps.some((s) => s.uses?.startsWith("docker://")))
    reasons.push("Docker actions are unsupported");
  if (steps.some((s) => /\bsudo\b/.test(s.run ?? "")))
    reasons.push("Runner workflows cannot require sudo");
  const browserSystemInstall = steps.some((s) =>
    /\bplaywright\s+install(?:-deps|[^\n]*--with-deps)/i.test(s.run),
  );
  if (browserSystemInstall)
    reasons.push(
      "Use a reviewed browser runner image with system dependencies preinstalled",
    );
  if (
    steps.some((s) =>
      /docker\/(?:build-push-action|setup-buildx-action)@/.test(s.uses),
    )
  )
    reasons.push(
      "Image publishing requires a reviewed isolated builder or a GitHub-hosted job",
    );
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
    line,
    labels,
    runner,
    features: {
      matrix: !!(
        job.strategy &&
        typeof job.strategy === "object" &&
        "matrix" in job.strategy
      ),
      reusable: typeof job.uses === "string",
      environment: !!job.environment,
      permissions: job.permissions !== undefined,
      services: !!job.services,
      container: !!job.container,
      browser: steps.some(
        (s) =>
          /playwright|cypress/i.test(s.run) ||
          /playwright|cypress/i.test(s.uses),
      ),
      browserSystemInstall,
      imageBuild: steps.some(
        (s) =>
          /docker\/(?:build-push-action|setup-buildx-action)@/.test(s.uses) ||
          /\b(?:docker\s+(?:build|push)|buildctl\b)/.test(s.run),
      ),
      cache: steps.some((s) => /^actions\/cache(?:@|\/)/.test(s.uses)),
      artifacts: steps.some((s) =>
        /^actions\/(?:upload|download)-artifact@/.test(s.uses),
      ),
    },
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
  const lineCounter = new LineCounter();
  const doc = parseDocument(source, { lineCounter });
  if (doc.errors.length) throw doc.errors[0];
  const workflow = doc.toJS({ maxAliasCount: 50 }) as {
    on?: unknown;
    true?: unknown;
    permissions?: unknown;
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
  const entries = Object.entries(workflow?.jobs ?? {});
  if (entries.length > 250) throw new Error("Too many jobs in workflow");
  const jobs = entries.map(([name, job]) => {
    const value = doc.getIn(["jobs", name], true);
    const line =
      isNode(value) && value.range
        ? lineCounter.linePos(value.range[0]).line
        : undefined;
    return inspectJob(name, job ?? {}, instance, line);
  });
  const hash = (value: unknown) =>
    createHash("sha256")
      .update(JSON.stringify(value ?? null))
      .digest("hex");
  return {
    triggers,
    warnings,
    jobs,
    signatures: {
      triggers: hash(on),
      permissions: hash([
        workflow?.permissions,
        ...entries.map(([name, value]) => [name, value?.permissions]),
      ]),
      labels: hash(jobs.map((job) => [job.name, job.labels])),
      dependencies: hash(
        entries
          .filter(([, value]) => typeof value?.uses === "string")
          .map(([name, value]) => [name, value?.uses, value?.needs]),
      ),
    },
    reusableWorkflows: entries.flatMap(([job, value]) => {
      const reference = value?.uses;
      if (typeof reference !== "string" || reference.length > 255) return [];
      const remote =
        /^[\w.-]+\/[\w.-]+\/\.github\/workflows\/[\w.-]+\.ya?ml@([\w./-]+)$/.exec(
          reference,
        );
      if (
        !remote &&
        !/^\.\/\.github\/workflows\/[\w.-]+\.ya?ml$/.test(reference)
      )
        return [];
      return [
        {
          job,
          reference,
          revision: remote?.[1] ?? null,
          pinned: /^[a-f0-9]{40}$/i.test(remote?.[1] ?? ""),
        },
      ];
    }),
    truncatedActionJobs: entries
      .filter(([, job]) => Array.isArray(job?.steps) && job.steps.length > 250)
      .map(([name]) => name),
    actionReferences: entries.flatMap(([job, value]) =>
      Array.isArray(value?.steps)
        ? value.steps
            .slice(0, 250)
            .flatMap((step) =>
              typeof step?.uses === "string"
                ? [{ job, reference: step.uses.slice(0, 256) }]
                : [],
            )
        : [],
    ),
    workflowPermissions: doc.has("permissions"),
  };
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
      jobs: string[];
      occurrences: number;
      issues: string[];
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
          labels.every(
            (label) => typeof label === "string" && !label.includes("${{"),
          )
        ) {
          const inspected = inspectJob(
            name,
            { ...job, "runs-on": labels },
            instance,
          );
          if (inspected.runner !== "platform") continue;
          flags.set(variable!, {
            branch: branch!,
            labels,
            jobs: [name],
            occurrences: 1,
            issues: inspected.reasons,
            dispatchSelfHosted: false,
          });
        }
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
      if (
        hosted.length === 1 &&
        inspected.runner === "platform" &&
        inspected.labels.every((label) => !label.includes("${{"))
      )
        flags.set(variable!, {
          branch: branch!,
          labels: inspected.labels,
          jobs: [name, hosted[0]![0]],
          occurrences: 2,
          issues: inspected.reasons,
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
    guardedJobs: switches.flatMap(({ variable, branch, labels }) =>
      flags.get(variable)!.jobs.map((name, index) => ({
        name,
        variable,
        branch,
        labels,
        selfHosted: index === 0,
        issues: index === 0 ? flags.get(variable)!.issues : [],
      })),
    ),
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
