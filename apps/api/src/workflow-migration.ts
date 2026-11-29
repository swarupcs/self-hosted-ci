import { createHash } from "node:crypto";
import type { GitHub } from "@self-hosted-ci/engine/github/github.client";
import { isScalar, parseDocument } from "yaml";
import { conflict, HttpError } from "./errors.js";
import { inspectRunnerRouting, routingMigration } from "./inventory.js";
import { reviewedWorkflowCatalog } from "./workflow-dependencies.js";

export const migrationPath = /^\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml$/;
type Selection = {
  workflowId: number;
  job: string;
  branch: string;
  instance: string;
  profile: string;
  catalogCommit?: string;
  driftRepair?: boolean;
};

function replaceValue(
  source: string,
  start: number,
  end: number,
  value: string,
) {
  if (source.slice(start, end).includes("\n"))
    throw conflict("Multiline values require manual review");
  const lineStart = source.lastIndexOf("\n", start - 1) + 1;
  const newline = source.indexOf("\n", end);
  const lineEnd = newline < 0 ? source.length : newline;
  return {
    next: source.slice(0, start) + value + source.slice(end),
    line: source.slice(0, start).split("\n").length,
    before: source.slice(lineStart, lineEnd),
    after: source.slice(lineStart, start) + value + source.slice(end, lineEnd),
  };
}

export function reviseWorkflow(source: string, selection: Selection) {
  const { workflowId, job, branch, instance, profile } = selection;
  const report = inspectRunnerRouting(source, instance);
  const candidate = report.jobs.find((entry) => entry.name === job);
  if (
    !candidate ||
    !report.triggers.includes("push") ||
    report.dynamicReference ||
    report.warnings.some((warning) => warning.includes("never route"))
  )
    throw conflict("Workflow triggers or routing require manual review");
  const replacement = routingMigration(
    candidate,
    workflowId,
    branch,
    instance,
    profile,
  );
  const node = parseDocument(source).getIn(["jobs", job, "runs-on"], true);
  if (
    !replacement ||
    !isScalar(node) ||
    !node.range ||
    node.anchor ||
    node.tag ||
    candidate.migrationFallback?.endsWith("-arm") ||
    node.value !== candidate.migrationFallback
  )
    throw conflict(
      "Only a literal supported Linux GitHub-hosted runs-on value can be migrated",
    );
  const [start, end] = node.range;
  const value = replacement.slice("runs-on: ".length);
  const edit = replaceValue(source, start, end, value);
  let verified;
  try {
    verified = inspectRunnerRouting(edit.next, instance);
  } catch {
    throw conflict("The workflow's YAML style requires a manual migration");
  }
  const guarded = verified.guardedJobs.find(
    (route) => route.name === job && route.branch === branch,
  );
  if (!guarded || report.references.includes(guarded.variable))
    throw conflict("The generated selector conflicts with this workflow");
  return { ...edit, variable: guarded.variable };
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export async function reviseReusableWorkflow(
  source: string,
  job: string,
  catalogCommit: string,
  read: (path: string) => Promise<string>,
) {
  const doc = parseDocument(source);
  if (doc.errors.length) throw conflict("Invalid workflow YAML");
  const node = doc.getIn(["jobs", job, "uses"], true);
  const original =
    isScalar(node) && typeof node.value === "string" ? node.value : "";
  const candidate = reviewedWorkflowCatalog(catalogCommit).find(
    (entry) => entry.reference.split("@")[0] === original.split("@")[0],
  );
  if (
    !candidate ||
    candidate.reference === original ||
    !isScalar(node) ||
    !node.range ||
    node.anchor ||
    node.tag
  )
    throw conflict(
      "The job has no different literal reference in the reviewed catalog",
    );
  const dependency = parseDocument(await read(candidate.path));
  if (dependency.errors.length)
    throw conflict("Invalid reviewed workflow YAML");
  if (!dependency.hasIn(["on", "workflow_call"]))
    throw conflict(
      "The reviewed workflow is missing its workflow_call contract",
    );
  const workflow = object(dependency.toJS({ maxAliasCount: 50 }));
  const contract = object(object(workflow.on).workflow_call);
  const caller = object(
    object(object(doc.toJS({ maxAliasCount: 50 })).jobs)[job],
  );
  for (const [key, provided] of [
    ["inputs", caller.with],
    ["secrets", caller.secrets],
  ] as const) {
    if (key === "secrets" && provided === "inherit") continue;
    const declared = object(contract[key]);
    const actual = object(provided);
    if (
      Object.keys(actual).some((name) => !Object.hasOwn(declared, name)) ||
      Object.entries(declared).some(
        ([name, entry]) =>
          object(entry).required === true && !Object.hasOwn(actual, name),
      )
    )
      throw conflict(
        "Review caller inputs and secrets against the new workflow contract",
      );
  }
  const edit = replaceValue(
    source,
    node.range[0],
    node.range[1],
    candidate.reference,
  );
  if (parseDocument(edit.next).errors.length)
    throw conflict("The workflow YAML style requires a manual upgrade");
  return { ...edit, variable: undefined };
}

type RepoTarget = Selection & { repoId: number; repo: string; path: string };
export async function readWorkflowHead(
  github: GitHub,
  target: Pick<RepoTarget, "repo" | "repoId" | "branch" | "path">,
) {
  if (!migrationPath.test(target.path))
    throw conflict("Unsupported workflow file");
  const base = { owner: github.c.github.owner, repo: target.repo };
  const { data: repository } = await github.api.rest.repos.get(base);
  if (
    repository.id !== target.repoId ||
    !repository.private ||
    repository.visibility === "internal" ||
    repository.fork ||
    repository.archived ||
    repository.disabled ||
    repository.default_branch !== target.branch ||
    repository.owner.login.toLowerCase() !== base.owner.toLowerCase()
  )
    throw conflict(
      "GitHub repository identity, visibility, or default branch changed",
    );
  const branch = (
    await github.api.rest.repos.getBranch({ ...base, branch: target.branch })
  ).data;
  if (!branch.protected)
    throw conflict("The repository default branch must be protected");
  const baseSha = branch.commit.sha;
  const { data } = await github.api.rest.repos.getContent({
    ...base,
    path: target.path,
    ref: baseSha,
  });
  if (
    Array.isArray(data) ||
    !("content" in data) ||
    data.encoding !== "base64" ||
    data.size > 1024 ** 2
  )
    throw conflict("Workflow content is unavailable or too large");
  const bytes = Buffer.from(data.content, "base64");
  const source = bytes.toString("utf8");
  if (!Buffer.from(source).equals(bytes))
    throw conflict("Only UTF-8 workflow files can be migrated");
  return { base, baseSha, blob: data.sha, source };
}

export async function migrationPreview(github: GitHub, target: RepoTarget) {
  const { base, baseSha, blob, source } = await readWorkflowHead(
    github,
    target,
  );
  const revised = target.catalogCommit
    ? await reviseReusableWorkflow(
        source,
        target.job,
        target.catalogCommit,
        async (path) => {
          const { data: candidate } = await github.api.rest.repos.getContent({
            owner: "swarupcs",
            repo: "self-hosted-ci",
            path,
            ref: target.catalogCommit,
          });
          if (
            Array.isArray(candidate) ||
            !("content" in candidate) ||
            candidate.type !== "file" ||
            candidate.encoding !== "base64" ||
            candidate.size > 256 * 1024
          )
            throw conflict("The reviewed workflow is unavailable or too large");
          return Buffer.from(candidate.content, "base64").toString("utf8");
        },
      )
    : reviseWorkflow(source, target);
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        base.owner,
        target.repo,
        target.path,
        baseSha,
        blob,
        revised.next,
      ]),
    )
    .digest("hex");
  return { base, baseSha, blob, fingerprint, ...revised };
}

type Preview = Awaited<ReturnType<typeof migrationPreview>>;

function gitStatus(error: unknown) {
  return typeof error === "object" && error !== null && "status" in error
    ? error.status
    : undefined;
}

async function authorizedWrite<T>(write: () => Promise<T>, permission: string) {
  try {
    return await write();
  } catch (error) {
    if ([401, 403, 404].includes(Number(gitStatus(error))))
      throw new HttpError(
        403,
        "GitHub denied this step. Check installation access and " +
          permission +
          ".",
      );
    if (gitStatus(error) === 422)
      throw conflict(
        "GitHub rejected the draft migration. Refresh the preview and check the branch and pull request rules.",
      );
    throw new HttpError(
      502,
      "GitHub could not confirm this step. Retry the same preview to resume the draft migration.",
    );
  }
}

export async function publishMigrationDraft(
  github: GitHub,
  target: RepoTarget,
  preview: Preview,
) {
  const { base, baseSha, fingerprint } = preview;
  const branch =
    (target.driftRepair
      ? "self-hosted-ci/drift-"
      : target.catalogCommit
        ? "self-hosted-ci/reusable-"
        : "self-hosted-ci/routing-") + fingerprint.slice(0, 32);
  const title =
    (target.driftRepair
      ? "Restore reviewed workflow revision for "
      : target.catalogCommit
        ? "Update reviewed reusable workflow for "
        : "Add guarded self-hosted routing for ") + target.job;
  const { api } = github;
  const existing = await authorizedWrite(
    () =>
      api.rest.pulls.list({
        ...base,
        state: "all",
        head: base.owner + ":" + branch,
        base: target.branch,
        per_page: 5,
      }),
    "Pull requests: write",
  );
  const prior = existing.data.find(
    (pull) =>
      pull.head.ref === branch &&
      pull.head.repo?.full_name.toLowerCase() ===
        (base.owner + "/" + base.repo).toLowerCase(),
  );
  if (prior)
    return {
      number: prior.number,
      url: prior.html_url,
      draft: prior.draft ?? false,
      existing: true,
    };

  let head: string;
  try {
    head = (await api.rest.git.getRef({ ...base, ref: "heads/" + branch })).data
      .object.sha;
  } catch (error) {
    if (gitStatus(error) !== 404)
      throw new HttpError(
        502,
        "GitHub could not confirm the migration branch.",
      );
    head = (
      await authorizedWrite(
        () =>
          api.rest.git.createRef({
            ...base,
            ref: "refs/heads/" + branch,
            sha: baseSha,
          }),
        "Contents: write",
      )
    ).data.object.sha;
  }

  if (head === baseSha) {
    const write = await authorizedWrite(
      () =>
        api.rest.repos.createOrUpdateFileContents({
          ...base,
          path: target.path,
          branch,
          sha: preview.blob,
          message: title,
          content: Buffer.from(preview.next).toString("base64"),
        }),
      "Contents: write and Workflows: write",
    );
    if (!write.data.commit.sha)
      throw conflict("GitHub did not return a migration commit");
    head = write.data.commit.sha;
  }
  const { data: comparison } = await authorizedWrite(
    () =>
      api.rest.repos.compareCommitsWithBasehead({
        ...base,
        basehead: baseSha + "..." + head,
      }),
    "Contents: read",
  );
  const file = comparison.files?.[0];
  const expectedBlob = createHash("sha1")
    .update("blob " + Buffer.byteLength(preview.next) + "\0")
    .update(preview.next)
    .digest("hex");
  const current = await authorizedWrite(
    () => api.rest.git.getRef({ ...base, ref: "heads/" + branch }),
    "Contents: read",
  );
  if (
    current.data.object.sha !== head ||
    comparison.total_commits !== 1 ||
    comparison.behind_by !== 0 ||
    comparison.files?.length !== 1 ||
    file?.filename !== target.path ||
    file.sha !== expectedBlob
  )
    throw conflict("The migration branch contains unreviewed changes");
  const { data } = await authorizedWrite(
    () =>
      api.rest.pulls.create({
        ...base,
        head: branch,
        base: target.branch,
        draft: true,
        title,
        body: target.driftRepair
          ? "This draft restores the previously observed workflow source. Review the diff, permissions and branch checks before merging.\n"
          : target.catalogCommit
            ? "This draft changes one reusable workflow reference to a reviewed commit.\n\n- [ ] Review the called workflow and permissions\n- [ ] Verify expected inputs, outputs, and secrets\n- [ ] Verify required checks on a trusted branch\n"
            : "This draft changes one runner selector. Default-branch pushes can use an approved self-hosted profile when the configured routing variable is enabled. The existing hosted runner remains the fallback.\n\n- [ ] Review the source and referenced actions\n- [ ] Verify the approved native runner profile\n- [ ] Validate hosted fallback and trusted push routing\n",
      }),
    "Pull requests: write",
  );
  return {
    number: data.number,
    url: data.html_url,
    draft: data.draft ?? true,
    existing: false,
  };
}
