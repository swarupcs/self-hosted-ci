import { expect, it } from "vitest";
import { readSettings } from "../../apps/api/src/scheduler.js";
import {
  assertReview,
  schedulerChange,
} from "../../apps/api/src/scheduler-policy.js";

it("preserves omitted settings in a proposal patch", () => {
  expect(schedulerChange.parse({ maximum: 4 })).toEqual({ maximum: 4 });
  expect(() => schedulerChange.parse({ activeServerId: null })).toThrow();
});

it("requires a different reviewer and rejects stale or already reviewed proposals", () => {
  const before = readSettings(null);
  const proposal = { status: "pending" as const, proposer: "one", before };
  expect(() => assertReview(proposal, "one", before, true)).toThrow(
    "different administrator",
  );
  expect(() =>
    assertReview(proposal, "two", { ...before, maximum: 3 }, true),
  ).toThrow("changed");
  expect(() => assertReview(proposal, "two", before, true)).not.toThrow();
  expect(() =>
    assertReview({ ...proposal, status: "applied" }, "two", before, true),
  ).toThrow("already");
});
