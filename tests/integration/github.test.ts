import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { Octokit } from "octokit";
import { GitHub } from "../../src/github/github.client.js";
import { Store } from "../../src/database/client.js";
import { config } from "../fixtures.js";
function api(handler: (url: string) => Response) {
  return new Octokit({
    request: {
      fetch: vi.fn(async (url: RequestInfo | URL) => {
        const response = handler(String(url));
        Object.defineProperty(response, "url", { value: String(url) });
        return response;
      }),
    },
    throttle: { enabled: false },
    retry: { enabled: false },
  });
}
const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
  });
it("discovers all pages and tracks renames by stable ID", async () => {
  const s = new Store(":memory:");
  let renamed = false;
  const g = new GitHub(
    config(),
    api((url) =>
      url.includes("page=2")
        ? json({
            total_count: 2,
            repositories: [
              {
                id: 2,
                name: "other",
                private: true,
                owner: { login: "your-github-username" },
              },
            ],
          })
        : json(
            {
              total_count: 2,
              repositories: [
                {
                  id: 1,
                  name: renamed ? "app-renamed" : "app",
                  private: true,
                  owner: { login: "your-github-username" },
                },
              ],
            },
            {
              link: '<https://api.github.com/installation/repositories?page=2>; rel="next"',
            },
          ),
    ),
  );
  try {
    await g.discover(s);
    expect(s.db.prepare("SELECT * FROM repositories").all()).toHaveLength(2);
    renamed = true;
    await g.discover(s);
    expect(
      s.db.prepare("SELECT name,eligible FROM repositories WHERE id=1").get(),
    ).toEqual({ name: "app-renamed", eligible: 0 });
  } finally {
    s.close();
  }
});
it("finds queued jobs inside in-progress runs and records actual runner assignments", async () => {
  const s = new Store(":memory:");
  s.db
    .prepare("INSERT INTO repositories(id,name,eligible) VALUES (1,?,1)")
    .run("app");
  const g = new GitHub(
    config(),
    api((url) => {
      if (url.includes("/jobs"))
        return json({
          total_count: 2,
          jobs: [
            {
              id: 20,
              status: "queued",
              labels: ["self-hosted", "linux", "personal-ci", "node"],
              runner_id: null,
              created_at: new Date().toISOString(),
            },
            {
              id: 21,
              status: "in_progress",
              labels: ["self-hosted", "linux", "personal-ci", "node"],
              runner_id: 50,
              created_at: new Date().toISOString(),
            },
          ],
        });
      if (url.includes("status=in_progress"))
        return json({
          total_count: 1,
          workflow_runs: [
            {
              id: 10,
              event: "push",
              head_branch: "main",
              head_repository: { id: 1 },
              status: "in_progress",
            },
          ],
        });
      return json({ total_count: 1, workflow_runs: [] });
    }),
  );
  try {
    await g.scan(s, "arm64", true);
    expect(
      s.db.prepare("SELECT id,status,runner_id FROM jobs ORDER BY id").all(),
    ).toEqual([
      { id: 20, status: "queued", runner_id: null },
      { id: 21, status: "in_progress", runner_id: 50 },
    ]);
  } finally {
    s.close();
  }
});
it("honors a global API budget and suppresses secret-bearing error bodies", async () => {
  const g = new GitHub(
    config(),
    api(
      () =>
        new Response('{"message":"secret-token-value"}', {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "60" },
        }),
    ),
  );
  await expect(g.api.request("GET /installation/repositories")).rejects.toThrow(
    "429",
  );
  expect(g.blockedUntil).toBeGreaterThan(Date.now());
  await expect(
    g.api.request("GET /installation/repositories"),
  ).rejects.not.toThrow("secret-token-value");
});

it("validates the installation owner and required runner permissions", async () => {
  let administration = "write";
  const github = new GitHub(
    config(),
    api((url) =>
      url.includes("/app/installations/")
        ? json({
            account: { login: "your-github-username" },
            permissions: { actions: "read", administration },
            suspended_at: null,
          })
        : json({ repositories: [] }),
    ),
  );
  await expect(github.checkInstallation()).resolves.toBeUndefined();
  administration = "read";
  await expect(github.checkInstallation()).rejects.toThrow("permissions");
});

it("backs off secondary throttles without a retry header", async () => {
  const github = new GitHub(
    config(),
    api(
      () =>
        new Response('{"message":"You have exceeded a secondary rate limit"}', {
          status: 403,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-remaining": "4096",
          },
        }),
    ),
  );
  await expect(
    github.api.request("GET /installation/repositories"),
  ).rejects.toThrow("403");
  expect(github.blockedUntil).toBeGreaterThan(Date.now());
});

it("rechecks the immutable GitHub repository identity before sending a JIT request", async () => {
  let current = {
    id: 10,
    private: true,
    visibility: "private",
    owner: { login: "your-github-username" },
  };
  const requests: string[] = [];
  const github = new GitHub(
    config(),
    api((url) => {
      requests.push(url);
      return url.endsWith("/generate-jitconfig")
        ? json({ runner: { id: 12 } })
        : json(current);
    }),
  );
  const register = () =>
    github.jit("app", "managed-runner", ["self-hosted"], 10);
  current = { ...current, private: false, visibility: "public" };
  await expect(register()).rejects.toMatchObject({ status: 409 });
  current = { ...current, id: 11, private: true, visibility: "private" };
  await expect(register()).rejects.toMatchObject({ status: 409 });
  expect(requests).toHaveLength(2);
  current = { ...current, id: 10 };
  await expect(register()).resolves.toEqual({ runner: { id: 12 } });
  expect(requests.at(-1)).toMatch(/generate-jitconfig$/);
});

it("sends repository-limited credentials for the JIT identity check and registration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-github-auth-"));
  const key = join(dir, "app.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(key, privateKey.export({ format: "pem", type: "pkcs8" }), {
    mode: 0o600,
  });
  const minted: unknown[] = [];
  const headers: string[] = [];
  const settings = config();
  try {
    vi.stubEnv("GITHUB_APP_ID", "123");
    vi.stubEnv("GITHUB_PRIVATE_KEY_PATH", key);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (target: RequestInfo | URL, init?: RequestInit) => {
        const url = String(target);
        let response: Response;
        if (url.endsWith("/access_tokens")) {
          minted.push(JSON.parse(String(init?.body)));
          response = json({
            token: "fixture-scoped",
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            permissions: { administration: "write" },
            repository_selection: "selected",
          });
        } else {
          headers.push(new Headers(init?.headers).get("authorization") ?? "");
          response = url.endsWith("generate-jitconfig")
            ? json({ runner: { id: 12 } })
            : json({
                id: 10,
                private: true,
                visibility: "private",
                owner: { login: settings.github.owner },
              });
        }
        Object.defineProperty(response, "url", { value: url });
        return response;
      }),
    );
    const github = new GitHub(settings);
    await expect(
      github.jit("app", "managed-runner", ["self-hosted"], 10),
    ).resolves.toEqual({ runner: { id: 12 } });
    expect(minted).toEqual([
      { repository_ids: [10], permissions: { administration: "write" } },
    ]);
    expect(headers).toEqual(["token fixture-scoped", "token fixture-scoped"]);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
