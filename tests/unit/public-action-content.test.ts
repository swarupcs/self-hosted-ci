import { expect, it, vi } from "vitest";
import { publicActionReader } from "../../apps/api/src/public-action-content.js";
import { inspectWorkflowActions } from "../../apps/api/src/workflow-actions.js";

const ref = "a".repeat(40);
const target = {
  owner: "external",
  repo: "action",
  path: "tools/action.yml",
  ref,
};
const file = (source: string) =>
  Response.json({
    type: "file",
    encoding: "base64",
    size: Buffer.byteLength(source),
    content: Buffer.from(source).toString("base64"),
  });

it("uses bounded anonymous GitHub requests and rejects unsafe targets and responses", async () => {
  const transport = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe(
      "https://api.github.com/repos/external/action/contents/tools/action.yml?ref=" +
        ref,
    );
    expect(init).toMatchObject({
      method: "GET",
      redirect: "error",
      credentials: "omit",
    });
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    return file("runs: {using: node24}");
  });
  const read = publicActionReader(transport);
  for (const change of [
    { owner: "../other" },
    { repo: "//other" },
    { path: "../action.yml" },
    { path: "action.json" },
    { ref: "main" },
  ])
    await expect(read({ ...target, ...change })).rejects.toThrow(
      "inspection limits",
    );
  expect(transport).not.toHaveBeenCalled();
  for (let i = 0; i < 8; i++)
    await expect(read(target)).resolves.toContain("node24");
  await expect(read(target)).rejects.toThrow("inspection limits");
  expect(transport).toHaveBeenCalledTimes(8);

  await expect(
    publicActionReader(async () => new Response(null, { status: 404 }))(target),
  ).resolves.toBeUndefined();
  await expect(
    publicActionReader(async () => new Response("x".repeat(410 * 1024)))(
      target,
    ),
  ).rejects.toThrow("response limit");
  await expect(
    publicActionReader(async () => Response.json({ type: "symlink" }))(target),
  ).rejects.toThrow();
});

it("inspects nested pinned public actions while leaving unpinned or ambiguous references for review", async () => {
  const repo = { owner: "example", repo: "project", ref };
  const readLocal = vi.fn(async () => undefined);
  const readPublic = vi.fn(
    async ({ owner, path, ref: pinned }: typeof target) => {
      expect(pinned).toBe(ref);
      if (owner === "external" && path === "tools/action.yml")
        return `runs: {using: composite, steps: [{uses: child/action@${ref}}, {uses: ./ambiguous}, {uses: child/action@main}]}`;
      if (owner === "child" && path === "action.yml")
        return "runs: {using: docker, image: Dockerfile}";
    },
  );
  const workflow = ".github/workflows/ci.yml";
  const report = await inspectWorkflowActions(
    repo,
    [
      { workflow, job: "first", reference: "external/action/tools@" + ref },
      { workflow, job: "second", reference: "external/action/tools@" + ref },
    ],
    readLocal,
    { readPublic },
  );
  expect(report.complete).toBe(false);
  expect(readLocal).not.toHaveBeenCalled();
  expect(readPublic).toHaveBeenCalledTimes(2);
  expect(
    report.findings.filter(({ status }) => status === "docker"),
  ).toMatchObject([
    { job: "first", scope: "public", runtime: "docker" },
    { job: "second", scope: "public", runtime: "docker" },
  ]);
  expect(
    report.findings.filter(({ status }) => status === "manual-review"),
  ).toHaveLength(4);
});
