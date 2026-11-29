import { inspectWorkflowFile } from "./inventory.js";

type Reference = ReturnType<
  typeof inspectWorkflowFile
>["reusableWorkflows"][number];
type Target = { owner: string; repo: string; path: string; ref: string };
type Dependency = Target & {
  status: "inspected" | "unavailable" | "untrusted-reference";
  warnings?: string[];
  jobs?: number;
};
const workflowPath = /^\.github\/workflows\/[\w.-]+\.ya?ml$/;
const platform = "swarupcs/self-hosted-ci";

export const reviewedWorkflowPaths = [
  "node-ci.yml",
  "express-ci.yml",
  "nextjs-ci.yml",
  "monorepo-ci.yml",
  "playwright-ci.yml",
  "isolated-image-build.yml",
].map((name) => ".github/workflows/" + name);

export function reviewedWorkflowCatalog(commit?: string) {
  if (!commit || !/^[a-f0-9]{40}$/.test(commit)) return [];
  return reviewedWorkflowPaths.map((path) => ({
    path,
    commit,
    reference: `${platform}/${path}@${commit}`,
  }));
}

export async function inspectWorkflowDependencies(
  root: Omit<Target, "path">,
  references: Reference[],
  read: (target: Target) => Promise<string>,
  instance: string,
) {
  const pending = references
    .slice(0, 32)
    .map((reference) => ({ reference, parent: root, depth: 1 }));
  const dependencies: Dependency[] = [];
  const seen = new Set<string>();
  let attempts = 0;
  let complete = references.length <= 32;
  let totalBytes = 0;
  while (pending.length) {
    const { reference, parent, depth } = pending.shift()!;
    const value = reference.reference;
    const local = value.startsWith("./");
    const match =
      /^([\w.-]+)\/([\w.-]+)\/(\.github\/workflows\/[\w.-]+\.ya?ml)@([\w./-]+)$/.exec(
        value,
      );
    const target = local
      ? { ...parent, path: value.slice(2) }
      : match
        ? { owner: match[1]!, repo: match[2]!, path: match[3]!, ref: match[4]! }
        : undefined;
    if (!target || !workflowPath.test(target.path)) {
      complete = false;
      continue;
    }
    const key = JSON.stringify([
      target.owner,
      target.repo,
      target.path,
      target.ref,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    const external =
      !local &&
      `${target.owner}/${target.repo}` !== `${root.owner}/${root.repo}`;
    if (
      !local &&
      (!/^[a-f0-9]{40}$/.test(target.ref) ||
        (external &&
          !(
            `${target.owner}/${target.repo}` === platform &&
            reviewedWorkflowPaths.includes(target.path)
          )))
    ) {
      complete = false;
      if (dependencies.length < 24)
        dependencies.push({ ...target, status: "untrusted-reference" });
      continue;
    }
    if (
      attempts >= 12 ||
      depth > 3 ||
      totalBytes >= 1024 ** 2 ||
      dependencies.length >= 24
    ) {
      complete = false;
      continue;
    }
    attempts++;
    try {
      const source = await read(target);
      const bytes = Buffer.byteLength(source);
      if (bytes > 256 * 1024 || totalBytes + bytes > 1024 ** 2)
        throw new Error("workflow limit");
      totalBytes += bytes;
      const report = inspectWorkflowFile(source, instance);
      dependencies.push({
        ...target,
        status: "inspected",
        jobs: report.jobs.length,
        warnings: [
          ...report.warnings,
          ...new Set(report.jobs.flatMap((job) => job.reasons)),
        ].slice(0, 16),
      });
      if (report.reusableWorkflows.length > 16) complete = false;
      pending.push(
        ...report.reusableWorkflows
          .slice(0, 16)
          .map((nested) => ({
            reference: nested,
            parent: target,
            depth: depth + 1,
          })),
      );
    } catch {
      complete = false;
      dependencies.push({ ...target, status: "unavailable" });
    }
  }
  return { complete, dependencies };
}
