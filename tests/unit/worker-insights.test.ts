import { expect, it } from "vitest";
import {
  forecastLimit,
  pressureRecovery,
} from "../../apps/api/src/worker-insights.js";
const base = Date.UTC(2026, 10, 29);
const time = (hours: number) => new Date(base + hours * 3600_000);
it("projects rising utilization and declining disk and withholds weak history", () => {
  const points = Array.from({ length: 24 }, (_, offset) => ({
    at: time(offset),
    value: 20 + offset * 2,
  }));
  expect(forecastLimit(points, 80, time(23), "upper")).toMatchObject({
    state: "projected",
    expectedAt: time(30),
    slopePerHour: 2,
  });
  expect(forecastLimit(points, 10, time(23), "lower").state).toBe(
    "no-crossing",
  );
  expect(forecastLimit(points, 80, time(27), "upper").state).toBe(
    "insufficient-data",
  );
  expect(
    forecastLimit(
      points.map((p) => ({ ...p, value: 100 - p.value })),
      20,
      time(23),
      "lower",
    ).expectedAt,
  ).toEqual(time(30));
});
it("counts only pressure recoveries bracketed by observations without a gap", () => {
  const rows = [
    [0, 0],
    [1, 1],
    [2, 1],
    [3, 0],
    [4, 1],
    [14, 0],
    [15, 1],
    [16, 0],
  ].map(([minute, value]) => ({
    server_id: "worker",
    at: new Date(base + minute! * 60_000),
    pressure: !!value,
  }));
  expect(pressureRecovery(rows)).toEqual({
    samples: 8,
    pressureSamples: 4,
    recoveredEpisodes: 2,
    recoveryP50Seconds: 90,
  });
});
