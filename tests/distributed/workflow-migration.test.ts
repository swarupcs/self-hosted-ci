import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { GitHub } from "../../src/github/github.client.js";
import {
  publishMigrationDraft,
  reviseWorkflow,
} from "../../apps/api/src/workflow-migration.js";

const path = ".github/workflows/ci.yml";
const source =
  "on: [push, pull_request]\npermissions: {contents: read}\njobs:\n  test:\n    runs-on: ubuntu-latest # preserve this\n    steps:\n      - run: pnpm test\n";
const target = {
  repoId: 12,
  repo: "example",
  path,
  workflowId: 42,
  branch: "main",
  instance: "personal-ci",
  profile: "node",
  job: "test",
};

it("preserves workflow bytes outside the literal selector and rejects privileged events", () => {
  const result = reviseWorkflow(source, target);
  expect(result.line).toBe(5);
  expect(result.before).toBe("    runs-on: ubuntu-latest # preserve this");
  expect(result.after).toContain("github.event_name == 'push'");
  expect(result.after).toContain("refs/heads/main");
  expect(result.after).toContain("'ubuntu-latest' }} # preserve this");
  expect(result.next.replace(result.after, result.before)).toBe(source);
  expect(() =>
    reviseWorkflow(
      source.replace("pull_request]", "pull_request_target]"),
      target,
    ),
  ).toThrow(/manual review/);
  expect(() =>
    reviseWorkflow(
      source.replace("ubuntu-latest", "&arch ubuntu-latest"),
      target,
    ),
  ).toThrow(/literal supported/);
});

it("resumes a validated draft branch and rejects commits that alter other files", async () => {
  const revised = reviseWorkflow(source, target);
  const preview = {
    ...revised,
    base: { owner: "owner", repo: "example" },
    baseSha: "a".repeat(40),
    blob: "b".repeat(40),
    fingerprint: "c".repeat(64),
  };
  const branch = "self-hosted-ci/routing-" + preview.fingerprint.slice(0, 32);
  const sha = createHash("sha1")
    .update("blob " + Buffer.byteLength(revised.next) + "\0")
    .update(revised.next)
    .digest("hex");
  const list = vi.fn(async () => ({ data: [] as object[] }));
  const create = vi.fn(async () => ({
    data: {
      number: 123,
      html_url: "https://github.com/owner/example/pull/123",
      draft: true,
    },
  }));
  const compareCommitsWithBasehead = vi.fn(async () => ({
    data: { total_commits: 1, behind_by: 0, files: [{ filename: path, sha }] },
  }));
  const getRef = vi.fn(async () => ({
    data: { object: { sha: "d".repeat(40) } },
  }));
  const github = {
    api: {
      rest: {
        pulls: { list, create },
        git: { getRef },
        repos: { compareCommitsWithBasehead },
      },
    },
  } as unknown as GitHub;
  await expect(
    publishMigrationDraft(github, target, preview),
  ).resolves.toMatchObject({ draft: true, number: 123 });
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ head: branch, base: "main", draft: true }),
  );
  list.mockResolvedValueOnce({
    data: [
      {
        number: 123,
        draft: true,
        html_url: "https://github.com/owner/example/pull/123",
        head: { ref: branch, repo: { full_name: "owner/example" } },
      },
    ],
  });
  await expect(
    publishMigrationDraft(github, target, preview),
  ).resolves.toMatchObject({ existing: true });
  compareCommitsWithBasehead.mockResolvedValueOnce({
    data: {
      total_commits: 1,
      behind_by: 0,
      files: [{ filename: "app.ts", sha }],
    },
  });
  await expect(publishMigrationDraft(github, target, preview)).rejects.toThrow(
    /unreviewed changes/,
  );
  expect(create).toHaveBeenCalledTimes(1);
});

it("pins a reviewed reusable revision and refuses incompatible caller inputs", async () => {
  const { reviseReusableWorkflow } =
    await import("../../apps/api/src/workflow-migration.js");
  const caller = `on: push
jobs:
  test:
    uses: swarupcs/self-hosted-ci/.github/workflows/node-ci.yml@main # keep
    with:
      mode: test
`;
  const revision = "e".repeat(40);
  const required = (input: string) => async () => `on:
  workflow_call:
    inputs:
      ${input}:
        required: true
        type: string
jobs: {}
`;
  const preview = await reviseReusableWorkflow(
    caller,
    "test",
    revision,
    required("mode"),
  );
  expect(preview.next).toBe(caller.replace("@main", "@" + revision));
  await expect(
    reviseReusableWorkflow(caller, "test", revision, required("other")),
  ).rejects.toThrow(/workflow contract/);
});
