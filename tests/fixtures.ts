import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { configSchema } from "../src/config/config.schema.js";
import type { Hardware } from "../src/hardware/hardware.service.js";
export function config() {
  const c = configSchema.parse(
    parse(readFileSync("config/config.example.yaml", "utf8")),
  );
  c.repositories.trusted = ["app", "other"];
  return c;
}
export const lowResource: Hardware = {
  architecture: "arm64",
  cpu: 2,
  memoryMb: 12288,
  availableMemoryMb: 10000,
  diskGb: 100,
  cgroupV2: true,
  linux: true,
  cpuPercent: 0,
  memoryPercent: 20,
  pressure: false,
};
