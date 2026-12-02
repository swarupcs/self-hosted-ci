import { z } from "zod";
import { inspectActionManifest } from "./action-manifest.js";

type Repository = { owner: string; repo: string; ref: string };
export type PublicActionTarget = Repository & { path: string };
export type ActionUsage = { workflow: string; job: string; reference: string };
type Finding = ActionUsage & {
  status: "inspected" | "docker" | "manual-review" | "unavailable";
  scope?: "public";
  runtime?: ReturnType<typeof inspectActionManifest>["runtime"];
};

const sha = /^[a-f0-9]{40}$/i;
const segment = /^[a-zA-Z0-9_.-]+$/;
const actionContent = z.object({
  type: z.literal("file"),
  size: z
    .number()
    .int()
    .nonnegative()
    .max(256 * 1024),
  encoding: z.literal("base64"),
  content: z.string().max(360 * 1024),
});

export async function readActionContent(get: () => Promise<{ data: unknown }>) {
  try {
    const { data } = await get();
    return Buffer.from(actionContent.parse(data).content, "base64").toString(
      "utf8",
    );
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "status" in error &&
      error.status === 404
    )
      return;
    throw error;
  }
}
function safePath(path: string) {
  return path
    .split("/")
    .every((part) => segment.test(part) && part !== "." && part !== "..");
}

function target(
  repository: Repository,
  reference: string,
  allowPublic: boolean,
) {
  if (reference.length > 255) return;
  if (reference.startsWith("./")) {
    const path = reference.slice(2);
    if (safePath(path))
      return { path, ref: repository.ref, publicRepository: undefined };
    return;
  }
  const match = /^([\w.-]+)\/([\w.-]+)(?:\/([^@]+))?@([a-f0-9]{40})$/i.exec(
    reference,
  );
  if (!match || (match[3] && !safePath(match[3]))) return;
  const [, owner, repo, path = "", ref] = match;
  const external =
    owner!.toLowerCase() !== repository.owner.toLowerCase() ||
    repo!.toLowerCase() !== repository.repo.toLowerCase();
  if (external && !allowPublic) return;
  return {
    path,
    ref: ref!,
    publicRepository: external
      ? { owner: owner!.toLowerCase(), repo: repo!.toLowerCase() }
      : undefined,
  };
}

export function canReviewPublicAction(
  repository: Repository,
  reference: string,
) {
  return !!target(repository, reference, true)?.publicRepository;
}

function localAction(repository: Repository, reference: string) {
  const [owner, repo] = reference.toLowerCase().split("@", 1)[0]!.split("/");
  return (
    reference.startsWith("./") ||
    (owner === repository.owner.toLowerCase() &&
      repo === repository.repo.toLowerCase())
  );
}

export async function inspectWorkflowActions(
  repository: Repository,
  usages: ActionUsage[],
  read: (path: string, ref: string) => Promise<string | undefined>,
  options: {
    localOnly?: boolean;
    readPublic?: (target: PublicActionTarget) => Promise<string | undefined>;
    queued?: boolean;
  } = {},
) {
  const findings: Finding[] = [];
  const requestLimit = options.queued ? 6 : 24;
  const selected = (reference: string) => {
    if (reference.startsWith("docker://"))
      return !options.queued || /^docker:\/\/\S+$/.test(reference);
    if (options.queued)
      return (
        !reference.startsWith("./") && !!target(repository, reference, false)
      );
    return !options.localOnly || localAction(repository, reference);
  };
  usages = usages.filter(({ reference }) => selected(reference));
  let complete = usages.length <= 48 && sha.test(repository.ref);
  if (!sha.test(repository.ref)) return { complete, findings };
  const pending = usages
    .slice(0, 48)
    .map((usage) => ({ ...usage, depth: 1, fromPublicComposite: false }));
  const seen = new Set<string>();
  const documents = new Map<
    string,
    ReturnType<typeof inspectActionManifest> | undefined
  >();
  let requests = 0;
  let bytes = 0;
  while (pending.length && findings.length < 64) {
    const { depth, fromPublicComposite, ...usage } = pending.shift()!;
    const action =
      fromPublicComposite && usage.reference.startsWith("./")
        ? undefined
        : target(
            repository,
            usage.reference,
            !!options.readPublic && !options.localOnly && !options.queued,
          );
    const key = JSON.stringify([
      usage.workflow,
      usage.job,
      action ?? usage.reference,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (usage.reference.startsWith("docker://")) {
      findings.push({ ...usage, status: "docker" });
      continue;
    }
    if (depth > 4 || !action) {
      findings.push({ ...usage, status: "manual-review" });
      complete = false;
      continue;
    }
    const documentKey = JSON.stringify(action);
    if (!documents.has(documentKey)) {
      let result;
      try {
        for (const file of ["action.yml", "action.yaml"]) {
          if (requests >= requestLimit || bytes >= 1024 ** 2) break;
          requests++;
          const path = action.path ? action.path + "/" + file : file;
          const source = action.publicRepository
            ? await options.readPublic!({
                ...action.publicRepository,
                path,
                ref: action.ref,
              })
            : await read(path, action.ref);
          if (source === undefined) continue;
          bytes += Buffer.byteLength(source);
          if (bytes > 1024 ** 2) break;
          result = inspectActionManifest(source, {
            unconditionalOnly: options.queued,
          });
          break;
        }
      } catch {
        // An inaccessible or invalid manifest requires review.
      }
      documents.set(documentKey, result);
    }
    const manifest = documents.get(documentKey);
    if (!manifest) {
      findings.push({
        ...usage,
        status: "unavailable",
        ...(action.publicRepository && { scope: "public" as const }),
      });
      complete = false;
      continue;
    }
    findings.push({
      ...usage,
      ...(action.publicRepository && { scope: "public" as const }),
      runtime: manifest.runtime,
      status: manifest.runtime === "docker" ? "docker" : "inspected",
    });
    const references = manifest.references.filter(selected);
    if (references.length > 12) complete = false;
    pending.push(
      ...references.slice(0, 12).map((reference) => ({
        ...usage,
        reference,
        depth: depth + 1,
        fromPublicComposite: !!action.publicRepository,
      })),
    );
  }
  return { complete: complete && pending.length === 0, findings };
}
