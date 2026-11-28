import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { configSchema } from "../src/config/config.schema.js";
import type { Hardware } from "../src/hardware/hardware.service.js";
export function config() {
  const c = configSchema.parse(
    parse(readFileSync("config/config.example.yaml", "utf8")),
  );
  // Scheduler tests model an explicitly configured dedicated CI host.
  c.scheduler.maximum = 3;
  c.resources = {
    reserve_cpu: 0.5,
    reserve_memory_mb: 1536,
    minimum_free_disk_gb: 15,
    max_cpu_percent: 90,
    max_memory_percent: 85,
  };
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
