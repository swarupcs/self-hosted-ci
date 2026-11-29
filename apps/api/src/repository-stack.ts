import type { GitHub } from "@self-hosted-ci/engine/github/github.client";

type Evidence = {
  technology: string;
  source: string;
  confidence: "high" | "medium";
};
const markers: Record<string, string[]> = {
  "package.json": ["JavaScript", "Node.js"],
  "tsconfig.json": ["TypeScript"],
  "package-lock.json": ["npm"],
  "pnpm-lock.yaml": ["pnpm"],
  "pnpm-workspace.yaml": ["pnpm workspaces"],
  "yarn.lock": ["Yarn"],
  "turbo.json": ["Turborepo"],
  "pyproject.toml": ["Python"],
  "requirements.txt": ["Python"],
  "Cargo.toml": ["Rust"],
  "go.mod": ["Go"],
  "pom.xml": ["Java", "Maven"],
  "build.gradle": ["Java", "Gradle"],
  "build.gradle.kts": ["Gradle"],
  Dockerfile: ["Docker image definition"],
  "compose.yaml": ["Compose configuration"],
  "docker-compose.yml": ["Compose configuration"],
  "playwright.config.ts": ["Playwright"],
  "playwright.config.js": ["Playwright"],
  "vitest.config.ts": ["Vitest"],
  "jest.config.js": ["Jest"],
};
const packageTechnology: Record<string, string> = {
  typescript: "TypeScript",
  react: "React",
  next: "Next.js",
  express: "Express",
  "@nestjs/core": "NestJS",
  turbo: "Turborepo",
  "@playwright/test": "Playwright",
  vitest: "Vitest",
  jest: "Jest",
  pg: "PostgreSQL client",
  redis: "Redis client",
  ioredis: "Redis client",
  mongodb: "MongoDB client",
};

export function stackEvidence(paths: string[], manifest?: unknown) {
  const entries = new Map<string, Evidence>();
  const add = (
    technology: string,
    source: string,
    confidence: Evidence["confidence"] = "high",
  ) => {
    if (!entries.has(technology))
      entries.set(technology, { technology, source, confidence });
  };
  for (const path of paths) {
    if (!Object.hasOwn(markers, path)) continue;
    for (const technology of markers[path]!) add(technology, path);
  }
  if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
    const { dependencies, devDependencies, workspaces, packageManager } =
      manifest as Record<string, unknown>;
    for (const [manager, title] of [
      ["pnpm", "pnpm"],
      ["npm", "npm"],
      ["yarn", "Yarn"],
    ] as const) {
      if (
        typeof packageManager === "string" &&
        packageManager.startsWith(manager + "@")
      )
        add(title, "package.json packageManager");
    }
    if (
      (Array.isArray(workspaces) && workspaces.length) ||
      (workspaces && typeof workspaces === "object" && "packages" in workspaces)
    )
      add("JavaScript workspaces", "package.json workspaces");
    for (const [name, technology] of Object.entries(packageTechnology)) {
      const has = [dependencies, devDependencies].some(
        (list) => list && typeof list === "object" && Object.hasOwn(list, name),
      );
      if (has)
        add(
          technology,
          "package.json dependency " + name,
          technology.endsWith(" client") ? "medium" : "high",
        );
    }
  }
  return [...entries.values()].sort((a, b) =>
    a.technology.localeCompare(b.technology),
  );
}

export async function inspectRepositoryStack(
  github: GitHub,
  repo: string,
  ref: string | undefined,
) {
  const options = { owner: github.c.github.owner, repo, ref };
  const files = (
    await github.api.rest.repos.getContent({ ...options, path: "" })
  ).data;
  if (!Array.isArray(files)) return { evidence: [], complete: false };
  const paths = files.slice(0, 1000).map(({ name }) => name);
  let manifest: unknown;
  let complete = files.length < 1000;
  if (
    files.some(
      (item) =>
        item.type === "file" &&
        item.name === "package.json" &&
        item.size <= 65_536,
    )
  ) {
    try {
      const { data } = await github.api.rest.repos.getContent({
        ...options,
        path: "package.json",
      });
      if (
        !Array.isArray(data) &&
        "content" in data &&
        data.encoding === "base64" &&
        data.content.length <= 90_000
      )
        manifest = JSON.parse(
          Buffer.from(data.content, "base64").toString("utf8"),
        );
      else complete = false;
    } catch {
      complete = false;
    }
  } else if (paths.includes("package.json")) complete = false;
  return { evidence: stackEvidence(paths, manifest), complete };
}
