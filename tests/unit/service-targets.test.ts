import { expect, it } from "vitest";
import { targetActive } from "../../apps/api/src/service-targets.js";

it("opens alerts after consecutive breaches and preserves them during gaps", () => {
  const slow = { count: 20, p95: 120 };
  const fast = { count: 20, p95: 60 };
  const gap = { count: 2, p95: 120 };
  expect(targetActive(false, 90, 20, slow, slow)).toBe(true);
  expect(targetActive(false, 90, 20, slow, fast)).toBe(false);
  expect(targetActive(true, 90, 20, gap, slow)).toBe(true);
  expect(targetActive(true, 90, 20, fast, slow)).toBe(false);
});
