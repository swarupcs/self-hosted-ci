import { expect, it } from "vitest";
import { githubChecksum } from "../../apps/api/src/provenance.js";

it("accepts only an explicit SHA-256 digest reported by GitHub", () => {
  expect(githubChecksum("sha256:" + "D".repeat(64))).toBe(
    "sha256:" + "d".repeat(64),
  );
  expect(githubChecksum("sha256:INVALID")).toBeNull();
  expect(githubChecksum("d".repeat(64))).toBeNull();
  expect(githubChecksum(undefined)).toBeNull();
});
