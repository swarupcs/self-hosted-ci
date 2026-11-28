import type { Config } from "../config/config.schema.js";
export interface Repository {
  id: number;
  name: string;
  owner: { login: string };
  private: boolean;
  archived: boolean;
  disabled: boolean;
  fork: boolean;
}
const matches = (pattern: string, name: string) =>
  new RegExp(
    "^" +
      pattern
        .split("*")
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*") +
      "$",
    "i",
  ).test(name);
export function eligible(c: Config, r: Repository, trusted?: boolean) {
  return (
    r.owner.login.toLowerCase() === c.github.owner.toLowerCase() &&
    r.private &&
    !r.archived &&
    !r.disabled &&
    !r.fork &&
    c.repositories.include.some((p) => matches(p, r.name)) &&
    !c.repositories.exclude.some((p) => matches(p, r.name)) &&
    (trusted ??
      c.repositories.trusted.some(
        (p) => p.toLowerCase() === r.name.toLowerCase(),
      ))
  );
}
export function trustedRun(
  c: Config,
  run: {
    event: string;
    head_branch: string | null;
    head_repository: { id: number } | null;
  },
  repoId: number,
) {
  return (
    c.security.allowed_events.includes(run.event as "push") &&
    c.security.trusted_branches.includes(run.head_branch ?? "") &&
    run.head_repository?.id === repoId
  );
}
export function matchProfile(
  c: Config,
  labels: string[],
  arch: "amd64" | "arm64",
) {
  const requested = labels.map((l) => l.toLowerCase());
  if (
    !requested.includes(c.instance.name) ||
    !requested.includes("self-hosted") ||
    !requested.includes("linux")
  )
    return undefined;
  return Object.keys(c.profiles).find(
    (p) =>
      requested.includes(p) &&
      requested.every((l) =>
        [
          "self-hosted",
          "linux",
          c.instance.name,
          p,
          arch === "amd64" ? "x64" : "arm64",
        ].includes(l),
      ),
  );
}
