import { createHash } from "node:crypto";

export const evidenceLimit = 512 * 1024;

export function stripLogControls(input: string) {
  return input
    .replace(/\x1b\][^\x07\n]*(?:\x07|\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "");
}

const sensitiveName =
  /\b(?:authorization|proxy-authorization|cookie|set-cookie)$|password|passwd|secret|token|credential|api[_-]?key|access[_-]?key|private[_-]?key/i;

// Scan whole tokens and whitespace once so long diagnostic lines stay cheap.
// Leave line breaks intact, including assignments split across lines.
export function redactLogAssignments(input: string) {
  const names = /[\w.-]+/g;
  const separator = /\s*(?:["']\s*)?[:=]/y;
  const redacted: string[] = [];
  let cursor = 0;
  for (let match = names.exec(input); match; match = names.exec(input)) {
    if (!sensitiveName.test(match[0])) continue;
    separator.lastIndex = names.lastIndex;
    if (!separator.test(input)) continue;
    const newline = input.indexOf("\n", separator.lastIndex);
    redacted.push(input.slice(cursor, separator.lastIndex), " [redacted]");
    cursor = newline < 0 ? input.length : newline;
    names.lastIndex = cursor;
  }
  return redacted.length ? redacted.join("") + input.slice(cursor) : input;
}

export function sanitizeLog(input: string) {
  return redactLogAssignments(
    stripLogControls(input).replace(
      /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi,
      "[redacted private key]",
    ),
  )
    .replace(
      /\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.\-]+/gi,
      "[redacted authorization]",
    )
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-(?:proj-)?[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/g,
      "[redacted token]",
    )
    .replace(
      /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
      "[redacted JWT]",
    )
    .replace(
      /(?<![a-z0-9+._-])[a-z0-9+._-]+:\/\/[^\s:/@]*(?::[^\s@]*)?@/gi,
      "[redacted connection credentials]@",
    )
    .replace(/(https?:\/\/[^\s?'"]+)\?[^\s'"]+/gi, "$1?[redacted query]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted opaque value]");
}

const rules = [
  [
    "network_verification",
    /NETWORK_(?:VERIFICATION_FAILED|STATE_CHANGED)|VERIFICATION_RECORD_MISSING|SECURITY_VERIFICATION_FAILED/i,
    "Runtime verification failed",
    "Review the worker's network verification and recovery diagnostics.",
  ],
  [
    "worker_connectivity",
    /WORKER_(?:OFFLINE|DISCONNECTED)|connection (?:reset|timed out).*(?:github|registry)|(?:github|registry).*\b(?:ECONNRESET|ETIMEDOUT)\b/i,
    "Temporary connectivity failure",
    "Verify worker, registry and GitHub connectivity before retrying.",
  ],
  [
    "github_rate_limit",
    /GitHub API budget|secondary rate limit|GitHub.*\brate limit/i,
    "GitHub API rate limit",
    "Wait for the GitHub rate-limit window to reset.",
  ],
  [
    "github_billing",
    /failed to start because of a recent account payments failure|spending limit|billing restriction/i,
    "GitHub billing restriction",
    "Review billing and repository runner routing.",
  ],
  [
    "runner_registration",
    /GitHub (?:JIT |runner )?registration failed/i,
    "Runner registration failed",
    "Check GitHub App Administration permission, rate limits and runner labels.",
  ],
  [
    "runtime",
    /ROOTLESS_DOCKER_(?:UNAVAILABLE|UNSUPPORTED)|container creation failed/i,
    "Runner runtime unavailable",
    "Review the enrolled worker's rootless runtime and broker health.",
  ],
  [
    "image",
    /failed native non-root verification|image.*(?:not approved|unavailable)|No candidate server has an approved verified image/i,
    "Runner image unavailable or invalid",
    "Verify that an approved native digest exists on the selected worker.",
  ],
  [
    "resource_oom",
    /\bOOMKilled\b|heap out of memory|OOM termination/i,
    "Memory exhaustion",
    "Review measured worker memory and the approved runner profile.",
  ],
  [
    "resource_disk",
    /no space left on device|ENOSPC/i,
    "Disk space exhausted",
    "Inspect the worker's verified free disk and runner workspace limits.",
  ],
  [
    "resource_capacity",
    /Insufficient verified capacity|Resource pressure reported|concurrency limit reached/i,
    "Waiting for resources",
    "Review reservations, worker pressure and configured limits.",
  ],
  [
    "browser",
    /Executable doesn't exist.*playwright|playwright.*(?:browser.*(?:missing|unavailable)|install-deps)|sudo:.*(?:terminal|password)|error while loading shared libraries/i,
    "Browser or system dependency unavailable",
    "Use the approved browser profile and install the browser version required by the lockfile.",
  ],
  [
    "lockfile",
    /ERR_PNPM_OUTDATED_LOCKFILE|ERR_PNPM_LOCKFILE_CONFIG_MISMATCH|frozen.lockfile.*(?:fail|outdated)|npm ci.*(?:in sync|lockfile)/i,
    "Dependency lockfile mismatch",
    "Regenerate and review the lockfile using the pinned package-manager version.",
  ],
  [
    "typescript",
    /\berror TS\d{4}\b|TypeScript compilation failed/i,
    "TypeScript compilation failed",
    "Inspect the reported file and diagnostic. Reproduce with the repository's typecheck command.",
  ],
  [
    "lint",
    /ESLint.*(?:error|failed)|eslint.*\bno-[\w-]+\b/i,
    "Lint check failed",
    "Run the repository's lint command and address the reported rules.",
  ],
  [
    "migration",
    /migration.*(?:checksum|drift|failed)|schema drift detected/i,
    "Database migration check failed",
    "Check the migration journal and reproduce against a disposable database.",
  ],
  [
    "test",
    /(?:FAIL|FAILED)\s+.*(?:\.test\.|\.spec\.|::)|\bAssertionError\b|[1-9][0-9]* (?:tests? )?failed\b/i,
    "Test failure",
    "Inspect the failed assertion and reproduce the specific test.",
  ],
  [
    "dependency",
    /ERR_PNPM_|npm ERR!|npm error code |Could not resolve dependencies/i,
    "Dependency installation failed",
    "Review the package manager's error and registry configuration.",
  ],
] as const;

export function classifyFailure(
  conclusion: string | null,
  observations: string[],
) {
  const lines = observations.flatMap((part) => sanitizeLog(part).split("\n"));
  const fixed = conclusion === "cancelled" || conclusion === "timed_out";
  if (!fixed) {
    for (const [code, pattern, title, nextAction] of rules) {
      const evidence = lines.find((line) => pattern.test(line));
      if (evidence)
        return {
          code,
          title,
          nextAction,
          evidence: evidence.trim().slice(0, 480),
          retryable:
            code === "worker_connectivity" || code === "github_rate_limit",
        };
    }
  }
  return {
    code: fixed ? conclusion : "unknown",
    title:
      conclusion === "cancelled"
        ? "Job was cancelled"
        : conclusion === "timed_out"
          ? "Job timed out"
          : "Failure cause unknown",
    nextAction:
      "Review the recorded job steps and runner diagnostics for more evidence.",
    evidence: null,
    retryable: false,
  };
}

export function fingerprint(context: string[], evidence: string) {
  const stable = evidence
    .replace(/^\s*\d{4}-\d\d-\d\d[T ][\d:.+-]+Z?\s*/, "")
    .replace(
      /\b(?:personal-ci-\S+|[0-9a-f]{12,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/gi,
      "<id>",
    )
    .replace(/\b(?:127\.0\.0\.1|localhost):\d+\b/g, "localhost:<port>")
    .replace(/\/tmp\/[^\s/:]+/g, "/tmp/<path>")
    .replace(/\(\d+,\d+\)/g, "(line,column)")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return createHash("sha256")
    .update(JSON.stringify([...context, stable]))
    .digest("hex");
}

export function logLines(raw: string) {
  const lines = sanitizeLog(raw).split("\n");
  return lines.slice(-600).join("\n").slice(-65_536);
}
