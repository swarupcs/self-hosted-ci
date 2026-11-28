import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config/config.loader.js";
import { configSchema } from "../../src/config/config.schema.js";
import { config } from "../fixtures.js";

afterEach(() => vi.unstubAllEnvs());

it("rejects conflicting and malformed installation identity overrides", () => {
  vi.stubEnv("GITHUB_OWNER", "Your-GitHub-Username");
  vi.stubEnv("GITHUB_INSTALLATION_ID", "123456");
  expect(loadConfig("config/config.example.yaml").github.installation_id).toBe(
    123456,
  );
  vi.stubEnv("GITHUB_INSTALLATION_ID", "987");
  expect(() => loadConfig("config/config.example.yaml")).toThrow("conflicts");
  vi.stubEnv("GITHUB_INSTALLATION_ID", "1e9");
  expect(() => loadConfig("config/config.example.yaml")).toThrow("positive");
});

it("rejects workspace sizes that would consume the runner's entire memory budget", () => {
  const current = config();
  current.profiles.node.workspace_mb = current.profiles.node.memory_mb;
  expect(configSchema.safeParse(current).success).toBe(false);
});
