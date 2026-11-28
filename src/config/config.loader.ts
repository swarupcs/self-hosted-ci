import { lstatSync, readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { parse } from "yaml";
import { configSchema } from "./config.schema.js";
export function loadConfig(
  path = process.env.CONFIG_PATH ?? "/etc/self-hosted-ci/config.yaml",
) {
  let data: unknown;
  try {
    if (
      process.platform === "linux" &&
      path === "/etc/self-hosted-ci/config.yaml"
    ) {
      const installed = lstatSync(path);
      if (
        !installed.isFile() ||
        installed.uid !== 0 ||
        (installed.mode & 0o022) !== 0
      )
        throw new ConfigError(
          "Installed YAML must be a root-owned file without group or other write access",
        );
    }
    data = parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError("Cannot read or parse YAML configuration");
  }

  const raw = z
    .looseObject({
      github: z
        .looseObject({
          owner: z.string().optional(),
          installation_id: z.number().optional(),
        })
        .default({}),
    })
    .safeParse(data);
  if (!raw.success)
    throw new ConfigError("Invalid YAML configuration structure");
  const github = raw.data.github;
  const owner = process.env.GITHUB_OWNER;
  const installation = process.env.GITHUB_INSTALLATION_ID;
  if (owner !== undefined) {
    if (!/^[a-zA-Z0-9-]+$/.test(owner))
      throw new ConfigError("Invalid GITHUB_OWNER");
    if (github.owner && github.owner.toLowerCase() !== owner.toLowerCase())
      throw new ConfigError("GITHUB_OWNER conflicts with github.owner");
    github.owner = owner;
  }
  if (installation !== undefined) {
    const id = positiveId(installation, "GITHUB_INSTALLATION_ID");
    if (github.installation_id !== undefined && github.installation_id !== id)
      throw new ConfigError(
        "GITHUB_INSTALLATION_ID conflicts with github.installation_id",
      );
    github.installation_id = id;
  }
  const result = configSchema.safeParse(raw.data);
  if (!result.success) {
    const fields = result.error.issues.map(
      ({ path }) => path.join(".") || "root",
    );
    throw new ConfigError(`Invalid configuration fields: ${fields.join(", ")}`);
  }
  return result.data;
}
export class ConfigError extends Error {}

export function positiveId(value: string | undefined, field: string) {
  const id = Number(value);
  if (!value || !/^[0-9]+$/.test(value) || id < 1 || !Number.isSafeInteger(id))
    throw new ConfigError(`Set a valid positive ${field}`);
  return id;
}

export function privateKey(path: string) {
  const st = statSync(path);
  if (process.platform === "linux" && (st.mode & 0o077) !== 0)
    throw new Error("Private key must have mode 0600 or 0400");
  return readFileSync(path, "utf8");
}
