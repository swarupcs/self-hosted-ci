import { readFileSync, statSync } from "node:fs";
import { parse } from "yaml";
import { configSchema } from "./config.schema.js";
export function loadConfig(
  path = process.env.CONFIG_PATH ?? "/etc/self-hosted-ci/config.yaml",
) {
  const data = parse(readFileSync(path, "utf8"));
  if (process.env.GITHUB_INSTALLATION_ID) {
    data.github ??= {};
    data.github.installation_id = Number(process.env.GITHUB_INSTALLATION_ID);
  }
  return configSchema.parse(data);
}
export function privateKey(path: string) {
  const st = statSync(path);
  if (process.platform === "linux" && (st.mode & 0o077) !== 0)
    throw new Error("Private key must have mode 0600 or 0400");
  return readFileSync(path, "utf8");
}
